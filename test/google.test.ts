import { existsSync } from 'node:fs';
import { chromium, type Browser } from 'playwright';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { ACCESS_KEY, openSetting, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';
import { CLIENT, startFakeGoogle } from './fake-google.ts';

const system = '/usr/bin/google-chrome';
const member = { hd: 'team.example', email: 'jian@team.example', name: '지안' };
let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let google: Awaited<ReturnType<typeof startFakeGoogle>>;
let app: Awaited<ReturnType<typeof startApp>>;
let browser: Browser;

beforeAll(async () => {
  github = await startFakeGitHub({
    '회사/전략/계획.md': '# 계획\n\n[[회사/전략/예산]] [[강의/비밀]]\n',
    '회사/전략/예산.md': '예산\n',
    '강의/비밀.md': '[[회사/전략/예산]]\n',
    '맨 위.md': '글',
  });
  google = await startFakeGoogle();
  app = await startApp({
    GITHUB_API_URL: github.url,
    GITHUB_REPO: 'o/r',
    GITHUB_TOKEN: 'test-token',
    VAULT_FOLDER: '회사',
    GOOGLE_AUTH_URL: `${google.url}/auth`,
    GOOGLE_TOKEN_URL: `${google.url}/token`,
    GOOGLE_CLIENT_ID: CLIENT.id,
    GOOGLE_CLIENT_SECRET: CLIENT.secret,
    GOOGLE_DOMAIN: 'team.example',
    GOOGLE_EMAILS: 'guest@gmail.com, partner@other.example',
    SESSION_SECRET: 'test-session-secret-0123456789abcdef',
  });
  browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
});
afterAll(async () => {
  await browser?.close();
  await app?.stop();
  google?.close();
  github?.close();
});

async function signIn(claims: Record<string, unknown>, doc = '회사/전략/계획.md') {
  google.signInAs(claims);
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${app.url}/?doc=${encodeURIComponent(doc)}`);
  await page.getByRole('link', { name: '구글 계정으로 들어가기' }).click();
  return page;
}

test('화면에 보안 헤더가 붙는다', async () => {
  const { headers } = await fetch(app.url);
  expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  // 문서에 넣은 웹 그림은 계속 보여야 한다.
  expect(headers.get('content-security-policy')).toMatch(/img-src [^;]*https:/);
  expect(headers.get('x-content-type-options')).toBe('nosniff');
});

test('회사 계정으로 들어오면 보려던 문서가 열리고 구글 이름으로 저장된다', async () => {
  const page = await signIn(member);
  await page.getByLabel('문서 내용').getByText('계획', { exact: true }).click();
  expect(await page.locator('#people .name').allTextContents()).toEqual(['지안']);
  await page.keyboard.press('End');
  await page.keyboard.type('서');
  await vi.waitFor(() => expect(github.read('회사/전략/계획.md')).toContain('# 계획서'), { timeout: 10_000 });
  expect(github.commits.at(-1)!.message).toContain('편집: 지안');
  if (process.env['SCREENSHOT']) await page.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-google.png') });

  await openSetting(page, '로그아웃');
  await page.getByRole('link', { name: '구글 계정으로 들어가기' }).waitFor();
});

test('따로 허용한 이메일은 회사 계정이 아니어도 들어온다', async () => {
  for (const claims of [{ email: 'Guest@gmail.com', name: '손님' }, { hd: 'other.example', email: 'partner@other.example', name: '협력사' }]) {
    const page = await signIn(claims);
    await page.getByLabel('문서 내용').waitFor();
    expect((await page.request.get(`${app.url}/api/session`)).status()).toBe(200);
    await page.context().close();
  }
});

test('회사가 관리하는 계정이 아니면 들어올 수 없다', async () => {
  const strangers = [
    { email: 'a@gmail.com', name: '남' },
    { email: 'fake@team.example', name: '주소만 같음' },
    { ...member, hd: 'other.example' },
    { ...member, email_verified: false },
    { email: 'guest@gmail.com', email_verified: false },
    { email: 'partner@other.example', name: '구글이 보증하지 않는 주소' },
  ];
  for (const claims of strangers) {
    const page = await signIn(claims);
    await page.getByText('허용된 구글 계정으로만 들어올 수 있습니다').waitFor();
    expect((await page.request.get(`${app.url}/api/session`)).status()).toBe(401);
    await page.context().close();
  }
  for (const claims of [{ ...member, aud: '다른 앱' }, { ...member, nonce: 'x' }, { ...member, exp: 1 }, { ...member, iss: 'https://evil.example' }]) {
    const page = await signIn(claims);
    await page.getByText('구글 로그인을 마치지 못했습니다').waitFor();
    await page.context().close();
  }
});

test('시작하지 않은 로그인과 접속 키 로그인을 받지 않고, 로그인 뒤 다른 사이트로 보내지 않는다', async () => {
  const callback = await fetch(`${app.url}/api/auth/callback?code=x&state=y`, { redirect: 'manual' });
  expect(callback.headers.get('location')).toBe('/?login-error=expired');
  expect((await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ name: 'x', key: ACCESS_KEY }) })).status).toBe(401);

  google.signInAs(member);
  for (const next of ['https://evil.example/x', '//evil.example', '/\\evil.example', 'javascript:alert(1)']) {
    const page = await (await browser.newContext()).newPage();
    await page.goto(`${app.url}/api/auth/google?next=${encodeURIComponent(next)}`);
    expect(new URL(page.url()).origin).toBe(app.url);
    await page.context().close();
  }
});

test('정한 폴더 밖의 문서는 보이지도 열리지도 않는다', async () => {
  const page = await signIn(member);
  const list = page.getByRole('navigation', { name: '문서 목록' });
  await list.getByRole('link', { name: '예산' }).waitFor();
  expect(await list.locator('#tree').innerText()).not.toMatch(/비밀|강의|맨 위|회사/);
  await page.locator('.vr-missing').first().waitFor(); // 문서 목록보다 본문이 늦게 그려질 수 있다.
  expect(await page.locator('.vr-missing').allTextContents()).toEqual(['강의/비밀']);

  const api = page.request;
  expect((await api.get(`${app.url}/api/files/${encodeURIComponent('강의/비밀.md')}`)).status()).toBe(400);
  expect((await api.get(`${app.url}/ws/${encodeURIComponent('강의/비밀.md')}`, { headers: { upgrade: 'websocket' } })).status()).toBe(400);
  const change = (method: 'post' | 'patch' | 'delete', data: object) => api[method](`${app.url}/api/docs`, { data }).then((res) => res.status());
  expect(await change('post', { path: '강의/새 글.md' })).toBe(409);
  expect(await change('post', { path: '회사/../강의/새 글.md' })).toBe(409);
  expect(await change('patch', { path: '강의/비밀.md', to: '회사/비밀.md' })).toBe(409);
  expect(await change('patch', { path: '회사/전략/예산.md', to: '강의/예산.md' })).toBe(409);
  expect(await change('delete', { path: '강의/비밀.md' })).toBe(409);
  expect(await change('delete', { path: '회사/../강의/비밀.md' })).toBe(409);
  const move = (path: string, to: string) => api.patch(`${app.url}/api/folders`, { data: { path, to } }).then((res) => res.status());
  expect(await move('강의', '회사/강의')).toBe(409);
  expect(await move('회사/전략', '강의/전략')).toBe(409);
  expect(await move('회사/전략', '회사/../강의/전략')).toBe(409);
  expect(await move('회사', '본사')).toBe(409);
  expect(await move('회사/전략', '회사')).toBe(409);
  expect(github.read('강의/비밀.md')).toBeDefined();

  await page.getByRole('button', { name: '새 문서' }).click();
  expect(await page.getByLabel('폴더', { exact: true }).inputValue()).toBe('전략');
  await page.getByLabel('문서 이름').fill('회고');
  await page.getByRole('button', { name: '만들기' }).click();
  await list.getByRole('link', { name: '회고' }).waitFor();
  expect(github.read('회사/전략/회고.md')).toBe('');
});

const admin = { email: 'guest@gmail.com', name: '관리자' };
const hana = { email: 'hana@gmail.com', name: '하나' };
const refused = '허용된 구글 계정으로만 들어올 수 있습니다';

test('관리자가 추가한 사람은 바로 들어오고, 빼면 열어 둔 화면과 에이전트 토큰까지 끊긴다', async () => {
  await (await signIn(hana)).getByText(refused).waitFor();

  const boss = await signIn(admin);
  await openSetting(boss, '구성원 관리');
  const dialog = boss.getByRole('region', { name: '구성원 관리' });
  const list = dialog.getByRole('list', { name: '들어올 수 있는 사람' });
  await list.getByText('guest@gmail.com').waitFor();
  await dialog.getByText('@team.example 회사 계정은').waitFor();
  await dialog.getByLabel('구글 계정 이메일').fill('Hana@Gmail.com');
  await dialog.getByRole('button', { name: '추가' }).click();
  await list.getByText('hana@gmail.com').waitFor();
  await dialog.getByText('초대 메일은 가지 않으니').waitFor();
  if (process.env['SCREENSHOT']) await boss.screenshot({ path: process.env['SCREENSHOT'].replace('.png', '-members.png') });

  const page = await signIn(hana);
  await page.getByLabel('문서 내용').waitFor();
  await page.getByRole('button', { name: '설정', exact: true }).click();
  await page.getByRole('button', { name: '지운 문서' }).waitFor();
  expect(await page.getByRole('button', { name: '구성원 관리' }).isVisible()).toBe(false);
  await page.getByRole('button', { name: '닫기' }).click();
  await boss.locator('#people').getByText('하나').waitFor({ state: 'attached' });
  const { token } = (await (await page.request.post(`${app.url}/api/tokens`, { data: { name: '하나봇' } })).json()) as { token: string };
  const mcp = () => fetch(`${app.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }).then((res) => res.status);
  expect(await mcp()).not.toBe(401);

  await list.getByRole('button', { name: 'hana@gmail.com 빼기' }).click();
  await list.getByRole('button', { name: 'hana@gmail.com 정말 빼기' }).click();
  await dialog.getByText('hana@gmail.com 계정을 뺐습니다').waitFor();
  expect(await list.getByText('hana@gmail.com').count()).toBe(0);
  await page.getByText('연결 중.').waitFor();
  await boss.locator('#people').getByText('하나').waitFor({ state: 'detached' });
  expect((await page.request.get(`${app.url}/api/docs`)).status()).toBe(401);
  expect(await mcp()).toBe(401);
  // 다시 이어지려는 화면에서 쓴 글은 들어오지 않는다.
  await page.getByLabel('문서 내용').click();
  await page.keyboard.type('몰래');
  await page.waitForTimeout(1500);
  expect(await boss.getByLabel('문서 내용').textContent()).not.toContain('몰래');
  await page.reload();
  await page.getByRole('link', { name: '구글 계정으로 들어가기' }).waitFor();
  await (await signIn(hana)).getByText(refused).waitFor();
});

