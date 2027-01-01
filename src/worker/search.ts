import { movedPath, type Move } from '../shared/links.ts';
import { folderPrefix, titleOf } from '../shared/path.ts';
import { nameDate, plainText, searchTerms, type Found, type SearchResult } from '../shared/search.ts';
import { isReadableDoc, READ_BATCH, type Store, type Tree } from './store.ts';

const MAX_RESULTS = 50;
/** SQLite 한 행은 2MB까지다. 한글은 글자마다 3바이트를 쓴다. */
const MAX_CHARS = 600_000;
const FRESH_MS = 10_000;

/**
 * 볼트의 문서 내용을 SQLite에 두고 찾는다. 바뀐 문서만 다시 읽는다.
 *
 * 전문 검색(FTS5)의 trigram은 세 글자부터 찾을 수 있어 '채용' 같은 두 글자 낱말을 놓친다.
 * 조직 하나의 문서는 전부 훑어도 빠르므로 낱말이 들어 있는지를 그대로 확인한다.
 */
export class SearchIndex {
  #running = false;
  #failed = false;
  #left: number | null = null;
  #checkedAt = 0;
  /** 이름을 바꾼 횟수. 색인을 맞추는 사이에 늘었으면 읽어 둔 목록은 옛것이다. */
  #moves = 0;
  readonly #sql: SqlStorage;
  readonly #top: string;

