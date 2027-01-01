import { existsSync } from 'node:fs';
import { chromium, type Browser, type Page, type WebSocketRoute } from 'playwright';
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
const docs = ['동시.md', '충돌.md', '삭제.md', '장애.md', '재시작.md', '보기.md', '접속.md', '끊김.md', '보관.md'];
const system = '/usr/bin/google-chrome';

let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;
let pages: Page[] = [];

beforeAll(async () => {
  github = await startFakeGitHub({
    ...Object.fromEntries(docs.map((d) => [d, ORIGINAL])),
    '장애 뒤.md': '복구 뒤에 보이는 글\n',
    '큰 글.md': 'x'.repeat(1_000_001),
    '.obsidian/숨김.md': '설정',
    '인사/채용.md': '# 채용\n\n[[온보딩]]\n',
    '인사/온보딩.md': '# 온보딩\n\n먼저 [[채용]]을 읽는다. ![](../그림/조직도.png)\n',
    '홈.md': '채용은 [[채용|여기]]와 [문서](인사/채용.md)\n',
    '그림/조직도.png': 'png',
    '팀/계획.md': '# 계획\n\n[[팀/기록/1월]] ![](그림/표.png)\n',
    '팀/기록/1월.md': '# 1월\n\n[계획](../계획.md)\n',
    '팀/그림/표.png': 'png',
    '팀/.숨김': '함께 간다',
    '팀원.md': '[[팀/계획]] [[1월]]\n',
    '그림/도표.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="200"><rect width="400" height="200" fill="#4f46b8"/></svg>',
    '그림/위험.html': '<script>alert(1)</script>',
    '안내/시작.md': `# 시작\n\n![[도표.svg|200]]\n\n![설명](../그림/도표.svg)\n\n[[길잡이#둘째 절|길잡이로]] [같은 글](길잡이.md) [위험](javascript:alert(1))\n\n[[아직 없음]]\n`,
    '안내/길잡이.md': `# 길잡이\n${'\n글\n'.repeat(80)}\n## 둘째 절\n\n도착\n${'\n글\n'.repeat(40)}`,
  });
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

async function join(name: string, doc: string, prepare?: (page: Page) => Promise<unknown>, url = app.url) {
  const page = await (await browser.newContext()).newPage();
  await prepare?.(page);
  pages.push(page);
  await page.goto(`${url}/?doc=${encodeURIComponent(doc)}`);
  await page.getByLabel('이름', { exact: true }).fill(name);
  await page.getByLabel('접속 키').fill(ACCESS_KEY);
  await page.getByRole('button', { name: '들어가기' }).click();
  return page;
}
const editor = (page: Page) => page.getByLabel('문서 내용');
const more = (page: Page) => page.getByRole('button', { name: '더보기' });
/** 더보기 메뉴에서 고른다. */
async function choose(page: Page, item: string) {
  await more(page).click();
  await page.getByRole('menuitem', { name: item, exact: true }).click();
}
/** 보이는 글자를 눌러 그 줄 끝으로 간 다음 입력한다. */
async function typeAfter(page: Page, visible: string, text: string) {
  await editor(page).getByText(visible).first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(text, { delay: 15 });
}
const eventually = <T>(check: () => T | Promise<T>) => vi.waitFor(check, { timeout: 15_000, interval: 100 });

test('두 사람과 외부 커밋이 동시에 고쳐도 빠진 내용이 없고 나머지 원문은 그대로다', async () => {
  const [a, b] = await Promise.all([join('지안', '동시.md'), join('민수', '동시.md')]);
  await eventually(async () => expect(await a.locator('#people .name').allTextContents()).toEqual(expect.arrayContaining(['지안', '민수'])));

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
  const people = (page: Page) => page.locator('#people .name').allTextContents().then((names) => names.sort());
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

test('마지막으로 고친 사람과 시각을 문서 위에 보여 준다', async () => {
  const edited = (page: Page) => page.locator('#edited');
  const shows = (page: Page, text: string) => eventually(async () => expect(await edited(page).textContent()).toBe(`마지막 수정: ${text}`));
  github.push('수정/기록.md', () => '# 기록\n\n처음\n');
  github.push('수정/목차.md', () => '[[기록]]\n');
  const [a, b] = await Promise.all([join('지안', '수정/기록.md'), join('민수', '수정/기록.md')]);
  for (const page of [a, b]) await shows(page, '외부 사람, 방금');

  await typeAfter(a, '처음', ' 하나');
  await shows(b, '지안, 저장 전');
  for (const page of [a, b]) await shows(page, '지안, 방금');
  github.push('수정/기록.md', (t) => `${t}\n밖에서\n`);
  await shows(a, '외부 사람, 방금');
  await typeAfter(b, '처음', ' 둘');
  await shows(a, '민수, 방금');

  // 이름을 바꾸는 일은 글을 고친 일로 치지 않는다. 처음 여는 문서도 옮기기 전 기록을 찾는다.
  const cookie = (await a.context().cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
  const body = JSON.stringify({ path: '수정/기록.md', to: '수정/새 기록.md' });
  expect((await fetch(`${app.url}/api/docs`, { method: 'PATCH', headers: { cookie, origin: app.url }, body })).status).toBe(200);
  await a.getByText('수정/새 기록', { exact: true }).waitFor();
  await shows(a, '민수, 방금');
  await shows(await join('하늘', '수정/목차.md'), '외부 사람, 방금');
});

test('같은 자리를 고치면 두 줄로 남기고, 어디가 겹쳤는지 보여 주고, 고른 글만 남긴다', async () => {
  const page = await join('지안', '충돌.md');
  await editor(page).getByText('외부 공유 금지').dblclick({ position: { x: 40, y: 12 } });
  await page.keyboard.type('내부');
  github.push('충돌.md', (t) => t.replace('외부 공유 금지', '팀외 공유 금지'));
  const mate = await join('민수', '충돌.md');
  for (const each of [page, mate]) {
    await each.getByText('두 글을 모두 남겼습니다').waitFor();
    expect(await each.locator('#overlaps .side').allTextContents()).toEqual([
      expect.stringMatching(/^지안 \(웹에서 고침\).*내부/),
      expect.stringMatching(/^외부 사람 \(밖에서 고침\).*팀외/),
    ]);
    expect(await each.locator('.vr-overlap').allTextContents()).toEqual([expect.stringContaining('내부'), expect.stringContaining('팀외')]);
  }
  const line = ORIGINAL.split('\n').find((each) => each.includes('외부 공유 금지'))!;
  const [ours, theirs] = [line.replace('외부', '내부'), line.replace('외부', '팀외')];
  await eventually(() => expect(github.read('충돌.md')).toBe(ORIGINAL.replace(line, `${ours}\n${theirs}`)));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.overlap.png` });

  // 둘이 함께 서로 다른 글을 골라도 한쪽은 남는다.
  const buttons = await Promise.all([page, mate].map((each, i) => each.locator('#overlaps .side button').nth(i).elementHandle()));
  await Promise.all(buttons.map((button) => button!.evaluate((element) => (element as unknown as { click(): void }).click())));
  for (const each of [page, mate]) await each.locator('#overlaps').waitFor({ state: 'hidden' });
  await eventually(() => expect([ours, theirs].map((kept) => ORIGINAL.replace(line, kept))).toContain(github.read('충돌.md')));

  // 본문에서 한쪽을 손으로 지워도 안내가 사라진다.
  const kept = github.read('충돌.md')!.split('\n').find((each) => each.includes('공유 금지'))!;
  await typeAfter(page, '공유 금지', ' 웹');
  github.push('충돌.md', (t) => t.replace(kept, `${kept} 밖`));
  await mate.getByText('두 글을 모두 남겼습니다').waitFor();
  await editor(mate).getByText('공유 금지 밖').click({ clickCount: 3 });
  await mate.keyboard.press('Backspace');
  for (const each of [page, mate]) await each.locator('#overlaps').waitFor({ state: 'hidden' });
  await eventually(() => expect(github.read('충돌.md')).toBe(ORIGINAL.replace(line, `${kept} 웹`)));
});

test('끊긴 채 쓴 글이 그사이 다른 사람이 쓴 글과 겹치면 붙이지 않고 두 줄로 남겨 알린다', async () => {
  const [a, b] = await Promise.all([join('지안', '끊김.md'), join('민수', '끊김.md')]);
  await Promise.all([a, b].map((page) => editor(page).getByText('외부 공유 금지').waitFor()));
  await a.context().setOffline(true);
  await editor(a).getByText('외부 공유 금지').dblclick({ position: { x: 40, y: 12 } });
  await a.keyboard.type('내부');
  await typeAfter(a, '항목 하나', ' 끊긴 채 쓴 글');
  await editor(b).getByText('외부 공유 금지').dblclick({ position: { x: 40, y: 12 } });
  await b.keyboard.type('팀외');
  await eventually(() => expect(github.read('끊김.md')).toContain('팀외'));
  expect(await editor(b).textContent()).not.toContain('내부');
  await a.context().setOffline(false);

  for (const page of [a, b]) {
    await page.getByText('두 글을 모두 남겼습니다').waitFor({ timeout: 15_000 });
    expect(await page.locator('#overlaps .side').allTextContents()).toEqual([
      expect.stringMatching(/^민수 \(그사이 고침\).*팀외/),
      expect.stringMatching(/^지안 \(연결이 끊긴 동안 고침\).*내부/),
    ]);
  }
  const line = ORIGINAL.split('\n').find((each) => each.includes('외부 공유 금지'))!;
  const merged = ORIGINAL.replace('항목 하나', '항목 하나 끊긴 채 쓴 글');
  await eventually(() => expect(github.read('끊김.md')).toBe(merged.replace(line, `${line.replace('외부', '팀외')}\n${line.replace('외부', '내부')}`)));

  await a.locator('#overlaps .vr-outside button').click();
  await b.locator('#overlaps').waitFor({ state: 'hidden' });
  // 다시 이어진 뒤에도 평소처럼 함께 쓴다.
  await typeAfter(a, '항목 하나', ' 이어서');
  await editor(b).getByText('이어서').waitFor();
  await eventually(() => expect(github.read('끊김.md')).toBe(merged.replace(line, line.replace('외부', '내부')).replace('쓴 글', '쓴 글 이어서')));
});

test('끊긴 채 쓰고 창을 닫아도, 다시 열면 그사이 바뀐 글과 맞춰 보낸다', async () => {
  const open = (page: Page, doc: string) => page.goto(`${app.url}/?doc=${encodeURIComponent(doc)}`);
  const notice = (page: Page) => page.locator('#unsent');
  /** 끊긴 채 쓰고 창을 닫은 다음, 인터넷이 이어진 새 창을 준다. */
  const writeAndClose = async (page: Page, visible: string, text: string) => {
    const context = page.context();
    await context.setOffline(true);
    await typeAfter(page, visible, text);
    await page.getByText('쓴 글은 이 기기에 보관했습니다').waitFor();
    const next = await context.newPage();
    await page.close();
    await context.setOffline(false);
    return next;
  };
  const [a, b] = await Promise.all([join('지안', '보관.md'), join('민수', '보관.md')]);
  await Promise.all([a, b].map((page) => editor(page).getByText('외부 공유 금지').waitFor()));

  // 같은 문서를 다시 열면 바로 보내고, 겹친 곳은 두 줄로 남긴다.
  const second = await writeAndClose(a, '외부 공유 금지', ' 닫기 전에 쓴 글');
  await typeAfter(b, '외부 공유 금지', ' 그사이 쓴 글');
  await eventually(() => expect(github.read('보관.md')).toContain('그사이 쓴 글'));
  expect(github.read('보관.md')).not.toContain('닫기 전에');
  await open(second, '보관.md');
  await second.getByText('두 글을 모두 남겼습니다').waitFor();
  const line = ORIGINAL.split('\n').find((each) => each.includes('외부 공유 금지'))!;
  const both = ORIGINAL.replace(line, `${line} 그사이 쓴 글\n${line} 닫기 전에 쓴 글`);
  await eventually(() => expect(github.read('보관.md')).toBe(both));
  expect(await notice(second).isHidden()).toBe(true);

  // 다른 문서를 열면 알리고, 그사이 이름이 바뀌었어도 링크를 누르면 찾아가 보낸다.
  const third = await writeAndClose(second, '항목 하나', ' 또 쓴 글');
  await choose(b, '이름 바꾸기');
  await b.getByLabel('문서 이름').fill('보관 새 이름');
  await b.keyboard.press('Enter');
  await eventually(() => expect(github.read('보관 새 이름.md')).toBe(both));
  await open(third, '홈.md');
  await notice(third).getByRole('link', { name: '보관' }).click();
  await eventually(() => expect(github.read('보관 새 이름.md')).toBe(both.replace('항목 하나', '항목 하나 또 쓴 글')));
  expect(new URL(third.url()).searchParams.get('doc')).toBe('보관 새 이름.md');
  await open(third, '홈.md');
  await editor(third).waitFor();
  expect(await notice(third).isHidden()).toBe(true);

  // 원래 문서를 찾지 못하면 다른 문서에 섞지 않고 복사하게 한다.
  await open(third, '보관 새 이름.md');
  await editor(third).waitFor();
  const last = await writeAndClose(third, '항목_둘', ' 못 보낸 글');
  await open(last, '홈.md');
  await notice(last).waitFor();
  await last.evaluate(`new Promise((done) => {
    indexedDB.open('vaultroom').onsuccess = ({ target }) => {
      const store = target.result.transaction('unsent', 'readwrite').objectStore('unsent');
      store.getAll().onsuccess = ({ target }) => (store.put({ ...target.result[0], room: '없는 방' }).onsuccess = done);
    };
  }).then(() => null)`);
  await notice(last).getByRole('link', { name: '보관 새 이름' }).click();
  await notice(last).getByText('원래 문서를 찾지 못해').waitFor();
  expect(await notice(last).locator('pre').textContent()).toContain('못 보낸 글');
  expect(await editor(last).textContent()).not.toContain('못 보낸 글');
  await notice(last).getByRole('button', { name: '버리기' }).click();
  await notice(last).getByRole('button', { name: '정말 버리기' }).click();
  await notice(last).waitFor({ state: 'hidden' });
});

test('브라우저가 글을 보관하지 못하면 창을 닫지 말라고 알린다', async () => {
  const page = await join('지안', '접속.md', (each) => each.addInitScript('IDBFactory.prototype.open = () => { throw new Error("막힘"); }'));
  await editor(page).waitFor();
  await page.context().setOffline(true);
  await typeAfter(page, '항목 하나', ' 보관 못 함');
  await page.getByText('연결될 때까지 창을 닫지 마세요').waitFor();
  await page.context().setOffline(false);
  await eventually(() => expect(github.read('접속.md')).toContain('보관 못 함'));
});

test('새 문서를 만들면 본문을 누르지 않고 바로 쓸 수 있다', async () => {
  const page = await join('지안', '홈.md');
  await editor(page).waitFor();
  await page.getByRole('button', { name: '새 문서' }).click();
  await page.getByLabel('문서 이름').fill('바로 쓰기');
  await page.keyboard.press('Enter');
  await editor(page).getByText('여기에 쓰세요').waitFor();
  await page.keyboard.type('누르지 않고 쓴 글');
  await eventually(() => expect(github.read('바로 쓰기.md')).toBe('누르지 않고 쓴 글'));

  // 글이 있는 문서는 읽는 모습 그대로 연다.
  await page.reload();
  await editor(page).getByText('누르지 않고 쓴 글').waitFor();
  expect(await editor(page).evaluate((element) => element.contains(element.ownerDocument.activeElement))).toBe(false);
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

test('문서를 삭제하면 쓰던 글까지 기록에 남기고, 함께 보던 화면에 알리고, 바로 되돌릴 수 있다', async () => {
  const path = '인사/버릴 글.md';
  github.push(path, () => '처음 글\n');
  const [page, other] = await Promise.all([join('지안', path), join('도윤', path)]);
  const list = page.getByRole('navigation', { name: '문서 목록' });
  await editor(page).waitFor();
  await typeAfter(other, '처음 글', ' 덧붙인 글');
  await editor(page).getByText('덧붙인 글').waitFor();

  const dialog = page.getByRole('dialog', { name: "'버릴 글' 문서를 삭제할까요?" });
  await choose(page, '삭제');
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.delete.png` });
  await page.keyboard.press('Enter');
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  expect(github.read(path)).toBeDefined();

  await choose(page, '삭제');
  github.setDown(true);
  await dialog.getByRole('button', { name: '삭제하기' }).click();
  await eventually(async () => expect(await dialog.getByRole('alert').textContent()).not.toBe(''));
  github.setDown(false);
  expect(github.read(path)).toBeDefined();

  // 삭제 커밋을 올리는 순간 다른 커밋이 끼어들어도 그 커밋을 되돌리지 않는다.
  let last: string | undefined;
  github.onceBeforeRefUpdate(() => {
    last = github.read(path);
    github.push('끼어든 글.md', () => '글');
  });
  await dialog.getByRole('button', { name: '삭제하기' }).click();
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  expect(last).toBe('처음 글 덧붙인 글\n');
  expect(github.read(path)).toBeUndefined();
  expect(github.read('끼어든 글.md')).toBe('글');
  expect(github.commits.at(-1)!.message).toBe(`${path} 삭제\n\n편집: 지안`);
  await list.getByRole('link', { name: '버릴 글' }).waitFor({ state: 'detached' });
  for (const each of [page, other]) await each.getByText('이 문서가 삭제됐습니다').waitFor();
  await more(page).click();
  await page.getByRole('menuitem', { name: '이름 바꾸기', exact: true }).waitFor();
  expect(await page.getByRole('menuitem', { name: '삭제', exact: true }).isVisible()).toBe(false);
  await page.keyboard.press('Escape');
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.deleted.png` });
  const again = await page.request.delete(`${app.url}/api/docs`, { data: { path } });
  expect(again.status()).toBe(409);

  await page.getByRole('button', { name: '이 내용으로 다시 만들기' }).click();
  await eventually(() => expect(github.read(path)).toBe('처음 글 덧붙인 글\n'));
  await other.getByText('이 문서가 삭제됐습니다').waitFor({ state: 'hidden' });

  // 지운 이름으로 새 문서를 만들면 옛 내용이 섞이지 않는다.
  expect((await page.request.delete(`${app.url}/api/docs`, { data: { path } })).status()).toBe(200);
  expect((await page.request.post(`${app.url}/api/docs`, { data: { path } })).status()).toBe(200);
  const fresh = await join('하린', path);
  await editor(fresh).waitFor();
  await eventually(async () => expect(await editor(fresh).innerText()).not.toContain('글'));
  expect(github.read(path)).toBe('');
});

test('GitHub가 멈춘 동안 쓴 글은 복구된 뒤 저장된다', async () => {
  const page = await join('지안', '장애.md');
  await editor(page).waitFor();
  github.setDown(true);
  await typeAfter(page, '항목 하나', ' 장애 중에 쓴 글');
  await page.getByText('저장소 오류').waitFor();
  await page.getByText('계속 쓰셔도 됩니다').waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.outage-editing.png` });
  github.setDown(false);
  await eventually(() => expect(github.read('장애.md')).toBe(ORIGINAL.replace('항목 하나', '항목 하나 장애 중에 쓴 글')));
  await page.getByText('계속 쓰셔도 됩니다').waitFor({ state: 'hidden' });
});

test('GitHub가 멈춘 동안 처음 여는 문서는 빈 화면 대신 까닭을 알리고, 복구되면 저절로 연다', async () => {
  const before = await join('민수', '홈.md');
  await editor(before).waitFor();
  github.setDown(true);
  const page = await join('지안', '장애 뒤.md');
  await page.getByText('저장소에 연결하지 못해 문서를 아직 열지 못했습니다.').waitFor();
  await page.getByText('저장된 글은 지워지지 않았습니다').waitFor();
  expect(await editor(page).count()).toBe(0);
  // 목록은 마지막으로 읽은 것을 보여 주고 최신이 아닐 수 있다고 알린다.
  await page.getByText('마지막으로 읽은 목록을 보여 줍니다').waitFor();
  await page.getByRole('navigation').getByText('인사', { exact: true }).waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.outage-opening.png` });
  github.setDown(false);
  await editor(page).getByText('복구 뒤에 보이는 글').waitFor();
  await page.getByText('저장된 글은 지워지지 않았습니다').waitFor({ state: 'hidden' });
});

test('목록을 한 번도 읽지 못했으면 문서가 지워지지 않았다고 알리고, 응답이 없어도 화면을 비워 두지 않는다', async () => {
  const failed = await join('지안', '홈.md', (page) => page.route('**/api/docs', (route) => route.fulfill({ status: 502, body: 'GitHub 오류' })));
  await failed.getByText('저장소에 연결하지 못해 목록을 불러오지 못했습니다. 문서는 지워지지 않았고').waitFor();
  await editor(failed).waitFor();

  // 목록 응답이 오지 않아도 문서는 연다.
  const slow = await join('민수', '홈.md', (page) => page.route('**/api/docs', () => {}));
  await slow.getByText('목록을 불러오는 데 오래 걸리고 있습니다').waitFor();
  await editor(slow).waitFor();

  // 문서 응답이 오지 않으면 기다리는 중이라고 알린다.
  const hung = await join('하린', '홈.md', (page) => page.routeWebSocket('**/ws/**', () => {}));
  await hung.getByText('문서를 불러오는 데 오래 걸리고 있습니다.').waitFor();
});

test('기다려도 열 수 없는 문서는 다시 불러온다고 하지 않는다', async () => {
  const page = await join('지안', '큰 글.md');
  await page.getByText('이 문서는 여기에서 열 수 없습니다.').waitFor();
  await page.getByText('1MB가 넘거나').waitFor();
  expect(await page.getByText('저절로 열립니다').isVisible()).toBe(false);
});

test('원문 기호를 숨겨 보여 주고 체크 상자를 눌러 고칠 수 있다', async () => {
  const page = await join('지안', '보기.md');
  await editor(page).waitFor();
  const shown = await editor(page).innerText();
  expect(shown).toContain('채용 계획과 ');
  expect(shown).not.toContain('[[2026');
  await editor(page).locator('img[alt="조직도.png"]').waitFor({ state: 'attached' });
  expect(await page.locator('#people .name').allTextContents()).toEqual(['지안']);
  await page.getByRole('checkbox', { name: '할 일 완료' }).click();
  await eventually(() => expect(github.read('보기.md')).toBe(ORIGINAL.replace('- [ ]', '- [x]')));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'] });
});

test('링크로 끝나는 줄의 오른쪽을 누르고 이어 써도 링크가 깨지지 않는다', async () => {
  const path = '링크 끝.md';
  github.push(path, () => '- [[홈]]\n- [안내](안내/시작.md)\n- [[채용|여기]]\n\n끝\n');
  const page = await join('지안', path);
  const pressRightOf = async (name: string) => {
    await editor(page).getByText('끝', { exact: true }).click();
    const line = (await editor(page).locator('.cm-line', { hasText: name }).boundingBox())!;
    await page.mouse.click(line.x + line.width - 20, line.y + line.height / 2);
  };
  await pressRightOf('홈');
  await page.keyboard.type(' 뒤에 쓴 글');
  await pressRightOf('안내');
  await page.keyboard.type(' 덧붙임');
  await pressRightOf('여기');
  await page.keyboard.press('Enter');
  await page.keyboard.type('새 줄');
  await eventually(() => expect(github.read(path)).toBe('- [[홈]] 뒤에 쓴 글\n- [안내](안내/시작.md) 덧붙임\n- [[채용|여기]]\n- 새 줄\n\n끝\n'));
});

const RICH = `---
tags: [인사, 규정]
updated: 2026-09-01
---
# 채용 일정

> [!info] 이월 기준
> 최대 5일까지 **이월**합니다.

> [!warning]
> 외부 공유 금지

> 그냥 인용한 글

| 단계 | 담당자 | 기한 | 상태 |
| --- | --- | :-: | ---: |
| 서류 검토 | [[홈\\|김민수]] | 1월 5일 | **진행** 중 |
| 1차 면접 | 박서연 | 1월 12일 | 예정 |

- [ ] 공고 문구 확인
`;
const cell = (page: Page, row: number, column: number) => page.locator('.vr-table tr').nth(row).locator('th, td').nth(column);

test('표를 그려 보여 주고, 기호 없이 칸과 줄을 고친다', async () => {
  const path = '표.md';
  github.push(path, () => RICH);
  const page = await join('지안', path);
  await cell(page, 1, 0).waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.blocks.png` });
  expect(await page.locator('.vr-table table').innerText()).not.toMatch(/[|*\[]/);
  expect(await cell(page, 1, 1).locator('.vr-link').textContent()).toBe('김민수');

  let expected = RICH;
  const saved = (from: string, to: string) => {
    expected = expected.replace(from, to);
    return eventually(() => expect(github.read(path)).toBe(expected));
  };
  // 누른 글자 자리에 커서가 오고, 띄어쓰기를 해도 이어서 쓸 수 있다.
  await cell(page, 2, 2).click();
  await page.keyboard.press('End');
  await page.keyboard.type(' 오후 | 2시', { delay: 15 });
  await saved('1월 12일', '1월 12일 오후 \\| 2시');
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.cell.png` });

  // 마지막 칸에서 Tab을 누르면 새 줄이 생긴다.
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.type('최종 면접');
  await page.keyboard.press('Tab');
  await page.keyboard.type('이도윤');
  await saved('| 예정 |\n', '| 예정 |\n| 최종 면접 | 이도윤 |  |  |\n');
  // 되돌리기는 칸이 아니라 문서를 되돌린다.
  await page.waitForTimeout(600);
  await page.keyboard.type('X');
  await saved('이도윤', '이도윤X');
  await page.keyboard.press('Control+z');
  await saved('이도윤X', '이도윤');

  await page.getByRole('button', { name: '이 줄 삭제' }).click();
  await saved('| 최종 면접 | 이도윤 |  |  |\n', '');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: '줄 추가' }).click();
  await page.keyboard.type('입사');
  await saved('| 예정 |\n', '| 예정 |\n| 입사 |  |  |  |\n');
  await page.getByRole('button', { name: '열 추가' }).click();
  await page.keyboard.type('메모');
  await eventually(() => expect(github.read(path)).toContain('| 단계 | 메모 | 담당자 | 기한 | 상태 |\n| --- | --- | --- | :-: | ---: |\n| 서류 검토 |  | [[홈'));
  await page.getByRole('button', { name: '이 열 삭제' }).click();
  await eventually(() => expect(github.read(path)).toBe(expected));
});

test('다른 사람이 표에 줄을 넣어도 고치던 칸에 이어서 쓴다', async () => {
  const path = '함께 쓰는 표.md';
  github.push(path, () => '| 이름 | 값 |\n| --- | --- |\n| 가 | 1 |\n| 나 | 2 |\n\n끝\n');
  const [a, b] = await Promise.all([join('지안', path), join('민수', path)]);
  await Promise.all([a, b].map((page) => cell(page, 2, 1).waitFor()));
  await cell(a, 2, 1).click();
  await a.keyboard.press('End');
  await a.keyboard.type('0');
  await cell(b, 1, 0).click();
  await b.getByRole('button', { name: '줄 추가' }).click();
  await b.keyboard.type('새 줄');
  await a.locator('.vr-table').getByText('새 줄').waitFor();
  await a.keyboard.type('00');
  await eventually(() => expect(github.read(path)).toBe('| 이름 | 값 |\n| --- | --- |\n| 가 | 1 |\n| 새 줄 |  |\n| 나 | 2000 |\n\n끝\n'));

  // 한글을 조합하는 동안에도 칸이 다시 그려져 글자가 끊기지 않는다.
  const ime = await a.context().newCDPSession(a);
  for (const text of ['ㅎ', '하', '한']) await ime.send('Input.imeSetComposition', { text, selectionStart: 1, selectionEnd: 1 });
  await b.keyboard.type('!');
  await a.locator('.vr-table').getByText('새 줄!').waitFor();
  await ime.send('Input.insertText', { text: '한' });
  await a.keyboard.type('글');
  await eventually(() => expect(github.read(path)).toContain('| 새 줄! |  |\n| 나 | 2000한글 |'));
});

test('화살표로 표를 지나고, 표 아래에 쓴 글은 표에 들어가지 않는다', async () => {
  const path = '표 아래.md';
  github.push(path, () => '위\n| 가 | 나 |\n| --- | --- |\n| 1 | 2 |\n');
  const page = await join('지안', path);
  await cell(page, 1, 0).waitFor();
  await editor(page).getByText('위', { exact: true }).click();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.type('!');
  for (let i = 0; i < 2; i++) await page.keyboard.press('ArrowDown');
  const ime = await page.context().newCDPSession(page);
  for (const text of ['ㅎ', '하', '한']) await ime.send('Input.imeSetComposition', { text, selectionStart: 1, selectionEnd: 1 });
  await ime.send('Input.insertText', { text: '한' });
  await page.keyboard.type('글 메모');
  await eventually(() => expect(github.read(path)).toBe('위\n| 가! | 나 |\n| --- | --- |\n| 1 | 2 |\n\n한글 메모'));
  expect(await page.locator('.vr-table').count()).toBe(1);
});

test('콜아웃은 기호 없이 상자로, 속성은 한 줄로 접어 보여 준다', async () => {
  const path = '콜아웃.md';
  github.push(path, () => RICH);
  const page = await join('지안', path);
  await editor(page).getByText('이월 기준').waitFor();
  const shown = await editor(page).innerText();
  expect(shown).not.toMatch(/\[!|^>|^---/m);
  expect(await page.locator('.vr-callout-warning.vr-callout-title').innerText()).toBe('주의');

  const properties = page.getByRole('button', { name: '속성' });
  expect(await properties.innerText()).toMatch(/속성\s*tags: 인사, 규정\s*updated: 2026-09-01/);
  // 접어 둔 동안에는 본문 첫머리에서 지우거나 써도 속성이 깨지지 않는다.
  await editor(page).getByText('채용 일정').click();
  await page.keyboard.press('Control+Home');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.type('머리말 ');
  await eventually(() => expect(github.read(path)).toBe(RICH.replace('# 채용', '머리말 # 채용')));

  await properties.click();
  await editor(page).getByText('updated: 2026-09-01').click();
  await page.keyboard.press('End');
  await page.keyboard.press('Backspace');
  await page.keyboard.type('2');
  await eventually(() => expect(github.read(path)).toContain('updated: 2026-09-02\n---\n'));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.properties.png` });
  await properties.click();
  await editor(page).getByText('tags: [인사').waitFor({ state: 'detached' });

  await page.setViewportSize({ width: 390, height: 800 });
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.narrow.png` });
});

const rename = async (page: Page, name: string, folder?: string) => {
  await choose(page, '이름 바꾸기');
  await page.getByLabel('문서 이름').fill(name);
  if (folder !== undefined) await page.getByLabel('폴더', { exact: true }).fill(folder);
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
};

test('폴더 목록에서 문서를 열고 새 문서를 만든다', async () => {
  const page = await join('지안', '홈.md');
  const list = page.getByRole('navigation', { name: '문서 목록' });
  await list.getByText('인사', { exact: true }).click();
  await list.getByRole('link', { name: '온보딩' }).click();
  await editor(page).getByText('먼저').waitFor();
  expect(await list.locator('[aria-current]').textContent()).toBe('온보딩');
  expect(await list.innerText()).not.toContain('숨김');

  await page.getByRole('button', { name: '새 문서' }).click();
  expect(await page.getByLabel('폴더', { exact: true }).inputValue()).toBe('인사');
  await page.getByLabel('문서 이름').fill('채용');
  await page.getByRole('button', { name: '만들기' }).click();
  await page.getByText('같은 이름의 문서가 이미 있습니다').waitFor();
  await page.getByLabel('문서 이름').fill('2026 회의록');
  await page.getByLabel('폴더', { exact: true }).fill('회의/정기');
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.dialog.png` });
  await page.getByRole('button', { name: '만들기' }).click();
  await page.getByRole('button', { name: '새 폴더에 만들기' }).click();
  await list.getByRole('link', { name: '2026 회의록' }).waitFor();
  await editor(page).click();
  await page.keyboard.type('첫 회의');
  await eventually(() => expect(github.read('회의/정기/2026 회의록.md')).toBe('첫 회의'));

  github.push('밖에서 만든 글.md', () => '글');
  await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
  await list.getByRole('link', { name: '밖에서 만든 글' }).waitFor();

  await page.setViewportSize({ width: 390, height: 800 });
  await list.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: '문서 목록' }).click();
  await list.waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.phone.png` });
});

test('폴더를 잘못 적으면 새 폴더를 만들기 전에 알리고 비슷한 폴더를 보여 준다', async () => {
  const page = await join('지안', '홈.md');
  const dialog = page.getByRole('dialog');
  const folder = page.getByLabel('폴더', { exact: true });
  const warning = dialog.getByText("'인시' 폴더가 없습니다");
  const submitNew = dialog.getByRole('button', { name: '새 폴더에 만들기' });
  await page.getByRole('navigation', { name: '문서 목록' }).getByText('인사', { exact: true }).waitFor();
  await page.getByRole('button', { name: '새 문서' }).click();
  await page.getByLabel('문서 이름').fill('휴가 안내');
  await folder.fill('인시');
  // 습관처럼 두 번 눌러도 만들지 않는다.
  await dialog.getByRole('button', { name: '만들기' }).dblclick();
  await warning.waitFor();
  await page.waitForTimeout(500);
  expect(await submitNew.isVisible()).toBe(true);
  expect(github.read('인시/휴가 안내.md')).toBeUndefined();
  if (process.env['SCREENSHOT']) {
    await page.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-new-folder.png') });
    await page.setViewportSize({ width: 390, height: 800 });
    await page.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-new-folder-phone.png') });
  }

  // 폴더 칸을 고치면 다시 묻는다.
  await folder.fill('인시2');
  expect(await submitNew.isVisible()).toBe(false);
  await folder.fill('인시');
  await folder.press('Enter');
  await warning.waitFor();
  await dialog.getByRole('button', { name: '인사', exact: true }).click();
  expect(await folder.inputValue()).toBe('인사');
  await dialog.getByRole('button', { name: '만들기' }).click();
  await eventually(() => expect(github.read('인사/휴가 안내.md')).toBeDefined());
  expect(github.read('인시/휴가 안내.md')).toBeUndefined();
});

test('목록은 연 문서의 폴더만 펼치고, 다른 문서를 열어도 펼친 폴더와 보던 위치를 기억한다', async () => {
  for (let n = 1; n <= 40; n++) github.push(`목록/가/문서 ${n}.md`, () => `글 ${n}`);
  github.push('목록/나/다른 글.md', () => '다른 글');
  const page = await join('지안', '목록/가/문서 30.md');
  const list = page.getByRole('navigation', { name: '문서 목록' });
  const link = (name: string) => list.getByRole('link', { name, exact: true });
  const folder = (name: string) => list.locator('summary').getByText(name, { exact: true });
  const inList = (name: string) =>
    link(name).evaluate((a) => {
      const [box, row] = [a.closest('#tree')!.getBoundingClientRect(), a.getBoundingClientRect()];
      return row.top >= box.top && row.bottom <= box.bottom;
    });
  const scrollTop = () => list.locator('#tree').evaluate((tree) => tree.scrollTop);

  // 주소로 바로 들어와도 연 문서가 보이고, 관계없는 폴더는 접혀 있다.
  await link('문서 30').waitFor();
  expect(await inList('문서 30')).toBe(true);
  expect(await link('다른 글').isVisible()).toBe(false);
  expect(await link('온보딩').isVisible()).toBe(false);

  await folder('나').click();
  await link('문서 20').scrollIntoViewIfNeeded();
  await page.waitForTimeout(100);
  const before = await scrollTop();
  expect(before).toBeGreaterThan(0);
  await link('문서 20').click();
  await editor(page).getByText('글 20').waitFor();
  expect(await scrollTop()).toBe(before);
  expect(await link('다른 글').isVisible()).toBe(true);

  // 보고 있는 문서의 폴더도 접을 수 있고, 목록이 새로 그려져도 접힌 채로 있다.
  await folder('가').click();
  github.push('목록/새로 온 글.md', () => '글');
  await page.evaluate("document.dispatchEvent(new Event('visibilitychange'))");
  await link('새로 온 글').waitFor();
  expect(await link('문서 20').isVisible()).toBe(false);

  // 휴대폰에서는 목록을 열 때 자리를 찾고, 본문은 움직이지 않는다.
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto(`${app.url}/?doc=${encodeURIComponent('목록/가/문서 35.md')}`);
  await editor(page).getByText('글 35').waitFor();
  const menu = page.getByRole('button', { name: '문서 목록' });
  await menu.click();
  expect(await inList('문서 35')).toBe(true);
  expect(await page.evaluate('scrollY')).toBe(0);
  await list.locator('#tree').evaluate((tree) => (tree.scrollTop = 200));
  await page.waitForTimeout(100);
  await menu.click();
  await menu.click();
  expect(await scrollTop()).toBe(200);
});

test('목록이 길어도 설정은 늘 보이고, 한 창에서 메뉴를 오가며 쓴다', async () => {
  for (let n = 1; n <= 40; n++) github.push(`목록/가/문서 ${n}.md`, () => `글 ${n}`);
  const page = await join('지안', '목록/가/문서 30.md');
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const panel = (name: string) => page.getByRole('region', { name, exact: true });
  const focused = () => page.evaluate<string>('document.activeElement.textContent.trim()');
  const shot = (name: string) => process.env['SCREENSHOT'] && page.waitForTimeout(300).then(() => page.screenshot({ path: process.env['SCREENSHOT']!.replace('.png', `-${name}.png`) }));
  const inScreen = (name: string) => button(name).evaluate((el) => {
    const { left, top, width, height } = el.getBoundingClientRect();
    return el.contains(el.ownerDocument.elementFromPoint(left + width / 2, top + height / 2));
  });
  await page.getByRole('navigation', { name: '문서 목록' }).getByRole('link', { name: '문서 30', exact: true }).waitFor();
  for (const name of ['설정', '새 문서']) expect(await inScreen(name)).toBe(true);
  await shot('settings-closed');

  await button('설정').click();
  await panel('에이전트 연결').getByLabel('에이전트 이름').fill('새 봇');
  await button('토큰 만들기').click();
  await button('명령 복사').waitFor();
  await shot('settings-pc');
  await button('지운 문서').click();
  await panel('지운 문서').waitFor();
  expect(await panel('에이전트 연결').isVisible()).toBe(false);
  // 한 번만 보이는 토큰은 다른 메뉴를 보고 와도 남고, 창을 닫으면 지워진다.
  await button('에이전트 연결').click();
  expect(await button('명령 복사').isVisible()).toBe(true);
  await page.keyboard.press('Escape');
  await button('명령 복사').waitFor({ state: 'detached' });
  expect(await focused()).toBe('설정');

  // 휴대폰에서는 메뉴와 내용을 번갈아 보여 준다.
  await page.setViewportSize({ width: 390, height: 664 });
  await page.getByRole('button', { name: '문서 목록' }).click();
  expect(await inScreen('설정')).toBe(true);
  await shot('settings-phone-list');
  await button('설정').click();
  expect(await panel('에이전트 연결').isVisible()).toBe(false);
  await shot('settings-phone-menu');
  await button('지운 문서').click();
  await panel('지운 문서').waitFor();
  expect(await button('에이전트 연결').isVisible()).toBe(false);
  expect(await focused()).toBe('지운 문서');
  await shot('settings-phone-panel');
  await button('설정 메뉴로 돌아가기').click();
  expect(await focused()).toBe('지운 문서');
  expect(await button('에이전트 연결').isVisible()).toBe(true);
  await button('닫기').click();
  // 눕힌 휴대폰에서도 목록과 설정이 함께 보인다.
  await page.setViewportSize({ width: 664, height: 360 });
  expect(await inScreen('설정')).toBe(true);
  expect(await page.locator('#tree').evaluate((tree) => tree.clientHeight)).toBeGreaterThan(80);
});

test('이미지를 보여 주고 링크를 누르면 그 문서의 그 자리로 간다', async () => {
  const before = '안내/시작.md';
  const original = github.read(before);
  const page = await join('지안', before);
  const images = editor(page).locator('img.vr-image');
  await eventually(async () => expect(await images.evaluateAll((all) => all.map((i) => [i.width, i.naturalWidth]))).toEqual([[200, 400], [400, 400]]));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-images.png') });

  await editor(page).getByText('위험', { exact: true }).click();
  await editor(page).getByText('길잡이로').click();
  await editor(page).getByText('도착').waitFor();
  expect(new URL(page.url()).searchParams.get('doc')).toBe('안내/길잡이.md');
  await eventually(async () => expect((await editor(page).getByText('둘째 절').boundingBox())!.y).toBeLessThan(300));

  await page.goBack();
  await editor(page).getByText('아직 없음').click();
  await page.getByText('아직 없는 문서입니다').waitFor();
  expect(new URL(page.url()).searchParams.get('doc')).toBe('안내/아직 없음.md');
  expect(github.read('안내/아직 없음.md')).toBeUndefined();
  expect(github.read(before)).toBe(original);

  const get = (path: string) => page.request.get(`${app.url}/api/files/${encodeURIComponent(path)}`);
  const html = await get('그림/위험.html');
  expect([html.headers()['content-type'], html.headers()['content-disposition']]).toEqual(['application/octet-stream', 'attachment']);
  expect((await get('그림/도표.svg')).headers()['content-security-policy']).toContain('sandbox');
  expect((await get('.obsidian/숨김.md')).status()).toBe(400);
  expect((await fetch(`${app.url}/api/files/${encodeURIComponent('그림/도표.svg')}`)).status).toBe(401);
});

test('이름을 바꾸는 동안에도 여럿이 쓴 글과 외부 커밋이 남고 링크가 따라온다', async () => {
  let offline = false;
  const sockets: WebSocketRoute[] = [];
  const cuttable = (page: Page) =>
    page.routeWebSocket(/\/ws\//, (ws) => {
      if (offline) return void ws.close();
      ws.connectToServer();
      sockets.push(ws);
    });
  const [a, b, c] = await Promise.all([join('지안', '인사/채용.md'), join('민수', '인사/채용.md', cuttable), join('하늘', '홈.md')]);
  await Promise.all([a, b, c].map((p) => editor(p).waitFor()));
  await typeAfter(c, '채용은', ' 확인함');
  github.onceBeforeRefUpdate(() => github.push('인사/온보딩.md', (t) => `${t}에이전트가 쓴 글\n`));

  const typed = '이름을 바꾸는 동안 계속 쓰는 글입니다 그래도 모두 남아야 합니다';
  await Promise.all([typeAfter(b, '# 채용'.slice(2), typed), rename(a, '채용 계획', '인사/2026').then(() => a.getByRole('button', { name: '새 폴더로 옮기기' }).click())]);

  const to = '인사/2026/채용 계획.md';
  await eventually(() => expect(github.read(to)).toBe(`# 채용${typed}\n\n[[온보딩]]\n`));
  expect(github.read('인사/채용.md')).toBeUndefined();
  expect(github.read('인사/온보딩.md')).toBe('# 온보딩\n\n먼저 [[채용 계획]]을 읽는다. ![](../그림/조직도.png)\n에이전트가 쓴 글\n');
  await eventually(() => expect(github.read('홈.md')).toBe('채용은 [[채용 계획|여기]]와 [문서](인사/2026/채용%20계획.md) 확인함\n'));
  for (const page of [a, b]) {
    await eventually(() => expect(new URL(page.url()).searchParams.get('doc')).toBe(to));
    await page.getByText('저장됨').waitFor();
  }
  await a.waitForTimeout(1500);
  expect(github.read('인사/채용.md')).toBeUndefined();

  // 끊긴 사이에 이름이 또 바뀌고, 옛 이름으로 다른 문서가 생겨도 원래 문서로 돌아온다.
  offline = true;
  for (const ws of sockets) await ws.close();
  await b.getByText('연결 중.').waitFor();
  await rename(a, '채용 최종');
  await eventually(() => expect(github.read('인사/2026/채용 최종.md')).toBeDefined());
  github.push(to, () => '새로 만든 다른 문서');
  offline = false;
  await eventually(() => expect(new URL(b.url()).searchParams.get('doc')).toBe('인사/2026/채용 최종.md'));
  const fresh = await join('새봄', to);
  await editor(fresh).getByText('새로 만든 다른 문서').waitFor();
  await editor(a).click({ position: { x: 700, y: 10 } });
  await a.keyboard.press('End');
  await a.keyboard.type(' 끝');
  await eventually(() => expect(github.read('인사/2026/채용 최종.md')).toContain('끝'));
  expect(github.read(to)).toBe('새로 만든 다른 문서');
  if (process.env['SCREENSHOT']) await a.screenshot({ path: `${process.env['SCREENSHOT']}.list.png` });

  // 옛 주소로 들어와도 옮긴 문서가 열린다.
  const old = await join('나무', '인사/채용.md');
  await editor(old).getByText('이름을 바꾸는 동안').waitFor();
  await eventually(() => expect(new URL(old.url()).searchParams.get('doc')).toBe('인사/2026/채용 최종.md'));
});

