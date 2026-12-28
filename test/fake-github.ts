import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Files = Map<string, string>;
interface TreeChange {
  path: string;
  sha?: string | null;
  content?: string;
}

/** 이 앱이 쓰는 GitHub API만 흉내 낸 서버. 파일 sha 검사, ETag, 앞선 커밋이 있으면 거절하는 규칙은 실제와 같게 한다. */
export async function startFakeGitHub(files: Record<string, string>, { empty = false } = {}) {
  let store: Files = new Map(Object.entries(files));
  let head = 'c0';
  let count = 0;
  const history = new Map<string, Files>([[head, new Map(store)]]);
  const blobs = new Map<string, string>();
  const trees = new Map<string, Files>();
  const pending = new Map<string, { tree: string; parent: string; message: string }>();
  const commits: { path: string; message: string }[] = [];
  const log: { sha: string; message: string; author: string; date: string }[] = [];
  let down = false;
  let beforeRefUpdate: (() => void) | null = null;
  /** 글이 아닌 파일은 이름표만 store에 두고 내용은 여기 둔다. */
  const binaries = new Map<string, Buffer>();
  const bytesOf = (text: string) => binaries.get(text) ?? Buffer.from(text);
  const sha = (text: string) => {
    const bytes = bytesOf(text);
    const id = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    blobs.set(id, text);
    return id;
  };
  const record = (message: string, author: string) => log.push({ sha: head, message, author, date: new Date().toISOString() });
  /** 그 커밋에서 파일이 바로 앞 커밋과 달라졌는지. */
  const touched = (i: number, path: string) => history.get(log[i]!.sha)!.get(path) !== history.get(log[i - 1]?.sha ?? 'c0')!.get(path);
  const advance = (path: string, message: string) => {
    head = `c${++count}`;
    history.set(head, new Map(store));
    commits.push({ path, message });
    record(message, message === 'external' ? '외부 사람' : '토큰 주인');
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, body?: unknown, headers = {}) => res.writeHead(status, headers).end(body && JSON.stringify(body));
    let raw = '';
    for await (const chunk of req) raw += chunk;
    if (down) return send(503);
    if (req.headers.authorization !== 'Bearer test-token') return send(401);
    const input = raw ? JSON.parse(raw) : null;

    if (url.pathname === '/graphql') {
      const found = [...(input.query as string).matchAll(/(d\d+): object\(oid: "(\w+)"\)/g)];
      return send(200, { data: { repository: Object.fromEntries(found.map(([, key, id]) => [key, { text: blobs.get(id!), isTruncated: false }])) } });
    }
    const route = url.pathname.replace('/repos/o/r', '');
    // 커밋이 하나도 없는 저장소. 첫 파일을 올리기 전에는 브랜치도 없다.
    if (empty && req.method === 'GET') return send(route.startsWith('/git/') || route === '/commits' ? 409 : 404);
    if (route === '/branches/main') return send(200, {});
    if (route.startsWith('/commits/')) {
      const i = log.findIndex((c) => c.sha === route.slice(9));
      const [before, after] = [history.get(log[i - 1]?.sha ?? 'c0')!, history.get(log[i]!.sha)!];
      const added = new Set([...after].filter(([path]) => !before.has(path)).map(([, text]) => text));
      const gone = [...before].filter(([path]) => !after.has(path));
      return send(200, { files: gone.map(([filename, text]) => (added.has(text) ? { filename: '옮긴 곳', status: 'renamed' } : { filename, status: 'removed' })) });
    }
    if (route === '/commits') {
      const path = url.searchParams.get('path');
      const size = Number(url.searchParams.get('per_page'));
      const start = (Number(url.searchParams.get('page') ?? 1) - 1) * size;
      const from = url.searchParams.get('sha')!;
      const end = from === 'main' ? log.length : log.findIndex((c) => c.sha === from) + 1;
      const found = log.map((c, i) => ({
        sha: c.sha,
        parents: [{ sha: log[i - 1]?.sha ?? 'c0' }],
        commit: { message: c.message, author: { name: c.author, date: c.date } },
      }));
      return send(200, found.filter((_, i) => i < end && (path === null || touched(i, path))).toReversed().slice(start, start + size));
    }
    if (route === '/git/ref/heads/main') {
      if (req.headers['if-none-match'] === `"${head}"`) return send(304);
      return send(200, { object: { sha: head } }, { etag: `"${head}"` });
    }
    if (route.startsWith('/git/blobs/')) return send(200, { content: Buffer.from(blobs.get(route.slice(11))!).toString('base64') });
    if (route === '/git/trees') {
      const tree = new Map(history.get(input.base_tree)!);
      for (const change of input.tree as TreeChange[]) {
        if (change.sha === null) {
          if (!tree.delete(change.path)) return send(422);
        } else tree.set(change.path, change.content ?? blobs.get(change.sha!)!);
      }
      const id = `t${++count}`;
      trees.set(id, tree);
      return send(201, { sha: id });
    }
    if (route.startsWith('/git/trees/')) {
      const tree = [...history.get(route.slice(11))!].map(([path, text]) => ({ path, mode: '100644', type: 'blob', sha: sha(text) }));
      return send(200, { truncated: false, tree });
    }
    if (route === '/git/commits') {
      const id = `n${++count}`;
      pending.set(id, { tree: input.tree, parent: input.parents[0], message: input.message });
      return send(201, { sha: id });
    }
    if (route === '/git/refs/heads/main') {
      beforeRefUpdate?.();
      beforeRefUpdate = null;
      const commit = pending.get(input.sha)!;
      if (commit.parent !== head) return send(422);
      store = new Map(trees.get(commit.tree)!);
      head = input.sha;
      history.set(head, new Map(store));
      commits.push({ path: '', message: commit.message });
      record(commit.message, '토큰 주인');
      return send(200, {});
    }

    const path = decodeURIComponent(route.replace('/contents/', ''));
    const ref = url.searchParams.get('ref');
    const current = (ref && ref !== 'main' ? history.get(ref)! : store).get(path);
    if (req.method === 'GET') {
      if (current === undefined) return send(404);
      const etag = `"${sha(current)}"`;
      if (req.headers['if-none-match'] === etag) return send(304);
      if (req.headers.accept?.includes('raw')) return res.writeHead(200).end(bytesOf(current));
      // 실제 GitHub도 1MB가 넘는 파일은 내용 없이 준다.
      if (Buffer.byteLength(current) > 1_000_000) return send(200, { type: 'file', encoding: 'none', content: '', sha: sha(current) }, { etag });
      return send(200, { type: 'file', encoding: 'base64', content: Buffer.from(current).toString('base64'), sha: sha(current) }, { etag });
    }
    if (current !== undefined && !input.sha) return send(422);
    if (input.sha && (current === undefined || input.sha !== sha(current))) return send(409);
    const bytes = Buffer.from(input.content, 'base64');
    let text = bytes.toString();
    if (!Buffer.from(text).equals(bytes)) binaries.set((text = `binary ${binaries.size}`), bytes);
    store.set(path, text);
    empty = false;
    advance(path, input.message);
    send(200, { content: { sha: sha(text) } });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    commits,
    paths: () => [...store.keys()],
    read: (path: string) => store.get(path),
    bytes: (path: string) => bytesOf(store.get(path)!),
    /** 에이전트나 다른 사람이 저장소에 직접 커밋한 상황. */
    push: (path: string, edit: (text: string) => string) => {
      store.set(path, edit(store.get(path) ?? ''));
      advance(path, 'external');
    },
    remove: (path: string) => {
      store.delete(path);
      advance(path, 'external');
    },
    setDown: (value: boolean) => (down = value),
    /** 이름 바꾸기 커밋이 올라가기 직전에 끼어든다. */
    onceBeforeRefUpdate: (run: () => void) => (beforeRefUpdate = run),
    close: () => server.close(),
  };
}
