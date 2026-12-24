export interface RemoteFile {
  text: string;
  sha: string;
}

export interface SaveRequest {
  id: string;
  text: string;
  /** 덮어쓸 파일의 sha. 새 파일이면 null. */
  baseSha: string | null;
  editors: string[];
}

/** 문서 하나의 원본. 시험에서는 메모리 구현으로 바꾼다. */
export interface RemoteDoc {
  read(): Promise<RemoteFile | null>;
  /** 저장소가 baseSha에서 달라졌으면 아무것도 쓰지 않고 'stale'을 돌려준다. */
  write(save: SaveRequest): Promise<{ sha: string } | 'stale'>;
  /** 응답을 받지 못한 저장이 실제로 커밋됐는지 확인한다. 커밋된 저장의 id를 돌려준다. */
  findSaves(ids: string[]): Promise<Set<string>>;
}

export class RemoteError extends Error {}

/** GitHub Contents API는 1MB가 넘는 파일의 내용을 돌려주지 않는다. */
export const MAX_BYTES = 1_000_000;

const SAVE_ID = /^Vaultroom-Save: (\S+)$/m;

export class GitHubDoc implements RemoteDoc {
  #cached: { etag: string; file: RemoteFile } | null = null;

  constructor(
    private readonly config: { api: string; token: string; repo: string; branch: string },
    private readonly path: string,
  ) {}

  async read(): Promise<RemoteFile | null> {
    const res = await this.#request(`${this.#contents()}?ref=${encodeURIComponent(this.config.branch)}`, {
      headers: this.#cached ? { 'If-None-Match': this.#cached.etag } : {},
    });
    if (res.status === 304 && this.#cached) return this.#cached.file;
    if (res.status === 404) {
      // 권한이 없거나 저장소 이름이 틀려도 404다. 파일이 지워진 것으로 오해하지 않도록 브랜치를 확인한다.
      const branch = await this.#request(`/repos/${this.config.repo}/branches/${encodeURIComponent(this.config.branch)}`);
      if (!branch.ok) throw new RemoteError(`저장소나 브랜치를 읽을 수 없습니다 (${branch.status})`);
      this.#cached = null;
      return null;
    }
    if (!res.ok) throw new RemoteError(`GitHub에서 문서를 읽지 못했습니다 (${res.status})`);
    const body = await res.json<{ type?: string; encoding?: string; content?: string; sha: string }>();
    if (body.type !== 'file' || body.encoding !== 'base64' || body.content === undefined) {
      throw new RemoteError('1MB가 넘거나 일반 파일이 아닌 문서는 열 수 없습니다');
    }
    const file = { text: decode(body.content), sha: body.sha };
    const etag = res.headers.get('etag');
    this.#cached = etag ? { etag, file } : null;
    return file;
  }

  async write(save: SaveRequest) {
    const bytes = new TextEncoder().encode(save.text);
    if (bytes.length > MAX_BYTES) throw new RemoteError('문서가 1MB를 넘어 저장할 수 없습니다');
    const editors = save.editors.length ? `편집: ${save.editors.join(', ')}\n\n` : '';
    const res = await this.#request(this.#contents(), {
      method: 'PUT',
      body: JSON.stringify({
        message: `${this.path} ${save.baseSha ? '수정' : '추가'}\n\n${editors}Vaultroom-Save: ${save.id}`,
        content: encode(bytes),
        branch: this.config.branch,
        ...(save.baseSha ? { sha: save.baseSha } : {}),
      }),
    });
    if (res.status === 409) return 'stale' as const;
    if (res.status === 422 && !save.baseSha) return 'stale' as const; // 그사이 같은 이름의 파일이 생겼다.
    if (!res.ok) throw new RemoteError(`GitHub에 저장하지 못했습니다 (${res.status})`);
    return { sha: (await res.json<{ content: { sha: string } }>()).content.sha };
  }

  async findSaves(ids: string[]) {
    const query = new URLSearchParams({ sha: this.config.branch, path: this.path, per_page: '100' });
    const res = await this.#request(`/repos/${this.config.repo}/commits?${query}`);
    if (!res.ok) throw new RemoteError(`GitHub 이력을 읽지 못했습니다 (${res.status})`);
    const commits = await res.json<{ commit: { message: string } }[]>();
    const seen = new Set(commits.map((c) => SAVE_ID.exec(c.commit.message)?.[1]));
    return new Set(ids.filter((id) => seen.has(id)));
  }

  #contents() {
    return `/repos/${this.config.repo}/contents/${this.path.split('/').map(encodeURIComponent).join('/')}`;
  }

  async #request(path: string, init: RequestInit = {}) {
    try {
      return await fetch(this.config.api + path, {
        ...init,
        cache: 'no-store',
        signal: AbortSignal.timeout(20_000),
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${this.config.token}`,
          'User-Agent': 'vaultroom',
          'X-GitHub-Api-Version': '2022-11-28',
          ...init.headers,
        },
      });
    } catch {
      throw new RemoteError('GitHub에 연결하지 못했습니다');
    }
  }
}

function decode(base64: string): string {
  const bytes = Uint8Array.from(atob(base64.replace(/\s/g, '')), (c) => c.charCodeAt(0));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new RemoteError('UTF-8이 아닌 문서는 열 수 없습니다');
  }
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