const renameFolder = async (page: Page, folder: string, name: string, parent?: string) => {
  const button = page.getByRole('button', { name: `${folder} 폴더 이름 바꾸기`, exact: true });
  await button.focus();
  await button.click();
  await page.getByLabel('폴더 이름', { exact: true }).fill(name);
  if (parent !== undefined) await page.getByLabel('상위 폴더').fill(parent);
  await page.getByRole('button', { name: '바꾸기', exact: true }).click();
};

test('폴더 이름을 바꾸면 안의 파일과 쓰던 글, 링크가 함께 옮겨진다', async () => {
  const [a, b] = await Promise.all([join('지안', '팀/계획.md'), join('민수', '팀/새 글.md')]);
  await Promise.all([a, b].map((p) => editor(p).waitFor()));
  await renameFolder(a, '팀', '인사');
  await a.getByText('같은 이름의 폴더가 이미 있습니다').waitFor();
  await a.getByRole('button', { name: '취소' }).click();
  await renameFolder(a, '팀', '안', '팀');
  await a.getByText('그 폴더 안으로 옮길 수 없습니다').waitFor();
  if (process.env['SCREENSHOT']) await a.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-folder.png') });
  await a.getByRole('button', { name: '취소' }).click();

  // 저장하기 전의 글과, 옮기는 순간 밖에서 올라온 커밋도 남는다.
  await typeAfter(a, '# 계획'.slice(2), ' 쓰던 글');
  github.onceBeforeRefUpdate(() => github.push('팀/기록/1월.md', (t) => `${t}에이전트가 쓴 글\n`));
  await renameFolder(a, '팀', '제품팀', '조직');
  await a.getByRole('button', { name: '새 폴더로 옮기기' }).click();
  await a.getByText('문서 2개를 옮겼습니다. 다른 문서 1개의 링크도 고쳤습니다.').waitFor();
  expect(github.paths().filter((path) => path.startsWith('팀/'))).toEqual([]);
  expect(github.read('조직/제품팀/계획.md')).toBe('# 계획 쓰던 글\n\n[[조직/제품팀/기록/1월]] ![](그림/표.png)\n');
  expect(github.read('조직/제품팀/기록/1월.md')).toBe('# 1월\n\n[계획](../계획.md)\n에이전트가 쓴 글\n');
  expect(github.read('조직/제품팀/그림/표.png')).toBe('png');
  expect(github.read('조직/제품팀/.숨김')).toBe('함께 간다');
  expect(github.read('팀원.md')).toBe('[[조직/제품팀/계획]] [[1월]]\n');
  expect(github.commits.at(-1)!.message).toContain('팀 폴더 이름을 조직/제품팀로 변경');

  // 열어 둔 화면은 새 경로로 이어지고, 아직 저장소에 없던 새 문서도 따라간다.
  await eventually(() => expect(new URL(a.url()).searchParams.get('doc')).toBe('조직/제품팀/계획.md'));
  await eventually(() => expect(new URL(b.url()).searchParams.get('doc')).toBe('조직/제품팀/새 글.md'));
  await editor(b).click();
  await b.keyboard.type('첫 줄');
  await eventually(() => expect(github.read('조직/제품팀/새 글.md')).toBe('첫 줄'));
  await typeAfter(a, '쓰던 글', ' 이어서');
  await eventually(() => expect(github.read('조직/제품팀/계획.md')).toContain('쓰던 글 이어서'));
  expect(github.paths().filter((path) => path.startsWith('팀/'))).toEqual([]);

  // 한 번도 연 적 없는 문서의 옛 주소도 옮긴 문서를 연다.
  const old = await join('나무', '팀/기록/1월.md');
  await editor(old).getByText('에이전트가 쓴 글').waitFor();
  await eventually(() => expect(new URL(old.url()).searchParams.get('doc')).toBe('조직/제품팀/기록/1월.md'));
});

