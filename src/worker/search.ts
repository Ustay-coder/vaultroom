import { folderPrefix } from '../shared/path.ts';
import { searchTerms, type Found, type SearchResult } from '../shared/search.ts';
import { isReadableDoc, READ_BATCH, type GitHubRepo, type Tree } from './repo.ts';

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
  readonly #sql: SqlStorage;
  readonly #top: string;

  constructor(
    storage: DurableObjectStorage,
    folder: string,
    private readonly repo: GitHubRepo,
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

  find(query: string): SearchResult {
    this.refresh();
    const terms = searchTerms(query);
    return {
      found: terms.length ? this.#match(terms) : [],
      // 처음 읽을 때만 기다리게 한다. 그 뒤의 확인은 화면에 알릴 일이 아니다.
      state: this.#failed ? 'failed' : this.#running && this.#left !== 0 ? 'reading' : 'ready',
      left: this.#left ?? 0,
    };
  }

  #match(terms: string[]): Found[] {
    const has = (column: string) => `instr(${column}, ?) > 0`;
    const where = terms.map(() => `(${has('name')} OR ${has('lower(text)')})`).join(' AND ');
    const inName = terms.map(() => `(${has('name')})`).join(' + ');
    const first = terms.map(() => 'nullif(instr(lower(text), ?), 0)').join(', ');
    return this.#sql
      .exec<{ path: string; at: number; excerpt: string }>(
        `SELECT path, at, CASE WHEN at > 0 THEN substr(text, max(1, at - 40), 200) ELSE '' END AS excerpt
         FROM (SELECT path, name, text, ${inName} AS named, coalesce(${first}, 0, 0) AS at FROM docs WHERE ${where})
         ORDER BY named DESC, name LIMIT ${MAX_RESULTS}`,
        ...terms,
        ...terms,
        ...terms.flatMap((term) => [term, term]),
      )
      .toArray()
      .map(({ path, at, excerpt }) => ({ path, excerpt: (at > 41 ? '…' : '') + excerpt.replace(/\s+/g, ' ').trim() }));
  }

  async #update() {
    const tree = await this.readTree();
    const known = new Map(this.#sql.exec<{ path: string; sha: string }>('SELECT path, sha FROM docs').toArray().map((doc) => [doc.path, doc.sha]));
    const docs = tree.entries.filter((entry) => isReadableDoc(entry) && this.isShown(entry.path));
    const current = new Set(docs.map((doc) => doc.path));
    for (const path of known.keys()) if (!current.has(path)) this.#sql.exec('DELETE FROM docs WHERE path = ?', path);

    const changed = docs.filter((doc) => known.get(doc.path) !== doc.sha);
    this.#left = changed.length;
    while (changed.length) {
      const batch = changed.splice(0, READ_BATCH);
      const texts = await this.repo.texts(batch);
      for (const [n, { path, sha }] of batch.entries()) {
        const name = path.normalize('NFC').slice(this.#top.length).replace(/\.md$/, '').toLowerCase();
        const text = texts[n]!.normalize('NFC').slice(0, MAX_CHARS);
        this.#sql.exec('INSERT OR REPLACE INTO docs (path, sha, name, text) VALUES (?, ?, ?, ?)', path, sha, name, text);
      }
      this.#left = changed.length;
    }
  }
}
