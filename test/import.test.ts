import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ImportPlan, Step } from '../src/shared/importing.ts';
import { blobId, buildPack, NO_COMMIT } from '../src/shared/pack.ts';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

type Files = Record<string, string | Buffer>;
let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let cookie: string;
let token: string;

beforeAll(async () => {
  github = await startFakeGitHub({ '회사/홈.md': '# 웹의 홈\n', '개인/비밀.md': '비밀\n' });
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_GIT_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token', VAULT_FOLDER: '회사' });
  const res = await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ key: ACCESS_KEY, name: '지안' }) });
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
  token = await connect(await newCode());
});
afterAll(async () => {
  await app?.stop();
  github?.close();
});

const newCode = async () => ((await (await fetch(`${app.url}/api/import-code`, { method: 'POST', headers: { cookie } })).json()) as { code: string }).code;
const connect = async (code: string) => ((await (await fetch(`${app.url}/api/import/connect`, { method: 'POST', body: code })).json()) as { token: string }).token;
const post = (path: string, body: BodyInit, key = token) =>
  fetch(`${app.url}/api/import/${path}`, { method: 'POST', body, headers: { Authorization: `Bearer ${key}`, Origin: 'app://obsidian.md' } });

const manifestOf = async (vault: string, files: Files) =>
  JSON.stringify({ vault, files: await Promise.all(Object.entries(files).map(async ([path, content]) => [path, await blobId(Buffer.from(content as string))])) });

/** 플러그인이 하는 일. crash면 첫 묶음만 보내고 멈춘다. */
async function migrate(vault: string, files: Files, { crash = false, size = 2 } = {}): Promise<{ plan: ImportPlan; steps: Step[] }> {
  const manifest = await manifestOf(vault, files);
  const plan = (await (await post('plan', manifest)).json()) as ImportPlan;
  const ids = new Set(plan.staged);
  let { head } = plan;
  for (let i = 0; i < plan.upload.length; i += size) {
    const blobs = plan.upload.slice(i, i + size).map((path) => new Uint8Array(Buffer.from(files[path] as string)));
    for (const blob of blobs) ids.add(await blobId(blob));
    const { commit, pack } = await buildPack(blobs, ids, head);
    expect((await post(`pack?vault=${vault}&from=${head ?? NO_COMMIT}&to=${commit}`, pack)).status).toBe(204);
    head = commit;
    if (crash) return { plan, steps: [] };
  }
  const res = await post('finish', manifest);
  expect(res.status).toBe(200);
  return { plan, steps: ((await res.json()) as { steps: Step[] }).steps };
}

test('볼트를 원본 바이트 그대로 커밋 하나로 옮기고, 끊기면 남은 것만 이어 보낸다', async () => {
  const vault = randomUUID();
  const picture = randomBytes(300_000);
  const files: Files = { '메모.md': '# 메모\r\n\r\n[[그림.png]]\r\n', '빈 글.md': '', '첨부/그림.png': picture, '같은 내용.md': '', '팀/회의.md': '회의\n' };
  const commits = github.commits.length;

  const first = await migrate(vault, files, { crash: true });
  expect(first.plan.upload).toHaveLength(5);
  expect(github.paths()).not.toContain('회사/메모.md');

  const second = await migrate(vault, files);
  expect(second.plan.upload.toSorted()).toEqual(['첨부/그림.png', '팀/회의.md']);
  expect(second.steps.map(({ kind }) => kind)).toEqual(['add', 'add', 'add', 'add', 'add']);
  for (const [path, content] of Object.entries(files)) expect(github.bytes(`회사/${path}`).equals(Buffer.from(content as string))).toBe(true);
  expect(github.commits.slice(commits).map(({ message }) => message)).toEqual(['옵시디언에서 파일 5개 옮김\n\n편집: 지안']);
  expect(github.staging()).toBe(0);

  const packs = github.packs.length;
  const again = await migrate(vault, files);
  expect(again.steps.every(({ kind }) => kind === 'same')).toBe(true);
  expect(github.packs).toHaveLength(packs);
  expect(github.commits).toHaveLength(commits + 1);
});

