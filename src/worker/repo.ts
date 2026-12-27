import { FileIndex, movedPath, rewriteLinks, type Move } from '../shared/links.ts';
import { blobSha, decodeBase64, githubRequest, RemoteError, UnsupportedError, type GitHubConfig } from './github.ts';

export interface Entry {
  path: string;
  mode: string;
  type: string;
  sha: string;
}

export interface Tree {
  commit: string;
  /** 숨김 파일과 숨김 폴더는 뺀다. */
  entries: Entry[];
  /** 폴더를 옮길 때 함께 옮길 숨김 파일. */
  hidden: Entry[];
}

/** 한 번에 읽는 문서 수. 많으면 GitHub가 응답을 만들다 시간을 넘긴다. */
export const READ_BATCH = 50;
const MAX_ROUNDS = 3;

export const isReadableDoc = (entry: Entry) => entry.path.endsWith('.md') && entry.mode !== '120000';
const isVisible = (path: string) => path.split('/').every((part) => !part.startsWith('.'));

/** 저장소 전체를 다루는 작업. 파일 목록, 이름 바꾸기, 삭제. */
export class GitHubRepo {
  #head: { etag: string; commit: string } | null = null;
  #tree: Tree | null = null;

  constructor(private readonly config: GitHubConfig) {}

  /** 마지막으로 읽은 목록. 저장소에 연결하지 못할 때 대신 보여 준다. */
  get lastTree(): Tree | null {
    return this.#tree;
  }

  /** 숨김 폴더를 뺀 모든 파일. 저장소가 그대로면 다시 받지 않는다. */
  async tree(): Promise<Tree> {
    const commit = await this.#readHead();
    if (this.#tree?.commit === commit) return this.#tree;
    const body = await this.#json<{ truncated: boolean; tree: Entry[] }>('파일 목록을 읽지', `/git/trees/${commit}?recursive=1`);
    if (body.truncated) throw new UnsupportedError('저장소에 파일이 너무 많아 목록을 만들 수 없습니다');
    const files = body.tree.filter((e) => e.type === 'blob');
    return (this.#tree = { commit, entries: files.filter((e) => isVisible(e.path)), hidden: files.filter((e) => !isVisible(e.path)) });
  }

  /**
   * 파일 이동과 링크 수정을 커밋 하나로 올린다. 그사이 다른 커밋이 생기면 처음부터 다시 계산한다.
   * 옮기지 않은 문서 가운데 링크를 고친 수를 돌려준다. check는 최신 목록으로 이동해도 되는지 확인하고, 안 되면 예외를 던진다.
   */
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

  /** 파일을 지우는 커밋을 올린다. check는 rename과 같다. 지운 내용은 저장소 기록에 남는다. */
  async remove(path: string, editor: string, check: (tree: Tree) => void): Promise<void> {
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const tree = await this.tree();
      check(tree);
      const { mode } = tree.entries.find((e) => e.path === path)!;
      if (await this.#publish(await this.#commit('문서를 삭제하지', tree, [{ path, mode, type: 'blob', sha: null }], `${path} 삭제\n\n편집: ${editor}`))) return;
    }
    throw new RemoteError('저장소가 계속 바뀌어 삭제하지 못했습니다. 잠시 뒤 다시 해 주세요');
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
        const exact = text !== null && (await blobSha(new TextEncoder().encode(text!))) === doc.sha;
        const original = exact ? text! : await this.#readBlob(doc);
        if (original === null) continue;
        const next = rewrite(doc.path, original);
        if (next !== original) edited.set(doc.path, next);
      }
    }
    return edited;
  }

  /** 검색에 쓸 내용. 묶음은 READ_BATCH를 넘기지 않는다. UTF-8이 아닌 문서는 빈 글로 준다. */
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
    const next = await this.#json<{ sha: string }>(what, '/git/trees', { base_tree: tree.commit, tree: changes });
    return (await this.#json<{ sha: string }>(what, '/git/commits', { message, tree: next.sha, parents: [tree.commit] })).sha;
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
    const res = await this.#request(`/git/ref/heads/${this.#branch}`, { headers: this.#head ? { 'If-None-Match': this.#head.etag } : {} });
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
