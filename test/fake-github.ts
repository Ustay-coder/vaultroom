import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** 이 앱이 쓰는 GitHub API만 흉내 낸 서버. 파일 하나하나의 sha 검사와 ETag 응답은 실제와 같게 한다. */
export async function startFakeGitHub(files: Record<string, string>) {
  const store = new Map(Object.entries(files));
  const commits: { path: string; message: string }[] = [];
  let down = false;
  const sha = (text: string) => createHash('sha1').update(`blob ${Buffer.byteLength(text)}\0${text}`).digest('hex');

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, body?: unknown, headers = {}) => res.writeHead(status, headers).end(body && JSON.stringify(body));
    if (down) return send(503);
    if (req.headers.authorization !== 'Bearer test-token') return send(401);
    if (url.pathname === '/repos/o/r/branches/main') return send(200, {});
    if (url.pathname === '/repos/o/r/commits') {
      const path = url.searchParams.get('path');
      return send(200, commits.filter((c) => c.path === path).toReversed().map((c) => ({ commit: { message: c.message } })));
    }
    const path = decodeURIComponent(url.pathname.replace('/repos/o/r/contents/', ''));
    const current = store.get(path);
    if (req.method === 'GET') {
      if (current === undefined) return send(404);
      const etag = `"${sha(current)}"`;
      if (req.headers['if-none-match'] === etag) return send(304);
      return send(200, { type: 'file', encoding: 'base64', content: Buffer.from(current).toString('base64'), sha: sha(current) }, { etag });
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw) as { sha?: string; content: string; message: string };
    if (current !== undefined && !body.sha) return send(422);
    if (current !== undefined && body.sha !== sha(current)) return send(409);
    const text = Buffer.from(body.content, 'base64').toString();
    store.set(path, text);
    commits.push({ path, message: body.message });
    send(200, { content: { sha: sha(text) } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    commits,
    read: (path: string) => store.get(path),
    /** 에이전트나 다른 사람이 저장소에 직접 커밋한 상황. */
    push: (path: string, edit: (text: string) => string) => {
      store.set(path, edit(store.get(path) ?? ''));
      commits.push({ path, message: 'external' });
    },
    remove: (path: string) => store.delete(path),
    setDown: (value: boolean) => (down = value),
    close: () => server.close(),
  };
}
