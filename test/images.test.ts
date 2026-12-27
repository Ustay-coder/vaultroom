import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { newImagePath } from '../src/shared/path.ts';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

const system = '/usr/bin/google-chrome';
const DOC = '회사/팀/회의록.md';
let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let page: Page;
let png: Buffer;

beforeAll(async () => {
  github = await startFakeGitHub({ [DOC]: '---\ntags: [회의]\n---\n첫 줄\n\n끝 줄\n', '개인/겹침.png': '개인 그림', '회사/a/둘.svg': '<svg/>', '회사/b/둘.svg': '<svg />' });
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token', VAULT_FOLDER: '회사', DEFAULT_DOC: DOC });
  browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
  page = await (await browser.newContext()).newPage();
  await page.setContent('<div style="width:200px;height:80px;background:#4f46b8"></div>');
  png = await page.locator('div').screenshot();
  await page.goto(app.url);
  await page.getByLabel('이름', { exact: true }).fill('지안');
  await page.getByLabel('접속 키').fill(ACCESS_KEY);
  await page.getByRole('button', { name: '들어가기' }).click();
  await editor().waitFor();
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  github?.close();
});

const editor = () => page.getByLabel('문서 내용');
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 100 });
const pick = (name: string, buffer: Buffer, mimeType = 'image/png') => page.locator('#image-file').setInputFiles({ name, mimeType, buffer });
/** 브라우저가 실제로 보내는 것과 같은 붙여넣기, 끌어다 놓기 이벤트를 만든다. */
const send = (kind: 'paste' | 'drop', name: string, text = '') =>
  editor().evaluate(
    (element, { kind, name, text, bytes }) => {
      const { DataTransfer, ClipboardEvent, DragEvent } = globalThis as any; // 브라우저에서 실행된다.
      const data = new DataTransfer();
      data.items.add(new File([new Uint8Array(bytes)], name, { type: 'image/png' }));
      if (text) data.setData('text/plain', text);
      const { left, bottom } = [...element.querySelectorAll('.cm-line')].find((line) => line.textContent === '끝 줄')?.getBoundingClientRect() ?? { left: 0, bottom: 0 };
      const init = { bubbles: true, cancelable: true };
      element.dispatchEvent(kind === 'paste' ? new ClipboardEvent('paste', { ...init, clipboardData: data }) : new DragEvent('drop', { ...init, dataTransfer: data, clientX: left + 1, clientY: bottom - 5 }));
    },
    { kind, name, text, bytes: [...png] },
  );

test('붙여 넣은 그림을 저장소에 올리고 그 자리에 보여 준다', async () => {
  await editor().getByText('첫 줄').click();
  await page.keyboard.press('End');
  await send('paste', 'image.png');
  const image = editor().locator('img.vr-image');
  await eventually(async () => expect(await image.evaluateAll((all) => all.map((i) => (i as any).naturalWidth))).toEqual([200]));
  expect(github.bytes('회사/팀/attachments/회의록.png').equals(png)).toBe(true);
  expect(github.commits.find((c) => c.path.endsWith('회의록.png'))!.message).toBe('회사/팀/attachments/회의록.png 추가\n\n편집: 지안');
  await page.keyboard.type('이어 쓴 글');
  await eventually(() => expect(github.read(DOC)).toBe('---\ntags: [회의]\n---\n첫 줄\n![[회의록.png]]\n이어 쓴 글\n\n끝 줄\n'));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'] });
});

test('같은 그림은 다시 올리지 않고, 끌어다 놓은 자리에 넣는다', async () => {
  const before = github.paths().length;
  await send('drop', '다른 이름.png');
  await eventually(() => expect(github.read(DOC)).toMatch(/!\[\[회의록\.png\]\]\n?끝 줄|끝 줄\n!\[\[회의록\.png\]\]/));
  expect(github.paths().length).toBe(before);
});

