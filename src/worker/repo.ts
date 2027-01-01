import { FileIndex, movedPath, rewriteLinks, type Move } from '../shared/links.ts';
import { blobId } from '../shared/pack.ts';
import { pathKey } from '../shared/path.ts';
import { addFile, contentsUrl, decodeBase64, editOf, githubFetch, GitHubDoc, githubRequest, isOurs, removedBy, type Commit, type GitHubConfig } from './github.ts';
import { isReadableDoc, READ_BATCH, RemoteError, UnsupportedError, type Deletion, type Entry, type StagePush, type Store, type Tree } from './store.ts';

/** 트리를 만드는 요청 하나에 넣는 변경 수. 수천 개를 한 번에 넣으면 제한 시간을 넘길 수 있다. */
const TREE_BATCH = 500;
const MAX_ROUNDS = 3;

/**
 * 지운 문서를 찾으려고 거슬러 올라갈 커밋 묶음(100개씩)과, 무엇을 지웠는지 하나씩 물어볼 밖의 커밋 수.
 * Worker가 요청 하나에 GitHub를 부를 수 있는 횟수(무료 요금제 50번)를 넘기지 않게 한다.
 */
const HISTORY_PAGES = 8;
const MAX_OUTSIDE = 30;
const OUTSIDE_BATCH = 10;
/** GitHub가 커밋 하나에서 한 번에 알려 주는 파일 수. */
const COMMIT_FILES = 300;

/** 빈 저장소에 첫 커밋으로 넣는 파일. 숨김 파일이라 웹과 옵시디언의 목록에 나오지 않는다. */
const FIRST_FILE = '.vaultroom';
const FIRST_TEXT = 'Vaultroom이 빈 저장소에서 시작하려고 만든 파일입니다. 지워도 됩니다.\n';

const isVisible = (path: string) => path.split('/').every((part) => !part.startsWith('.'));

/** 문서를 GitHub 저장소에 둔다. */
export class GitHubRepo implements Store {
  #head: { etag: string; commit: string } | null = null;
  #tree: Tree | null = null;
  /** 밖에서 올린 커밋이 지운 문서. 커밋은 바뀌지 않으므로 한 번만 물어본다. */
  #outside = new Map<string, { paths: string[]; more: boolean }>();

  constructor(private readonly config: GitHubConfig) {}

  doc(path: string) {
    return new GitHubDoc(this.config, path);
  }

  addFile(path: string, bytes: Uint8Array, editor: string) {
    return addFile(this.config, path, bytes, editor);
  }

