import type { TextRange } from './range.ts';

/** y-websocket이 쓰는 번호(0~3)와 겹치지 않는 메시지 번호. */
export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_QUERY_AWARENESS = 3;
export const MESSAGE_STATUS = 10;
export const MESSAGE_COMMAND = 11;
/** 받은 그대로 돌려준다. 앞서 보낸 글이 서버에 닿았는지 확인하는 데 쓴다. */
export const MESSAGE_ECHO = 12;

export type SaveState =
  | { kind: 'saved' }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  /** 저장소에서 파일이 지워졌다. 사용자가 다시 만들기를 고를 때까지 저장하지 않는다. */
  | { kind: 'removed' }
  /** retry가 false면 문서 자체의 문제라 기다려도 풀리지 않는다. */
  | { kind: 'error'; message: string; retry: boolean };

/** 겹친 곳에서 한쪽이 고친 글. 그 부분을 지웠으면 range가 null이다. */
export interface OverlapSide {
  /** 알 수 없으면 비어 있다. */
  names: string[];
  range: TextRange | null;
}

/** 웹과 밖에서 같은 곳을 다르게 고쳐 두 글을 나란히 남긴 자리. 누가 고를 때까지 알린다. */
export interface Overlap {
  id: string;
  web: OverlapSide;
  outside: OverlapSide;
  /** outside가 저장소에서 온 글이 아니라 인터넷이 끊긴 화면에서 쓴 글이다. */
  offline?: boolean;
}

export type Keep = 'web' | 'outside' | 'both';

/** 문서를 마지막으로 고친 일. */
export interface Edit {
  /** 이름이 남지 않은 저장이면 비어 있다. */
  names: string[];
  /** 아직 저장하지 않은 글이면 null. */
  at: number | null;
}

/** 지운 문서. 저장소 기록에서 찾는다. */
export interface DeletedDoc extends Edit {
  path: string;
  at: number;
}

export interface DeletedDocs {
  docs: DeletedDoc[];
  /** 기록이 많아 다 살펴보지 못했다. */
  more: boolean;
}

export interface RoomStatus {
  /** 편집 서버의 id와 문서의 지금 경로. 이름이 바뀌면 경로만 달라진다. */
  room: string;
  path: string;
  /** 저장소에 아직 파일이 없다. 글을 쓰면 만들어진다. */
  isNew: boolean;
  save: SaveState;
  overlaps: Overlap[];
  /** 아직 모르거나 없는 문서면 null. */
  edit: Edit | null;
}

export type Command = 'save' | 'restore' | `settle:${Keep}:${string}` | `clash:${string}`;

/** 사이트에서 추가한 구성원. */
export interface Member {
  email: string;
  addedBy: string;
  createdAt: number;
}

export interface MemberList {
  /** 설정 파일에 적은 사람. 사이트에서 뺄 수 없다. */
  admins: string[];
  /** 모두 들어올 수 있는 회사 도메인. 없으면 ''. */
  domain: string;
  members: Member[];
}

/** 에이전트 접속 토큰의 정보. 토큰 자체는 들어 있지 않다. */
export interface AgentToken {
  id: string;
  name: string;
  owner: string;
  createdAt: number;
}

/** 다른 Git 저장소로 보내는 자동 백업. latest는 지금 글까지 모두 보냈다는 뜻이다. */
/** GitHub에서 기록을 가져온 일. at은 마지막으로 끝낸 시각이다. */
export interface MoveStatus {
  running: boolean;
  at: number | null;
  error: string | null;
  commits: number;
}

export type BackupStatus = { url: null } | { url: string; at: number | null; error: string | null; latest: boolean; running: boolean };
