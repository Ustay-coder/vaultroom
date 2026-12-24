import { isDocPath, isFilePath } from '../shared/path.ts';
import { configOf, githubRequest } from './github.ts';
import { createSession, keyMatches, readSession } from './session.ts';
import type { DocRoom } from './room.ts';
import { roomName, vaultName, type Vault } from './vault.ts';

export { DocRoom } from './room.ts';
export { Vault } from './vault.ts';

export interface Env {
  ASSETS: Fetcher;
  DOC_ROOM: DurableObjectNamespace<DocRoom>;
  VAULT: DurableObjectNamespace<Vault>;
  GITHUB_API_URL: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  GITHUB_TOKEN: string;
  ACCESS_KEY: string;
  DEFAULT_DOC: string;
  SAVE_IDLE_MS: string;
  SAVE_MAX_WAIT_MS: string;
  POLL_MS: string;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.GITHUB_TOKEN || !env.GITHUB_REPO || !env.ACCESS_KEY || env.ACCESS_KEY.length < 16) {
      return new Response('GITHUB_TOKEN, GITHUB_REPO, 16자 이상의 ACCESS_KEY를 설정하세요', { status: 503 });
    }
    // 다른 사이트가 로그인된 브라우저를 빌려 편집하지 못하게 한다.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return new Response('forbidden', { status: 403 });

    if (url.pathname === '/api/login' && request.method === 'POST') return login(request, env, url);

    const name = await readSession(request, env.ACCESS_KEY);
    if (!name) return new Response('unauthorized', { status: 401 });
    if (url.pathname === '/api/session') return Response.json({ name, defaultDoc: env.DEFAULT_DOC });
    if (url.pathname === '/api/docs') return docs(request, env, name);
    if (url.pathname.startsWith('/api/files/') && request.method === 'GET') return file(env, url);
    if (url.pathname.startsWith('/ws/')) return connect(request, env, url, name);
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

async function login(request: Request, env: Env, url: URL) {
  const body = await request.json<{ key?: unknown; name?: unknown }>().catch(() => null);
  const name = typeof body?.name === 'string' ? body.name.replace(/[\p{Cc}]/gu, ' ').trim().slice(0, 40) : '';
  if (!name) return new Response('이름을 입력하세요', { status: 400 });
  if (typeof body?.key !== 'string' || !(await keyMatches(body.key, env.ACCESS_KEY))) {
    return new Response('접속 키가 맞지 않습니다', { status: 401 });
  }
  return new Response(null, {
    status: 204,
    headers: { 'Set-Cookie': await createSession(name, env.ACCESS_KEY, url.protocol === 'https:') },
  });
}

/** 목록 보기(GET), 새 문서(POST), 이름 바꾸기(PATCH). */
async function docs(request: Request, env: Env, name: string) {
  const vault = env.VAULT.getByName(vaultName(env));
  const body = request.method === 'GET' ? null : await request.json<{ path?: unknown; to?: unknown }>().catch(() => null);
  let result;
  if (request.method === 'GET') result = await vault.list();
  else if (request.method === 'POST' && typeof body?.path === 'string') result = await vault.create(body.path, name);
  else if (request.method === 'PATCH' && typeof body?.path === 'string' && typeof body.to === 'string') result = await vault.rename(body.path, body.to, name);
  else return new Response('bad request', { status: 400 });
  return result.ok ? Response.json(result) : new Response(result.message, { status: result.status });
}

const TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
};

/** 첨부 파일. 저장소의 파일이 이 사이트의 권한으로 스크립트를 실행하지 못하게, 아는 형식만 화면에 보여 준다. */
async function file(env: Env, url: URL) {
  const path = decodePath(url.pathname.slice('/api/files/'.length));
  if (path === null || !isFilePath(path)) return new Response('bad path', { status: 400 });
  const encoded = path.split('/').map(encodeURIComponent).join('/');
  let res: Response;
  try {
    res = await githubRequest(configOf(env), `/repos/${env.GITHUB_REPO}/contents/${encoded}?ref=${encodeURIComponent(env.GITHUB_BRANCH)}`, {
      headers: { Accept: 'application/vnd.github.raw+json' },
    });
  } catch {
    return new Response('GitHub에 연결하지 못했습니다', { status: 502 });
  }
  if (!res.ok) return new Response('파일을 읽지 못했습니다', { status: res.status === 404 ? 404 : 502 });
  const type = TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()];
  const headers = new Headers({
    'Content-Type': type ?? 'application/octet-stream',
    'Content-Disposition': type ? 'inline' : 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
  });
  if (type === 'image/svg+xml') headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  return new Response(res.body, { headers });
}

function decodePath(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

async function connect(request: Request, env: Env, url: URL, name: string) {
  if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
  const path = decodePath(url.pathname.slice('/ws/'.length));
  if (path === null || !isDocPath(path)) return new Response('bad path', { status: 400 });
  const headers = new Headers(request.headers);
  const target = await env.VAULT.getByName(vaultName(env)).resolve(path, url.searchParams.get('room'));
  headers.set('x-vaultroom-room', encodeURIComponent(target.room));
  headers.set('x-vaultroom-path', encodeURIComponent(target.path));
  headers.set('x-vaultroom-user', encodeURIComponent(name));
  return env.DOC_ROOM.getByName(roomName(env, target.room)).fetch(new Request(request, { headers }));
}
