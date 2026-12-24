const COOKIE = 'vaultroom_session';
const LIFETIME_S = 60 * 60 * 24 * 30;

const encoder = new TextEncoder();
const toHex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');

async function sign(value: string, secret: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', key, encoder.encode(value));
}

function equal(a: ArrayBuffer, b: ArrayBuffer) {
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b);
}

export async function keyMatches(given: string, expected: string) {
  return equal(await sign(given, expected), await sign(expected, expected));
}

export async function createSession(name: string, secret: string, secure: boolean) {
  const value = `${encodeURIComponent(name)}.${Math.floor(Date.now() / 1000) + LIFETIME_S}`;
  const cookie = `${value}.${toHex(await sign(value, secret))}`;
  return `${COOKIE}=${cookie}; Path=/; Max-Age=${LIFETIME_S}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`;
}

/** 서명과 만료를 확인하고 사용자 이름을 돌려준다. */
export async function readSession(request: Request, secret: string): Promise<string | null> {
  const cookie = request.headers.get('cookie')?.match(new RegExp(`(?:^|; )${COOKIE}=([^;]+)`))?.[1];
  const split = cookie?.lastIndexOf('.') ?? -1;
  if (!cookie || split < 0) return null;
  const value = cookie.slice(0, split);
  const expected = encoder.encode(toHex(await sign(value, secret))).buffer as ArrayBuffer;
  if (!equal(encoder.encode(cookie.slice(split + 1)).buffer as ArrayBuffer, expected)) return null;
  const dot = value.lastIndexOf('.');
  if (Number(value.slice(dot + 1)) * 1000 < Date.now()) return null;
  return decodeURIComponent(value.slice(0, dot));
}
