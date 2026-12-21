// The relay's whole API (docs/push-relay.md):
//
//   POST /register  { version?, deployment, nonce }  ->  { installId, installKey }
//     Once per Threadbear backend, which keeps the pair in its database.
//     The relay first posts { nonce } to <deployment>/relay/verify (its
//     CONVEX_SITE_URL) and registers only if that answers { ok: true }
//     (verify.ts says why); 403 without them or if it doesn't.
//
//   POST /send  Authorization: Bearer <installId>.<installKey>
//     { deviceToken, environment: "sandbox" | "production", threadId,
//       encrypted?: base64 AES-GCM sealed box }
//     Without `encrypted` the phone shows the stand-in "A thread needs
//     you". There's no way to send it words of the caller's in the clear
//     (title/body were taken until 12 Dec 2026, though no backend ever sent
//     them: any install that knew a phone's token could put text of its
//     choosing on it under Threadbear's name; Codex Security finding 250).
//     ->  { ok, status, reason?, gone? }  (gone: drop this device token)
//     An Android phone sends platform: "android" and its Firebase token as
//     deviceToken, with no environment, and only `encrypted` (fcm.ts).
//
//   POST /clear  Authorization: Bearer <installId>.<installKey>
//     { deviceToken, environment?, platform?, threadId }  ->  the same as /send
//     A silent push telling the phone to take down that thread's
//     notifications, as it no longer needs the person (apns.ts clear). A
//     relay from before this answers 404, which the backend shrugs off.
//
// Nothing here is stored but the install row and daily counts.
import { httpRouter } from 'convex/server';
import { httpAction } from './_generated/server';
import { internal } from './_generated/api';
import { checkRegistration, convexSite, deploymentVouches } from './verify';
import { FCM_TOKEN, androidSealedOk, fcmGone } from './fcmMessage';
import { reasonKey } from './reasons';
import { storedVersion } from './versions';
import { cappedJson } from '../../convex/httpJson';

const http = httpRouter();

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });

const body = (req: Request) => cappedJson(req, 16_000);

const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);

http.route({
  path: '/register',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const b = await body(req);
    if (b === 'tooBig') return json({ error: 'request body too large' }, 413);
    if (!b) return json({ error: 'bad request' }, 400);
    // Anything but a plain version word is stored as "unknown" (versions.ts).
    const version = b.version === undefined ? undefined : storedVersion(b.version);
    // Only a deployment that proves it's the caller gets an install
    // (verify.ts says how). There used to be an unchecked way too, for
    // backends from before 5 Nov 2026, with a shared daily allowance; but
    // anyone could use that up and lock out everyone relying on it, and
    // when it went the relay's only install (Mike's) already worked, so
    // nobody lost anything. Installs that work keep working: /send never
    // asks how an install was made.
    const site = convexSite(str(b.deployment, 200));
    const nonce = str(b.nonce, 100);
    if (!site || !nonce) return json({ error: 'update Threadbear: this relay only registers Convex cloud deployments that confirm the registration (docs/push-relay.md)' }, 403);
    // Over a limit already: say so without calling anyone back. The
    // call-back is charged to the relay's budget before it starts (relay.ts
    // startCheck says why).
    // Anything thrown (the budget's writes contended past Convex's retries)
    // is a 429, which a backend waits on and tries again (convex/push.ts).
    const checked = await checkRegistration({
      mayRegister: () => ctx.runQuery(internal.relay.mayRegister, { deployment: site }),
      startCheck: () => ctx.runMutation(internal.relay.startCheck, { deployment: site }),
      endCheck: (check) => ctx.runMutation(internal.relay.endCheck, { check }),
      vouches: () => deploymentVouches(site, nonce),
    }).catch(() => 'limited' as const);
    if (checked === 'full') return json({ error: 'too many new installs today' }, 429);
    if (checked === 'limited') return json({ error: 'the relay is checking too many registrations; try again in a few minutes' }, 429);
    if (checked === 'no') return json({ error: "the deployment didn't confirm this registration" }, 403);
    try {
      return json(await ctx.runMutation(internal.relay.registerVerified, { deployment: site, ...(version ? { version } : {}) }));
    } catch {
      return json({ error: 'too many new installs today' }, 429);
    }
  }),
});

