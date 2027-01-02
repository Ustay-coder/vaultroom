import { addMessage, CommitStore, deletionsOf, editorsOf, findLastEdit, isOurs, landedSaves, saveMessage, treeOf, type Change } from './commits.ts';
import { OPEN, type GitStore } from './gitstore.ts';
import { NO_COMMIT } from '../shared/pack.ts';
import { MAX_BYTES, RemoteError, UnsupportedError, type Deletion, type Entry, type RemoteDoc, type RemoteFile, type SaveRequest, type StagePush, type Tree } from './store.ts';

/** 지운 문서를 찾으려고 살펴볼, 파일이 없어진 커밋 수. */
const MAX_REMOVALS = 800;
/** 고친 글을 한 번에 넘길 글자 수. Durable Object에 보내는 값은 32MB까지다. */
const SEND_CHARS = 4_000_000;
/** 마지막으로 고친 사람이 없는 커밋의 작성자. */
const NOBODY = 'Vaultroom';

type Git = DurableObjectStub<GitStore>;
/** 오류가 난 연결은 다시 쓸 수 없어 부를 때마다 새로 연결한다. */
type Connect = () => Git;

async function ask<T>(connect: Connect, what: string, work: (git: Git) => Promise<T>, again = false): Promise<T> {
  try {
    return await (again ? work(connect()).catch(() => work(connect())) : work(connect()));
  } catch (error) {
    console.error('own store failed', what, error);
    if (/SQLITE_FULL|storage limit|database or disk is full/i.test(String(error))) throw new RemoteError('Vaultroom의 저장 공간이 가득 찼습니다');
    throw new RemoteError(`Vaultroom의 문서 보관함에서 ${what} 못했습니다`);
  }
}

const CONFLICT = '같은 이름의 파일이나 폴더가 이미 있습니다';

class OwnDoc implements RemoteDoc {
  #last: RemoteFile | null = null;

  constructor(
    private readonly connect: Connect,
    private readonly path: string,
  ) {}

