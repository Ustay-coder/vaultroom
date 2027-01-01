import { addMessage, findLastEdit, landedSaves, saveMessage, type Commit } from './commits.ts';
import { MAX_BYTES, RemoteError, UnsupportedError, type RemoteDoc, type RemoteFile, type SaveRequest } from './store.ts';

export interface GitHubConfig {
  api: string;
  /** 묶음을 올리는 Git 주소. */
  git: string;
  token: string;
  repo: string;
  branch: string;
}

export class GitHubDoc implements RemoteDoc {
  #cached: { etag: string; file: RemoteFile } | null = null;

  constructor(
    private readonly config: GitHubConfig,
    private readonly path: string,
  ) {}

  async read(): Promise<RemoteFile | null> {
    const res = await githubRequest(this.config, `${this.#contents()}?ref=${encodeURIComponent(this.config.branch)}`, {
      headers: this.#cached ? { 'If-None-Match': this.#cached.etag } : {},
    });
    if (res.status === 304 && this.#cached) return this.#cached.file;
    if (res.status === 404) {
      // 권한이 없거나 저장소 이름이 틀려도 404다. 파일이 지워진 것으로 오해하지 않도록 브랜치를 확인한다.
      const branch = await githubRequest(this.config, `/repos/${this.config.repo}/branches/${encodeURIComponent(this.config.branch)}`);
      if (!branch.ok) throw new RemoteError(`저장소나 브랜치를 읽을 수 없습니다 (${branch.status})`);
      this.#cached = null;
      return null;
    }
    if (!res.ok) throw new RemoteError(`GitHub에서 문서를 읽지 못했습니다 (${res.status})`);
    const body = await res.json<{ type?: string; encoding?: string; content?: string; sha: string }>();
    if (body.type !== 'file' || body.encoding !== 'base64' || body.content === undefined) {
      throw new UnsupportedError('1MB가 넘거나 일반 파일이 아닌 문서는 열 수 없습니다');
    }
    const text = decodeBase64(body.content);
    if (text === null) throw new UnsupportedError('UTF-8이 아닌 문서는 열 수 없습니다');
    const file = { text, sha: body.sha };
    const etag = res.headers.get('etag');
    this.#cached = etag ? { etag, file } : null;
    return file;
  }

  async write(save: SaveRequest) {
    const bytes = new TextEncoder().encode(save.text);
    if (bytes.length > MAX_BYTES) throw new UnsupportedError('문서가 1MB를 넘어 저장할 수 없습니다');
    const res = await githubRequest(this.config, this.#contents(), {
      method: 'PUT',
      body: JSON.stringify({
        message: saveMessage(this.path, save),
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
    return landedSaves(ids, await this.#history(this.path, this.config.branch, 100));
  }

  lastEdit() {
    return findLastEdit(this.path, (path, from) => this.#history(path, from ?? this.config.branch, 20));
  }

  async #history(path: string, from: string, count: number): Promise<Commit[]> {
    const query = new URLSearchParams({ sha: from, path, per_page: String(count) });
    const res = await githubRequest(this.config, `/repos/${this.config.repo}/commits?${query}`);
    if (!res.ok) throw new RemoteError(`GitHub 이력을 읽지 못했습니다 (${res.status})`);
    return res.json<Commit[]>();
  }

  #contents() {
    return contentsUrl(this.config, this.path);
  }
}

export const contentsUrl = (config: GitHubConfig, path: string) => `/repos/${config.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

/** 새 파일을 커밋한다. 그사이 저장소가 바뀌었으면 아무것도 쓰지 않고 false를 돌려준다. */
export async function addFile(config: GitHubConfig, path: string, bytes: Uint8Array, editor: string): Promise<boolean> {
  const res = await githubRequest(config, contentsUrl(config, path), {
    method: 'PUT',
    body: JSON.stringify({ message: addMessage(path, editor), content: encode(bytes), branch: config.branch }),
  });
  if (res.status === 409 || res.status === 422) return false;
  if (!res.ok) throw new RemoteError(`GitHub에 저장하지 못했습니다 (${res.status})`);
  return true;
}

export async function githubRequest(config: GitHubConfig, path: string, init: RequestInit = {}): Promise<Response> {
  const send = async () => {
    // 남은 타이머는 Durable Object가 쉬지 못하게 해 요금이 계속 나간다. 응답을 다 받으면 바로 끈다.
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new DOMException('timed out', 'TimeoutError')), 20_000);
    try {
      const res = await githubFetch(config, path, { ...init, signal: abort.signal });
      const body = await res.arrayBuffer();
      return new Response(body.byteLength ? body : null, { status: res.status, headers: res.headers });
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    // 쉬는 동안 끊긴 연결을 다시 쓰다 실패할 수 있어 읽기는 한 번 더 해 본다. 쓰기는 이미 반영됐을 수 있어 그대로 알린다.
    return await (init.method ? send() : send().catch(send));
  } catch (error) {
    console.error('GitHub request failed', init.method ?? 'GET', path, error);
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new RemoteError(timedOut ? 'GitHub가 20초 안에 응답하지 않았습니다' : `GitHub에 연결하지 못했습니다 (${error instanceof Error ? error.message : error})`);
  }
}

/** 응답을 메모리에 모으지 않고 그대로 넘길 때 쓴다. */
export const githubFetch = (config: GitHubConfig, path: string, init: RequestInit = {}) =>
  fetch(config.api + path, {
    ...init,
    cache: 'no-store',
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${config.token}`,
      'User-Agent': 'vaultroom',
      'X-GitHub-Api-Version': '2022-11-28',
      ...init.headers,
    },
  });

/** UTF-8이 아니면 null. */
export function decodeBase64(base64: string): string | null {
  const bytes = Uint8Array.from(atob(base64.replace(/\s/g, '')), (c) => c.charCodeAt(0));
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

function encode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
