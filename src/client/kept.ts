/** 서버에 닿은 것을 확인하지 못해 이 기기에 보관한 문서. 창 하나가 하나씩 남긴다. */
export interface Kept {
  id: number;
  /** 쓴 사람. 같은 브라우저에 다른 이름으로 들어온 사람에게는 보여 주지 않는다. */
  name: string;
  room: string;
  path: string;
  /** Yjs 문서 전체. 서버의 문서와 맞추려면 고친 글만으로는 모자란다. */
  state: Uint8Array;
  at: number;
}

const STORE = 'unsent';
/** 브라우저가 답하지 않아도 문서는 열려야 한다. */
const LOAD_MS = 2_000;

let opened: Promise<IDBDatabase> | undefined;

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

function database() {
  opened ??= (async () => {
    const request = indexedDB.open('vaultroom', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'id' });
    return done(request);
  })();
  // 한 번 실패해도 다음에 다시 열어 본다.
  opened.catch(() => (opened = undefined));
  return opened;
}

/** 디스크에 다 쓴 뒤에 끝난다. */
async function change(run: (store: IDBObjectStore) => void) {
  const tx = (await database()).transaction(STORE, 'readwrite');
  run(tx.objectStore(STORE));
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export const keep = (kept: Kept) => change((store) => store.put(kept));

/** 그사이 다른 창이 새로 보관한 글은 지우지 않는다. */
export const forget = ({ id, at }: Kept) =>
  change((store) => {
    const found: IDBRequest<Kept | undefined> = store.get(id);
    found.onsuccess = () => {
      if (found.result?.at === at) store.delete(id);
    };
  });

/** 오래된 것부터 준다. 읽을 수 없으면 비어 있다. */
export async function loadKept(name: string): Promise<Kept[]> {
  const read = async () => {
    const all: Kept[] = await done((await database()).transaction(STORE).objectStore(STORE).getAll());
    return all.filter((kept) => kept.name === name).sort((a, b) => a.at - b.at);
  };
  const late = new Promise<Kept[]>((resolve) => setTimeout(resolve, LOAD_MS, []));
  return Promise.race([read().catch(() => []), late]);
}