  async read(): Promise<RemoteFile | null> {
    const last = this.#last;
    const found = await ask(this.connect, '문서를 읽지', async (git) => git.read(this.path, last?.sha ?? null), true);
    if (!found) return (this.#last = null);
    if (last && found.sha === last.sha) return last;
    if (found.size > MAX_BYTES || !found.bytes || found.mode === '120000') throw new UnsupportedError('1MB가 넘거나 일반 파일이 아닌 문서는 열 수 없습니다');
    const text = decode(found.bytes);
    if (text === null) throw new UnsupportedError('UTF-8이 아닌 문서는 열 수 없습니다');
    return (this.#last = { text, sha: found.sha });
  }

  async write(save: SaveRequest) {
    const bytes = new TextEncoder().encode(save.text);
    if (bytes.length > MAX_BYTES) throw new UnsupportedError('문서가 1MB를 넘어 저장할 수 없습니다');
    const saved = await ask(this.connect, '문서를 저장하지', async (git) => git.save(this.path, bytes, save.baseSha, saveMessage(this.path, save), save.editors.join(', ') || NOBODY));
    if (saved === 'conflict') throw new UnsupportedError(CONFLICT);
    return saved;
  }

  async findSaves(ids: string[]) {
    return landedSaves(ids, await this.#history(this.path, null, 100));
  }

  lastEdit() {
    return findLastEdit(this.path, (path, from) => this.#history(path, from, 20));
  }

  #history(path: string, from: string | null, count: number) {
    return ask(this.connect, '기록을 읽지', async (git) => git.history(path, from, count), true);
  }
}

/** 문서를 Vaultroom 안에 둔다. 밖의 서비스가 없어도 된다. */
export class OwnRepo extends CommitStore {
  #tree: Tree | null = null;

  constructor(private readonly connect: Connect) {
    super();
  }

  doc(path: string) {
    return new OwnDoc(this.connect, path);
  }

  get lastTree(): Tree | null {
    return this.#tree;
  }

  async tree(): Promise<Tree> {
    const known = this.#tree;
    const { commit, files } = await ask(this.connect, '파일 목록을 읽지', async (git) => git.tree(known?.commit ?? null), true);
    return files ? (this.#tree = treeOf(commit, files)) : known!;
  }

  open(path: string): Promise<ReadableStream | null> {
    return ask(this.connect, '파일을 읽지', async (git) => {
      const res = await git.fetch(`https://store${OPEN}?${new URLSearchParams({ path })}`);
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`open ${res.status}`);
      return res.body ?? new Blob([]).stream();
    }, true);
  }

  async addFile(path: string, bytes: Uint8Array, editor: string): Promise<boolean> {
    const saved = await ask(this.connect, '파일을 저장하지', async (git) => git.save(path, bytes, null, addMessage(path, editor), editor));
    if (saved === 'conflict') throw new UnsupportedError(CONFLICT);
    return saved !== 'stale';
  }

  async deleted(tree: Tree): Promise<{ docs: Deletion[]; more: boolean }> {
    const removals = await ask(this.connect, '기록을 읽지', async (git) => git.removals(MAX_REMOVALS), true);
    const outside = new Map(removals.filter(({ commit }) => !isOurs(commit.commit.message)).map(({ commit, paths }) => [commit.sha, { paths, more: false }]));
    return deletionsOf(removals.map(({ commit }) => commit), tree, removals.length === MAX_REMOVALS, ({ sha }) => outside.get(sha) ?? null);
  }

  async stage({ branch, from, to, pack }: StagePush): Promise<'ok' | 'stale'> {
    const result = await ask(this.connect, '보낸 파일을 받지', async (git) => git.stage(branch, from === NO_COMMIT ? null : from, to, pack));
    if (result === 'bad') throw new RemoteError('보낸 파일을 읽지 못했습니다. 다시 눌러 주세요');
    return result;
  }

  async staged(branch: string): Promise<{ commit: string; ids: Set<string> } | null> {
    const staged = await ask(this.connect, '맡긴 파일을 읽지', async (git) => git.staged(branch), true);
    return staged && { commit: staged.commit, ids: new Set(staged.ids) };
  }

  async dropStaged(branch: string): Promise<void> {
    await ask(this.connect, '맡긴 파일을 지우지', async (git) => git.dropStaged(branch));
  }

  protected async readTexts(docs: Entry[]): Promise<(string | null)[]> {
    const texts: (string | null)[] = [];
    while (texts.length < docs.length) {
      const ids = docs.slice(texts.length).map(({ sha }) => sha);
      const found = await ask(this.connect, '문서를 읽지', async (git) => git.blobs(ids), true);
      texts.push(...found.map((bytes) => bytes && decode(bytes)));
    }
    return texts;
  }

  /** readTexts가 이미 원본 그대로 읽는다. 거기서 못 읽은 문서는 여기서도 못 읽는다. */
  protected async exactText(): Promise<null> {
    return null;
  }

  protected async shaAt(commit: string, path: string): Promise<string> {
    const sha = await ask(this.connect, '지운 내용을 읽지', async (git) => git.shaAt(commit, path), true);
    if (!sha) throw new RemoteError('지운 내용을 찾지 못했습니다');
    return sha;
  }

  protected async commit(what: string, tree: Tree, changes: Change[], message: string, beforePublish?: () => void): Promise<boolean> {
    const placing = await this.#store(what, changes);
    beforePublish?.();
    const author = editorsOf(message) ?? NOBODY;
    let outcome;
    try {
      outcome = await ask(this.connect, what, async (git) => git.commit(tree.commit, placing, message, author));
    } catch (error) {
      // 응답만 잃고 커밋은 올라갔을 수 있다.
      if (!(await ask(this.connect, what, async (git) => git.landed(tree.commit, message)).catch(() => false))) throw error;
      return true;
    }
    if (outcome === 'conflict') throw new UnsupportedError(CONFLICT);
    return outcome === 'ok';
  }

  /** 새로 쓴 글을 먼저 보관함에 넣고 그 이름으로 바꾼다. */
  async #store(what: string, changes: Change[]) {
    const ids = new Map<Change, string>();
    let batch: (Change & { content: string })[] = [];
    let size = 0;
    const send = async () => {
      const added = await ask(this.connect, what, async (git) => git.add(batch.map(({ content }) => new TextEncoder().encode(content))), true);
      for (const [n, change] of batch.entries()) ids.set(change, added[n]!);
      [batch, size] = [[], 0];
    };
    for (const change of changes) {
      if (!('content' in change)) continue;
      if (size && size + change.content.length > SEND_CHARS) await send();
      batch.push(change);
      size += change.content.length;
    }
    if (batch.length) await send();
    return changes.map((change) => ({ path: change.path, mode: change.mode, sha: 'content' in change ? ids.get(change)! : change.sha }));
  }
}

/** UTF-8이 아니면 null. */
function decode(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}
