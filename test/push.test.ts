import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { AgentToken } from '../src/shared/protocol.ts';
import { ACCESS_KEY, openSetting, startApp } from './app.ts';
import { startGitServer } from './git-server.ts';

const system = '/usr/bin/google-chrome';
const temp = mkdtempSync(join(tmpdir(), 'vaultroom-push-'));
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let cookie: string;

const login = async (url: string) => (await fetch(`${url}/api/login`, { method: 'POST', body: JSON.stringify({ key: ACCESS_KEY, name: '지안' }) })).headers.get('set-cookie')!.split(';')[0]!;
beforeAll(async () => {
  [app, browser] = await Promise.all([startApp({ BACKUP_IDLE_MS: '500' }), chromium.launch(existsSync(system) ? { executablePath: system } : {})]);
  cookie = await login(app.url);
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
});

const call = async <T = unknown>(method: string, path: string, body?: unknown, at = app.url, as = cookie) => {
  const res = await fetch(at + path, { method, headers: { cookie: as }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) as T };
};
const raw = async (path: string) => (await call('GET', `/api/files/${encodeURIComponent(path)}`)).text;
const files = async () => (await call<{ files: string[] }>('GET', '/api/docs')).json().files.toSorted();
const git = (folder: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'core.quotepath=off', '-c', 'user.name=옵시디언', '-c', 'user.email=a@b', ...args], { cwd: folder, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_GLOBAL: '/dev/null' }, encoding: 'utf8', stdio: 'pipe' }).trim();
const address = (key: string, at = app.url) => `${at.replace('://', `://vaultroom:${key}@`)}/vault.git`;
const device = async (name: string) => (await call<{ key: string }>('POST', '/api/devices', { name })).json().key;
const clone = async (name: string) => {
  git(temp, 'clone', '-q', address(await device(name)), name);
  return join(temp, name);
};
const commit = (folder: string, path: string, content: string | Buffer, message = `${path} 고침`) => {
  mkdirSync(join(folder, path, '..'), { recursive: true });
  writeFileSync(join(folder, path), content);
  git(folder, 'add', '-A');
  git(folder, 'commit', '-q', '-m', message);
};
const pull = (folder: string) => git(folder, 'pull', '-q', '--no-rebase', '--no-edit');

test('아직 비어 있는 사이트는 쓰던 Git 기록을 통째로 받는다', async () => {
  const folder = join(temp, '쓰던 볼트');
  mkdirSync(folder);
  git(folder, 'init', '-q', '-b', 'main');
  commit(folder, '오래된 글.md', '하나\n', '첫 글');
  commit(folder, '버린 글.md', '버림\n');
  git(folder, 'rm', '-q', '버린 글.md');
  git(folder, 'commit', '-q', '-m', '치움');
  const key = await device('처음');
  git(folder, 'push', '-q', '-f', address(key), 'main');
  expect(await files()).toEqual(['오래된 글.md']);
  expect((await call<{ docs: object[] }>('GET', '/api/deleted')).json().docs).toMatchObject([{ path: '버린 글.md', names: ['옵시디언'] }]);
  expect((await call('POST', '/api/deleted', { path: '버린 글.md' })).status).toBe(200);
  expect(await raw('버린 글.md')).toBe('버림\n');
  // 이제는 글이 있으므로 이어지지 않은 기록으로 바꿀 수 없다.
  expect(() => git(folder, 'push', '-q', '-f', address(key), 'main')).toThrow(/rejected/);
  expect(await files()).toEqual(['버린 글.md', '오래된 글.md']);
});

