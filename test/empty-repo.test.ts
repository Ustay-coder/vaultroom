import { chromium } from 'playwright';
import { existsSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { ACCESS_KEY, startApp } from './app.ts';
import { startFakeGitHub } from './fake-github.ts';

const system = '/usr/bin/google-chrome';

test('막 만든 빈 저장소를 연결해도 첫 문서를 쓰고 저장한다', async () => {
  const github = await startFakeGitHub({}, { empty: true });
  const app = await startApp({ GITHUB_API_URL: github.url, GITHUB_REPO: 'o/r', GITHUB_TOKEN: 'test-token' });
  const browser = await chromium.launch(existsSync(system) ? { executablePath: system } : {});
  try {
    const page = await browser.newPage();
    await page.goto(app.url);
    await page.getByLabel('이름', { exact: true }).fill('지안');
    await page.getByLabel('접속 키').fill(ACCESS_KEY);
    await page.getByRole('button', { name: '들어가기' }).click();
    await page.getByText('아직 문서가 없습니다', { exact: true }).waitFor();
    expect(await (await page.request.get(`${app.url}/api/docs`)).json()).toMatchObject({ files: [], stale: false });

    await page.getByRole('button', { name: '새 문서 만들기' }).click();
    await page.getByLabel('문서 이름').fill('첫 글');
    await page.getByRole('button', { name: '만들기', exact: true }).click();
    await page.getByLabel('문서 내용').waitFor();
    await page.keyboard.type('반갑습니다');
    await vi.waitFor(() => expect(github.read('첫 글.md')).toBe('반갑습니다'), { timeout: 15_000, interval: 200 });
  } finally {
    await browser.close();
    await app.stop();
    github.close();
  }
});
