import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveRepo } from './git-server.ts';

/** 문서 하나를 읽고 쓰는 GitHub API와 git 주소가 같은 진짜 저장소를 보여 주는 서버. 원본을 옮기는 시험에 쓴다. */
export async function startGitGitHub() {
  const root = mkdtempSync(join(tmpdir(), 'git-github-'));
  const bare = join(root, 'r.git');
  const env = { ...process.env, GIT_AUTHOR_NAME: '토큰 주인', GIT_AUTHOR_EMAIL: 'a@b', GIT_COMMITTER_NAME: 'x', GIT_COMMITTER_EMAIL: 'a@b' };
  const raw = (args: string[], input?: string | Buffer, more = {}) => execFileSync('git', ['-c', 'core.quotepath=off', ...args], { cwd: root, env: { ...env, GIT_DIR: bare, ...more }, input, maxBuffer: 1 << 28, stdio: 'pipe' });
  const git = (...args: string[]) => raw(args).toString().trim();
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  git('config', 'http.receivepack', 'true');
  const find = (ref: string, path: string) => {
    try {
      return git('rev-parse', '--verify', `${ref}:${path}`);
    } catch {
      return null;
    }
  };
  const write = (path: string, content: Buffer | null, message: string) => {
    const index = { GIT_INDEX_FILE: join(root, 'index') };
    const exists = git('for-each-ref').length > 0;
    raw(exists ? ['read-tree', 'main'] : ['read-tree', '--empty'], undefined, index);
    if (content) raw(['update-index', '--add', '--cacheinfo', `100644,${raw(['hash-object', '-w', '--stdin'], content).toString().trim()},${path}`], undefined, index);
    else raw(['update-index', '--index-info'], `0 ${'0'.repeat(40)}\t${path}\n`, index);
    const tree = raw(['write-tree'], undefined, index).toString().trim();
    git('update-ref', 'refs/heads/main', git('commit-tree', tree, ...(exists ? ['-p', 'main'] : []), '-m', message));
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, body?: unknown, headers = {}) => res.writeHead(status, headers).end(body && JSON.stringify(body));
    if (url.pathname.startsWith('/o/r.git/')) {
      if (req.headers.authorization !== `Basic ${btoa('x-access-token:test-token')}`) return void send(401);
      return serveRepo(root, url.pathname.slice(2), url, req, res);
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    if (url.pathname === '/graphql') {
      const found = [...(input.query as string).matchAll(/(d\d+): object\(oid: "(\w+)"\)/g)];
      return void send(200, { data: { repository: Object.fromEntries(found.map(([, key, id]) => [key, { text: raw(['cat-file', 'blob', id!]).toString(), isTruncated: false }])) } });
    }
    const route = url.pathname.replace('/repos/o/r', '');
    if (route === '/git/ref/heads/main') return void send(200, { object: { sha: git('rev-parse', 'main') } });
    if (route.startsWith('/git/trees/')) {
      const rows = git('ls-tree', '-r', route.slice(11)).split('\n');
      return void send(200, { truncated: false, tree: rows.map((row) => /^(\d+) (\w+) (\w+)\t(.*)$/.exec(row)!).map(([, mode, type, sha, path]) => ({ mode, type, sha, path })) });
    }
    if (route === '/commits') {
      const path = url.searchParams.get('path');
      const rows = git('log', '--format=%H%x00%an%x00%aI%x00%B%x01', `-${url.searchParams.get('per_page') ?? 30}`, 'main', ...(path ? ['--', path] : [])).split('\x01').map((row) => row.trim()).filter(Boolean);
      return void send(200, rows.map((row) => row.split('\0')).map(([sha, name, date, message]) => ({ sha, parents: [{ sha: 'x' }], commit: { message, author: { name, date } } })));
    }
    if (!route.startsWith('/contents/')) return void send(404);
    const path = decodeURIComponent(route.slice(10));
    const sha = find('main', path);
    if (req.method === 'GET') {
      if (!sha) return void send(404);
      const content = raw(['cat-file', 'blob', sha]);
      if (req.headers.accept?.includes('raw')) return void res.writeHead(200).end(content);
      return void send(200, { type: 'file', encoding: 'base64', content: content.toString('base64'), sha });
    }
    if ((input.sha ?? null) !== sha) return void send(409);
    write(path, Buffer.from(input.content, 'base64'), input.message);
    send(200, { content: { sha: find('main', path) } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    bare,
    git,
    write: (path: string, content: string | null, message: string) => write(path, content === null ? null : Buffer.from(content), message),
    close: () => server.close(),
  };
}