test('로그인하지 않은 요청과 다른 사이트의 요청을 막는다', async () => {
  expect((await fetch(`${app.url}/ws/${encodeURIComponent('동시.md')}`, { headers: { upgrade: 'websocket' } }).catch(() => ({ status: 401 }))).status).toBe(401);
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) expect((await fetch(`${app.url}/api/docs`, { method })).status).toBe(401);
  expect((await fetch(`${app.url}/api/folders`, { method: 'PATCH' })).status).toBe(401);
  expect((await fetch(`${app.url}/api/session`, { headers: { cookie: 'vaultroom_session=x.9999999999.00' } })).status).toBe(401);
  expect((await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ name: 'x', key: 'wrong' }) })).status).toBe(401);
  expect((await fetch(`${app.url}/api/login`, { method: 'POST', headers: { origin: 'https://evil.example' }, body: '{}' })).status).toBe(403);
});

test('단축키로 바로 저장하고, 저장을 기다리는 동안 창을 닫아도 저장된다', async () => {
  const path = '단축키.md';
  github.push(path, () => '처음');
  const slow = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token', SAVE_IDLE_MS: '6000', SAVE_MAX_WAIT_MS: '60000' });
  try {
    const page = await join('지안', path, undefined, slow.url);
    await page.getByText('저장됨').waitFor();
    await typeAfter(page, '처음', ' 하나');
    await page.getByText('닫아도 자동 저장됩니다').waitFor();
    await page.keyboard.press('Control+s');
    await vi.waitFor(() => expect(github.read(path)).toBe('처음 하나'), { timeout: 3000, interval: 50 });
    await page.getByText('저장됨').waitFor();

    await page.keyboard.type(' 둘');
    await page.getByText('닫아도 자동 저장됩니다').waitFor();
    if (process.env['SCREENSHOT']) {
      await page.screenshot({ path: `${process.env['SCREENSHOT']}.save.png` });
      await page.setViewportSize({ width: 390, height: 664 });
      await page.screenshot({ path: `${process.env['SCREENSHOT']}.save-phone.png` });
    }
    await page.context().close();
    pages = pages.filter((each) => each !== page);
    expect(github.read(path)).toBe('처음 하나');
    await eventually(() => expect(github.read(path)).toBe('처음 하나 둘'));
  } finally {
    await slow.stop();
  }
});

