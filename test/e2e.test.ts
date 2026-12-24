import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

const ORIGINAL = `---
tags: [회의, 채용]
---
# 회의록

[[2026 채용 계획|채용 계획]]과 [[온보딩#첫 주]] 참고. ![[조직도.png|300]]

> [!warning] 주의
> 외부 공유 금지

* 항목 하나
* 항목_둘 ==강조== %%메모%% ^block-1

- [ ] 할 일 #태그
`;
const docs = ['동시.md', '충돌.md', '삭제.md', '장애.md', '재시작.md', '보기.md', '접속.md'];
const system = '/usr/bin/google-chrome';

let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let pages: Page[] = [];

beforeAll(async () => {
  github = await startFakeGitHub(Object.fromEntries(docs.map((d) => [d, ORIGINAL])));
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token' });
  browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  github?.close();
});
afterEach(async () => {
  await Promise.all(pages.map((p) => p.context().close()));
  pages = [];
});

async function join(name: string, doc: string) {
  const page = await (await browser.newContext()).newPage();
  pages.push(page);
  await page.goto(`${app.url}/?doc=${encodeURIComponent(doc)}`);
  await page.getByLabel('이름').fill(name);
  await page.getByLabel('접속 키').fill(ACCESS_KEY);
  await page.getByRole('button', { name: '들어가기' }).click();
  return page;
}
const editor = (page: Page) => page.getByLabel('문서 내용');
/** 보이는 글자를 눌러 그 줄 끝으로 간 다음 입력한다. */
async function typeAfter(page: Page, visible: string, text: string) {
  await editor(page).getByText(visible).first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text, { delay: 15 });
}
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

test('두 사람과 외부 커밋이 동시에 고쳐도 빠진 내용이 없고 나머지 원문은 그대로다', async () => {
  const [a, b] = await Promise.all([join('지안', '동시.md'), join('민수', '동시.md')]);
  await eventually(async () => expect(await a.locator('#people li').allTextContents()).toEqual(expect.arrayContaining(['지안', '민수'])));

  await Promise.all([
    typeAfter(a, '항목 하나', ' 지안이 쓴 글'),
    typeAfter(b, '외부 공유 금지', ' 민수가 쓴 글'),
    (async () => {
      await a.waitForTimeout(150);
      github.push('동시.md', (t) => t.replace('할 일 #태그', '할 일 #태그 에이전트가 쓴 글'));
    })(),
  ]);

  const expected = ORIGINAL.replace('항목 하나', '항목 하나 지안이 쓴 글')
    .replace('외부 공유 금지', '외부 공유 금지 민수가 쓴 글')
    .replace('할 일 #태그', '할 일 #태그 에이전트가 쓴 글');
  await eventually(() => expect(github.read('동시.md')).toBe(expected));
  for (const page of [a, b]) {
    for (const part of ['지안이 쓴 글', '민수가 쓴 글', '에이전트가 쓴 글']) await editor(page).getByText(part).waitFor();
    await page.getByText('저장됨').waitFor();
  }
  const messages = github.commits.map((c) => c.message).join('\n');
  expect(messages).toContain('지안');
  expect(messages).toContain('민수');
});

test('들어온 사람은 먼저 있던 사람을 바로 보고, 한 사람이 나가도 남은 사람은 그대로 보인다', async () => {
  const people = (page: Page) => page.locator('#people li').allTextContents().then((names) => names.sort());
  const soon = { timeout: 4000, interval: 50 }; // 클라이언트의 15초 주기 갱신에 기대지 않는다.
  const a = await join('지안', '접속.md');
  await editor(a).waitFor();
  const b = await join('민수', '접속.md');
  await editor(b).waitFor();
  for (const page of [a, b]) await vi.waitFor(async () => expect(await people(page)).toEqual(['민수', '지안']), soon);
  const c = await join('하늘', '접속.md');
  await vi.waitFor(async () => expect(await people(c)).toEqual(['민수', '지안', '하늘']), soon);
  await c.close();
  for (const page of [a, b]) await vi.waitFor(async () => expect(await people(page)).toEqual(['민수', '지안']), soon);
  await a.waitForTimeout(1000);
  for (const page of [a, b]) expect(await people(page)).toEqual(['민수', '지안']);
});