test('다시 옮길 때 웹에서 고치거나 지운 글을 되돌리지 않는다', async () => {
  const vault = randomUUID();
  const files: Files = { '나만.md': '1', '웹만.md': '1', '둘 다.md': '1', '지움.md': '1' };
  await migrate(vault, files);
  github.push('회사/웹만.md', () => '웹 2');
  github.push('회사/둘 다.md', () => '웹 2');
  github.remove('회사/지움.md');

  const { steps } = await migrate(vault, { ...files, '나만.md': '나 2', '둘 다.md': '나 2', '홈.md': '# 내 홈\n' });
  expect(steps.map(({ kind }) => kind)).toEqual(['update', 'kept', 'copy', 'removed', 'copy']);
  expect(github.read('회사/나만.md')).toBe('나 2');
  expect(github.read('회사/웹만.md')).toBe('웹 2');
  expect([github.read('회사/둘 다.md'), github.read('회사/둘 다 (옵시디언).md')]).toEqual(['웹 2', '나 2']);
  expect([github.read('회사/홈.md'), github.read('회사/홈 (옵시디언).md')]).toEqual(['# 웹의 홈\n', '# 내 홈\n']);
  expect(github.paths()).not.toContain('회사/지움.md');

  // 양쪽이 달라진 채로 또 눌러도 웹의 글이 바뀌거나 사본이 늘지 않는다.
  const count = github.commits.length;
  await migrate(vault, { ...files, '나만.md': '나 2', '둘 다.md': '나 2', '홈.md': '# 내 홈\n' });
  expect(github.commits).toHaveLength(count);
});

test('끝내는 사이에 다른 커밋이 올라오면 그 커밋을 남기고 다시 견준다', async () => {
  github.onceBeforeRefUpdate(() => github.push('회사/끼어든 글.md', () => '다른 사람의 글'));
  const { steps } = await migrate(randomUUID(), { '끼어든 글.md': '내 글' });
  expect(steps).toMatchObject([{ kind: 'copy' }]);
  expect([github.read('회사/끼어든 글.md'), github.read('회사/끼어든 글 (옵시디언).md')]).toEqual(['다른 사람의 글', '내 글']);
});

test('같은 볼트를 두 곳에서 옮기면 늦은 묶음을 거절하고, 다 보내기 전에는 끝내지 않는다', async () => {
  const vault = randomUUID();
  await migrate(vault, { 'ㄱ.md': 'ㄱ', 'ㄴ.md': 'ㄴ' }, { crash: true, size: 1 });
  const blob = new Uint8Array(Buffer.from('ㄴ'));
  const { commit, pack } = await buildPack([blob], [await blobId(blob)], null);
  expect((await post(`pack?vault=${vault}&from=${NO_COMMIT}&to=${commit}`, pack)).status).toBe(409);
  expect((await post('finish', await manifestOf(vault, { 'ㄱ.md': 'ㄱ', 'ㄴ.md': 'ㄴ' }))).status).toBe(409);
  expect(github.paths()).not.toContain('회사/ㄱ.md');
});

test('코드는 한 번만 쓰고, 이전 토큰으로는 옮기기만 할 수 있다', async () => {
  const code = await newCode();
  const key = await connect(code);
  const manifest = await manifestOf(randomUUID(), {});
  expect((await post('plan', manifest, key)).status).toBe(200);
  expect((await fetch(`${app.url}/api/import/connect`, { method: 'POST', body: code })).status).toBe(401);
  for (const wrong of [code, 'x']) expect((await post('plan', manifest, wrong)).status).toBe(401);
  expect((await fetch(`${app.url}/api/import-code`, { method: 'POST' })).status).toBe(401);
  const headers = { Authorization: `Bearer ${key}` };
  expect((await fetch(`${app.url}/api/docs`, { headers })).status).toBe(401);
  expect((await fetch(`${app.url}/mcp`, { method: 'POST', headers, body: '{}' })).status).toBe(401);
});
