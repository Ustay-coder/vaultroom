import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { choose, connect, githubRepo, migrate, readLink, Stopped, type Progress, type Send, type VaultFile } from '../src/plugin/migrate.ts';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

let github: Awaited<ReturnType<typeof startFakeGitHub>>;
let app: Awaited<ReturnType<typeof startApp>>;
let token: string;

const send: Send = async (path, body, key) => {
  const res = await fetch(`${app.url}/api/import/${path}`, { method: 'POST', body, headers: key ? { Authorization: `Bearer ${key}` } : {} });
  return { status: res.status, text: await res.text() };
};
const move = (vault: string, files: VaultFile[], { via = send, show = () => {}, signal = new AbortController().signal }: { via?: Send; show?: (progress: Progress) => void; signal?: AbortSignal } = {}) =>
  migrate(via, token, vault, files, show, signal);
const file = (path: string, content: string | Buffer): VaultFile => ({ path, size: Buffer.byteLength(content), read: async () => new Uint8Array(Buffer.from(content as string)).buffer });

beforeAll(async () => {
  github = await startFakeGitHub({}, { empty: true });
  app = await startApp({ GITHUB_API_URL: github.url, GITHUB_GIT_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token' });
  const login = await fetch(`${app.url}/api/login`, { method: 'POST', body: JSON.stringify({ key: ACCESS_KEY, name: '지안' }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const { code } = (await (await fetch(`${app.url}/api/import-code`, { method: 'POST', headers: { cookie } })).json()) as { code: string };
  token = await connect(send, code);
});
afterAll(async () => {
  await app?.stop();
  github?.close();
});

test('문서가 없는 첫 화면에서 옵시디언을 열고, 그 링크로 연결한다', async () => {
  const system = '/usr/bin/google-chrome';
  const browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
  try {
    const page = await browser.newPage();
    const opened = new Promise<string>((resolve) => {
      void page.context().newCDPSession(page).then(async (cdp) => {
        cdp.on('Page.frameRequestedNavigation', ({ url }) => url.startsWith('obsidian:') && resolve(url));
        await cdp.send('Page.enable');
      });
    });
    await page.goto(app.url);
    await page.getByLabel('이름', { exact: true }).fill('지안');
    await page.getByLabel('접속 키').fill(ACCESS_KEY);
    await page.getByRole('button', { name: '들어가기' }).click();
    await page.getByRole('region', { name: '아직 문서가 없습니다' }).getByRole('button', { name: '옵시디언에서 가져오기' }).click();
    if (process.env.SCREENSHOT) {
      await page.waitForTimeout(500);
      await page.screenshot({ path: process.env.SCREENSHOT });
    }
    await page.getByRole('button', { name: '옵시디언 열기' }).click();

    const link = readLink(Object.fromEntries(new URL(await opened).searchParams))!;
    expect(link).toMatchObject({ origin: app.url, repo: 'o/r' });
    expect(await connect(send, link.code)).toBeTruthy();
    await expect(connect(send, link.code)).rejects.toThrow(Stopped);

    await page.goto(`${app.url}/?import`);
    await page.getByRole('heading', { name: '옵시디언에서 가져오기' }).waitFor();
    expect(page.url()).toBe(`${app.url}/`);
  } finally {
    await browser.close();
  }
});

test('빈 저장소로 볼트를 옮기다 끊기면, 다시 옮길 때 남은 묶음만 보낸다', async () => {
  const vault = randomUUID();
  const pictures = [1, 2, 3].map((n) => [`그림/${n}.png`, randomBytes(9_000_000)] as const);
  const files = [file('자모.md'.normalize('NFD'), '# 글\r\n'), ...pictures.map(([path, bytes]) => file(path, bytes)), file('깨진 글.md', Buffer.from([0xff, 0xfe, 0x41]))];

  let packs = 0;
  const cut: Send = (path, ...rest) => (path.startsWith('pack') && ++packs === 2 ? Promise.reject(new Error('offline')) : send(path, ...rest));
  await expect(move(vault, files, { via: cut })).rejects.toThrow(Stopped);
  expect(github.paths()).toEqual(['.vaultroom']);
  expect(github.packs).toHaveLength(1);

  const seen: Progress[] = [];
  const done = await move(vault, files, { show: (progress) => seen.push(progress) });
  expect(github.packs).toHaveLength(2);
  expect(seen.find(({ stage }) => stage === 'sending')).toMatchObject({ total: 9_000_003 });
  expect(done.unreadable).toEqual(['깨진 글.md']);
  expect(done.steps.get('자모.md'.normalize('NFD'))).toMatchObject({ kind: 'add', path: '자모.md' });
  expect(github.read('자모.md')).toBe('# 글\r\n');
  for (const [path, bytes] of pictures) expect(github.bytes(path).equals(bytes)).toBe(true);
});

test('옮기는 사이에 고친 글은 고친 내용으로 넣고, 지운 글은 넣지 않는다', async () => {
  const reads = new Map<string, number>();
  const changing = (path: string, contents: (string | null)[]): VaultFile => ({
    path,
    size: 10,
    read: async () => {
      const n = reads.get(path) ?? 0;
      reads.set(path, n + 1);
      const content = contents[n] ?? null;
      return content === null ? null : new Uint8Array(Buffer.from(content)).buffer;
    },
  });
  await move(randomUUID(), [changing('쓰는 중.md', ['처음', '나중']), changing('지우는 중.md', ['처음', null])]);
  expect(github.read('쓰는 중.md')).toBe('나중');
  expect(github.paths()).not.toContain('지우는 중.md');
});

test('멈추면 웹에 아무것도 넣지 않는다', async () => {
  const stop = new AbortController();
  const show = ({ stage }: Progress) => stage === 'finishing' || (stage === 'sending' && stop.abort());
  await expect(move(randomUUID(), [file('멈춘 글.md', '글')], { show, signal: stop.signal })).rejects.toThrow();
  expect(github.paths()).not.toContain('멈춘 글.md');
});

test('숨김 폴더와 너무 큰 파일을 빼고, 웹에서 못 여는 큰 문서를 알린다', () => {
  const sized = (path: string, size: number): VaultFile => ({ path, size, read: async () => null });
  const { files, docs, tooBig, longDocs } = choose([sized('.obsidian/app.json', 1), sized('글.md', 1), sized('긴 글.md', 1_000_001), sized('그림.png', 1), sized('녹화.mp4', 90_000_001)]);
  expect(files.map(({ path }) => path)).toEqual(['글.md', '긴 글.md', '그림.png']);
  expect({ docs, tooBig, longDocs }).toEqual({ docs: 2, tooBig: ['녹화.mp4'], longDocs: ['긴 글.md'] });
});

test('암호화하지 않는 주소로는 연결하지 않는다', () => {
  expect(readLink({ url: 'https://v.example.com/x', code: 'c', repo: 'o/r' })).toEqual({ origin: 'https://v.example.com', code: 'c', repo: 'o/r' });
  expect(readLink({ url: 'http://localhost:8787', code: 'c' })).toMatchObject({ origin: 'http://localhost:8787' });
  for (const url of ['http://v.example.com', 'javascript:alert(1)', 'v.example.com', undefined]) expect(readLink({ url, code: 'c' })).toBeNull();
  expect(readLink({ url: 'https://v.example.com' })).toBeNull();
});

test('볼트가 동기화하는 GitHub 저장소를 찾는다', () => {
  expect(githubRepo('[remote "origin"]\n\turl = git@github.com:o/내-볼트.git\n')).toBe('o/내-볼트');
  expect(githubRepo('[remote "origin"]\n\turl = https://token@github.com/o/r\n')).toBe('o/r');
  expect(githubRepo('[remote "origin"]\n\turl = https://gitlab.com/o/r.git\n')).toBeNull();
});
