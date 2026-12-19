const ENCODER = new TextEncoder();
const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_LENGTH = 8;
const ADMIN_COOKIE_NAME = "ely_hub";
const ADMIN_COOKIE_TTL_MS = 24 * 60 * 60 * 1000;
const MACHINE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Bytes(text: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", ENCODER.encode(text));
  return new Uint8Array(digest);
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(await sha256Bytes(text));
}

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    ENCODER.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, ENCODER.encode(message));
  return toHex(new Uint8Array(sig));
}

/** Constant-time string comparison via fixed-length SHA-256 digests so neither length nor prefix leaks timing. */
export async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) {
    diff |= ha[i] ^ hb[i];
  }
  return diff === 0;
}

export function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return toBase64Url(bytes);
}

export function randomId(prefix: "m" | "d" | "c"): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}_${toHex(bytes)}`;
}

/** Unbiased 8-character pairing code from a 32-character unambiguous alphabet (40 bits of entropy). */
export function randomCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] & 31];
  }
  return out;
}

/** Matches core/src/link/cloudflare.rs `normalize_code`: drops Unicode White_Space and dashes, uppercases ASCII only. */
export function normalizeCode(raw: string): string | null {
  const clean = raw.replace(/[\p{White_Space}-]+/gu, "").replace(/[a-z]/g, (c) => c.toUpperCase());
  if (clean.length !== CODE_LENGTH) return null;
  for (let i = 0; i < clean.length; i++) {
    if (!CODE_ALPHABET.includes(clean[i])) return null;
  }
  return clean;
}

export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** Matches core/src/remote.rs `valid_machine_id`: ASCII `[A-Za-z0-9._-]`, 1..128 bytes, never `.` or `..`. */
export function validMachineId(id: string): boolean {
  return id !== "." && id !== ".." && MACHINE_ID_RE.test(id);
}

export function extractBearer(authHeader: string | null): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match ? match[1] : null;
}

export async function isBearerSecret(authHeader: string | null, secret: string): Promise<boolean> {
  const token = extractBearer(authHeader);
  if (!token) return false;
  return timingSafeEqual(token, secret);
}

export async function signAdminCookie(secret: string, now = Date.now()): Promise<string> {
  const exp = now + ADMIN_COOKIE_TTL_MS;
  const sig = await hmacHex(secret, `ely-hub-admin:${exp}`);
  return `${exp}.${sig}`;
}

export function adminCookieHeader(value: string, secure: boolean, maxAge = ADMIN_COOKIE_TTL_MS / 1000): string {
  const parts = [`${ADMIN_COOKIE_NAME}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${Math.floor(maxAge)}`];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearAdminCookieHeader(secure: boolean): string {
  return adminCookieHeader("", secure, 0);
}

export async function verifyAdminCookie(secret: string, cookieHeader: string | null, now = Date.now()): Promise<boolean> {
  if (!cookieHeader) return false;
  const pairs = cookieHeader.split(";");
  let value: string | null = null;
  for (const part of pairs) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() === ADMIN_COOKIE_NAME) {
      value = part.slice(idx + 1).trim();
      break;
    }
  }
  if (!value) return false;
  const dot = value.indexOf(".");
  if (dot <= 0) return false;
  const expStr = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  if (!/^\d+$/.test(expStr) || sig.length !== 64) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= now) return false;
  const expected = await hmacHex(secret, `ely-hub-admin:${expStr}`);
  return timingSafeEqual(sig, expected);
}
