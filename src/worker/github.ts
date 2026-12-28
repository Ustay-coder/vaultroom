import { movedPath, type Move } from '../shared/links.ts';
import type { Edit } from '../shared/protocol.ts';
import type { Env } from './index.ts';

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
  /** 저장소 기록에서 마지막으로 고친 사람과 시각. */
  lastEdit(): Promise<Edit | null>;
}

export class RemoteError extends Error {}

/** 저장소는 멀쩡하지만 이 앱이 다룰 수 없다. 기다려도 풀리지 않는다. */
export class UnsupportedError extends RemoteError {}

export interface GitHubConfig {
  api: string;
  token: string;
  repo: string;
  branch: string;
}

export const configOf = (env: Env): GitHubConfig => ({
  api: env.GITHUB_API_URL,
  token: env.GITHUB_TOKEN,
  repo: env.GITHUB_REPO,
  branch: env.GITHUB_BRANCH,
});

/** GitHub Contents API는 1MB가 넘는 파일의 내용을 돌려주지 않는다. */
export const MAX_BYTES = 1_000_000;

const SAVE_ID = /^Vaultroom-Save: (\S+)$/m;
const EDITORS = /^편집: (.+)$/m;
const MOVED = /^(.+?) (폴더 )?이름을 (.+)로 변경$/;
const REMOVED = /^(.+) 삭제$/;
const RESTORED = /^(.+) 되살림$/;
const ADDED = /^.+ 추가$/;
const IMPORTED = /^옵시디언에서 .+ 옮김$/;
/** 이름을 여러 번 바꾼 문서에서 거슬러 올라갈 횟수. */
const MAX_MOVES = 5;

export interface Commit {
  sha: string;
  commit: { message: string; author: { name: string; date: string } | null };
  parents: { sha: string }[];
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
    const editors = save.editors.length ? `편집: ${save.editors.join(', ')}\n\n` : '';
    const res = await githubRequest(this.config, this.#contents(), {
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
    const res = await githubRequest(this.config, `/repos/${this.config.repo}/commits?${query}`);
    if (!res.ok) throw new RemoteError(`GitHub 이력을 읽지 못했습니다 (${res.status})`);
    const commits = await res.json<{ commit: { message: string } }[]>();
    const seen = new Set(commits.map((c) => SAVE_ID.exec(c.commit.message)?.[1]));
    return new Set(ids.filter((id) => seen.has(id)));
  }

  /**
   * 저장소 기록에서 마지막으로 고친 사람과 시각을 찾는다.
   * 이름 바꾸기와 그때 따라온 링크 수정, 삭제와 되살리기는 글을 고친 일이 아니라서 건너뛰고, 옮기기 전 경로의 기록을 이어 본다.
   */
  async lastEdit(): Promise<Edit | null> {
    let path = this.path;
    let from = this.config.branch;
    let moved: Edit | null = null;
    for (let i = 0; i <= MAX_MOVES; i++) {
      const query = new URLSearchParams({ sha: from, path, per_page: '20' });
      const res = await githubRequest(this.config, `/repos/${this.config.repo}/commits?${query}`);
      if (!res.ok) throw new RemoteError(`GitHub 이력을 읽지 못했습니다 (${res.status})`);
      const now = path;
      for (const commit of await res.json<Commit[]>()) {
        const { message } = commit.commit;
        const move = moveOf(message);
        if (!move && removedBy(message) === null && !isRestore(message)) return editOf(commit);
        moved ??= editOf(commit);
        if (!move) continue;
        path = movedPath(now, { ...move, from: move.to, to: move.from });
        if (path === now) continue;
        from = commit.parents[0]?.sha ?? '';
        break;
      }
      if (path === now || !from) break;
    }
    return moved;
  }

  #contents() {
    return contentsUrl(this.config, this.path);
  }
}

/** 웹에서 이름을 바꾼 커밋이면 무엇을 옮겼는지. */
function moveOf(message: string): Move | null {
  const [, from, folder, to] = MOVED.exec(message.split('\n', 1)[0]!) ?? [];
  return from && to && EDITORS.test(message) ? { from, to, folder: !!folder } : null;
}

const byEditor = (message: string, headline: RegExp) => (EDITORS.test(message) ? headline.exec(message.split('\n', 1)[0]!) : null);

/** 웹에서 문서를 지운 커밋이면 그 경로. */
export const removedBy = (message: string): string | null => byEditor(message, REMOVED)?.[1] ?? null;
const isRestore = (message: string) => byEditor(message, RESTORED) !== null;

/** 웹에서 올린 커밋인가. 문서가 지워지는 웹 커밋은 removedBy로 알 수 있는 것뿐이다. */
export const isOurs = (message: string) =>
  SAVE_ID.test(message) || moveOf(message) !== null || [REMOVED, RESTORED, ADDED, IMPORTED].some((headline) => byEditor(message, headline));

/** 웹에서 저장한 커밋의 작성자는 토큰 주인이라, 메시지에 적은 이름을 쓴다. */
export function editOf({ commit }: Commit): (Edit & { at: number }) | null {
  if (!commit.author) return null;
  const names = isOurs(commit.message) ? (EDITORS.exec(commit.message)?.[1]?.split(', ') ?? []) : [commit.author.name];
  return { names, at: Date.parse(commit.author.date) };
}

const contentsUrl = (config: GitHubConfig, path: string) => `/repos/${config.repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}`;

/** 새 파일을 커밋한다. 그사이 저장소가 바뀌었으면 아무것도 쓰지 않고 false를 돌려준다. */
export async function addFile(config: GitHubConfig, path: string, bytes: Uint8Array, editor: string): Promise<boolean> {
  const res = await githubRequest(config, contentsUrl(config, path), {
    method: 'PUT',
    body: JSON.stringify({ message: `${path} 추가\n\n편집: ${editor}`, content: encode(bytes), branch: config.branch }),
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

/** Git이 파일 내용에 붙이는 이름. */
export async function blobSha(bytes: Uint8Array): Promise<string> {
  const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
  const all = new Uint8Array(head.length + bytes.length);
  all.set(head);
  all.set(bytes, head.length);
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-1', all)), (b) => b.toString(16).padStart(2, '0')).join('');
}
