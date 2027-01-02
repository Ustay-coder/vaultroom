import { folderPrefix, isDocPath, isFilePath, isInside, MAX_IMAGE_BYTES } from '../shared/path.ts';
import { cleanName, finishLogin, startLogin } from './google.ts';
import { admins, companyDomain, roleOf, type Role } from './members.ts';
import { keyMatches, readSession, SESSION_COOKIE, sessionCookie, type Session } from './session.ts';
import type { MemberList } from '../shared/protocol.ts';
import { CAN_PUSH, type GitStore } from './gitstore.ts';
import { serveImport } from './import.ts';
import { serveMcp } from './mcp.ts';
import type { DocRoom } from './room.ts';
import { isOwn, openStore, ownStore, roomName, storeLabel, storeProblem, vaultName } from './site.ts';
import { RemoteError } from './store.ts';
import type { Vault } from './vault.ts';

export { DocRoom } from './room.ts';
export { GitStore } from './gitstore.ts';
export { Vault } from './vault.ts';

export interface Env {
  ASSETS: Fetcher;
  DOC_ROOM: DurableObjectNamespace<DocRoom>;
  VAULT: DurableObjectNamespace<Vault>;
  GIT_STORE: DurableObjectNamespace<GitStore>;
  GITHUB_API_URL: string;
  /** 이전할 때 묶음을 올리는 Git 주소. */
  GITHUB_GIT_URL: string;
  GITHUB_REPO: string;
  GITHUB_BRANCH: string;
  /** GITHUB_REPO와 함께 비우면 문서를 Vaultroom에 직접 둔다. */
  GITHUB_TOKEN?: string;
  /** 웹에 보여 줄 폴더. 비워 두면 저장소 전체. */
  /** vaultroom이면 GITHUB_REPO에서 옮겨 온 문서를 직접 둔다. */
  STORE: string;
  VAULT_FOLDER: string;
  /** 웹에서 올린 그림을 둘 폴더. './'로 시작하면 문서가 있는 폴더부터 센다. */
  ATTACHMENT_FOLDER: string;
  /** 구글 로그인을 설정하면 쓰지 않는다. */
  ACCESS_KEY?: string;
  GOOGLE_AUTH_URL: string;
  GOOGLE_TOKEN_URL: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** 들어올 수 있는 회사 도메인. */
  GOOGLE_DOMAIN?: string;
  /** 사이트에서 구성원을 추가하고 뺄 관리자. 쉼표로 나눈다. */
  GOOGLE_EMAILS?: string;
  SESSION_SECRET?: string;
  DEFAULT_DOC: string;
  SAVE_IDLE_MS: string;
  SAVE_MAX_WAIT_MS: string;
  POLL_MS: string;
  /** 글이 바뀌고 자동 백업을 보낼 때까지. */
  BACKUP_IDLE_MS: string;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const setup = readSetup(env);
    if ('problem' in setup) return new Response(setup.problem, { status: 503 });
    // 옵시디언의 요청은 출처가 이 사이트가 아니다. 쿠키를 보지 않으므로 다른 사이트가 불러도 얻는 것이 없다.
    if (url.pathname.startsWith('/api/import/')) return serveImport(request, env, url);
    if (url.pathname.startsWith('/vault.git/')) return serveGit(request, env);
    // 다른 사이트가 로그인된 브라우저를 빌려 편집하지 못하게 한다.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return new Response('forbidden', { status: 403 });

    if (url.pathname === '/mcp') return serveMcp(request, env);

    if (setup.login === 'google') {
      if (url.pathname === '/api/auth/google') return startLogin(env, url);
      if (url.pathname === '/api/auth/callback') return finishLogin(request, env, url);
    } else if (url.pathname === '/api/login' && request.method === 'POST') return login(request, setup.secret, url);
    if (url.pathname === '/api/logout' && request.method === 'POST') {
      return new Response(null, { status: 204, headers: { 'Set-Cookie': `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict` } });
    }