test('설정에서 연결한 컴퓨터가 올린 글이 쓰고 있는 화면에 합쳐진다', async () => {
  const long = Array.from({ length: 3000 }, (_, i) => `${i}번째 줄 ${randomBytes(6).toString('hex')}`).join('\n');
  await call('POST', '/api/docs', { path: '함께.md' });
  const page = await (await browser.newContext()).newPage();
  await page.context().addCookies([{ name: cookie.split('=')[0]!, value: cookie.slice(cookie.indexOf('=') + 1), url: app.url }]);
  await page.goto(`${app.url}/?doc=${encodeURIComponent('함께.md')}`);
  await page.locator('.cm-content').click();
  await page.keyboard.insertText('웹의 첫 줄');
  await expect.poll(() => raw('함께.md'), { timeout: 15_000 }).toBe('웹의 첫 줄');

  await openSetting(page, '내 컴퓨터와 동기화');
  await page.getByLabel('컴퓨터 이름').fill('노트북');
  await page.getByRole('button', { name: '연결하기' }).click();
  const command = (await page.locator('#device-setup pre').textContent())!;
  await page.setViewportSize({ width: 390, height: 780 });
  await expect.poll(() => page.locator('#devices-panel').evaluate((panel) => panel.scrollWidth <= panel.clientWidth && panel.getBoundingClientRect().right <= 390)).toBe(true);
  if (process.env['SHOT']) await page.screenshot({ path: `${process.env['SHOT']}/devices.png` });
  await page.setViewportSize({ width: 1280, height: 720 });
  execFileSync('sh', ['-c', command], { cwd: temp, stdio: 'pipe' });
  await page.getByRole('button', { name: '닫기' }).click();

  const folder = join(temp, 'vault');
  commit(folder, '긴 글.md', long);
  git(folder, 'push', '-q');
  // 조금만 고친 긴 글은 차이로 적혀 온다.
  const edited = long.replace('1500번째 줄', '고친 줄');
  commit(folder, '긴 글.md', edited);
  commit(folder, '함께.md', '웹의 첫 줄\n\n옵시디언의 줄');
  await page.locator('.cm-content').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.insertText('아직 저장 전 ');
  git(folder, 'push', '-q');
  await expect.poll(() => page.locator('.cm-content').innerText(), { timeout: 15_000 }).toMatch(/아직 저장 전 웹의 첫 줄\s+옵시디언의 줄/);
  await expect.poll(() => raw('함께.md'), { timeout: 15_000 }).toBe('아직 저장 전 웹의 첫 줄\n\n옵시디언의 줄');
  expect(await raw('긴 글.md')).toBe(edited);
  await page.goto(`${app.url}/?doc=${encodeURIComponent('긴 글.md')}`);
  await expect.poll(() => page.locator('#edited').textContent()).toContain('옵시디언');
  await page.close();
});

test('웹과 두 컴퓨터가 번갈아 고쳐도 모두 같아지고, 백업도 이어진다', async () => {
  const server = await startGitServer();
  await call('PUT', '/api/backup', { url: `${server.url}/r.git`, token: 'good-token' });
  const [a, b] = [await clone('가'), await clone('나')];
  for (let round = 0; round < 4; round++) {
    await call('POST', '/api/docs', { path: `번갈아/웹 ${round}.md` });
    commit(a, `번갈아/가 ${round}.md`, `가 ${round}`);
    // 웹이 먼저 썼으므로 받고 나서 올려야 한다.
    expect(() => git(a, 'push', '-q')).toThrow(/rejected/);
    pull(a);
    commit(b, `번갈아/나 ${round}.md`, randomBytes(50_000));
    git(a, 'push', '-q');
    pull(b);
    git(b, 'push', '-q');
  }
  renameSync(join(a, '번갈아/가 0.md'), join(a, '번갈아/옮김.md'));
  rmSync(join(a, '번갈아/웹 0.md'));
  git(a, 'add', '-A');
  git(a, 'commit', '-q', '-m', '정리');
  pull(a);
  git(a, 'push', '-q');
  for (const folder of [a, b, await clone('다')]) {
    pull(folder);
    git(folder, 'fsck', '--strict');
    expect(git(folder, 'ls-files').split('\n').toSorted()).toEqual(await files());
    expect(git(folder, 'rev-parse', 'HEAD')).toBe(git(a, 'rev-parse', 'HEAD'));
  }
  expect(readFileSync(join(a, '번갈아/나 3.md')).equals(readFileSync(join(b, '번갈아/나 3.md')))).toBe(true);
  // 합치는 커밋이 남의 글을 지운 것으로 보이거나, 옮긴 글이 지운 글로 나오지 않는다.
  const { docs } = (await call<{ docs: { path: string }[] }>('GET', '/api/deleted')).json();
  expect(docs.map(({ path }) => path)).toEqual(['번갈아/웹 0.md']);
  await expect.poll(() => server.git('rev-parse', 'main'), { timeout: 20_000 }).toBe(git(a, 'rev-parse', 'HEAD'));
  server.git('fsck', '--strict');
  await call('DELETE', '/api/backup');
  server.close();
});

