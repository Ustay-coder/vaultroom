import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

const system = '/usr/bin/google-chrome';
const DOC = '회사/회의록.md';
let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let page: Page;
let client: Client;
let token: string;

beforeAll(async () => {
  github = await startFakeGitHub({
    [DOC]: '# 회의록\n\n할 일 하나\n할 일 둘\n\n끝\n',
    '회사/긴 글.md': Array.from({ length: 1500 }, (_, n) => `줄 ${n + 1}`).join('\n'),
    '회사/목차.md': '[[회의록]]\n',
    '회사/빈 문서.md': '',
    '개인/비밀.md': '비밀',
  });
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token', VAULT_FOLDER: '회사', DEFAULT_DOC: DOC, SAVE_IDLE_MS: '60000', SAVE_MAX_WAIT_MS: '60000' });
  browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
  page = await (await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })).newPage();
  await page.goto(app.url);
  await page.getByLabel('이름', { exact: true }).fill('지안');
  await page.getByLabel('접속 키').fill(ACCESS_KEY);
  await page.getByRole('button', { name: '들어가기' }).click();
  await page.getByLabel('문서 내용').waitFor();

  await page.getByRole('button', { name: '에이전트 연결' }).click();
  await page.getByLabel('에이전트 이름').fill('정리봇');
  await page.getByRole('button', { name: '토큰 만들기' }).click();
  await page.getByText('정리봇 (지안').waitFor();
  token = await copied('토큰 복사');
  expect(token).toMatch(/^vr_\S+$/);
  expect(await copied('명령 복사')).toBe(`claude mcp add --transport http vaultroom ${app.url}/mcp --header "Authorization: Bearer ${token}"`);
  expect(await copied('설정 복사')).toBe(`[mcp_servers.vaultroom]\nurl = "${app.url}/mcp"\nbearer_token_env_var = "VAULTROOM_TOKEN"`);
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'] });
  await page.getByRole('button', { name: '닫기' }).click();
  client = await connect(token);
});
afterAll(async () => {
  await client?.close();
  await browser?.close();
  await app?.stop();
  github?.close();
});

/** 복사 버튼을 누르고, 안내가 뜬 뒤 클립보드에 든 글을 돌려준다. */
async function copied(name: string) {
  const button = page.getByRole('button', { name });
  await button.click();
  await button.locator('..').getByText('복사했습니다').waitFor();
  return page.evaluate<string>('navigator.clipboard.readText()');
}
async function connect(key: string) {
  const next = new Client({ name: 'test', version: '1' });
  await next.connect(new StreamableHTTPClientTransport(new URL(`${app.url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${key}` } } }));
  return next;
}
async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const texts = (result.content as { text: string }[]).map((part) => part.text);
  return { error: result.isError === true, texts, text: texts.join('\n') };
}

test('도구를 보여 주고, 보여 주는 폴더의 문서만 찾고 읽는다', async () => {
  expect((await client.listTools()).tools.map((tool) => tool.name).toSorted()).toEqual(['create_doc', 'edit_doc', 'list_docs', 'read_doc', 'rename_doc', 'search_docs']);
  expect((await call('list_docs')).text.split('\n').toSorted()).toEqual(['회사/긴 글.md', '회사/목차.md', '회사/빈 문서.md', DOC].toSorted());
  await vi.waitFor(async () => expect((await call('search_docs', { query: '할 일' })).text).toMatch(/^회사\/회의록\.md\n/), { timeout: 15_000 });
  expect((await call('read_doc', { path: '회의록' })).texts).toEqual([`${DOC} (전체 7줄)`, github.read(DOC)]);
  const long = await call('read_doc', { path: '회사/긴 글.md' });
  expect(long.texts[0]).toContain('1~1000줄, 이어 읽으려면 offset 1001');
  expect((await call('read_doc', { path: '긴 글', offset: 1001 })).texts[1]!.split('\n')).toHaveLength(500);
  for (const path of ['개인/비밀.md', '비밀', '../개인/비밀']) expect(await call('read_doc', { path })).toMatchObject({ error: true });
  expect(await call('create_doc', { path: '개인/새 글.md', content: 'x' })).toMatchObject({ error: true });
});

test('사람이 쓰고 있는 글을 읽고, 고친 내용이 그 화면에 바로 보이고 커밋된다', async () => {
  const editor = page.getByLabel('문서 내용');
  await editor.getByText('끝', { exact: true }).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' 쓰는 중');
  await vi.waitFor(async () => expect((await call('read_doc', { path: DOC })).texts[1]).toContain('끝 쓰는 중'));
  expect(github.read(DOC)).not.toContain('쓰는 중');

  const edited = await call('edit_doc', { path: DOC, old_text: '할 일 하나', new_text: '~~할 일 하나~~ 끝냄' });
  expect(edited).toMatchObject({ error: false, text: `${DOC}: 고치고 저장소에 커밋했습니다` });
  await editor.getByText('끝냄').waitFor();
  await page.keyboard.type('!'); // 사람의 커서는 제자리에 있다.
  await editor.getByText('끝 쓰는 중!').waitFor();
  expect(github.read(DOC)).toBe('# 회의록\n\n~~할 일 하나~~ 끝냄\n할 일 둘\n\n끝 쓰는 중\n');
  expect(github.commits.at(-1)!.message).toMatch(/편집: 지안, 정리봇 \(지안의 에이전트\)/);
});