test('관리자가 아니면 구성원을 보거나 바꿀 수 없고, 잘못된 주소는 추가되지 않는다', async () => {
  const url = `${app.url}/api/members`;
  expect((await fetch(url)).status).toBe(401);
  const { request: company } = await signIn(member);
  expect((await company.get(url)).status()).toBe(403);
  expect((await company.post(url, { data: { email: 'x@gmail.com' } })).status()).toBe(403);
  expect((await company.delete(url, { data: { email: 'x@gmail.com' } })).status()).toBe(403);
  expect((await company.post(`${app.url}/api/import-code`)).status()).toBe(403);

  const { request: boss } = await signIn(admin);
  const add = (email: string) => boss.post(url, { data: { email } }).then((res) => res.status());
  expect(await add('주소 아님')).toBe(400);
  expect(await add('a@gmail.com,b@gmail.com')).toBe(400);
  expect(await add('GUEST@gmail.com')).toBe(409);
  expect(await add('jian@team.example')).toBe(409);
  // 구글이 주인을 보증하지 않는 주소는 추가해도 들어올 수 없다.
  expect(await add('someone@naver.example')).toBe(200);
  await (await signIn({ email: 'someone@naver.example', name: '누구' })).getByText(refused).waitFor();
  // 설정에 적은 관리자는 뺄 수 없다.
  await boss.delete(url, { data: { email: 'guest@gmail.com' } });
  expect((await boss.get(url)).status()).toBe(200);
});
