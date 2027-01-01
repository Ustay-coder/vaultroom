import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { nameDate, plainText, searchTerms, splitMatches, type SearchResult } from '../src/shared/search.ts';
import type { GitHubRepo } from '../src/worker/repo.ts';
import { SearchIndex } from '../src/worker/search.ts';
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
    '회사/주간/2026-12-07 주간회의.md': '# 주간회의\n\n- [ ] **예산표** 확인\n',
    '회사/주간/20261221 주간회의.md': '| 항목 | 값 |\n| --- | --- |\n| [[재무/예산표|올해 예산표]] | ==확정== |\n',
    '회사/주간/2026-12-14 주간회의.md': `${'앞 글. '.repeat(30)}[표](https://example.com/예산표)\n`,
    '회사/주간/주간회의 안내.md': '예산표',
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

test('이름에 날짜가 든 문서는 최신부터, 미리보기는 기호 없이 보여 준다', async () => {
  const { found, total } = await search('주간회의 예산표');
  expect(total).toBe(4);
  expect(found.map(({ path, excerpt }) => [path.split('/').at(-1), excerpt])).toEqual([
    ['20261221 주간회의.md', '항목 값 올해 예산표 확정'],
    ['2026-12-14 주간회의.md', expect.stringMatching(/^….*예산표\)$/)],
    ['2026-12-07 주간회의.md', '주간회의 예산표 확인'],
    ['주간회의 안내.md', '예산표'],
  ]);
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

test('이름을 바꾼 문서와 폴더를 바로 새 이름으로 찾는다', async () => {
  const send = async (method: 'post' | 'patch', url: string, data: object) => expect((await page.request[method](`${app.url}${url}`, { data })).ok()).toBe(true);
  await eventually(async () => expect((await search('기록')).state).toBe('ready'));
  await send('patch', '/api/docs', { path: '회사/기록/3.md', to: '회사/기록/분기 보고.md' });
  expect(await paths('분기 보고')).toEqual(['회사/기록/분기 보고.md']);
  expect(await paths('기록 3번')).not.toContain('회사/기록/3.md');
  await send('patch', '/api/folders', { path: '회사/기록', to: '회사/보관함' });
  expect((await search('보관함')).total).toBe(119);
  expect(await paths('보관함 분기')).toEqual(['회사/보관함/분기 보고.md']);

  // 색인이 아직 모르는 새 문서는 바로 못 찾아도 읽는 중이라고 알린다.
  github.push('회사/막 만든 글.md', () => '내용');
  await send('patch', '/api/docs', { path: '회사/막 만든 글.md', to: '회사/고친 제목.md' });
  const { found, state } = await search('고친 제목');
  expect(found.length || state).not.toBe('ready');
  await eventually(async () => expect(await paths('고친 제목')).toEqual(['회사/고친 제목.md']));
});

test('색인을 맞추는 사이에 이름을 바꿔도 옛 이름이 되살아나지 않는다', async () => {
  const db = new DatabaseSync(':memory:');
  const exec = (query: string, ...values: string[]) => {
    const rows = db.prepare(query).all(...values);
    return { toArray: () => rows, one: () => rows[0] };
  };
  const treeOf = (path: string) => ({ commit: path, hidden: [], entries: [{ path, mode: '100644', type: 'blob', sha: 's' }] });
  const trees: ((path: string) => void)[] = [];
  const reads: (() => void)[] = [];
  const index = new SearchIndex(
    { sql: { exec }, kv: { get: () => '', put: () => {} } } as unknown as DurableObjectStorage,
    '',
    { texts: () => new Promise((resolve) => reads.push(() => resolve(['내용']))) } as unknown as GitHubRepo,
    () => new Promise((resolve) => trees.push((path) => resolve(treeOf(path)))),
    () => true,
  );
  const names = () => index.find('내용').found.map((f) => f.path);
  index.refresh();
  trees[0]!('가.md');
  await vi.waitFor(() => expect(reads).toHaveLength(1));
  index.moved({ from: '가.md', to: '나.md' }, ['가.md']); // 내용을 읽는 사이
  reads[0]!();
  await vi.waitFor(() => expect(trees).toHaveLength(2));
  expect(index.find('내용')).toMatchObject({ found: [], state: 'reading' });
  index.moved({ from: '나.md', to: '다.md' }, ['나.md']); // 목록을 읽는 사이
  trees[1]!('나.md');
  await vi.waitFor(() => expect(trees).toHaveLength(3));
  trees[2]!('다.md');
  await vi.waitFor(() => expect(reads).toHaveLength(2));
  reads[1]!();
  await vi.waitFor(() => expect(names()).toEqual(['다.md']));
  expect(index.find('다').state).toBe('ready');
});

test('단축키로 열고 키보드로 골라 문서를 연다', async () => {
  await page.keyboard.press('Control+k');
  const input = page.getByLabel('검색어');
  await input.fill('채용');
  const results = page.getByRole('list', { name: '검색 결과' }).getByRole('link');
  await eventually(async () => expect(await results.count()).toBe(2));
  expect(await results.nth(1).locator('mark').allTextContents()).toEqual(['채용']);
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'] });
  await input.fill('기록');
  await page.getByText(/찾은 문서 1\d\d개 가운데 50개만 보입니다/).waitFor();
  expect(await results.count()).toBe(50);
  await input.fill('없는말');
  await page.getByText('찾은 문서가 없습니다').waitFor();
  await input.fill('채용');
  await eventually(async () => expect(await results.count()).toBe(2));
  await input.press('Enter');
  await page.getByLabel('문서 내용').getByText('봄에 두 명').waitFor();
  expect(new URL(page.url()).searchParams.get('doc')).toBe('회사/인사/채용 계획.md');
});

test('맥에서는 ⌘K로 열고 본문에 쓰는 Ctrl K는 건드리지 않는다', async () => {
  const userAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';
  const mac = await (await browser.newContext({ storageState: await page.context().storageState(), userAgent })).newPage();
  await mac.goto(app.url);
  await mac.getByLabel('문서 내용').waitFor();
  await mac.getByText('⌘K').waitFor();
  expect(await mac.locator('#save').getAttribute('data-tooltip')).toContain('⌘S');
  await mac.keyboard.press('Control+k');
  expect(await mac.getByLabel('검색어').isVisible()).toBe(false);
  await mac.keyboard.press('Meta+k');
  await mac.getByLabel('검색어').waitFor();
  await mac.context().close();
});

test('이름에 적힌 여러 꼴의 날짜를 읽는다', () => {
  expect(['2026-12-07 회의', '회의 2026.1.5', '20261207_1', '261207 회의', '202612 정산', '2026년 3월 2일', '2026-12 정산'].map(nameDate)).toEqual(['20261207', '20260105', '20261207', '20261207', '20261200', '20260302', '20261200']);
  expect(['회의', '2026 계획', '2026-123', '제품 123456', '20269999'].map(nameDate)).toEqual(['', '', '', '', '']);
});

test('글은 남기고 마크다운 기호만 뺀다', () => {
  expect(plainText('# 제목\n> [!info] 안내\n> - [x] [[가/나|나]] `코드`\n1. [글](나.md) *기울임* 3 * 4 * 5')).toBe('제목\n 안내\n나 코드\n글 기울임 3 * 4 * 5');
  expect(plainText('snake_case__name a|b C# 5 > 3')).toBe('snake_case__name a|b C# 5 > 3');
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
