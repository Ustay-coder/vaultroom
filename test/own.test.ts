import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { ImportPlan, Step } from '../src/shared/importing.ts';
import { blobId, buildPack, NO_COMMIT } from '../src/shared/pack.ts';
import { ACCESS_KEY, openSetting, startApp } from './app.ts';

const system = '/usr/bin/google-chrome';
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let cookie: string;

beforeAll(async () => {
  [app, browser] = await Promise.all([startApp({}), chromium.launch(existsSync(system) ? { executablePath: system } : {})]);
  const res = await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ key: ACCESS_KEY, name: '지안' }) });
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
});

const api = async <T = unknown>(method: string, path: string, body?: unknown) => {
  const res = await fetch(app.url + path, { method, headers: { cookie }, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) as T };
};
const files = async () => (await api<{ files: string[] }>('GET', '/api/docs')).json().files.toSorted();
const raw = async (path: string) => Buffer.from(await (await fetch(`${app.url}/api/files/${encodeURIComponent(path)}`, { headers: { cookie } })).arrayBuffer());
const git = (folder: string, ...args: string[]) => execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: folder, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: 'pipe' }).trim();
const temp = () => mkdtempSync(join(tmpdir(), 'vaultroom-own-'));
const cloneUrl = async () => `${app.url.replace('://', `://vaultroom:${(await api<{ key: string }>('POST', '/api/export-key')).json().key}@`)}/vault.git`;

/** 플러그인처럼 볼트를 보낸다. */
async function migrate(vault: string, contents: Record<string, Buffer>, size = 2): Promise<Step[]> {
  const { code } = (await api<{ code: string }>('POST', '/api/import-code')).json();
  const { token } = (await (await fetch(`${app.url}/api/import/connect`, { method: 'POST', body: code })).json()) as { token: string };
  const post = (path: string, body: BodyInit) => fetch(`${app.url}/api/import/${path}`, { method: 'POST', body, headers: { Authorization: `Bearer ${token}` } });
  const manifest = JSON.stringify({ vault, files: await Promise.all(Object.entries(contents).map(async ([path, bytes]) => [path, await blobId(bytes)])) });
  const plan = (await (await post('plan', manifest)).json()) as ImportPlan;
  const ids = new Set(plan.staged);
  let { head } = plan;
  for (let i = 0; i < plan.upload.length; i += size) {
    const blobs = plan.upload.slice(i, i + size).map((path) => new Uint8Array(contents[path]!));
    for (const blob of blobs) ids.add(await blobId(blob));
    const { commit, pack } = await buildPack(blobs, ids, head);
    const broken = pack.slice();
    broken[broken.length - 1]! ^= 1;
    expect((await post(`pack?vault=${vault}&from=${head ?? NO_COMMIT}&to=${commit}`, broken)).status).toBe(502);
    expect((await post(`pack?vault=${vault}&from=${head ?? NO_COMMIT}&to=${commit}`, pack)).status).toBe(204);
    expect((await post(`pack?vault=${vault}&from=${'1'.repeat(40)}&to=${commit}`, pack)).status).toBe(409);
    head = commit;
  }
  const res = await post('finish', manifest);
  expect(res.status).toBe(200);
  return ((await res.json()) as { steps: Step[] }).steps;
}

