import type { Move } from '../shared/links.ts';
import type { DeletedDoc, Edit } from '../shared/protocol.ts';

/** 문서 원본을 두는 곳의 공통 규격. 어디에 두든 내용의 이름(sha)은 Git과 같은 방식으로 짓는다. */
export interface Store {
  /** 문서 하나를 읽고 저장하는 창구. */
  doc(path: string): RemoteDoc;
  /** 숨김 폴더를 뺀 모든 파일. 그대로면 다시 읽지 않는다. */
  tree(): Promise<Tree>;
  /** 마지막으로 읽은 목록. 저장소에 연결하지 못할 때 대신 보여 준다. */
  readonly lastTree: Tree | null;
  /** 검색에 쓸 내용. 묶음은 READ_BATCH를 넘기지 않는다. UTF-8이 아닌 문서는 빈 글로 준다. */
  texts(docs: Entry[]): Promise<string[]>;
  /** 파일의 원본 바이트. 메모리에 모으지 않고 흘려보낸다. 없으면 null. */
  open(path: string): Promise<ReadableStream | null>;
  /** 새 파일을 커밋한다. 그사이 저장소가 바뀌었으면 아무것도 쓰지 않고 false를 돌려준다. */
  addFile(path: string, bytes: Uint8Array, editor: string): Promise<boolean>;
  /**
   * 파일 이동과 링크 수정을 커밋 하나로 올린다. 옮기지 않은 문서 가운데 링크를 고친 수를 돌려준다.
   * check는 최신 목록으로 이동해도 되는지 확인하고, 안 되면 예외를 던진다.
   */
  rename(move: Move, editor: string, check: (tree: Tree) => void, beforePublish: () => void): Promise<number>;
  /** 파일을 지우는 커밋을 올린다. check는 rename과 같다. 지운 내용은 저장소 기록에 남는다. */
  remove(path: string, editor: string, check: (tree: Tree) => void): Promise<void>;
  /** 지금 저장소에 없는 지운 문서를 최근에 지운 것부터 찾는다. */
  deleted(tree: Tree): Promise<{ docs: Deletion[]; more: boolean }>;
  /** 지운 문서를 지우기 바로 전 내용 그대로 같은 자리에 되돌린다. check는 rename과 같다. */
  restore(deletion: Deletion, editor: string, check: (tree: Tree) => void): Promise<void>;

  /** 볼트를 옮길 때 만든 Git 묶음을 임시 브랜치에 맡긴다. from이 지금 브랜치와 다르면 'stale'을 돌려준다. */
  stage(push: StagePush): Promise<'ok' | 'stale'>;
  /** 임시로 맡긴 커밋과 그 안의 내용. 맡긴 것이 없으면 null. */
  staged(branch: string): Promise<{ commit: string; ids: Set<string> } | null>;
  dropStaged(branch: string): Promise<void>;
  /** 이미 저장소에 있는 내용을 여러 경로에 커밋 하나로 넣는다. 그사이 다른 커밋이 생기면 plan을 다시 부른다. */
  place(plan: (tree: Tree) => { path: string; sha: string }[], message: (count: number) => string): Promise<void>;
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

/** parent는 지우기 바로 앞 커밋. 지운 내용이 거기 있다. */
export type Deletion = DeletedDoc & { parent: string };

export interface StagePush {
  branch: string;
  from: string;
  to: string;
  pack: ReadableStream;
  size: number;
}

export class RemoteError extends Error {}

/** 저장소는 멀쩡하지만 이 앱이 다룰 수 없다. 기다려도 풀리지 않는다. */
export class UnsupportedError extends RemoteError {}

/** 웹에서 열 수 있는 문서의 크기. GitHub Contents API는 1MB가 넘는 파일의 내용을 돌려주지 않는다. */
export const MAX_BYTES = 1_000_000;
/** 한 번에 읽는 문서 수. 많으면 GitHub가 응답을 만들다 시간을 넘긴다. */
export const READ_BATCH = 50;

export const isReadableDoc = (entry: Entry) => entry.path.endsWith('.md') && entry.mode !== '120000';
