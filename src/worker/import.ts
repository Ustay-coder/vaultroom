import { z } from 'zod';
import { NO_COMMIT } from '../shared/pack.ts';
import type { Manifest } from '../shared/importing.ts';
import type { Env } from './index.ts';
import { admins } from './members.ts';
import { randomToken, tokenHash } from './tokens.ts';
import { vaultName } from './vault.ts';

const CODE_MS = 10 * 60_000;
const TOKEN_MS = 24 * 60 * 60_000;
/** Cloudflare가 요청 하나에 받는 크기. */
const MAX_PACK_BYTES = 100_000_000;

/** 옮기는 사람. */
export interface Importer {
  name: string;
  email: string | null;
}

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const vaultId = z.uuid();
const manifest = z.object({ vault: vaultId, files: z.array(z.tuple([z.string().max(1000).transform((path) => path.normalize('NFC')), sha])).max(100_000) });

/** 옵시디언 플러그인이 보낸 파일 목록. 틀리면 null. */
export function readManifest(text: string): { vault: string; files: Manifest } | null {
  try {
    return manifest.parse(JSON.parse(text));
  } catch {
    return null;
  }
}

/** 볼트마다 따로 맡겨, 두 볼트를 함께 옮겨도 섞이지 않게 한다. */
export const stagingBranch = (vault: string) => `vaultroom-import-${vault}`;

/** 연결 코드와 이전 전용 토큰, 지난번에 옮긴 내용. */
export class ImportStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS import_keys (hash TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, email TEXT, expires INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS imported (vault TEXT NOT NULL, path TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY (vault, path)) WITHOUT ROWID');
  }

  addCode(by: Importer): Promise<string> {
    return this.#add('code', by, CODE_MS);
  }

  /** 코드는 한 번만 쓸 수 있다. */
  async exchange(code: string): Promise<string | null> {
    const hash = await tokenHash(code);
    const by = this.#find('code', hash);
    this.sql.exec('DELETE FROM import_keys WHERE hash = ?', hash);
    return by && this.#add('token', by, TOKEN_MS);
  }

  async find(token: string): Promise<Importer | null> {
    return this.#find('token', await tokenHash(token));
  }

  before(vault: string): Map<string, string> {
    return new Map(this.sql.exec<{ path: string; sha: string }>('SELECT path, sha FROM imported WHERE vault = ?', vault).toArray().map(({ path, sha }) => [path, sha]));
  }

  remember(vault: string, files: Manifest) {
    const before = this.before(vault);
    for (const [path, sha] of files) if (before.get(path) !== sha) this.sql.exec('INSERT OR REPLACE INTO imported (vault, path, sha) VALUES (?, ?, ?)', vault, path, sha);
  }

  #find(kind: 'code' | 'token', hash: string): Importer | null {
    return this.sql.exec<{ name: string; email: string | null }>('SELECT name, email FROM import_keys WHERE hash = ? AND kind = ? AND expires > ?', hash, kind, Date.now()).toArray()[0] ?? null;
  }

  async #add(kind: 'code' | 'token', { name, email }: Importer, lifetime: number): Promise<string> {
    const key = randomToken();
    this.sql.exec('DELETE FROM import_keys WHERE expires <= ?', Date.now());
    this.sql.exec('INSERT INTO import_keys (hash, kind, name, email, expires) VALUES (?, ?, ?, ?, ?)', await tokenHash(key), kind, name, email, Date.now() + lifetime);
    return key;
  }
}

/** 옵시디언 플러그인이 쓰는 주소. 로그인 쿠키 대신 이전 전용 토큰을 받는다. */
export async function serveImport(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  const vault = env.VAULT.getByName(vaultName(env));
  if (url.pathname === '/api/import/connect') {
    const token = await vault.exchangeImportCode((await request.text()).slice(0, 200));
    return token ? Response.json({ token }, { headers: { 'Cache-Control': 'no-store' } }) : new Response('연결 시간이 지났습니다. Vaultroom에서 가져오기를 다시 눌러 주세요', { status: 401 });
  }

  const token = /^Bearer (\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  const by = token ? await vault.findImporter(token) : null;
  // 관리자에서 뺀 사람은 남은 토큰으로도 옮기지 못한다.
  if (!by || (by.email !== null && !admins(env).includes(by.email))) return new Response('Vaultroom에서 가져오기를 다시 눌러 연결해 주세요', { status: 401 });

  if (url.pathname === '/api/import/pack') return receivePack(request, env, url);
  if (url.pathname === '/api/import/plan') return answer(await vault.planImport(await request.text()));
  if (url.pathname === '/api/import/finish') return answer(await vault.finishImport(await request.text(), by.name));
  return new Response('not found', { status: 404 });
}

const answer = (result: { ok: true } | { ok: false; status: number; message: string }) =>
  result.ok ? Response.json(result) : new Response(result.message, { status: result.status });

/**
 * 플러그인이 만든 묶음을 GitHub에 넘긴다. 내용은 메모리에 모으지 않고 흘려보낸다.
 * 어느 브랜치를 바꿀지는 여기서 적으므로 플러그인은 임시 브랜치에만 쓸 수 있다.
 */
async function receivePack(request: Request, env: Env, url: URL): Promise<Response> {
  const query = z.object({ vault: vaultId, from: sha, to: sha }).safeParse(Object.fromEntries(url.searchParams));
  const size = Number(request.headers.get('content-length'));
  if (!query.success || query.data.to === NO_COMMIT || !request.body || !size) return new Response('bad request', { status: 400 });
  if (size > MAX_PACK_BYTES) return new Response('한 번에 보낼 수 있는 크기를 넘었습니다', { status: 413 });
  const { vault, from, to } = query.data;
  const ref = `refs/heads/${stagingBranch(vault)}`;
  const line = `${from} ${to} ${ref}\0 report-status agent=vaultroom\n`;
  const command = new TextEncoder().encode(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`);

  const { readable, writable } = new FixedLengthStream(command.length + size);
  const sending = (async () => {
    const writer = writable.getWriter();
    await writer.write(command);
    writer.releaseLock();
    await request.body!.pipeTo(writable);
  })();
  // GitHub가 다 받기 전에 거절하면 보내기도 실패한다. 까닭은 응답에 있다.
  sending.catch(() => {});
  const res = await fetch(`${env.GITHUB_GIT_URL}/${env.GITHUB_REPO}.git/git-receive-pack`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-git-receive-pack-request', Authorization: `Basic ${btoa(`x-access-token:${env.GITHUB_TOKEN}`)}`, 'User-Agent': 'git/vaultroom' },
    body: readable,
  }).catch((error: unknown) => {
    console.error('git push failed', error);
    return null;
  });
  const report = await res?.text();
  if (!res?.ok || !report?.includes('unpack ok')) {
    console.error('git push refused', res?.status, report?.slice(0, 500));
    return new Response('GitHub에 올리지 못했습니다. 잠시 뒤 다시 눌러 주세요', { status: 502 });
  }
  if (!report.includes(`ok ${ref}`)) return new Response('다른 곳에서 같은 볼트를 옮기고 있습니다', { status: 409 });
  return new Response(null, { status: 204 });
}
