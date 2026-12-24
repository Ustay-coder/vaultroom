/** y-websocket이 쓰는 번호(0~3)와 겹치지 않는 메시지 번호. */
export const MESSAGE_SYNC = 0;
export const MESSAGE_AWARENESS = 1;
export const MESSAGE_QUERY_AWARENESS = 3;
export const MESSAGE_STATUS = 10;
export const MESSAGE_COMMAND = 11;

export type SaveState =
  | { kind: 'saved' }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  /** 저장소에서 파일이 지워졌다. 사용자가 다시 만들기를 고를 때까지 저장하지 않는다. */
  | { kind: 'removed' }
  | { kind: 'error'; message: string };

/** 웹과 저장소가 같은 자리를 고쳤을 때 합치기 직전의 두 내용. */
export interface Conflict {
  at: number;
  web: string;
  remote: string;
}

export interface RoomStatus {
  save: SaveState;
  conflict: Conflict | null;
}

export type Command = 'save' | 'restore' | 'dismiss-conflict';