  async open(path: string): Promise<ReadableStream | null> {
    const res = await githubFetch(this.config, `${contentsUrl(this.config, path)}?ref=${encodeURIComponent(this.config.branch)}`, {
      headers: { Accept: 'application/vnd.github.raw+json' },
      signal: AbortSignal.timeout(60_000),
    }).catch(() => {
      throw new RemoteError('GitHub에 연결하지 못했습니다');
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new RemoteError('파일을 읽지 못했습니다');
    return res.body ?? new Blob([]).stream();
  }

  get lastTree(): Tree | null {
    return this.#tree;
  }

  async tree(): Promise<Tree> {
    const commit = await this.#readHead();
    if (this.#tree?.commit === commit) return this.#tree;
    const body = await this.#json<{ truncated: boolean; tree: Entry[] }>('파일 목록을 읽지', `/git/trees/${commit}?recursive=1`);
    if (body.truncated) throw new UnsupportedError('저장소에 파일이 너무 많아 목록을 만들 수 없습니다');
    const files = body.tree.filter((e) => e.type === 'blob');
    return (this.#tree = { commit, entries: files.filter((e) => isVisible(e.path)), hidden: files.filter((e) => !isVisible(e.path)) });
  }

  /** 그사이 다른 커밋이 생기면 처음부터 다시 계산한다. */
  async rename(move: Move, editor: string, check: (tree: Tree) => void, beforePublish: () => void): Promise<number> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      const edited = await this.#relink(tree, move);
      const changes: object[] = [];
      let relinked = 0;
      for (const { path, mode, sha } of [...tree.entries, ...tree.hidden]) {
        const to = movedPath(path, move);
        const content = edited.get(path);
        if (to !== path) changes.push({ path, mode, type: 'blob', sha: null });
        else if (content !== undefined) relinked++;
        if (to !== path || content !== undefined) changes.push({ path: to, mode, type: 'blob', ...(content === undefined ? { sha } : { content }) });
      }
      const links = relinked ? `링크를 고친 문서: ${relinked}개\n` : '';
      const commit = await this.#commit('이름을 바꾸지', tree, changes, `${move.from} ${move.folder ? '폴더 ' : ''}이름을 ${move.to}로 변경\n\n${links}편집: ${editor}`);
      beforePublish();
      if (await this.#publish(commit)) return relinked;
    }
    throw new RemoteError('저장소가 계속 바뀌어 이름을 바꾸지 못했습니다. 잠시 뒤 다시 해 주세요');
  }

  async remove(path: string, editor: string, check: (tree: Tree) => void): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      const { mode } = tree.entries.find((e) => e.path === path)!;
      if (await this.#publish(await this.#commit('문서를 삭제하지', tree, [{ path, mode, type: 'blob', sha: null }], `${path} 삭제\n\n편집: ${editor}`))) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 삭제하지 못했습니다. 잠시 뒤 다시 해 주세요');
  }

  /** 옵시디언이나 Git에서 지운 것도 찾는다. */
  async deleted(tree: Tree): Promise<{ docs: Deletion[]; more: boolean }> {
    const commits: Commit[] = [];
    let more = true;
    for (let page = 1; more && page <= HISTORY_PAGES; page++) {
      const query = new URLSearchParams({ sha: tree.commit, per_page: '100', page: String(page) });
      const found = await this.#json<Commit[]>('기록을 읽지', `/commits?${query}`);
      commits.push(...found);
      more = found.length === 100;
    }

    // 합치는 커밋은 다른 갈래에서 이미 지운 것을 다시 보여 줄 뿐이다.
    const outside = commits.filter((c) => c.parents.length === 1 && !isOurs(c.commit.message) && !this.#outside.has(c.sha));
    if (outside.length > MAX_OUTSIDE) more = true;
    for (let i = 0; i < Math.min(outside.length, MAX_OUTSIDE); i += OUTSIDE_BATCH) {
      await Promise.all(outside.slice(i, Math.min(i + OUTSIDE_BATCH, MAX_OUTSIDE)).map((c) => this.#readOutside(c.sha)));
    }

    const taken = new Set(tree.entries.map((e) => pathKey(e.path)));
    const docs: Deletion[] = [];
    for (const commit of commits) {
      const parent = commit.parents[0]?.sha;
      const edit = editOf(commit);
      if (!parent || !edit) continue;
      const removed = removedBy(commit.commit.message);
      const known = removed === null ? this.#outside.get(commit.sha) : { paths: [removed], more: false };
      if (known?.more) more = true;
      for (const path of known?.paths ?? []) {
        if (taken.has(pathKey(path))) continue;
        taken.add(pathKey(path)); // 여러 번 지웠으면 마지막 것만 보여 준다.
        docs.push({ path, parent, ...edit });
      }
    }
    return { docs, more };
  }

  async #readOutside(commit: string) {
    const { files = [] } = await this.#json<{ files?: { filename: string; status: string }[] }>('기록을 읽지', `/commits/${commit}`);
    // 이름만 바꾼 파일은 removed가 아니라 renamed로 온다.
    const paths = files.filter((f) => f.status === 'removed' && f.filename.endsWith('.md')).map((f) => f.filename);
    this.#outside.set(commit, { paths, more: files.length >= COMMIT_FILES });
  }

  async restore({ path, parent }: Deletion, editor: string, check: (tree: Tree) => void): Promise<void> {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    const { sha } = await this.#json<{ sha: string }>('지운 내용을 읽지', `/contents/${encoded}?ref=${parent}`);
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      if (await this.#publish(await this.#commit('문서를 되살리지', tree, [{ path, mode: '100644', type: 'blob', sha }], `${path} 되살림\n\n편집: ${editor}`))) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 되살리지 못했습니다. 잠시 뒤 다시 해 주세요');
  }

  /** 내용은 메모리에 모으지 않고 흘려보낸다. 어느 브랜치를 바꿀지는 여기서 적으므로 보낸 쪽은 다른 브랜치를 건드릴 수 없다. */
  async stage({ branch, from, to, pack, size }: StagePush): Promise<'ok' | 'stale'> {
    const ref = `refs/heads/${branch}`;
    const line = `${from} ${to} ${ref}\0 report-status agent=vaultroom\n`;
    const command = new TextEncoder().encode(`${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`);

    const { readable, writable } = new FixedLengthStream(command.length + size);
    const sending = (async () => {
      const writer = writable.getWriter();
      await writer.write(command);
      writer.releaseLock();
      await pack.pipeTo(writable);
    })();
    // GitHub가 다 받기 전에 거절하면 보내기도 실패한다. 까닭은 응답에 있다.
    sending.catch(() => {});
    const res = await fetch(`${this.config.git}/${this.config.repo}.git/git-receive-pack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-git-receive-pack-request', Authorization: `Basic ${btoa(`x-access-token:${this.config.token}`)}`, 'User-Agent': 'git/vaultroom' },
      body: readable,
    }).catch((error: unknown) => {
      console.error('git push failed', error);
      return null;
    });
    const report = await res?.text();
    if (!res?.ok || !report?.includes('unpack ok')) {
      console.error('git push refused', res?.status, report?.slice(0, 500));
      throw new RemoteError('GitHub에 올리지 못했습니다. 잠시 뒤 다시 눌러 주세요');
    }
    return report.includes(`ok ${ref}`) ? 'ok' : 'stale';
  }

  async staged(branch: string): Promise<{ commit: string; ids: Set<string> } | null> {
    const res = await this.#request(`/git/ref/heads/${branch}`);
    if (res.status === 404) return null;
    if (!res.ok) throw new RemoteError(`GitHub에서 맡긴 파일을 읽지 못했습니다 (${res.status})`);
    const commit = (await res.json<{ object: { sha: string } }>()).object.sha;
    const { truncated, tree } = await this.#json<{ truncated: boolean; tree: Entry[] }>('맡긴 파일을 읽지', `/git/trees/${commit}`);
    if (truncated) throw new UnsupportedError('볼트에 파일이 너무 많아 한 번에 옮길 수 없습니다');
    return { commit, ids: new Set(tree.map((entry) => entry.sha)) };
  }

  async dropStaged(branch: string): Promise<void> {
    await this.#request(`/git/refs/heads/${branch}`, { method: 'DELETE' });
  }

  async place(plan: (tree: Tree) => { path: string; sha: string }[], message: (count: number) => string): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      const files = plan(tree);
      if (!files.length) return;
      if (await this.#publish(await this.#commit('파일을 옮기지', tree, files.map(({ path, sha }) => ({ path, mode: '100644', type: 'blob', sha })), message(files.length)))) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 옮기지 못했습니다. 잠시 뒤 다시 눌러 주세요');
  }

  /** 이름을 바꾸면 내용이 달라지는 문서와 그 새 내용. */
  async #relink(tree: Tree, move: Move): Promise<Map<string, string>> {
    const paths = tree.entries.map((e) => e.path);
    const before = new FileIndex(paths);
    const after = new FileIndex(paths.map((p) => movedPath(p, move)));
    const rewrite = (path: string, text: string) => rewriteLinks(text, path, move, before, after);

    const docs = tree.entries.filter(isReadableDoc);
    const edited = new Map<string, string>();
    for (let i = 0; i < docs.length; i += READ_BATCH) {
      const batch = docs.slice(i, i + READ_BATCH);
      const texts = await this.#readTexts(batch);
      for (const [n, doc] of batch.entries()) {
        const text = texts[n];
        if (text !== null && rewrite(doc.path, text!) === text) continue;
        // GraphQL은 큰 문서를 자르고 깨진 글자를 바꿔 준다. 고칠 문서가 원본과 다르면 원본 바이트로 다시 읽는다.
        const exact = text !== null && (await blobId(new TextEncoder().encode(text!))) === doc.sha;
        const original = exact ? text! : await this.#readBlob(doc);
        if (original === null) continue;
        const next = rewrite(doc.path, original);
        if (next !== original) edited.set(doc.path, next);
      }
    }
    return edited;
  }

  async texts(docs: Entry[]): Promise<string[]> {
    const texts = await this.#readTexts(docs);
    for (const [n, doc] of docs.entries()) texts[n] ??= (await this.#readBlob(doc)) ?? '';
    return texts as string[];
  }

  async #readBlob(doc: Entry): Promise<string | null> {
    return decodeBase64((await this.#json<{ content: string }>('문서를 읽지', `/git/blobs/${doc.sha}`)).content);
  }

  /** 문서마다 요청하면 큰 볼트에서 Worker의 요청 한도를 넘어서 묶어서 읽는다. 온전히 읽지 못한 문서는 null이다. */
  async #readTexts(docs: Entry[]): Promise<(string | null)[]> {
    const [owner, name] = this.config.repo.split('/');
    const fields = docs.map((doc, n) => `d${n}: object(oid: "${doc.sha}") { ... on Blob { text isTruncated } }`).join('\n');
    const res = await githubRequest(this.config, '/graphql', {
      method: 'POST',
      body: JSON.stringify({
        query: `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${fields} } }`,
        variables: { owner, name },
      }),
    });
    if (!res.ok) throw new RemoteError(`GitHub에서 문서를 읽지 못했습니다 (${res.status})`);
    const { data } = await res.json<{ data?: { repository?: Record<string, { text: string | null; isTruncated: boolean } | null> } }>();
    if (!data?.repository) throw new RemoteError('GitHub에서 문서를 읽지 못했습니다');
    return docs.map((_, n) => {
      const blob = data.repository![`d${n}`];
      return blob && !blob.isTruncated ? blob.text : null;
    });
  }

  /** tree에서 changes만 바꾼 커밋을 만든다. publish하기 전에는 아무에게도 보이지 않는다. */
  async #commit(what: string, tree: Tree, changes: object[], message: string): Promise<string> {
    let next = tree.commit;
    for (let i = 0; i < changes.length; i += TREE_BATCH) {
      next = (await this.#json<{ sha: string }>(what, '/git/trees', { base_tree: next, tree: changes.slice(i, i + TREE_BATCH) })).sha;
    }
    return (await this.#json<{ sha: string }>(what, '/git/commits', { message, tree: next, parents: [tree.commit] })).sha;
  }

  /** 브랜치를 새 커밋으로 옮긴다. 다른 커밋이 먼저 올라왔으면 아무것도 바꾸지 않고 false를 돌려준다. */
  async #publish(commit: string): Promise<boolean> {
    try {
      const res = await this.#request(`/git/refs/heads/${this.#branch}`, { method: 'PATCH', body: JSON.stringify({ sha: commit, force: false }) });
      if (res.ok) return true;
      if (res.status !== 422 && res.status !== 409) throw new RemoteError(`GitHub에 저장하지 못했습니다 (${res.status})`);
    } catch (error) {
      // 응답만 잃고 커밋은 올라갔을 수 있다.
      if ((await this.#readHead().catch(() => null)) !== commit) throw error;
      return true;
    }
    return false;
  }

  async #readHead(): Promise<string> {
    const read = () => this.#request(`/git/ref/heads/${this.#branch}`, { headers: this.#head ? { 'If-None-Match': this.#head.etag } : {} });
    let res = await read();
    // 막 만든 저장소에는 커밋도 브랜치도 없어 409가 온다. 첫 커밋을 올리면 브랜치가 생긴다.
    if (res.status === 409) {
      await addFile(this.config, FIRST_FILE, new TextEncoder().encode(FIRST_TEXT), 'Vaultroom');
      res = await read();
    }
    if (res.status === 304 && this.#head) return this.#head.commit;
    if (!res.ok) throw new RemoteError(`저장소나 브랜치를 읽을 수 없습니다 (${res.status})`);
    const commit = (await res.json<{ object: { sha: string } }>()).object.sha;
    const etag = res.headers.get('etag');
    this.#head = etag ? { etag, commit } : null;
    return commit;
  }

  get #branch() {
    return this.config.branch.split('/').map(encodeURIComponent).join('/');
  }

  #request(path: string, init?: RequestInit) {
    return githubRequest(this.config, `/repos/${this.config.repo}${path}`, init);
  }

  async #json<T>(what: string, path: string, body?: unknown): Promise<T> {
    const res = await this.#request(path, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    if (!res.ok) throw new RemoteError(`GitHub에서 ${what} 못했습니다 (${res.status})`);
    return res.json<T>();
  }
}