test('사람이 들어오고 저장 글이 바뀌어도 단추는 제자리에 있고, 휴대폰에서는 위쪽 줄이 얇다', async () => {
  const path = '제품/기획/자리.md';
  github.push(path, () => '처음\n');
  const page = await join('지안', path);
  await page.getByText('저장됨').waitFor();
  const boxes = async (...names: string[]) => [await page.locator('#app > header').boundingBox(), ...(await Promise.all(names.map((name) => page.getByRole('button', { name, exact: true }).boundingBox())))];
  const wide = await boxes('지금 저장', '더보기');
  await page.setViewportSize({ width: 390, height: 664 });
  const phone = await boxes('문서 목록', '더보기');
  expect(phone[0]!.height).toBeLessThan(664 * 0.1);

  const others = await Promise.all(['아주 긴 이름을 쓰는 사람', '민수', '도윤', '하나'].map((name) => join(name, path)));
  await typeAfter(others[0]!, '처음', ' 덧붙임');
  await editor(page).getByText('덧붙임').waitFor();
  expect(await boxes('문서 목록', '더보기')).toEqual(phone);
  const people = page.getByRole('button', { name: '접속 중인 사람 5명' });
  await people.click();
  await page.locator('#people').getByText('아주 긴 이름을 쓰는 사람', { exact: true }).waitFor();
  expect(await page.locator('#people .name').allTextContents()).toEqual(expect.arrayContaining(['지안', '아주 긴 이름을 쓰는 사람', '민수', '도윤', '하나']));
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.people-phone.png` });
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1280, height: 720 });
  expect(await boxes('지금 저장', '더보기')).toEqual(wide);
  // 몇 명이 들어와도 동그라미는 네 개까지다.
  expect(await page.locator('#avatars .face').allTextContents()).toEqual(['지', expect.any(String), expect.any(String), '+2']);
  expect((await people.boundingBox())!.width).toBeLessThan(120);
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.header.png` });

  // 창을 닫으면 숨은 메뉴가 아니라 더보기로 돌아온다.
  await choose(page, '삭제');
  await page.keyboard.press('Escape');
  await page.locator('#more:focus').waitFor();

  // 키보드로도 고른다.
  await page.keyboard.press('ArrowDown');
  await page.locator('#rename.active').waitFor();
  await page.keyboard.press('ArrowDown');
  await page.locator('#delete.active').waitFor();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: '이름 바꾸기', exact: true }).waitFor();
  expect(await page.getByLabel('문서 이름').evaluate('document.activeElement.id')).toBe('name-input');
  await page.keyboard.press('Escape');
  await page.locator('#more:focus').waitFor();
});

