// Narrowing a Fly app key to its app before it leaves this machine
// (docs/cloud-runner.md, "Who holds what"). Fly's "deploy" key also reaches
// a little of the organization: it can add WireGuard tunnels into its
// private networks. Fly's keys are macaroons, so whoever holds one can add
// a limit that nobody can take off again. The one added here is "only this
// app", which also refuses anything that isn't about an app.
//
// The format is github.com/superfly/macaroon's: MessagePack
// [nonce, location, [type, body, …], tail], where each limit added makes
// the next tail an HMAC of it, keyed by the last. fly-key.test.ts checks
// this against keys that library made.
import crypto from 'node:crypto';

const PERMISSION = 'https://api.fly.io/v1';
const TAIL = 32;
const APPS = 3;
// Read, write, create, delete and control.
const ALL = 0x1f;

const odd = () => new Error("Fly gave a key Threadbear can't limit to the app, so it wasn't used.");

// The offset just after the MessagePack value at `at`.
function after(b: Buffer, at: number): number {
  const c = b[at];
  if (c === undefined) throw odd();
  const items = (start: number, n: number): number => {
    let p = start;
    for (let i = 0; i < n; i++) p = after(b, p);
    return p;
  };
  if (c <= 0x7f || c >= 0xe0 || c === 0xc0 || c === 0xc2 || c === 0xc3) return at + 1;
  if (c <= 0x8f) return items(at + 1, (c & 0x0f) * 2);
  if (c <= 0x9f) return items(at + 1, c & 0x0f);
  if (c <= 0xbf) return at + 1 + (c & 0x1f);
  if (c === 0xc4 || c === 0xd9) return at + 2 + b.readUInt8(at + 1);
  if (c === 0xc5 || c === 0xda) return at + 3 + b.readUInt16BE(at + 1);
  if (c === 0xdc) return items(at + 3, b.readUInt16BE(at + 1));
  if (c === 0xde) return items(at + 3, b.readUInt16BE(at + 1) * 2);
  const wide: Record<number, number> = { 0xca: 5, 0xcb: 9, 0xcc: 2, 0xcd: 3, 0xce: 5, 0xcf: 9, 0xd0: 2, 0xd1: 3, 0xd2: 5, 0xd3: 9 };
  if (wide[c]) return at + wide[c];
  throw odd();
}

function uint(n: number): Buffer {
  if (n <= 0x7f) return Buffer.from([n]);
  if (n <= 0xff) return Buffer.from([0xcc, n]);
  const b = Buffer.alloc(n <= 0xffff ? 3 : 5);
  if (n <= 0xffff) b.writeUInt16BE(n, b.writeUInt8(0xcd));
  else b.writeUInt32BE(n, b.writeUInt8(0xce));
  return b;
}

function limit(token: Buffer, appId: number): Buffer | undefined {
  if (token[0] !== 0x94) throw odd();
  const location = after(token, 1);
  const caveats = after(token, location);
  // Read as text only in the two ways Fly's library writes a short one, so
  // none is passed over because it's written another way.
  const kind = token[location]!;
  if (!(kind >= 0xa0 && kind <= 0xbf) && kind !== 0xd9) throw odd();
  const from = kind === 0xd9 ? 2 : 1;
  if (token.subarray(location + from, caveats).toString() !== PERMISSION) return undefined;
  const end = after(token, caveats);
  const wide = token[caveats] === 0xdc;
  if (!wide && (token[caveats]! & 0xf0) !== 0x90) throw odd();
  const count = wide ? token.readUInt16BE(caveats + 1) : token[caveats]! & 0x0f;
  if (token[end] !== 0xc4 || token[end + 1] !== TAIL || token.length !== end + 2 + TAIL) throw odd();
  const added = Buffer.concat([Buffer.from([APPS, 0x91, 0x81]), uint(appId), Buffer.from([ALL])]);
  const tail = crypto.createHmac('sha256', token.subarray(end + 2)).update(Buffer.from([0x92])).update(added).digest();
  const n = count + 2;
  const header = n <= 15 ? Buffer.from([0x90 | n]) : Buffer.from([0xdc, n >> 8, n & 0xff]);
  return Buffer.concat([token.subarray(0, caveats), header, token.subarray(caveats + (wide ? 3 : 1), end), added, Buffer.from([0xc4, TAIL]), tail]);
}

/** The same key, good for that app and nothing else. `appId` is Fly's own number for it. */
export function onlyForApp(key: string, appId: number): string {
  if (!Number.isSafeInteger(appId) || appId <= 0 || appId > 0xffffffff) throw odd();
  let limited = 0;
  const parts = key.replace(/^FlyV1 /, '').split(',').map((part) => {
    const token = Buffer.from(part.slice(4), 'base64');
    // Node skips what isn't base64, and Fly wouldn't.
    if (part !== 'fm2_' + token.toString('base64')) throw odd();
    let out: Buffer | undefined;
    try {
      out = limit(token, appId);
    } catch {
      throw odd();
    }
    if (!out) return part;
    limited++;
    return 'fm2_' + out.toString('base64');
  });
  if (limited !== 1) throw odd();
  return 'FlyV1 ' + parts.join(',');
}