test('고칠 곳이 분명하지 않으면 고치지 않는다', async () => {
  const before = (await call('read_doc', { path: DOC })).texts[1];
  expect((await call('edit_doc', { path: DOC, old_text: '없는 글', new_text: 'x' })).text).toContain('문서에 없습니다');
  expect((await call('edit_doc', { path: DOC, old_text: '할 일', new_text: 'x' })).text).toContain('2곳');
  expect((await call('read_doc', { path: DOC })).texts[1]).toBe(before);
  await call('edit_doc', { path: DOC, old_text: '할 일', new_text: '일감', replace_all: true });
  expect((await call('read_doc', { path: DOC })).texts[1]).toBe(before!.replaceAll('할 일', '일감'));
});

test('새 문서를 만들고, 끝에 붙이고, 이름을 바꾸면 링크도 고친다', async () => {
  expect(await call('create_doc', { path: '회사/새 글', content: '첫 줄\n' })).toMatchObject({ error: false });
  expect(github.read('회사/새 글.md')).toBe('첫 줄\n');
  expect(await call('create_doc', { path: '회사/새 글.md', content: '덮어쓰기' })).toMatchObject({ error: true });
  await call('edit_doc', { path: '새 글', old_text: '', new_text: '둘째 줄\n' });
  expect(github.read('회사/새 글.md')).toBe('첫 줄\n둘째 줄\n');
  await call('edit_doc', { path: '빈 문서', old_text: '', new_text: '채움' });
  expect(github.read('회사/빈 문서.md')).toBe('채움');
  expect((await call('rename_doc', { path: DOC, new_path: '회사/주간 회의.md' })).text).toContain('링크를 고친 문서: 1개');
  expect(github.read('회사/목차.md')).toBe('[[주간 회의]]\n');
});

test('좁은 화면에서도 명령이 잘리지 않고, 복사가 막히면 글을 선택해 둔다', async () => {
  const phone = await (await browser.newContext({ viewport: { width: 390, height: 664 } })).newPage();
  await phone.addInitScript("Object.defineProperty(navigator, 'clipboard', { value: undefined })");
  await phone.goto(app.url);
  await phone.getByLabel('이름', { exact: true }).fill('하늘');
  await phone.getByLabel('접속 키').fill(ACCESS_KEY);
  await phone.getByRole('button', { name: '들어가기' }).click();
  await phone.getByRole('button', { name: '문서 목록' }).click();
  await phone.getByRole('button', { name: '에이전트 연결' }).click();
  await phone.getByLabel('에이전트 이름').fill('휴대폰봇');
  await phone.getByRole('button', { name: '토큰 만들기' }).click();
  await phone.getByRole('button', { name: '명령 복사' }).waitFor();
  expect(await phone.locator('#agents-dialog > div, #agents-dialog section, #agents-dialog pre').evaluateAll((all) => all.filter((el) => el.scrollWidth > el.clientWidth).length)).toBe(0);
  await phone.getByRole('button', { name: '명령 복사' }).click();
  await phone.getByText('복사하지 못했습니다').waitFor();
  expect(await phone.evaluate<string>('getSelection().toString()')).toMatch(/^claude mcp add .* --header "Authorization: Bearer vr_\S+"$/);
  await phone.getByRole('button', { name: '닫기' }).click();
  await phone.locator('#agent-setup pre').first().waitFor({ state: 'detached' });
  await phone.context().close();
});

test('토큰이 없거나 끊은 토큰으로는 접속할 수 없다', async () => {
  const status = (headers: Record<string, string>) => fetch(`${app.url}/mcp`, { method: 'POST', headers, body: '{}' }).then((res) => res.status);
  expect(await status({})).toBe(401);
  expect(await status({ Authorization: 'Bearer vr_x' })).toBe(401);
  expect((await fetch(`${app.url}/api/tokens`)).status).toBe(401);
  expect((await fetch(`${app.url}/api/docs`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(401);

  await page.getByRole('button', { name: '에이전트 연결' }).click();
  expect(await page.getByLabel('연결 방법').count()).toBe(1);
  expect(await page.getByLabel('연결 방법').isVisible()).toBe(false);
  await page.getByRole('button', { name: '정리봇 연결 끊기' }).click();
  await page.getByRole('button', { name: '정리봇 정말 끊기' }).click();
  await page.locator('#agents-list').getByText('정리봇 (지안').waitFor({ state: 'detached' });
  expect(await status({ Authorization: `Bearer ${token}` })).toBe(401);
});
