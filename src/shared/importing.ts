import { isFilePath, pathKey } from './path.ts';

/** 볼트에 있는 파일의 경로와 내용의 이름(Git blob sha). 경로는 볼트 맨 위부터 NFC로 적는다. */
export type Manifest = [path: string, sha: string][];

/** 한 번에 보내는 양. 이보다 큰 파일은 혼자 보낸다. */
export const PACK_BYTES = 20_000_000;
/** Cloudflare는 요청 하나에 100MB까지 받는다. 묶으면서 조금 커질 수 있어 여유를 둔다. */
export const MAX_FILE_BYTES = 90_000_000;

/** 옵시디언의 파일 하나를 웹의 문서와 견준 결과. */
export type Step =
  /** 웹에 없어서 넣는다. */
  | { kind: 'add'; path: string; sha: string }
  /** 옵시디언에서만 고쳤다. */
  | { kind: 'update'; path: string; sha: string }
  /** 양쪽 내용이 달라, 웹의 것을 두고 옵시디언의 것을 다른 이름으로 넣는다. */
  | { kind: 'copy'; path: string; sha: string; from: string }
  /** 웹에 이미 있다. */
  | { kind: 'same'; path: string }
  /** 웹에서만 고쳤다. */
  | { kind: 'kept'; path: string }
  /** 웹에서 지웠다. */
  | { kind: 'removed'; path: string }
  /** 웹에 넣을 수 없는 경로다. */
  | { kind: 'refused'; path: string };

export interface ImportPlan {
  /** 임시로 맡긴 커밋. 처음이면 null. */
  head: string | null;
  /** 이미 맡긴 내용의 이름. */
  staged: string[];
  /** 아직 보내지 않은 파일의 경로. */
  upload: string[];
  steps: Step[];
}

/**
 * 웹의 글은 어떤 경우에도 덮어쓰지 않는다. before는 지난번에 옮길 때 옵시디언에 있던 내용이라,
 * 그 뒤에 어느 쪽이 고쳤는지 알려 준다. web의 경로와 결과의 경로는 저장소 맨 위부터 적는다.
 */
export function planImport(files: Manifest, web: Manifest, before: ReadonlyMap<string, string>, prefix: string): Step[] {
  const current = new Map(web.map(([path, sha]) => [pathKey(path), { path, sha }]));
  const taken = new Set(current.keys());
  const folders = new Set([...taken].flatMap(foldersOf));

  /** 파일과 폴더의 이름이 겹치면 Git이 한쪽을 지운다. */
  const fits = (path: string) => isFilePath(path) && !folders.has(pathKey(path)) && !foldersOf(pathKey(path)).some((folder) => taken.has(folder));
  const take = (path: string) => {
    taken.add(pathKey(path));
    for (const folder of foldersOf(pathKey(path))) folders.add(folder);
  };

  const copy = (from: string, sha: string): Step => {
    const [, name, extension] = /^(.*?)(\.[^./]*)?$/s.exec(from)!;
    for (let n = 1; ; n++) {
      const path = `${name} (옵시디언${n > 1 ? ` ${n}` : ''})${extension ?? ''}`;
      if (current.get(pathKey(path))?.sha === sha) return { kind: 'same', path: from };
      if (taken.has(pathKey(path))) continue;
      if (!fits(path)) return { kind: 'refused', path: from };
      take(path);
      return { kind: 'copy', path, sha, from };
    }
  };

  const seen = new Set<string>();
  return files.map(([file, sha]): Step => {
    const path = prefix + file;
    const key = pathKey(path);
    const old = before.get(file);
    const there = current.get(key);
    if (seen.has(key)) return copy(path, sha);
    seen.add(key);
    if (!there) {
      if (old !== undefined) return { kind: 'removed', path };
      if (!fits(path)) return { kind: 'refused', path };
      take(path);
      return { kind: 'add', path, sha };
    }
    if (there.sha === sha) return { kind: 'same', path: there.path };
    if (old === sha) return { kind: 'kept', path: there.path };
    if (old === there.sha) return { kind: 'update', path: there.path, sha };
    return copy(there.path, sha);
  });
}

const foldersOf = (path: string) => path.split('/').slice(0, -1).map((_, n, parts) => parts.slice(0, n + 1).join('/'));