test('받을 수 없는 것은 까닭을 알리고 아무것도 바꾸지 않는다', async () => {
  const folder = await clone('거절');
  const before = await files();
  const head = git(folder, 'rev-parse', 'HEAD');
  expect(() => git(folder, 'push', '-q', 'origin', 'HEAD:refs/heads/other')).toThrow(/main 브랜치 하나만/);
  expect(() => git(folder, 'push', '-q', 'origin', ':main')).toThrow();
  expect(() => git(folder, 'push', '-q', '-f', 'origin', 'HEAD~1:main')).toThrow(/이어진 기록이 아닙니다/);
  git(folder, 'update-index', '--add', '--cacheinfo', `160000,${head},남의 저장소`);
  git(folder, 'commit', '-q', '-m', '서브모듈');
  expect(() => git(folder, 'push', '-q')).toThrow(/서브모듈은 올릴 수 없습니다/);
  git(folder, 'reset', '-q', '--hard', head);

  // 꺼내기용 주소로는 올릴 수 없고, 연결을 끊으면 받지도 못한다.
  const { key } = (await call<{ key: string }>('POST', '/api/export-key')).json();
  commit(folder, '몰래.md', 'x');
  expect(() => git(folder, 'push', '-q', address(key), 'main')).toThrow(/403/);
  const devices = (await call<AgentToken[]>('GET', '/api/devices')).json();
  expect(JSON.stringify(devices)).not.toMatch(/vr_/);
  await call('DELETE', '/api/devices', { id: devices.find(({ name }) => name === '거절')!.id });
  expect(() => git(folder, 'push', '-q')).toThrow();
  expect(() => git(folder, 'fetch', '-q')).toThrow();
  expect(await files()).toEqual(before);

  // 기기 열쇠로 다른 것은 할 수 없다.
  const other = await device('다른 일');
  expect((await fetch(`${app.url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${other}` }, body: '{}' })).status).toBe(401);
  expect((await fetch(`${app.url}/api/docs`, { headers: { Authorization: `Bearer ${other}` } })).status).toBe(401);
  expect((await fetch(`${app.url}/api/devices`)).status).toBe(401);
});

test('40MB가 넘는 파일도 올리고, 다시 켜도 그대로다', async () => {
  const folder = await clone('큰 파일');
  const big = randomBytes(40_000_000);
  commit(folder, '큰 파일.bin', big);
  git(folder, 'push', '-q');
  // 큰 파일을 조금 고치면 git은 차이만 보내는데, 서버의 메모리로는 펼칠 수 없다.
  big[0]! ^= 1;
  commit(folder, '큰 파일.bin', big);
  expect(() => git(folder, 'push', '-q')).toThrow(/core.bigFileThreshold 20m/);
  git(folder, 'config', 'core.bigFileThreshold', '20m');
  git(folder, 'push', '-q');
  const before = await files();
  await app.stop();
  app = await startApp({}, app.data);
  cookie = await login(app.url);
  expect(await files()).toEqual(before);
  const again = await clone('다시');
  expect(readFileSync(join(again, '큰 파일.bin')).equals(big)).toBe(true);
});
