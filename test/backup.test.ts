import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { BackupStatus } from '../src/shared/protocol.ts';
import { ACCESS_KEY, openSetting, startApp } from './app.ts';
import { startGitServer } from './git-server.ts';

const system = '/usr/bin/google-chrome';
type On = Extract<BackupStatus, { url: string }>;
let app: Awaited<ReturnType<typeof startApp>>;
let server: Awaited<ReturnType<typeof startGitServer>>;
let browser: Browser;
let cookie: string;

beforeAll(async () => {
  [app, server, browser] = await Promise.all([startApp({ BACKUP_IDLE_MS: '500' }), startGitServer(), chromium.launch(existsSync(system) ? { executablePath: system } : {})]);
  const res = await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ key: ACCESS_KEY, name: '지안' }) });
  cookie = res.headers.get('set-cookie')!.split(';')[0]!;
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  server?.close();
});

const send = (method: string, path: string, body?: unknown) =>
  fetch(app.url + path, { method, headers: { cookie }, ...(body === undefined ? {} : { body: body instanceof Uint8Array ? new Uint8Array(body) : JSON.stringify(body) }) });
const status = async () => (await (await send('GET', '/api/backup')).json()) as On;
const settled = () => expect.poll(status, { timeout: 20_000 }).toMatchObject({ running: false, latest: true, error: null });
const failed = (why: RegExp) => expect.poll(async () => (await status()).error, { timeout: 20_000 }).toMatch(why);
const turnOn = (path = '/r.git', token = 'good-token') => send('PUT', '/api/backup', { url: server.url + path, token });
const create = (path: string) => send('POST', '/api/docs', { path });

test('설정 창에서 켜면 기록까지 보내고, 그 뒤에 바뀐 글은 저절로 보낸다', async () => {
  await create('첫 글.md');
  expect((await send('POST', `/api/images?doc=${encodeURIComponent('첫 글.md')}&name=a.png`, randomBytes(3_000_000))).status).toBe(200);

  const page = await (await browser.newContext({ viewport: { width: 390, height: 780 } })).newPage();
  await page.context().addCookies([{ name: cookie.split('=')[0]!, value: cookie.slice(cookie.indexOf('=') + 1), url: app.url }]);
  await page.goto(`${app.url}/?doc=${encodeURIComponent('첫 글.md')}`);
  await page.locator('.cm-content').waitFor();
  await page.getByRole('button', { name: '목록' }).click();
  await openSetting(page, '문서 꺼내기');
  await page.getByLabel('저장소 주소').fill(`${server.url}/r.git`);
  await page.getByLabel('토큰', { exact: true }).fill('wrong');
  if (process.env['SHOT']) await page.screenshot({ path: `${process.env['SHOT']}/backup-form.png` });
  await page.getByRole('button', { name: '백업 켜기' }).click();
  await expect.poll(() => page.locator('#backup-note').textContent(), { timeout: 20_000 }).toMatch(/토큰을 받아 주지 않았습니다/);
  await page.getByRole('button', { name: '자동 백업 끄기' }).click();
  await page.getByRole('button', { name: '자동 백업 정말 끄기' }).click();
  await page.getByLabel('저장소 주소').fill(`${server.url}/r.git`);
  await page.getByLabel('토큰', { exact: true }).fill('good-token');
  await page.getByRole('button', { name: '백업 켜기' }).click();
  await expect.poll(() => page.locator('#backup-note').textContent(), { timeout: 20_000 }).toMatch(/^마지막 백업: \d{4}/);
  expect(await page.locator('#export-panel').evaluate((panel) => panel.scrollWidth <= panel.clientWidth)).toBe(true);
  if (process.env['SHOT']) await page.screenshot({ path: `${process.env['SHOT']}/backup.png` });
  await page.close();

  server.git('fsck', '--strict');
  expect(server.git('ls-tree', '-r', '--name-only', 'main')).toContain('첫 글.md');
  expect(server.git('log', '--format=%an', 'main')).toContain('지안');

  const before = server.pushes();
  await Promise.all(Array.from({ length: 5 }, (_, i) => create(`모음/${i}.md`)));
  await expect.poll(() => server.git('ls-tree', '-r', '--name-only', 'main').split('\n').filter((path) => path.startsWith('모음/')).length, { timeout: 20_000 }).toBe(5);
  await settled();
  expect(server.pushes() - before).toBeLessThanOrEqual(2);
  server.git('fsck', '--strict');
});

test('토큰은 다시 보여 주지 않고, 다시 켜도 이어서 보낸다', async () => {
  expect(await (await send('GET', '/api/backup')).text()).not.toContain('good-token');
  await app.stop();
  app = await startApp({ BACKUP_IDLE_MS: '500' }, app.data);
  await create('다시 켠 뒤.md');
  await expect.poll(() => server.git('ls-tree', '-r', '--name-only', 'main'), { timeout: 20_000 }).toContain('다시 켠 뒤.md');
});

test('그쪽에 다른 글이 있으면 덮어쓰지 않고 알린다', async () => {
  const ours = server.git('rev-parse', 'main');
  const theirs = server.git('commit-tree', '-m', '남의 글', `${ours}^{tree}`);
  server.git('update-ref', 'refs/heads/main', theirs);
  await create('그 뒤.md');
  await failed(/올리지 않은 글이 있습니다/);
  expect(server.git('rev-parse', 'main')).toBe(theirs);
  // 되돌려 놓으면 저절로, 또는 바로 눌러 이어진다.
  server.git('update-ref', 'refs/heads/main', ours);
  await send('POST', '/api/backup');
  await settled();
  expect(server.git('ls-tree', '-r', '--name-only', 'main')).toContain('그 뒤.md');
});

test('저장소가 거절한 까닭을 알리고, 주소가 바뀐 저장소는 따라간다', async () => {
  server.git('config', 'receive.denyDeletes', 'true');
  server.git('update-ref', '-d', 'refs/heads/main');
  server.git('config', 'transfer.hideRefs', 'refs/heads/main');
  await send('POST', '/api/backup');
  await failed(/받지 않았습니다 \(.+\)/);
  server.git('config', '--unset', 'transfer.hideRefs');
  expect((await turnOn('/없음.git')).status).toBe(200);
  await failed(/찾지 못했습니다/);
  expect((await turnOn('/old.git')).status).toBe(200);
  await settled();
  expect((await status()).url).toBe(`${server.url}/r.git`);
});

test('잘못된 주소는 받지 않고, 끄면 더 보내지 않는다', async () => {
  for (const url of ['', 'git@github.com:a/b.git', 'http://example.com/a.git', 'https://example.com', 'file:///etc']) {
    expect((await send('PUT', '/api/backup', { url, token: 'x' })).status).toBe(400);
  }
  expect((await fetch(`${app.url}/api/backup`)).status).toBe(401);
  expect(await (await send('DELETE', '/api/backup')).json()).toEqual({ url: null });
  const before = server.pushes();
  await create('끈 뒤.md');
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(server.pushes()).toBe(before);
});