test('넓은 표가 있어도 본문의 문장은 화면 안에서 줄이 바뀌고 표만 옆으로 밀린다', async () => {
  const path = '넓은 표.md';
  const long = '화면보다 긴 문장이라 줄이 바뀌어야 끝까지 읽을 수 있다. '.repeat(4).trim();
  const row = (text: string) => `|${` ${text} |`.repeat(9)}\n`;
  github.push(path, () => `# 제목\n\n${long}\n\n- ${long}\n\n> [!note] 알림\n> ${long}\n\n${row('항목 이름')}${row('---')}${row('길게 적은 값')}\n\`\`\`\n${'a'.repeat(200)}\n\`\`\`\n\nhttps://example.com/${'b'.repeat(200)}\n`);
  const page = await join('지안', path, (page) => page.setViewportSize({ width: 390, height: 800 }));
  await editor(page).locator('table').waitFor();
  const overflow = (selector: string) => page.evaluate<number>(`(({ scrollWidth, clientWidth }) => scrollWidth - clientWidth)(document.querySelector('${selector}'))`);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await eventually(async () => expect([await overflow('html'), await overflow('.cm-scroller')]).toEqual([0, 0]));
    expect(await overflow('.vr-table-scroll')).toBeGreaterThan(0);
  }
  await page.setViewportSize({ width: 390, height: 800 });
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.wide-table.png` });
});

test('휴대폰에서 본문을 내린 채 목록을 열어도 화면 안에 보이고, 밖을 누르거나 Esc를 누르면 보던 자리 그대로 닫힌다', async () => {
  const page = await join('지안', '안내/길잡이.md', (page) => page.setViewportSize({ width: 390, height: 664 }));
  await editor(page).waitFor();
  await page.evaluate('scrollTo(0, 1500)');
  const list = page.getByRole('navigation', { name: '문서 목록' });
  const menu = page.getByRole('button', { name: '문서 목록' });
  await menu.click();
  const [bar, box] = [(await page.locator('#app > header').boundingBox())!, (await list.boundingBox())!];
  expect(box.y).toBe(bar.y + bar.height);
  expect(box.y + box.height).toBeLessThan(664);
  if (process.env['SCREENSHOT']) await page.screenshot({ path: `${process.env['SCREENSHOT']}.list-phone.png` });

  await page.mouse.click(200, 650);
  await list.waitFor({ state: 'hidden' });
  expect(await page.locator('.cm-content:focus').isVisible()).toBe(false); // 닫으려고 누른 것이 본문에 닿지 않는다.
  await menu.click();
  await list.getByRole('button', { name: '새 문서' }).click();
  await page.keyboard.press('Escape'); // 창만 닫고 목록은 남긴다.
  await page.locator('dialog[open]').waitFor({ state: 'detached' });
  expect(await list.isVisible()).toBe(true);
  await page.keyboard.press('Escape');
  await list.waitFor({ state: 'hidden' });
  expect(await page.evaluate('scrollY')).toBe(1500);
});

test('목록에서 Tab을 누르면 들여 쓰고 이어 친 글이 남으며, 목록 밖에서는 초점을 옮긴다', async () => {
  const path = '들여쓰기.md';
  github.push(path, () => '보통 글\n\n- 가\n- 나\n');
  const page = await join('지안', path);
  const focused = () => page.locator('.cm-content:focus').isVisible();
  await editor(page).waitFor();
  await typeAfter(page, '나', '');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await page.keyboard.type('다');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.type('라');
  await eventually(() => expect(github.read(path)).toBe('보통 글\n\n- 가\n- 나\n  - 다\n- 라\n'));

  await page.keyboard.press('Shift+Tab');
  expect(await focused()).toBe(true);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Tab');
  expect(await focused()).toBe(false);
  await typeAfter(page, '보통 글', '');
  await page.keyboard.press('Tab');
  expect(await focused()).toBe(false);
});

test('[[를 치거나 단추를 누르면 문서 후보가 나오고, 고른 문서로 이어진다', async () => {
  const path = '잇기/넣기.md';
  for (const name of ['면접', '안건', '온보기']) github.push(`잇기/${name}.md`, () => '글\n');
  github.push(path, () => '# 넣기\n\n참고\n\n| 가 |\n| --- |\n| 나 |\n');
  const page = await join('지안', path);
  const options = page.getByRole('listbox', { name: '연결할 문서' }).getByRole('option');
  const saved = (text: string) => eventually(() => expect(github.read(path)).toBe(text));
  await editor(page).waitFor();

  await typeAfter(page, '참고', ' [[며');
  await eventually(async () => expect((await options.allTextContents())[0]).toBe('면접잇기'));
  await page.waitForTimeout(100); // 뜨자마자 누른 Enter는 줄바꿈으로 본다.
  await page.keyboard.press('Enter');
  await page.keyboard.type(' 뒤');

  // 한글 입력기처럼 글자를 조합하는 동안에도 후보가 남는다.
  await page.keyboard.type(' [[');
  const ime = await page.context().newCDPSession(page);
  for (const text of ['ㅇ', '오', '온', '옵']) await ime.send('Input.imeSetComposition', { text, selectionStart: 1, selectionEnd: 1 });
  await eventually(async () => expect(await options.allTextContents()).toEqual(["'옵' 새 문서로 연결잇기"]));
  await ime.send('Input.imeSetComposition', { text: '온', selectionStart: 1, selectionEnd: 1 });
  await eventually(async () => expect((await options.allTextContents())[0]).toBe('온보기잇기'));
  await ime.send('Input.insertText', { text: '온' });
  await options.first().click();
  await saved('# 넣기\n\n참고 [[면접]] 뒤 [[온보기]]\n\n| 가 |\n| --- |\n| 나 |\n');

  await page.getByRole('button', { name: '할 일 넣기' }).click();
  await page.keyboard.type('전화하기');
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: '링크 넣기' }).click();
  await options.first().waitFor();
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-insert.png') });
  await page.keyboard.type('없는 글');
  await options.getByText("'없는 글' 새 문서로 연결").click();
  await saved('# 넣기\n\n참고 [[면접]] 뒤 [[온보기]]\n- [ ] 전화하기\n- [ ] [[없는 글]]\n\n| 가 |\n| --- |\n| 나 |\n');

  // 표의 칸을 고치다가 눌러도 표가 깨지지 않는다.
  await editor(page).getByRole('cell', { name: '나' }).click();
  await page.getByRole('button', { name: '할 일 넣기' }).click();
  await page.keyboard.type('끝');
  await saved('# 넣기\n\n참고 [[면접]] 뒤 [[온보기]]\n- [ ] 전화하기\n- [ ] [[없는 글]]\n\n| 가 |\n| --- |\n| 나 |\n\n- [ ] 끝\n');
});

test('본문을 누르지 않고 할 일을 넣으면 문서 끝에 들어간다', async () => {
  const path = '넣기 끝.md';
  github.push(path, () => '# 제목\n\n글\n');
  const page = await join('지안', path);
  await page.getByRole('button', { name: '할 일 넣기' }).click();
  await page.keyboard.type('마무리');
  await eventually(() => expect(github.read(path)).toBe('# 제목\n\n글\n- [ ] 마무리'));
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

test('이름 바꾸기 커밋이 올라간 순간 서버가 꺼져도 다시 켜면 마저 옮긴다', async () => {
  const page = await join('지안', '홈.md');
  await editor(page).waitFor();
  let stopped: Promise<void> | undefined;
  github.onceBeforeRefUpdate(() => (stopped = app.stop()));
  await rename(page, '첫 화면');
  await eventually(() => expect(github.read('첫 화면.md')).toBeDefined());
  await stopped;
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token' }, app.data);
  const again = await join('민수', '홈.md');
  await typeAfter(again, '채용은', ' 이어서');
  await eventually(() => expect(github.read('첫 화면.md')).toContain('이어서'));
  expect(new URL(again.url()).searchParams.get('doc')).toBe('첫 화면.md');
  expect(github.read('홈.md')).toBeUndefined();
});

test('폴더를 옮기는 커밋이 올라간 순간 서버가 꺼져도 다시 켜면 마저 옮긴다', async () => {
  const page = await join('지안', '안내/길잡이.md');
  await editor(page).waitFor();
  let stopped: Promise<void> | undefined;
  github.onceBeforeRefUpdate(() => (stopped = app.stop()));
  await renameFolder(page, '안내', '도움말');
  await eventually(() => expect(github.read('도움말/길잡이.md')).toBeDefined());
  await stopped;
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token' }, app.data);
  const again = await join('민수', '안내/길잡이.md');
  await editor(again).getByText('길잡이').waitFor();
  await eventually(() => expect(new URL(again.url()).searchParams.get('doc')).toBe('도움말/길잡이.md'));
  expect(github.paths().filter((path) => path.startsWith('안내/'))).toEqual([]);
});
