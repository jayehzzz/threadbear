// What this deployment keeps sealed (cloud tokens and thread keys in
// boxes.ts, a cloud runner's Fly key in cloudHost.ts): AES-GCM under
// BOX_SEAL_KEY. Actions only, where the Web Crypto operations are.
import { ConvexError } from 'convex/values';

export const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// BOX_SEAL_KEY: 32 random bytes in base64, set once per deployment
// (`npx convex env set BOX_SEAL_KEY "$(openssl rand -base64 32)"`).
// Changing it makes every sealed token and thread key unreadable.
export async function sealKey(): Promise<CryptoKey> {
  const raw = process.env.BOX_SEAL_KEY;
  let bytes: Uint8Array | undefined;
  try {
    bytes = raw ? unb64(raw.trim()) : undefined;
  } catch {
    bytes = undefined;
  }
  if (!bytes || bytes.length !== 32) throw new ConvexError({ kind: 'config', message: 'BOX_SEAL_KEY must be set on this deployment to 32 random bytes in base64' });
  return crypto.subtle.importKey('raw', bytes as Uint8Array<ArrayBuffer>, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

// AES-GCM with a fresh 12-byte IV, as base64(iv || ciphertext). `purpose`
// is bound in as associated data, so one sealed value can't be passed off
// as another (a thread key handed back as a login's token, or one login's
// token as another's).
export async function seal(key: CryptoKey, plain: Uint8Array, purpose: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(purpose) }, key, plain as Uint8Array<ArrayBuffer>));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return b64(out);
}

export async function unseal(key: CryptoKey, sealed: string, purpose: string): Promise<Uint8Array> {
  const b = unb64(sealed);
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: new TextEncoder().encode(purpose) }, key, b.slice(12)));
}