    const session = await readSession(request, setup.secret);
    // 뺀 사람이 바로 막히도록 요청마다 확인한다.
    const role = setup.login === 'google' && session?.email ? await roleOf(env, { ...session, email: session.email }) : null;
    if (!session || (setup.login === 'google' && !role)) return Response.json({ login: setup.login }, { status: 401 });
    const { name } = session;
    const canImport = setup.login === 'key' || role === 'admin';
    if (url.pathname === '/api/session') {
      // 기본 문서를 옮겼어도 첫 화면에서 열리게 지금 경로로 알려 준다.
      const defaultDoc = await env.VAULT.getByName(vaultName(env)).currentPath(env.DEFAULT_DOC);
      return Response.json({ name, admin: role === 'admin', defaultDoc, folder: folderPrefix(env.VAULT_FOLDER), importRepo: canImport ? storeLabel(env) : null, canExport: canImport && isOwn(env), canMove: canImport && !isOwn(env), mac: /Mac|iPhone|iPad/.test(request.headers.get('user-agent') ?? '') });
    }
    if (url.pathname === '/api/members') return role === 'admin' ? members(request, env, name) : new Response('관리자만 볼 수 있습니다', { status: 403 });
    if (url.pathname === '/api/import-code' && request.method === 'POST') {
      if (!canImport) return new Response('관리자만 볼트를 옮길 수 있습니다', { status: 403 });
      return Response.json({ code: await env.VAULT.getByName(vaultName(env)).addImportCode({ name, email: session.email ?? null }) }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/api/move') {
      if (isOwn(env)) return new Response('not found', { status: 404 });
      if (!canImport) return new Response('관리자만 문서를 옮길 수 있습니다', { status: 403 });
      const store = ownStore(env);
      if (request.method === 'POST') await store.startMove();
      else if (request.method !== 'GET') return new Response('bad request', { status: 400 });
      return Response.json(await store.moveStatus());
    }
    if (['/api/export-key', '/api/export.zip', '/api/backup', '/api/devices'].includes(url.pathname)) {
      if (!isOwn(env)) return new Response('not found', { status: 404 });
      // 웹에 보여 주지 않는 폴더와 지운 글까지 들어 있다.
      if (!canImport) return new Response('관리자만 문서를 꺼낼 수 있습니다', { status: 403 });
      if (url.pathname === '/api/backup') return backup(request, env);
      if (url.pathname === '/api/devices') return devices(request, env, session);
      if (url.pathname === '/api/export.zip' && request.method === 'GET') return ownStore(env).fetch(new Request(url));
      if (url.pathname === '/api/export-key' && request.method === 'POST') {
        return Response.json({ key: await env.VAULT.getByName(vaultName(env)).addExportKey({ name, email: session.email ?? null }) }, { headers: { 'Cache-Control': 'no-store' } });
      }
      return new Response('bad request', { status: 400 });
    }
    if (url.pathname === '/api/docs') return docs(request, env, name);
    if (url.pathname === '/api/deleted') return deleted(request, env, name);
    if (url.pathname === '/api/folders' && request.method === 'PATCH') return renameFolder(request, env, name);
    if (url.pathname === '/api/search' && request.method === 'GET') {
      return Response.json(await env.VAULT.getByName(vaultName(env)).search(url.searchParams.get('q') ?? ''));
    }
    if (url.pathname === '/api/tokens') return tokens(request, env, session);
    if (url.pathname === '/api/images' && request.method === 'POST') return addImage(request, env, url, name);
    if (url.pathname.startsWith('/api/files/') && request.method === 'GET') return file(env, url);
    if (url.pathname.startsWith('/ws/')) return connect(request, env, url, session, role);
    return new Response('not found', { status: 404 });
  },
} satisfies ExportedHandler<Env>;