http.route({
  path: '/send',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization')?.match(/^Bearer (i_[0-9a-f]+)\.(k_[0-9a-f]+)$/);
    if (!auth) return json({ error: 'unauthorized' }, 401);
    const b = await body(req);
    if (b === 'tooBig') return json({ error: 'request body too large' }, 413);
    // An Android phone (platform "android") has a Firebase token, not an Apple
    // one, and no sandbox or production.
    const android = b?.platform === 'android';
    const deviceToken = str(b?.deviceToken, android ? 4096 : 200);
    const environment = b?.environment === 'production' ? 'production' : b?.environment === 'sandbox' ? 'sandbox' : undefined;
    const threadId = str(b?.threadId, 100);
    if (!b || !deviceToken || !(android ? FCM_TOKEN.test(deviceToken) : /^[0-9a-f]+$/i.test(deviceToken)) || (!android && !environment) || !threadId) return json({ error: 'bad request' }, 400);
    const header = req.headers.get('x-threadbear-version');
    const version = header === null ? undefined : storedVersion(header);
    const admitted = await ctx.runMutation(internal.relay.admit, { installId: auth[1]!, installKey: auth[2]!, ...(version ? { version } : {}) });
    if (admitted === 'auth') return json({ error: 'unauthorized' }, 401);
    if (admitted === 'limited') return json({ error: 'rate limited' }, 429);
    // An Android one that wouldn't fit Firebase's 4 KB (fcmMessage.ts
    // androidSealedOk) goes without it, so the phone shows its stand-in, as
    // anything over 4,000 characters always has: a long thread title can
    // make a real one that big, so refusing the send would lose it.
    const encrypted = android ? (androidSealedOk(b.encrypted) ? b.encrypted : undefined) : str(b.encrypted, 4000);
    // A throw (a malformed APNS_KEY_P8 makes signing throw) is counted
    // like any other failure, so relay:stats sees it.
    const r = await (android
      ? ctx.runAction(internal.fcm.send, { deviceToken, threadId, ...(encrypted ? { encrypted } : {}) })
      : ctx.runAction(internal.apns.send, {
          deviceToken,
          environment: environment!,
          threadId,
          ...(encrypted ? { encrypted } : {}),
        })
    ).catch(() => ({ status: 0, reason: 'send threw' }) as { status: number; reason?: string });
    const ok = r.status === 200;
    // The status and Apple's (or Firebase's) reason only (no token, no
    // install), so the relay's own logs say why sends fail; relay:stats
    // tallies the same.
    if (!ok) console.warn(`[send] failed: ${reasonKey(r.status, r.reason)}`);
    await ctx.runMutation(internal.relay.counted, { ok, status: r.status, installId: auth[1]!, hour: admitted.hour, ...(r.reason ? { reason: r.reason } : {}) });
    const gone = android ? fcmGone(r.status, r.reason) : r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered';
    return json({ ok, status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...(gone ? { gone: true } : {}) });
  }),
});

// A silent push to take a thread's notifications down (apns.ts, fcm.ts clear).
// Checked, admitted and counted like a send: it uses the same hourly allowance.
http.route({
  path: '/clear',
  method: 'POST',
  handler: httpAction(async (ctx, req) => {
    const auth = req.headers.get('authorization')?.match(/^Bearer (i_[0-9a-f]+)\.(k_[0-9a-f]+)$/);
    if (!auth) return json({ error: 'unauthorized' }, 401);
    const b = await body(req);
    if (b === 'tooBig') return json({ error: 'request body too large' }, 413);
    const android = b?.platform === 'android';
    const deviceToken = str(b?.deviceToken, android ? 4096 : 200);
    const environment = b?.environment === 'production' ? 'production' : b?.environment === 'sandbox' ? 'sandbox' : undefined;
    const threadId = str(b?.threadId, 100);
    if (!b || !deviceToken || !(android ? FCM_TOKEN.test(deviceToken) : /^[0-9a-f]+$/i.test(deviceToken)) || (!android && !environment) || !threadId) return json({ error: 'bad request' }, 400);
    const header = req.headers.get('x-threadbear-version');
    const version = header === null ? undefined : storedVersion(header);
    const admitted = await ctx.runMutation(internal.relay.admit, { installId: auth[1]!, installKey: auth[2]!, ...(version ? { version } : {}) });
    if (admitted === 'auth') return json({ error: 'unauthorized' }, 401);
    if (admitted === 'limited') return json({ error: 'rate limited' }, 429);
    const r = await (android ? ctx.runAction(internal.fcm.clear, { deviceToken, threadId }) : ctx.runAction(internal.apns.clear, { deviceToken, environment: environment!, threadId })).catch(
      () => ({ status: 0, reason: 'send threw' }) as { status: number; reason?: string },
    );
    const ok = r.status === 200;
    if (!ok) console.warn(`[clear] failed: ${reasonKey(r.status, r.reason)}`);
    // Its install and hour too, as /send's: without them a clear that went
    // through kept admit's bad-token charge, so 20 clears stopped every push
    // for the hour (Daybreak 169).
    await ctx.runMutation(internal.relay.counted, { ok, status: r.status, installId: auth[1]!, hour: admitted.hour, ...(r.reason ? { reason: r.reason } : {}) });
    const gone = android ? fcmGone(r.status, r.reason) : r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered';
    return json({ ok, status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...(gone ? { gone: true } : {}) });
  }),
});

http.route({ path: '/health', method: 'GET', handler: httpAction(async () => json({ ok: true })) });

export default http;
