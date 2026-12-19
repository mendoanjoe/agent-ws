// WebCrypto only, so it runs the same on Workers and Node.

// Workers caps PBKDF2 at 100k iterations.
export const PBKDF2_ITER = 100_000;

const enc = new TextEncoder();

export const b64url = (b: Uint8Array): string =>
  btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const hex = (b: ArrayBuffer): string => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

export const randomToken = (bytes = 32): string => b64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** For high-entropy tokens (session ids, device keys); passwords use pbkdf2. */
export const sha256 = async (s: string): Promise<string> => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));

export async function pbkdf2(password: string, salt: string, iterations = PBKDF2_ITER): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations }, key, 256);
  return hex(bits);
}

/** Constant-time string compare. */
export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

const unb64url = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** AES-256-GCM key from the master secret (any high-entropy string, hashed to 256 bits). */
const aesKey = async (master: string) =>
  crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", enc.encode(master)), "AES-GCM", false, ["encrypt", "decrypt"]);

/**
 * Encrypts `plain` as `v1.<iv>.<ciphertext+tag>` (base64url). `aad` binds it to one row
 * (the account id), so a ciphertext copied onto another account does not decrypt.
 */
export async function seal(master: string, plain: string, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, await aesKey(master), enc.encode(plain));
  return `v1.${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

/** Inverse of seal; throws on a wrong master key, another row's ciphertext or any tampering. */
export async function unseal(master: string, sealed: string, aad: string): Promise<string> {
  const [v, iv, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !ct) throw new Error("unknown ciphertext format");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(iv), additionalData: enc.encode(aad) }, await aesKey(master), unb64url(ct));
  return new TextDecoder().decode(pt);
}