/** git이 쓰는 주소. 로그인 쿠키 대신, 꺼내기용이나 기기용으로 만든 열쇠를 비밀번호로 받는다. */
async function serveGit(request: Request, env: Env): Promise<Response> {
  if (!isOwn(env)) return new Response('not found\n', { status: 404 });
  const basic = /^Basic (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const key = basic && /:(.+)$/.exec(Buffer.from(basic, 'base64').toString())?.[1];
  const by = key ? await env.VAULT.getByName(vaultName(env)).findGitUser(key) : null;
  // 관리자에서 뺀 사람은 남은 열쇠로도 꺼내지 못한다.
  if (!by || (by.email !== null && !admins(env).includes(by.email))) {
    return new Response('주소가 만료됐거나 연결이 끊겼습니다. Vaultroom의 설정에서 새로 만들어 주세요\n', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="Vaultroom"' } });
  }
  const headers = new Headers(request.headers);
  headers.delete('authorization');
  headers.set(CAN_PUSH, by.canPush ? '1' : '0');
  return ownStore(env).fetch(new Request(request, { headers }));
}

type Setup = { login: 'google' | 'key'; secret: string } | { problem: string };

/** 설정이 하나라도 빠지면 느슨하게 여는 대신 아무도 들어오지 못하게 한다. */
function readSetup(env: Env): Setup {
  const problem = storeProblem(env);
  if (problem) return { problem };
  if (env.GOOGLE_CLIENT_ID || env.GOOGLE_CLIENT_SECRET || env.GOOGLE_DOMAIN || env.GOOGLE_EMAILS) {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !(env.GOOGLE_DOMAIN || env.GOOGLE_EMAILS) || (env.SESSION_SECRET?.length ?? 0) < 32) {
      return { problem: 'GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_DOMAIN(또는 GOOGLE_EMAILS), 32자 이상의 SESSION_SECRET을 모두 설정하세요' };
    }
    return { login: 'google', secret: env.SESSION_SECRET! };
  }
  if ((env.ACCESS_KEY?.length ?? 0) < 16) return { problem: '구글 로그인이나 16자 이상의 ACCESS_KEY를 설정하세요' };
  return { login: 'key', secret: env.ACCESS_KEY! };
}

async function login(request: Request, key: string, url: URL) {
  const body = await request.json<{ key?: unknown; name?: unknown }>().catch(() => null);
  const name = typeof body?.name === 'string' ? cleanName(body.name) : '';
  if (!name) return new Response('이름을 입력하세요', { status: 400 });
  if (typeof body?.key !== 'string' || !(await keyMatches(body.key, key))) {
    return new Response('접속 키가 맞지 않습니다', { status: 401 });
  }
  return new Response(null, {
    status: 204,
    headers: { 'Set-Cookie': await sessionCookie({ name }, { secret: key, secure: url.protocol === 'https:' }) },
  });
}

/** 목록 보기(GET), 새 문서(POST), 이름 바꾸기(PATCH), 삭제(DELETE). */
async function docs(request: Request, env: Env, name: string) {
  const vault = env.VAULT.getByName(vaultName(env));
  const body = request.method === 'GET' ? null : await request.json<{ path?: unknown; to?: unknown }>().catch(() => null);
  let result;
  if (request.method === 'GET') result = await vault.list();
  else if (request.method === 'POST' && typeof body?.path === 'string') result = await vault.create(body.path, name);
  else if (request.method === 'PATCH' && typeof body?.path === 'string' && typeof body.to === 'string') result = await vault.rename(body.path, body.to, name);
  else if (request.method === 'DELETE' && typeof body?.path === 'string') result = await vault.remove(body.path, name);
  else return new Response('bad request', { status: 400 });
  return result.ok ? Response.json(result) : new Response(result.message, { status: result.status });
}

/** 지운 문서 목록(GET), 되살리기(POST). */
async function deleted(request: Request, env: Env, name: string) {
  const vault = env.VAULT.getByName(vaultName(env));
  const body = request.method === 'POST' ? await request.json<{ path?: unknown }>().catch(() => null) : null;
  let result;
  if (request.method === 'GET') result = await vault.deleted();
  else if (typeof body?.path === 'string') result = await vault.restore(body.path, name);
  else return new Response('bad request', { status: 400 });
  return result.ok ? Response.json(result) : new Response(result.message, { status: result.status });
}

async function renameFolder(request: Request, env: Env, name: string) {
  const body = await request.json<{ path?: unknown; to?: unknown }>().catch(() => null);
  if (typeof body?.path !== 'string' || typeof body.to !== 'string') return new Response('bad request', { status: 400 });
  const result = await env.VAULT.getByName(vaultName(env)).renameFolder(body.path, body.to, name);
  return result.ok ? Response.json(result) : new Response(result.message, { status: result.status });
}

/** 에이전트 토큰 목록(GET), 만들기(POST), 없애기(DELETE). 떠난 사람의 토큰도 없앨 수 있게 모두에게 전부 보여 준다. */
async function tokens(request: Request, env: Env, owner: Session) {
  const vault = env.VAULT.getByName(vaultName(env));
  if (request.method === 'GET') return Response.json(await vault.tokens());
  const body = await request.json<{ name?: unknown; id?: unknown }>().catch(() => null);
  if (request.method === 'POST' && typeof body?.name === 'string') {
    const name = cleanName(body.name);
    return name ? Response.json({ token: await vault.addToken(name, owner.name, owner.email ?? null) }, { headers: { 'Cache-Control': 'no-store' } }) : new Response('이름을 입력하세요', { status: 400 });
  }
  if (request.method === 'DELETE' && typeof body?.id === 'string') {
    await vault.removeToken(body.id);
    return new Response(null, { status: 204 });
  }
  return new Response('bad request', { status: 400 });
}

/** git으로 잇는 기기 목록(GET), 만들기(POST), 끊기(DELETE). */
async function devices(request: Request, env: Env, owner: Session) {
  const vault = env.VAULT.getByName(vaultName(env));
  if (request.method === 'GET') return Response.json(await vault.devices());
  const body = await request.json<{ name?: unknown; id?: unknown }>().catch(() => null);
  if (request.method === 'POST' && typeof body?.name === 'string') {
    const name = cleanName(body.name);
    return name ? Response.json({ key: await vault.addDevice(name, owner.name, owner.email ?? null) }, { headers: { 'Cache-Control': 'no-store' } }) : new Response('이름을 입력하세요', { status: 400 });
  }
  if (request.method === 'DELETE' && typeof body?.id === 'string') {
    await vault.removeDevice(body.id);
    return new Response(null, { status: 204 });
  }
  return new Response('bad request', { status: 400 });
}

/** 구성원 목록(GET), 추가(POST), 빼기(DELETE). */
async function members(request: Request, env: Env, name: string) {
  const vault = env.VAULT.getByName(vaultName(env));
  if (request.method === 'GET') return Response.json({ admins: admins(env), domain: companyDomain(env), members: await vault.members() } satisfies MemberList);
  const body = await request.json<{ email?: unknown }>().catch(() => null);
  if (request.method === 'POST' && typeof body?.email === 'string') {
    const result = await vault.addMember(body.email, name);
    return result.ok ? Response.json(result) : new Response(result.message, { status: result.status });
  }
  if (request.method === 'DELETE' && typeof body?.email === 'string') {
    await vault.removeMember(body.email);
    return new Response(null, { status: 204 });
  }
  return new Response('bad request', { status: 400 });
}

/** 자동 백업의 상태(GET), 켜기(PUT), 지금 보내기(POST), 끄기(DELETE). 늘 바뀐 뒤의 상태를 돌려준다. */
async function backup(request: Request, env: Env) {
  const store = ownStore(env);
  if (request.method === 'PUT') {
    const body = await request.json<{ url?: unknown; token?: unknown }>().catch(() => null);
    if (typeof body?.url !== 'string' || typeof body.token !== 'string' || body.url.length + body.token.length > 5000) return new Response('bad request', { status: 400 });
    const problem = await store.setBackup(body.url, body.token);
    if (problem) return new Response(problem, { status: 400 });
  } else if (request.method === 'POST') await store.backupNow();
  else if (request.method === 'DELETE') await store.stopBackup();
  else if (request.method !== 'GET') return new Response('bad request', { status: 400 });
  return Response.json(await store.backupStatus());
}

async function addImage(request: Request, env: Env, url: URL, name: string) {
  const tooBig = () => new Response('10MB까지 올릴 수 있습니다', { status: 413 });
  if (Number(request.headers.get('content-length')) > MAX_IMAGE_BYTES) return tooBig();
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) return tooBig();
  if (!bytes.length) return new Response('빈 파일입니다', { status: 400 });
  const result = await env.VAULT.getByName(vaultName(env)).addImage(url.searchParams.get('doc') ?? '', url.searchParams.get('name') ?? '', bytes, name);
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
  if (path === null || !isFilePath(path) || !isInside(path, env.VAULT_FOLDER)) return new Response('bad path', { status: 400 });
  let body: ReadableStream | null;
  try {
    body = await openStore(env).open(path);
  } catch (error) {
    if (!(error instanceof RemoteError)) throw error;
    return new Response(error.message, { status: 502 });
  }
  if (!body) return new Response('파일을 읽지 못했습니다', { status: 404 });
  const type = TYPES[path.slice(path.lastIndexOf('.') + 1).toLowerCase()];
  const headers = new Headers({
    'Content-Type': type ?? 'application/octet-stream',
    'Content-Disposition': type ? 'inline' : 'attachment',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=300',
  });
  if (type === 'image/svg+xml') headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  return new Response(body, { headers });
}

function decodePath(encoded: string): string | null {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

async function connect(request: Request, env: Env, url: URL, { name, email = '' }: Session, role: Role | null) {
  if (request.headers.get('upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
  const path = decodePath(url.pathname.slice('/ws/'.length));
  if (path === null || !isDocPath(path) || !isInside(path, env.VAULT_FOLDER)) return new Response('bad path', { status: 400 });
  const headers = new Headers(request.headers);
  const target = await env.VAULT.getByName(vaultName(env)).resolve(path, url.searchParams.get('room'), role === 'added' ? email : undefined);
  if (!isInside(target.path, env.VAULT_FOLDER)) return new Response('bad path', { status: 400 });
  headers.set('x-vaultroom-room', encodeURIComponent(target.room));
  headers.set('x-vaultroom-path', encodeURIComponent(target.path));
  headers.set('x-vaultroom-user', encodeURIComponent(name));
  headers.set('x-vaultroom-email', encodeURIComponent(email));
  return env.DOC_ROOM.getByName(roomName(env, target.room)).fetch(new Request(request, { headers }));
}