test('GitHub 설정 없이 시작해 만들고, 함께 쓰고, 옮기고, 지우고, 되살린다', async () => {
  expect(await files()).toEqual([]);
  expect((await api('POST', '/api/docs', { path: '회의/첫 글.md' })).status).toBe(200);
  expect((await api('POST', '/api/docs', { path: '회의/첫 글.md' })).status).toBe(409);
  expect((await api('POST', '/api/docs', { path: '목차.md' })).status).toBe(200);

  const page = await (await browser.newContext()).newPage();
  await page.context().addCookies([{ name: cookie.split('=')[0]!, value: cookie.slice(cookie.indexOf('=') + 1), url: app.url }]);
  const write = async (path: string, text: string) => {
    await page.goto(`${app.url}/?doc=${encodeURIComponent(path)}`);
    await page.locator('.cm-content').click();
    await page.keyboard.insertText(text);
    await expect.poll(async () => (await raw(path)).toString(), { timeout: 15_000 }).toContain(text);
  };
  await write('목차.md', '[[회의/첫 글]]');
  await write('회의/첫 글.md', '채용 이야기');

  // 연 채로 옮겨도 이어서 쓴다.
  expect((await api('PATCH', '/api/docs', { path: '회의/첫 글.md', to: '기록/채용.md' })).json()).toMatchObject({ relinked: 1 });
  expect((await raw('목차.md')).toString()).toBe('[[기록/채용]]');
  await page.keyboard.insertText(' 계속');
  await expect.poll(async () => (await raw('기록/채용.md')).toString(), { timeout: 15_000 }).toBe('채용 이야기 계속');
  await expect.poll(async () => (await api<{ found: { path: string }[] }>('GET', `/api/search?q=${encodeURIComponent('이야기')}`)).json().found.map((f) => f.path), { timeout: 30_000 }).toEqual(['기록/채용.md']);

  const picture = randomBytes(3_000_000);
  const { link } = (await api<{ link: string }>('POST', `/api/images?doc=${encodeURIComponent('목차.md')}&name=a.png`, picture)).json();
  const path = (await files()).find((file) => file.endsWith('.png'))!;
  expect(link).toContain(path.split('/').at(-1)!);
  expect((await raw(path)).equals(picture)).toBe(true);

  expect((await api('DELETE', '/api/docs', { path: '기록/채용.md' })).status).toBe(200);
  expect(await files()).toEqual([path, '목차.md'].toSorted());
  expect((await api<{ docs: object[] }>('GET', '/api/deleted')).json().docs).toMatchObject([{ path: '기록/채용.md', names: ['지안'] }]);
  expect((await api('POST', '/api/deleted', { path: '기록/채용.md' })).status).toBe(200);
  expect((await raw('기록/채용.md')).toString()).toBe('채용 이야기 계속');

  // 같은 이름의 파일과 폴더는 함께 둘 수 없다.
  expect((await api('POST', '/api/docs', { path: '목차.md/안.md' })).status).toBe(422);

  await openSetting(page, '문서 꺼내기');
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('link', { name: 'ZIP 받기' }).click()]);
  expect(download.suggestedFilename()).toBe('vaultroom.zip');
  expect(await download.failure()).toBe(null);
  await page.getByRole('button', { name: 'git 명령 만들기' }).click();
  const command = (await page.locator('#export-command pre').textContent())!;
  const folder = temp();
  execFileSync('sh', ['-c', command], { cwd: folder, stdio: 'pipe' });
  expect(readFileSync(join(folder, 'vault/기록/채용.md'), 'utf8')).toBe('채용 이야기 계속');
  // 긴 명령이 휴대폰 화면 밖으로 밀려나지 않는다.
  await page.setViewportSize({ width: 390, height: 780 });
  await expect.poll(() => page.locator('#export-panel').evaluate((panel) => panel.scrollWidth <= panel.clientWidth && panel.getBoundingClientRect().right <= 390), { timeout: 5_000 }).toBe(true);
  if (process.env['SHOT']) {
    await page.screenshot({ path: `${process.env['SHOT']}/narrow.png` });
  }
  await page.close();
});

