import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import type { MoveStatus } from '../src/shared/protocol.ts';
import { ACCESS_KEY, openSetting, startApp } from './app.ts';
import { startGitGitHub } from './git-github.ts';

const system = '/usr/bin/google-chrome';
let github: Awaited<ReturnType<typeof startGitGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let cookie: string;
const settings = () => ({ GITHUB_API_URL: github.url, GITHUB_GIT_URL: github.url, GITHUB_TOKEN: 'test-token', GITHUB_REPO: 'o/r', BACKUP_IDLE_MS: '300' });

const call = async <T>(method: string, path: string, body?: unknown) => {
  const res = await fetch(app.url + path, { method, headers: { cookie }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, text, json: () => JSON.parse(text) as T };
};
const login = async () => {
  cookie = (await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ key: ACCESS_KEY, name: '지안' }) })).headers.get('set-cookie')!.split(';')[0]!;
};
const restart = async (vars: Record<string, string>) => {
  await app.stop();
  app = await startApp({ ...settings(), ...vars }, app.data);
  await login();
};
const open = async (path: string): Promise<Page> => {
  const page = await (await browser.newContext()).newPage();
  await page.context().addCookies([{ name: cookie.split('=')[0]!, value: cookie.slice(cookie.indexOf('=') + 1), url: app.url }]);
  await page.goto(`${app.url}/?doc=${encodeURIComponent(path)}`);
  return page;
};
const move = async () => {
  await call('POST', '/api/move');
  await expect.poll(async () => (await call<MoveStatus>('GET', '/api/move')).json().running, { timeout: 30_000 }).toBe(false);
  return (await call<MoveStatus>('GET', '/api/move')).json();
};
const files = async () => (await call<{ files: string[] }>('GET', '/api/docs')).json().files.toSorted();

beforeAll(async () => {
  github = await startGitGitHub();
  github.write('index.md', '시작\n', '처음');
  const long = Array.from({ length: 2000 }, (_, n) => `${n}번째 줄 ${n * 7919}`).join('\n');
  github.write('폴더/긴 글.md', long, '긴 글');
  github.write('폴더/긴 글.md', long.replace('1000번째', '고친'), '긴 글 고침');
  github.write('지운 글.md', '되살릴 글\n', '쓰기');
  github.write('지운 글.md', null, '지우기');
  // 합친 커밋이 있는 기록.
  const side = github.git('commit-tree', 'main^{tree}', '-p', 'main~2', '-m', '곁가지');
  github.git('update-ref', 'refs/heads/main', github.git('commit-tree', 'main^{tree}', '-p', 'main', '-p', side, '-m', '합침'));
  [app, browser] = await Promise.all([startApp(settings()), chromium.launch(existsSync(system) ? { executablePath: system } : {})]);
  await login();
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  github?.close();
});

test('기록을 가져오지 않고 바꾸면 빈 사이트를 여는 대신 멈춘다', async () => {
  await restart({ STORE: 'vaultroom' });
  expect((await call('GET', '/api/docs')).status).toBe(502);
  await restart({});
  expect(await files()).toEqual(['index.md', '폴더/긴 글.md']);
});

test('GitHub에 두던 문서를 기록, 토큰, 쓰던 글까지 그대로 옮긴다', async () => {
  const { token } = (await call<{ token: string }>('POST', '/api/tokens', { name: '에이전트' })).json();
  const page = await open('index.md');
  await openSetting(page, 'GitHub에서 옮겨 오기');
  await page.getByRole('button', { name: '기록 가져오기' }).click();
  await expect.poll(() => page.locator('#move-note').textContent(), { timeout: 20_000 }).toContain('커밋 7개를 가져왔습니다');
  await page.setViewportSize({ width: 390, height: 780 });
  await expect.poll(() => page.locator('#move-panel').evaluate((panel) => panel.scrollWidth <= panel.clientWidth && panel.getBoundingClientRect().left === 0)).toBe(true);
  if (process.env['SHOT']) await page.screenshot({ path: `${process.env['SHOT']}/move.png` });
  await page.close();

  // 준비한 뒤에도 GitHub가 원본이고, 거기서 바뀐 글은 옮길 때 따라온다.
  const draft = await open('index.md');
  await draft.locator('.cm-content').click();
  await draft.keyboard.press('Control+End');
  await draft.keyboard.insertText('웹에서 쓴 줄');
  await expect.poll(() => github.git('show', 'main:index.md'), { timeout: 15_000 }).toContain('웹에서 쓴 줄');
  await draft.close();
  github.write('늦게 온 글.md', '늦음\n', '늦게');
  const before = github.git('rev-parse', 'main');

  await restart({ STORE: 'vaultroom' });
  expect(await files()).toEqual(['index.md', '늦게 온 글.md', '폴더/긴 글.md']);
  const { key } = (await call<{ key: string }>('POST', '/api/export-key')).json();
  const copy = join(mkdtempSync(join(tmpdir(), 'moved-')), 'v');
  execFileSync('git', ['clone', '-q', `${app.url.replace('://', `://vaultroom:${key}@`)}/vault.git`, copy]);
  expect(execFileSync('git', ['-C', copy, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()).toBe(before);
  execFileSync('git', ['-C', copy, 'fsck', '--strict'], { stdio: 'pipe' });
  const { docs } = (await call<{ docs: { path: string }[] }>('GET', '/api/deleted')).json();
  expect(docs.map(({ path }) => path)).toEqual(['지운 글.md']);
  const agent = await fetch(`${app.url}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
  expect(agent.status).not.toBe(401);

  // 옮긴 뒤에 쓴 글은 여기에 저장하고, 되돌릴 수 있게 GitHub에도 보낸다.
  const after = await open('index.md');
  await expect.poll(() => after.locator('.cm-content').innerText()).toMatch(/^시작\s+웹에서 쓴 줄$/);
  await after.locator('.cm-content').click();
  await after.keyboard.press('Control+End');
  await after.keyboard.insertText(' 옮긴 뒤');
  await expect.poll(async () => (await call('GET', `/api/files/${encodeURIComponent('index.md')}`)).text, { timeout: 15_000 }).toBe('시작\n웹에서 쓴 줄 옮긴 뒤');
  await expect.poll(async () => (await call('GET', '/api/backup')).text, { timeout: 15_000 }).toMatch(/"error":null,"latest":true,"running":false/);
  expect(github.git('show', 'main:index.md')).toContain('옮긴 뒤');
  expect(github.git('merge-base', '--is-ancestor', before, 'main')).toBe('');
  await after.close();
});

test('GitHub로 되돌려도 글이 남고, 다시 옮길 수 있다', async () => {
  await restart({});
  const page = await open('index.md');
  await expect.poll(() => page.locator('.cm-content').innerText()).toContain('옮긴 뒤');
  await page.close();
  github.write('되돌린 뒤.md', 'x\n', '되돌린 뒤');
  expect(await move()).toMatchObject({ error: null, commits: Number(github.git('rev-list', '--count', 'main')) });
  await restart({ STORE: 'vaultroom' });
  expect(await files()).toContain('되돌린 뒤.md');
});