test('같은 자리를 고치면 두 내용을 모두 남기고 화면에 알린다', async () => {
  const page = await join('지안', '충돌.md');
  await editor(page).getByText('외부 공유 금지').dblclick({ position: { x: 5, y: 5 } });
  await page.keyboard.type('내부');
  github.push('충돌.md', (t) => t.replace('외부 공유 금지', '팀외 공유 금지'));
  await page.getByText('두 내용을 모두 남겼습니다').waitFor();
  await eventually(() => {
    expect(github.read('충돌.md')).toContain('내부');
    expect(github.read('충돌.md')).toContain('팀외');
  });
  await page.getByRole('button', { name: '확인했습니다' }).click();
  await page.getByText('두 내용을 모두 남겼습니다').waitFor({ state: 'hidden' });
});

test('저장소에서 지워진 문서는 다시 만들기를 눌러야 저장된다', async () => {
  const page = await join('지안', '삭제.md');
  await editor(page).waitFor();
  github.remove('삭제.md');
  await page.getByText('이 문서가 삭제됐습니다').waitFor();
  await page.waitForTimeout(1500);
  expect(github.read('삭제.md')).toBeUndefined();
  await page.getByRole('button', { name: '이 내용으로 다시 만들기' }).click();
  await eventually(() => expect(github.read('삭제.md')).toBe(ORIGINAL));
});

test('GitHub가 멈춘 동안 쓴 글은 복구된 뒤 저장된다', async () => {
  const page = await join('지안', '장애.md');
  await editor(page).waitFor();
  github.setDown(true);
  await typeAfter(page, '항목 하나', ' 장애 중에 쓴 글');
  await page.getByText('저장소 오류').waitFor();
  github.setDown(false);
  await eventually(() => expect(github.read('장애.md')).toBe(ORIGINAL.replace('항목 하나', '항목 하나 장애 중에 쓴 글')));
});

test('원문 기호를 숨겨 보여 주고 체크 상자를 눌러 고칠 수 있다', async () => {
  const page = await join('지안', '보기.md');
  await editor(page).waitFor();
  const shown = await editor(page).innerText();
  expect(shown).toContain('채용 계획과 ');
  expect(shown).not.toContain('[[2026');
  expect(shown).toContain('조직도.png');
  expect(await page.locator('#people li').allTextContents()).toEqual(['지안']);
  await page.getByRole('checkbox', { name: '할 일 완료' }).click();
  await eventually(() => expect(github.read('보기.md')).toBe(ORIGINAL.replace('- [ ]', '- [x]')));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'] });
});

test('로그인하지 않은 요청과 다른 사이트의 요청을 막는다', async () => {
  expect((await fetch(`${app.url}/ws/${encodeURIComponent('동시.md')}`, { headers: { upgrade: 'websocket' } }).catch(() => ({ status: 401 }))).status).toBe(401);
  expect((await fetch(`${app.url}/api/session`, { headers: { cookie: 'vaultroom_session=x.9999999999.00' } })).status).toBe(401);
  expect((await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ name: 'x', key: 'wrong' }) })).status).toBe(401);
  expect((await fetch(`${app.url}/api/login`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
});

// 앱을 다시 띄우므로 마지막에 둔다.
test('저장하기 전에 서버가 강제로 꺼져도 쓴 글이 남는다', async () => {
  const page = await join('지안', '재시작.md');
  await editor(page).waitFor();
  github.setDown(true);
  await typeAfter(page, '항목 하나', ' 꺼지기 전에 쓴 글');
  const second = await join('민수', '재시작.md');
  await editor(second).getByText('꺼지기 전에 쓴 글').waitFor();
  await app.stop();
  await Promise.all(pages.map((p) => p.context().close()));
  pages = [];
  github.setDown(false);
  expect(github.read('재시작.md')).toBe(ORIGINAL);

  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token' }, app.data);
  const again = await join('지안', '재시작.md');
  await editor(again).getByText('꺼지기 전에 쓴 글').waitFor();
  await eventually(() => expect(github.read('재시작.md')).toBe(ORIGINAL.replace('항목 하나', '항목 하나 꺼지기 전에 쓴 글')));
});
