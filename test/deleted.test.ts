import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import type { DeletedDocs } from '../src/shared/protocol.ts';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

const system = '/usr/bin/google-chrome';
let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;

beforeAll(async () => {
  github = await startFakeGitHub({
    '회사/홈.md': '# 홈\n',
    '회사/인사/면접.md': '# 면접\r\n\r\n원본 그대로\r\n',
    '회사/인사/채용.md': '# 채용\n',
    '회사/밖에서 지운 글.md': '밖에서 쓴 글\n',
    '회사/옮길 글.md': '옮길 내용\n',
    '회사/그림.png': 'png',
    '개인/비밀.md': '비밀\n',
  });
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token', VAULT_FOLDER: '회사', DEFAULT_DOC: '회사/홈.md' });
  browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  github?.close();
});

async function join(name: string, path: string, options = {}) {
  const page = await (await browser.newContext(options)).newPage();
  await page.goto(`${app.url}/?doc=${encodeURIComponent(path)}`);
  await page.getByLabel('이름', { exact: true }).fill(name);
  await page.getByLabel('접속 키').fill(ACCESS_KEY);
  await page.getByRole('button', { name: '들어가기' }).click();
  await editor(page).waitFor();
  return page;
}
const editor = (page: Page) => page.getByLabel('문서 내용');
const remove = async (page: Page, path: string) => expect((await page.request.delete(`${app.url}/api/docs`, { data: { path } })).status()).toBe(200);
const restore = (page: Page, path: string) => page.request.post(`${app.url}/api/deleted`, { data: { path } });
const deleted = async (page: Page) => (await (await page.request.get(`${app.url}/api/deleted`)).json()) as DeletedDocs;

test('지운 문서를 목록에서 골라 원본 그대로 되살리고, 지운 화면을 열어 둔 사람도 이어서 쓴다', async () => {
  const path = '회사/인사/면접.md';
  const original = github.read(path);
  const [page, other] = [await join('지안', '회사/홈.md'), await join('도윤', path)];
  const dialog = page.getByRole('dialog', { name: '지운 문서' });
  await page.getByRole('button', { name: '지운 문서' }).click();
  await dialog.getByText('지운 문서가 없습니다.').waitFor();
  await dialog.getByRole('button', { name: '닫기' }).click();

  await remove(other, path);
  await other.getByText('이 문서가 삭제됐습니다').waitFor();
  github.remove('회사/밖에서 지운 글.md');

  await page.getByRole('button', { name: '지운 문서' }).click();
  await dialog.getByText('인사 폴더 · 도윤, 방금 삭제').waitFor();
  await dialog.getByText('외부 사람, 방금 삭제').waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.deleted-list.png` });

  github.setDown(true);
  await dialog.getByRole('button', { name: '인사/면접 되살리기' }).click();
  await vi.waitFor(async () => expect(await dialog.getByRole('alert').textContent()).not.toBe(''), { timeout: 10_000 });
  github.setDown(false);
  // 되살리는 순간 다른 커밋이 끼어들어도 그 커밋을 되돌리지 않는다.
  github.onceBeforeRefUpdate(() => github.push('회사/끼어든 글.md', () => '글'));
  await dialog.getByRole('button', { name: '인사/면접 되살리기' }).click();
  await editor(page).getByText('원본 그대로').waitFor();
  expect(new URL(page.url()).searchParams.get('doc')).toBe(path);
  expect(github.read(path)).toBe(original);
  expect(github.read('회사/끼어든 글.md')).toBe('글');
  expect(github.commits.at(-1)!.message).toBe(`${path} 되살림\n\n편집: 지안`);
  await other.getByText('이 문서가 삭제됐습니다').waitFor({ state: 'hidden' });
  await page.getByRole('navigation', { name: '문서 목록' }).getByRole('link', { name: '면접' }).waitFor();
  expect((await deleted(page)).docs.map((d) => d.path)).toEqual(['회사/밖에서 지운 글.md']);

  expect((await restore(page, '회사/밖에서 지운 글.md')).status()).toBe(200);
  expect(github.read('회사/밖에서 지운 글.md')).toBe('밖에서 쓴 글\n');
});

test('여러 번 지운 문서는 마지막 내용으로 되살리고, 옮긴 문서와 다른 파일은 보여 주지 않는다', async () => {
  const path = '회사/인사/채용.md';
  const page = await join('지안', '회사/홈.md');
  await remove(page, path);
  github.push(path, () => '새로 쓴 채용\n');
  // 같은 이름의 문서가 있는 동안에는 덮어쓰지 않는다.
  expect((await deleted(page)).docs).toEqual([]);
  expect((await restore(page, path)).status()).toBe(409);
  expect(github.read(path)).toBe('새로 쓴 채용\n');
  await remove(page, path);

  expect((await page.request.patch(`${app.url}/api/docs`, { data: { path: '회사/옮길 글.md', to: '회사/옮긴 글.md' } })).status()).toBe(200);
  github.remove('회사/그림.png');
  github.remove('개인/비밀.md');
  expect(await deleted(page)).toMatchObject({ docs: [{ path, names: ['지안'] }], more: false });
  for (const hidden of ['개인/비밀.md', '회사/그림.png', '회사/없던 글.md']) expect((await restore(page, hidden)).status()).toBe(409);
  expect(github.read('개인/비밀.md')).toBeUndefined();

  // 두 사람이 함께 눌러도 한 번만 되살린다.
  const both = await Promise.all([restore(page, path), restore(page, path)]);
  expect(both.map((res) => res.status()).sort()).toEqual([200, 409]);
  expect(github.read(path)).toBe('새로 쓴 채용\n');
});

test('기록이 많으면 다 찾지 못했다고 알린다', async () => {
  const page = await join('지안', '회사/홈.md', { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await remove(page, '회사/인사/채용.md');
  for (let n = 0; n < 45; n++) github.push('회사/밖.md', () => `${n}`);
  await page.getByRole('button', { name: '문서 목록' }).click();
  await page.getByRole('button', { name: '지운 문서' }).click();
  const dialog = page.getByRole('dialog', { name: '지운 문서' });
  await dialog.getByRole('button', { name: '인사/채용 되살리기' }).waitFor();
  await dialog.getByText('오래된 기록은 다 살펴보지 못했습니다').waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.deleted-phone.png` });
  // 이미 살펴본 커밋은 다시 묻지 않으므로 다음에는 나머지까지 찾는다.
  expect((await deleted(page)).more).toBe(false);
});
