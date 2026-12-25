export const SESSION_COOKIE = 'vaultroom_session';
/** 퇴사한 사람이 오래 남지 않게 일주일마다 다시 확인한다. */
export const SESSION_S = 60 * 60 * 24 * 7;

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

/** 로그인한 사람. 접속 키로 들어오면 이름만 있다. */
export interface Session {
  name: string;
  email?: string;
  hd?: string;
}

export async function readSession(request: Request, secret: string): Promise<Session | null> {
  const saved = await readCookie(request, SESSION_COOKIE, secret);
  try {
    const session = JSON.parse(saved ?? 'null') as Session | null;
    return typeof session?.name === 'string' ? session : null;
  } catch {
    // 이름만 담던 예전 쿠키다. 누구인지 알 수 없으므로 다시 로그인하게 한다.
    return null;
  }
}

export const sessionCookie = (session: Session, options: { secret: string; secure: boolean }) =>
  signedCookie(SESSION_COOKIE, JSON.stringify(session), { ...options, seconds: SESSION_S });

interface CookieOptions {
  secret: string;
  secure: boolean;
  seconds: number;
  path?: string;
  sameSite?: 'Strict' | 'Lax';
}

/** 서명한 쿠키. 이름도 함께 서명해서 다른 용도의 쿠키로 바꿔 쓰지 못하게 한다. */
export async function signedCookie(name: string, content: string, { secret, secure, seconds, path = '/', sameSite = 'Strict' }: CookieOptions) {
  const value = `${encodeURIComponent(content)}.${Math.floor(Date.now() / 1000) + seconds}`;
  const signature = toHex(await sign(`${name}=${value}`, secret));
  return `${name}=${value}.${signature}; Path=${path}; Max-Age=${seconds}; HttpOnly; SameSite=${sameSite}${secure ? '; Secure' : ''}`;
}

/** 서명과 만료를 확인하고 내용을 돌려준다. */
export async function readCookie(request: Request, name: string, secret: string): Promise<string | null> {
  const cookie = request.headers.get('cookie')?.match(new RegExp(`(?:^|; )${name}=([^;]+)`))?.[1];
  const split = cookie?.lastIndexOf('.') ?? -1;
  if (!cookie || split < 0) return null;
  const value = cookie.slice(0, split);
  const expected = encoder.encode(toHex(await sign(`${name}=${value}`, secret))).buffer as ArrayBuffer;
  if (!equal(encoder.encode(cookie.slice(split + 1)).buffer as ArrayBuffer, expected)) return null;
  const dot = value.lastIndexOf('.');
  if (Number(value.slice(dot + 1)) * 1000 < Date.now()) return null;
  return decodeURIComponent(value.slice(0, dot));
}
