import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { searchTerms, splitMatches, type SearchResult } from '../src/shared/search.ts';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

const system = '/usr/bin/google-chrome';
let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let page: Page;

beforeAll(async () => {
  github = await startFakeGitHub({
    '회사/인사/채용 계획.md': '# 계획\n\n봄에 두 명을 뽑는다.\n',
    '회사/인사/면접.md': `# 면접\n\n${'앞 글. '.repeat(30)}채용 담당자가 Slack으로 알린다. 100%_확실\n`,
    [`회사/${'맥 이름'.normalize('NFD')}.md`]: '조합형 이름과 내용'.normalize('NFD'),
    ...Object.fromEntries(Array.from({ length: 120 }, (_, n) => [`회사/기록/${n}.md`, `기록 ${n}번`])),
    '회사/그림.png': '채용',
    '개인/비밀.md': '채용 비밀',
  });
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token', VAULT_FOLDER: '회사', DEFAULT_DOC: '회사/인사/면접.md' });
  browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
  page = await (await browser.newContext()).newPage();
  await page.goto(app.url);
  await page.getByLabel('이름', { exact: true }).fill('지안');
  await page.getByLabel('접속 키').fill(ACCESS_KEY);
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.getByLabel('문서 내용').waitFor();
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  github?.close();
});

const search = async (query: string) => (await (await page.request.get(`${app.url}/api/search?q=${encodeURIComponent(query)}`)).json()) as SearchResult;
const paths = async (query: string) => (await search(query)).found.map((f) => f.path);
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 25_000, interval: 200 });

test('이름과 내용에서 낱말이 모두 든 문서를 찾고, 이름에 있는 문서를 먼저 보여 준다', async () => {
  await eventually(async () => expect((await search('기록')).state).toBe('ready'));
  expect(await paths('채용')).toEqual(['회사/인사/채용 계획.md', '회사/인사/면접.md']);
  expect(await paths('slack 채용')).toEqual(['회사/인사/면접.md']);
  expect(await paths('채용 없는말')).toEqual([]);
  expect(await paths('119번')).toEqual(['회사/기록/119.md']);
  expect(await paths('100%_')).toEqual(['회사/인사/면접.md']);
  expect((await paths('조합형')).map((p) => p.normalize('NFC'))).toEqual(['회사/맥 이름.md']);
  // 모든 문서에 붙는 맨 위 폴더 이름과 보여 주지 않는 폴더는 찾지 않는다.
  expect(await paths('회사')).toEqual([]);
  expect(await paths('비밀')).toEqual([]);
  expect(await paths('  ')).toEqual([]);
  expect((await search('slack')).found[0]!.excerpt).toMatch(/^….*채용 담당자가 Slack으로/);
});

test('저장소에서 바뀌고 지워지고 생긴 문서를 다시 읽는다', async () => {
  github.push('회사/기록/1.md', () => '새로 쓴 낱말');
  github.push('회사/새 글.md', () => '새로 생긴 낱말');
  github.remove('회사/기록/2.md');
  await eventually(async () => {
    expect(await paths('낱말')).toEqual(['회사/기록/1.md', '회사/새 글.md']);
    expect(await paths('기록 2번')).not.toContain('회사/기록/2.md');
  });
  expect(await paths('기록 1번')).not.toContain('회사/기록/1.md');
});

test('단축키로 열고 키보드로 골라 문서를 연다', async () => {
  await page.keyboard.press('Control+k');
  const input = page.getByLabel('검색어');
  await input.fill('채용');
  const results = page.getByRole('list', { name: '검색 결과' }).getByRole('link');
  await eventually(async () => expect(await results.count()).toBe(2));
  expect(await results.nth(1).locator('mark').allTextContents()).toEqual(['채용']);
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'] });
  await input.fill('없는말');
  await page.getByText('찾은 문서가 없습니다').waitFor();
  await input.fill('채용');
  await eventually(async () => expect(await results.count()).toBe(2));
  await input.press('Enter');
  await page.getByLabel('문서 내용').getByText('봄에 두 명').waitFor();
  expect(new URL(page.url()).searchParams.get('doc')).toBe('회사/인사/채용 계획.md');
});

test('찾은 낱말만 굵게 나눈다', () => {
  expect(searchTerms('  A  a 나 ')).toEqual(['a', '나']);
  expect(splitMatches('가.나 A가', ['.', 'a'])).toEqual([
    { text: '가', match: false },
    { text: '.', match: true },
    { text: '나 ', match: false },
    { text: 'A', match: true },
    { text: '가', match: false },
  ]);
});
