import type { Env } from './index.ts';
import { readCookie, SESSION_COOKIE, SESSION_S, signedCookie } from './session.ts';

/*
 * 구글 계정 로그인(OpenID Connect 인증 코드 방식).
 * https://developers.google.com/identity/openid-connect/openid-connect
 */

const FLOW_COOKIE = 'vaultroom_login';
const FLOW_PATH = '/api/auth/';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

/** 로그인을 시작한 브라우저만 알고 있는 값. */
interface Flow {
  state: string;
  nonce: string;
  verifier: string;
  next: string;
}

interface Claims {
  iss?: string;
  aud?: string;
  exp?: number;
  nonce?: string;
  hd?: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
}

const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const redirectUri = (url: URL) => `${url.origin}${FLOW_PATH}callback`;

export async function startLogin(env: Env, url: URL): Promise<Response> {
  const flow: Flow = { state: random(), nonce: random(), verifier: random(), next: localPath(url.searchParams.get('next'), url) };
  const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(flow.verifier));
  const target = new URL(env.GOOGLE_AUTH_URL);
  target.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID!,
    redirect_uri: redirectUri(url),
    response_type: 'code',
    scope: 'openid email profile',
    state: flow.state,
    nonce: flow.nonce,
    code_challenge: base64url(new Uint8Array(challenge)),
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  // 계정 고르는 화면을 좁힐 뿐이다. 실제 확인은 돌아온 뒤에 한다.
  if (env.GOOGLE_DOMAIN && !env.GOOGLE_EMAILS) target.searchParams.set('hd', env.GOOGLE_DOMAIN);
  // 구글에서 돌아오는 요청에도 실려야 하므로 Lax다.
  const cookie = await signedCookie(FLOW_COOKIE, JSON.stringify(flow), { ...options(env, url), seconds: 600, path: FLOW_PATH, sameSite: 'Lax' });
  return redirect(target.toString(), cookie);
}

export async function finishLogin(request: Request, env: Env, url: URL): Promise<Response> {
  const saved = await readCookie(request, FLOW_COOKIE, env.SESSION_SECRET!);
  const flow = saved === null ? null : (JSON.parse(saved) as Flow);
  const clear = `${FLOW_COOKIE}=; Path=${FLOW_PATH}; Max-Age=0; HttpOnly; SameSite=Lax`;
  const fail = (reason: 'expired' | 'canceled' | 'account' | 'google') => redirect(`/?login-error=${reason}`, clear);
  if (!flow || url.searchParams.get('state') !== flow.state) return fail('expired');
  const code = url.searchParams.get('code');
  if (!code) return fail('canceled');

  let claims: Claims;
  try {
    const res = await fetch(env.GOOGLE_TOKEN_URL, {
      method: 'POST',
      signal: AbortSignal.timeout(20_000),
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID!,
        client_secret: env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: redirectUri(url),
        grant_type: 'authorization_code',
        code_verifier: flow.verifier,
      }),
    });
    if (!res.ok) {
      console.error('Google token request failed', res.status, (await res.json<{ error?: string }>().catch(() => ({ error: '' }))).error);
      return fail('google');
    }
    claims = readClaims((await res.json<{ id_token: string }>()).id_token);
  } catch (error) {
    console.error('Google token request failed', error);
    return fail('google');
  }
  // 토큰을 구글에서 TLS로 직접 받았으므로 서명 대신 내용을 확인한다(OpenID Connect Core 3.1.3.7).
  if (!ISSUERS.includes(claims.iss ?? '') || claims.aud !== env.GOOGLE_CLIENT_ID || claims.nonce !== flow.nonce || !claims.exp || claims.exp * 1000 < Date.now()) {
    return fail('google');
  }
  if (!claims.email || !claims.email_verified || !isAllowed(env, claims.email.toLowerCase(), claims.hd?.toLowerCase())) return fail('account');

  const name = cleanName(claims.name ?? '') || claims.email.split('@')[0]!;
  const response = redirect(flow.next, clear);
  response.headers.append('Set-Cookie', await signedCookie(SESSION_COOKIE, name, { ...options(env, url), seconds: SESSION_S }));
  return response;
}

/**
 * 이메일 주소의 끝부분은 회사가 관리하는 계정이라는 증거가 아니므로 도메인은 hd로만 확인한다.
 * 이메일은 구글이 주인을 보증하는 주소(Gmail이거나 hd가 있는 계정)일 때만 믿는다.
 * https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
 */
function isAllowed(env: Env, email: string, hd: string | undefined): boolean {
  if (hd && hd === env.GOOGLE_DOMAIN?.trim().toLowerCase()) return true;
  const emails = (env.GOOGLE_EMAILS ?? '').toLowerCase().split(',').map((item) => item.trim());
  return emails.includes(email) && (email.endsWith('@gmail.com') || Boolean(hd));
}

export const cleanName = (name: string) => name.replace(/\p{Cc}/gu, ' ').trim().slice(0, 40);

const options = (env: Env, url: URL) => ({ secret: env.SESSION_SECRET!, secure: url.protocol === 'https:' });

/** 로그인한 뒤 다른 사이트로 보내지 않는다. */
function localPath(next: string | null, url: URL): string {
  const target = URL.parse(next ?? '/', url.origin);
  return target?.origin === url.origin ? target.pathname.replace(/^\/+/, '/') + target.search + target.hash : '/';
}

function redirect(location: string, cookie: string): Response {
  return new Response(null, { status: 302, headers: { Location: location, 'Set-Cookie': cookie, 'Cache-Control': 'no-store' } });
}

function readClaims(token: string): Claims {
  const part = token.split('.')[1] ?? '';
  const bytes = Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as Claims;
}