  constructor(
    storage: DurableObjectStorage,
    folder: string,
    private readonly repo: Pick<Store, 'texts'>,
    private readonly readTree: () => Promise<Tree>,
    private readonly isShown: (path: string) => boolean,
  ) {
    this.#sql = storage.sql;
    this.#top = folderPrefix(folder);
    this.#sql.exec('CREATE TABLE IF NOT EXISTS docs (path TEXT PRIMARY KEY, sha TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL)');
    // 보여 주는 폴더를 바꾸면 전에 읽어 둔 문서가 검색에 나오지 않게 비운다.
    if (storage.kv.get('indexed-folder') !== this.#top) {
      this.#sql.exec('DELETE FROM docs');
      storage.kv.put('indexed-folder', this.#top);
    }
  }

  /** 뒤에서 색인을 최신으로 맞춘다. 이미 맞추는 중이거나 방금 맞췄으면 아무것도 하지 않는다. */
  refresh() {
    if (this.#running || Date.now() - this.#checkedAt < FRESH_MS) return;
    this.#running = true;
    void this.#update()
      .then(
        () => (this.#failed = false),
        (error: unknown) => {
          this.#failed = true;
          console.error('search index failed', error);
        },
      )
      .finally(() => {
        this.#running = false;
        this.#checkedAt = Date.now();
      });
  }

  /** 저장소에서 옮긴 문서를 다시 읽기 전에도 새 이름으로 찾게 한다. docs는 옮긴 문서의 옛 경로. */
  moved(move: Move, docs: string[]) {
    this.#moves++;
    const known = new Set(this.#sql.exec<{ path: string }>('SELECT path FROM docs').toArray().map((doc) => doc.path));
    for (const path of known) {
      const to = movedPath(path, move);
      if (to !== path) this.#sql.exec('UPDATE OR REPLACE docs SET path = ?, name = ? WHERE path = ?', to, this.#nameOf(to), path);
    }
    // 아직 읽지 못한 문서를 옮겼으면 다 읽을 때까지 기다리라고 알린다.
    if (docs.some((path) => !known.has(path) && !known.has(movedPath(path, move)))) this.#left = null;
    this.#checkedAt = 0;
    this.refresh();
  }

  find(query: string): SearchResult {
    this.refresh();
    const terms = searchTerms(query);
    return {
      ...(terms.length ? this.#match(terms) : { found: [], total: 0 }),
      // 처음 읽을 때만 기다리게 한다. 그 뒤의 확인은 화면에 알릴 일이 아니다.
      state: this.#failed ? 'failed' : this.#running && this.#left !== 0 ? 'reading' : 'ready',
      left: this.#left ?? 0,
    };
  }

  /** 이름에 든 낱말이 많은 것부터, 그 안에서는 이름의 날짜가 최신인 것부터 준다. */
  #match(terms: string[]): { found: Found[]; total: number } {
    const has = (column: string) => `instr(${column}, ?) > 0`;
    const where = terms.map(() => `(${has('name')} OR ${has('lower(text)')})`).join(' AND ');
    const inName = terms.map(() => `(${has('name')})`).join(' + ');
    const first = terms.map(() => 'nullif(instr(lower(text), ?), 0)').join(', ');
    const all = this.#sql
      .exec<{ path: string; named: number; at: number }>(
        `SELECT path, ${inName} AS named, coalesce(${first}, 0, 0) AS at FROM docs WHERE ${where} ORDER BY name`,
        ...terms,
        ...terms,
        ...terms.flatMap((term) => [term, term]),
      )
      .toArray()
      .map((doc) => ({ ...doc, date: nameDate(titleOf(doc.path)) }))
      .sort((a, b) => b.named - a.named || (a.date === b.date ? 0 : a.date < b.date ? 1 : -1));
    return { found: all.slice(0, MAX_RESULTS).map(({ path, at }) => ({ path, excerpt: at ? this.#excerpt(path, at, terms) : '' })), total: all.length };
  }

  #excerpt(path: string, at: number, terms: string[]): string {
    // 기호를 빼면 짧아지고 앞이 잘린 링크가 남을 수 있어 넉넉히 읽은 다음 자른다.
    const from = Math.max(1, at - 200);
    const { text } = this.#sql.exec<{ text: string }>('SELECT substr(text, ?, 800) AS text FROM docs WHERE path = ?', from, path).one();
    const find = (value: string) => {
      const lower = value.toLowerCase();
      return lower.indexOf(terms.find((term) => lower.includes(term)) ?? '\0');
    };
    const flat = (value: string) => value.replace(/\s+/g, ' ').trim();
    // 링크 주소처럼 빠지는 자리에서 찾았으면 찾은 낱말이 보이게 원문을 준다.
    const plain = flat(plainText(text));
    const shown = find(plain) >= 0 ? plain : flat(text);
    const start = Math.max(0, find(shown) - 40);
    return (from > 1 || start ? '…' : '') + shown.slice(start, start + 200).trim();
  }

  /** 찾을 때 견주는 이름. 모든 문서에 붙는 맨 위 폴더는 뺀다. */
  #nameOf(path: string) {
    return path.normalize('NFC').slice(this.#top.length).replace(/\.md$/, '').toLowerCase();
  }

  async #update(): Promise<void> {
    const moves = this.#moves;
    const tree = await this.readTree();
    if (moves !== this.#moves) return this.#update();
    const known = new Map(this.#sql.exec<{ path: string; sha: string }>('SELECT path, sha FROM docs').toArray().map((doc) => [doc.path, doc.sha]));
    const docs = tree.entries.filter((entry) => isReadableDoc(entry) && this.isShown(entry.path));
    const current = new Set(docs.map((doc) => doc.path));
    for (const path of known.keys()) if (!current.has(path)) this.#sql.exec('DELETE FROM docs WHERE path = ?', path);

    const changed = docs.filter((doc) => known.get(doc.path) !== doc.sha);
    this.#left = changed.length;
    while (changed.length) {
      const batch = changed.splice(0, READ_BATCH);
      const texts = await this.repo.texts(batch);
      if (moves !== this.#moves) return this.#update();
      for (const [n, { path, sha }] of batch.entries()) {
        const text = texts[n]!.normalize('NFC').slice(0, MAX_CHARS);
        this.#sql.exec('INSERT OR REPLACE INTO docs (path, sha, name, text) VALUES (?, ?, ?, ?)', path, sha, this.#nameOf(path), text);
      }
      this.#left = changed.length;
    }
  }
}
