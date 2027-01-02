import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 진짜 git이 받는 서버. 어느 Git 서비스나 이와 같은 방식으로 답한다. 주소는 /r.git, 비밀번호는 good-token이다. */
export async function startGitServer() {
  const root = mkdtempSync(join(tmpdir(), 'vaultroom-git-'));
  const repo = join(root, 'r.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, 'config', 'http.receivepack', 'true']);
  let pushes = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const password = Buffer.from(req.headers.authorization?.slice(6) ?? '', 'base64').toString().split(':')[1];
    if (password !== 'good-token') return void res.writeHead(401).end();
    if (url.pathname.startsWith('/old.git')) return void res.writeHead(301, { Location: req.url!.replace('/old.git', '/r.git') }).end();
    if (!url.pathname.startsWith('/r.git')) return void res.writeHead(404).end();
    if (req.method === 'POST') pushes++;
    serveRepo(root, url.pathname, url, req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    pushes: () => pushes,
    git: (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'core.quotepath=off', '-c', 'user.name=a', '-c', 'user.email=a@b', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim(),
    close: () => server.close(),
  };
}

/** root 안의 저장소를 진짜 git으로 내준다. */
export function serveRepo(root: string, path: string, url: URL, req: IncomingMessage, res: ServerResponse) {
  const env = {
    ...process.env, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: '1', REMOTE_USER: 'x', PATH_INFO: path, QUERY_STRING: url.search.slice(1),
    REQUEST_METHOD: req.method!, CONTENT_TYPE: req.headers['content-type'] ?? '', CONTENT_LENGTH: req.headers['content-length'] ?? '',
  };
  const git = spawn('git', ['http-backend'], { env });
  req.pipe(git.stdin);
  const chunks: Buffer[] = [];
  git.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
  git.on('close', () => {
    const all = Buffer.concat(chunks);
    const end = all.indexOf('\r\n\r\n');
    const headers = Object.fromEntries(all.toString('latin1', 0, end).split('\r\n').map((line: string) => line.split(/: (.*)/s).slice(0, 2)));
    res.writeHead(Number.parseInt(headers['Status'] ?? '200'), headers).end(all.subarray(end + 4));
  });
}