test('볼트를 옮기고, 기록까지 git으로, 지금 파일은 ZIP으로 똑같이 꺼낸다', async () => {
  const contents: Record<string, Buffer> = {
    '옮김/메모.md': Buffer.from('# 메모\r\n'),
    '옮김/빈 글.md': Buffer.alloc(0),
    '옮김/잘 줄어드는 큰 파일.bin': Buffer.alloc(40_000_000, 'vaultroom '),
    '옮김/안 줄어드는 큰 파일.bin': randomBytes(18_000_000),
    '옮김/중간.bin': randomBytes(2_500_000),
  };
  const vault = randomUUID();
  expect((await migrate(vault, contents)).every(({ kind }) => kind === 'add')).toBe(true);
  expect((await migrate(vault, contents)).every(({ kind }) => kind === 'same')).toBe(true);

  const folder = temp();
  const url = await cloneUrl();
  git(folder, 'clone', '-q', url, 'vault');
  const vaultFolder = join(folder, 'vault');
  git(vaultFolder, 'fsck', '--strict');
  for (const [path, bytes] of Object.entries(contents)) expect(readFileSync(join(vaultFolder, path)).equals(bytes), path).toBe(true);
  expect(git(vaultFolder, 'ls-files').split('\n').toSorted()).toEqual(await files());
  expect(git(vaultFolder, 'log', '-1', '--format=%an|%s')).toBe('지안|옵시디언에서 파일 5개 옮김');
  expect(git(vaultFolder, 'branch', '--show-current')).toBe('main');

  // 내 컴퓨터에만 있는 커밋이 많아도 새 글을 이어 받는다.
  const local = Array.from({ length: 300 }, (_, i) => `commit refs/heads/main\ncommitter a <a@b> ${i} +0000\ndata 1\nx\n${i ? '' : 'from refs/heads/main^0\n'}\n`).join('');
  execFileSync('git', ['fast-import', '--quiet'], { cwd: vaultFolder, input: local });
  await api('POST', '/api/docs', { path: '새 글.md' });
  git(vaultFolder, '-c', 'user.name=a', '-c', 'user.email=a@b', 'pull', '-q', '--no-rebase', '--no-edit');
  expect(existsSync(join(vaultFolder, '새 글.md'))).toBe(true);
  expect(() => git(vaultFolder, 'push', '-q')).toThrow(/403/);

  const res = await fetch(`${app.url}/api/export.zip`, { headers: { cookie } });
  writeFileSync(join(folder, 'vault.zip'), Buffer.from(await res.arrayBuffer()));
  // 압축을 푸는 다른 프로그램으로 확인한다.
  execFileSync('python3', ['-c', 'import sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); assert z.testzip() is None; z.extractall(sys.argv[2])', join(folder, 'vault.zip'), join(folder, 'zip')]);
  const found = readdirSync(join(folder, 'zip'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(folder.length + 5));
  expect(found.toSorted()).toEqual(await files());
  for (const path of found) expect(readFileSync(join(folder, 'zip', path)).equals(readFileSync(join(vaultFolder, path))), path).toBe(true);
});

test('열쇠 없이는 꺼낼 수 없고, 열쇠로는 꺼내기만 할 수 있다', async () => {
  const refs = '/vault.git/info/refs?service=git-upload-pack';
  const withKey = (key: string) => ({ Authorization: `Basic ${Buffer.from(`vaultroom:${key}`).toString('base64')}` });
  expect((await fetch(app.url + refs)).status).toBe(401);
  expect((await fetch(app.url + refs, { headers: { cookie } })).status).toBe(401);
  expect((await fetch(app.url + refs, { headers: withKey('x') })).status).toBe(401);
  expect((await fetch(`${app.url}/api/export.zip`)).status).toBe(401);
  expect((await fetch(`${app.url}/api/export-key`, { method: 'POST' })).status).toBe(401);
  const { key } = (await api<{ key: string }>('POST', '/api/export-key')).json();
  expect((await fetch(app.url + refs, { headers: withKey(key) })).status).toBe(200);
  expect((await fetch(`${app.url}/api/import/plan`, { method: 'POST', headers: { Authorization: `Bearer ${key}` } })).status).toBe(401);
  expect((await fetch(`${app.url}/api/docs`, { headers: { Authorization: `Bearer ${key}` } })).status).toBe(401);
});

test('한꺼번에 저장해도 빠지는 글이 없고, 다시 켜도 그대로다', async () => {
  const names = Array.from({ length: 20 }, (_, i) => `동시/${i}.md`);
  expect((await Promise.all(names.map((path) => api('POST', '/api/docs', { path })))).map(({ status }) => status)).toEqual(names.map(() => 200));
  const before = await files();
  expect(before).toEqual(expect.arrayContaining(names));
  await app.stop();
  app = await startApp({}, app.data);
  expect(await files()).toEqual(before);
  git(temp(), 'clone', '-q', await cloneUrl(), 'vault');
});
