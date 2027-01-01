import type { Page } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ACCESS_KEY = 'test-access-key-0123456789';

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 배포 환경과 같은 런타임(workerd)으로 앱을 띄운다. 같은 data 폴더로 다시 띄우면 저장된 상태를 이어받는다. */
export async function startApp(vars: Record<string, string>, data = mkdtempSync(join(tmpdir(), 'vaultroom-'))) {
  const port = await freePort();
  const all = { ACCESS_KEY, SAVE_IDLE_MS: '700', SAVE_MAX_WAIT_MS: '3000', POLL_MS: '500', ...vars };
  const args = ['wrangler', 'dev', '--port', String(port), '--inspector-port', '0', '--persist-to', data, '--show-interactive-dev-session=false'];
  for (const [key, value] of Object.entries(all)) args.push('--var', `${key}:${value}`);
  const child = spawn('npx', args, { detached: true, env: { ...process.env, CI: '1', WRANGLER_SEND_METRICS: 'false' } });
  let log = '';
  child.stdout.on('data', (d) => (log += d));
  child.stderr.on('data', (d) => (log += d));
  const url = `http://localhost:${port}`;
  const deadline = Date.now() + 60_000;
  while (!(await fetch(`${url}/api/session`).then((r) => r.status === 401, () => false))) {
    if (Date.now() > deadline || child.exitCode !== null) throw new Error(`앱이 뜨지 않았습니다\n${log}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return {
    url,
    data,
    log: () => log,
    stop: () =>
      new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        process.kill(-child.pid!, 'SIGKILL');
      }),
  };
}

/** 사이드바의 설정을 열고 메뉴 하나를 누른다. */
export async function openSetting(page: Page, name: string) {
  await page.getByRole('button', { name: '설정', exact: true }).click();
  await page.getByRole('button', { name, exact: true }).click();
}