test('이름이 겹치면 번호를 붙이고, 이름으로 못 가리키는 그림은 경로로 쓴다', async () => {
  await pick('겹침.png', Buffer.concat([png, Buffer.from('x')]));
  await eventually(() => expect(github.read(DOC)).toContain('![[겹침 2.png]]'));
  expect(github.paths()).toContain('회사/팀/attachments/겹침 2.png');
  await pick('x.svg', Buffer.from('<svg />'), 'image/svg+xml');
  await eventually(() => expect(github.read(DOC)).toContain('![[회사/b/둘.svg]]'));
  expect(github.read(DOC)).toMatch(/^---\ntags: \[회의\]\n---\n/);
});

test('글과 함께 복사한 그림은 글로 붙여 넣고, 그림이 아니거나 큰 파일은 이유를 알린다', async () => {
  const before = github.paths().length;
  await editor().getByText('이어 쓴 글').click();
  await page.keyboard.press('End');
  await send('paste', 'image.png', ' 표의 글');
  await editor().getByText('이어 쓴 글 표의 글').waitFor();
  await pick('문서.heic', Buffer.from('x'));
  await page.getByText('문서.heic: PNG, JPG').waitFor();
  await pick('큰 그림.png', Buffer.alloc(10_000_001));
  await page.getByText('큰 그림.png: 10MB까지').waitFor();
  const post = (query: string, data: Buffer) => page.request.post(`${app.url}/api/images?${query}`, { data }).then((res) => res.status());
  expect(await post(new URLSearchParams({ doc: '개인/글.md', name: 'a.png' }).toString(), png)).toBe(409);
  expect(await post(new URLSearchParams({ doc: DOC, name: 'a.png' }).toString(), Buffer.alloc(10_000_001))).toBe(413);
  expect((await fetch(`${app.url}/api/images?doc=x&name=a.png`, { method: 'POST', body: 'x' })).status).toBe(401);
  expect(github.paths().length).toBe(before);
});

test('본문을 누르지 않고 넣은 그림은 문서 끝에, 줄 가운데서 넣은 그림은 그 줄 아래에 둔다', async () => {
  const path = '회사/제목.md';
  github.push(path, () => '# 큰 제목\n\n| 칸 |\n| --- |\n| 값 |\n\n본문 글\n마지막');
  await page.goto(`${app.url}/?doc=${encodeURIComponent(path)}`);
  await editor().getByText('마지막').waitFor();
  await pick('끝.png', Buffer.concat([png, Buffer.from('끝')]));
  await eventually(() => expect(github.read(path)).toBe('# 큰 제목\n\n| 칸 |\n| --- |\n| 값 |\n\n본문 글\n마지막\n![[끝.png]]\n'));

  await editor().getByText('본문 글').click();
  await page.keyboard.press('Home');
  await page.keyboard.press('ArrowRight');
  await pick('가운데.png', Buffer.concat([png, Buffer.from('가운데')]));
  await eventually(() => expect(github.read(path)).toContain('본문 글\n![[가운데.png]]\n\n마지막'));

  await editor().getByText('| 값 |').click();
  await page.keyboard.press('End');
  await page.keyboard.press('ArrowLeft');
  await pick('칸.png', Buffer.concat([png, Buffer.from('칸')]));
  await eventually(() => expect(github.read(path)).toContain('| 값 ![[칸.png]]|\n'));

  await editor().getByText('큰 제목').click();
  await page.keyboard.press('Home');
  await pick('위.png', Buffer.concat([png, Buffer.from('위')]));
  await eventually(() => expect(github.read(path)).toMatch(/^!\[\[위\.png\]\]\n# 큰 제목\n/));
});

test('그림 경로를 정한다', () => {
  const free = () => false;
  expect(newImagePath('a/글.md', './attachments', '../../나쁜:이름.PNG', free)).toBe('a/attachments/나쁜 이름.png');
  expect(newImagePath('a/글.md', './', '그림.png', free)).toBe('a/그림.png');
  expect(newImagePath('a/글.md', '공용/그림', 'image.png', free)).toBe('공용/그림/글.png');
  expect(newImagePath('글.md', '', '.숨김.png', free)).toBe('숨김.png');
  expect(newImagePath('글.md', '', '실행.html', free)).toBeNull();
});
