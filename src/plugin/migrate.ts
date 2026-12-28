import { MAX_FILE_BYTES, PACK_BYTES, type ImportPlan, type Manifest, type Step } from '../shared/importing.ts';
import { blobId, buildPack, NO_COMMIT } from '../shared/pack.ts';
import { isDocPath, isFilePath } from '../shared/path.ts';

/** Vaultroom이 웹에서 열 수 있는 문서의 크기. */
const MAX_DOC_BYTES = 1_000_000;

export interface VaultFile {
  path: string;
  size: number;
  /** 그사이 지워졌으면 null. */
  read(): Promise<ArrayBuffer | null>;
}

/** Vaultroom에 요청 하나를 보낸다. 연결하지 못하면 예외를 던진다. */
export type Send = (path: string, body: string | ArrayBuffer, token?: string) => Promise<{ status: number; text: string }>;

export interface Choice {
  files: VaultFile[];
  bytes: number;
  docs: number;
  /** 크기가 한도를 넘어 옮기지 못하는 파일. */
  tooBig: string[];
  /** 옮기지만 웹에서 열 수 없는 문서. */
  longDocs: string[];
}

/** 옮길 파일을 고른다. 숨김 폴더는 빠진다. */
export function choose(all: VaultFile[]): Choice {
  const visible = all.filter(({ path }) => isFilePath(path));
  const files = visible.filter(({ size }) => size <= MAX_FILE_BYTES);
  return {
    files,
    bytes: files.reduce((sum, { size }) => sum + size, 0),
    docs: files.filter(({ path }) => isDocPath(path)).length,
    tooBig: visible.filter(({ size }) => size > MAX_FILE_BYTES).map(({ path }) => path),
    longDocs: files.filter(({ path, size }) => isDocPath(path) && size > MAX_DOC_BYTES).map(({ path }) => path),
  };
}

export type Progress = { stage: 'reading'; done: number; total: number } | { stage: 'sending'; done: number; total: number } | { stage: 'finishing' };

export interface Done {
  /** 옵시디언의 경로마다 어떻게 됐는지. */
  steps: Map<string, Step>;
  /** 옮겼지만 UTF-8이 아니라 웹에서 열 수 없는 문서. */
  unreadable: string[];
}

/** 사용자에게 그대로 보여 줄 수 있는 까닭으로 멈췄다. */
export class Stopped extends Error {}

/** 일회용 코드를 이전 전용 토큰으로 바꾼다. */
export async function connect(send: Send, code: string): Promise<string> {
  return (JSON.parse(await ask(send, 'connect', code)) as { token: string }).token;
}

/**
 * 볼트를 옮긴다. 보낸 묶음은 서버의 임시 브랜치에 남으므로, 어디서 멈춰도 다시 부르면 남은 것만 보낸다.
 * 휴대폰에서도 돌도록 파일은 한 묶음만큼만 메모리에 둔다.
 */
export async function migrate(send: Send, token: string, vault: string, files: VaultFile[], show: (progress: Progress) => void, signal: AbortSignal): Promise<Done> {
  const ids = new Map<string, string>();
  const unreadable: string[] = [];
  for (const [done, file] of files.entries()) {
    signal.throwIfAborted();
    show({ stage: 'reading', done, total: files.length });
    const bytes = await file.read();
    if (!bytes) continue;
    ids.set(file.path, await blobId(new Uint8Array(bytes)));
    if (isDocPath(file.path) && !isText(bytes)) unreadable.push(file.path);
  }

  // 읽는 사이에 고친 파일은 보낼 때 읽은 내용으로 바꾼다.
  const manifest = () => JSON.stringify({ vault, files: [...ids] satisfies Manifest });
  const plan = JSON.parse(await ask(send, 'plan', manifest(), token)) as ImportPlan;
  const wanted = new Set(plan.upload);
  const queue = files.filter(({ path }) => wanted.has(path.normalize('NFC')));
  const total = queue.reduce((sum, { size }) => sum + size, 0);
  const staged = new Set(plan.staged);
  let { head } = plan;
  let done = 0;
  while (queue.length) {
    show({ stage: 'sending', done, total });
    const blobs = new Map<string, Uint8Array<ArrayBuffer>>();
    let size = 0;
    do {
      signal.throwIfAborted();
      const file = queue.shift()!;
      const bytes = await file.read();
      size += file.size;
      if (!bytes) {
        ids.delete(file.path);
        continue;
      }
      const blob = new Uint8Array(bytes);
      const id = await blobId(blob);
      ids.set(file.path, id);
      if (!staged.has(id)) blobs.set(id, blob);
      staged.add(id);
    } while (queue.length && size + queue[0]!.size <= PACK_BYTES);
    if (blobs.size) {
      const { commit, pack } = await buildPack([...blobs.values()], staged, head);
      signal.throwIfAborted();
      await ask(send, `pack?vault=${vault}&from=${head ?? NO_COMMIT}&to=${commit}`, pack.buffer, token);
      head = commit;
    }
    done += size;
  }

  signal.throwIfAborted();
  show({ stage: 'finishing' });
  const { steps } = JSON.parse(await ask(send, 'finish', manifest(), token)) as { steps: Step[] };
  return { steps: new Map([...ids.keys()].map((path, n) => [path, steps[n]!])), unreadable };
}

async function ask(send: Send, path: string, body: string | ArrayBuffer, token?: string): Promise<string> {
  const res = await send(path, body, token).catch((error: unknown) => {
    console.error('vaultroom request failed', error);
    throw new Stopped('Vaultroom에 연결하지 못했습니다. 인터넷을 확인하고 다시 눌러 주세요.');
  });
  // Cloudflare의 오류 화면 같은 긴 글은 보여 주지 않는다.
  if (res.status >= 300) throw new Stopped(res.text && res.text.length < 200 ? res.text : `Vaultroom이 요청을 처리하지 못했습니다 (${res.status}). 잠시 뒤 다시 눌러 주세요.`);
  return res.text;
}

function isText(bytes: ArrayBuffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** 연결 링크에 적힌 것. */
export interface Link {
  origin: string;
  code: string;
  repo: string;
}

/** 볼트를 암호화하지 않고 보내지 않도록 https만 받는다. 이 컴퓨터에서 띄운 Vaultroom은 예외다. */
export function readLink({ url, code, repo }: Record<string, string | undefined>): Link | null {
  if (!url || !code || !URL.canParse(url)) return null;
  const { protocol, hostname, origin } = new URL(url);
  const isLocal = protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
  return protocol === 'https:' || isLocal ? { origin, code, repo: repo ?? '' } : null;
}

/** Git 설정에 적힌 GitHub 저장소. */
export const githubRepo = (config: string): string | null => /^\s*url\s*=\s*\S*github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?\s*$/m.exec(config)?.[1] ?? null;
