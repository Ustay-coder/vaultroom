import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import type { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import type { Clash } from '../shared/merge.ts';
import { MESSAGE_ECHO, MESSAGE_SYNC } from '../shared/protocol.ts';
import { rejoin } from '../shared/rejoin.ts';
import { forget, keep, type Kept } from './kept.ts';

/** 쓴 글이 서버에 닿았는지 이만큼마다 확인한다. */
const CHECK_MS = 500;

interface Options {
  /** 지금 연결된 문서. 서버의 문서를 받기 전에 정해진다. */
  where: () => Pick<Kept, 'name' | 'room' | 'path'>;
  /** 전에 이 기기에 보관한 글. 이 문서의 것은 보내면서 여기에서 뺀다. */
  left: Kept[];
  onClash: (clashes: Clash[]) => void;
  /** 보관한 상태가 바뀌었다. */
  onChange: () => void;
}

/** 서버에 닿지 않은 글을 이 기기에 보관했는지. */
export type Keeping = 'none' | 'kept' | 'failed';

/**
 * 서버에 닿지 않은 글이 있으면, 다시 연결될 때 서버의 문서를 먼저 받아 맞춘 뒤에 보낸다.
 * 바로 보내면 그사이 다른 사람이 쓴 글과 글자끼리 붙는다.
 * 닿을 때까지는 이 기기에도 보관해, 창을 닫거나 새로고침해도 다음에 열 때 보낸다.
 */
export function rejoinOffline(provider: WebsocketProvider, { where, left, onClash, onChange }: Options): () => Keeping {
  const { doc } = provider;
  const id = doc.clientID;
  const ordinary = provider.messageHandlers[MESSAGE_SYNC]!;
  // 이 화면에서 쓸 때마다 하나씩 는다. 나머지는 그중 어디까지 물었고, 닿았고, 보관했는지다.
  let written = 0;
  let asked = 0;
  let arrived = 0;
  let stored = 0;
  let own: Kept | null = null;
  let sending: Kept[] = [];
  let failed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  let looked = !left.length;
  let joining = false;
  let replies = 0;
  let state: Uint8Array | null = null;

  const store = async () => {
    stored = written;
    const kept = { ...where(), id, state: Y.encodeStateAsUpdate(doc), at: Date.now() };
    own = kept;
    try {
      await keep(kept);
      failed = false;
    } catch (error) {
      console.error('could not keep unsent text', error);
      failed = true;
    }
    onChange();
  };
  /** 서버는 받은 차례대로 답하므로, 답이 오면 그 앞에 보낸 글도 닿은 것이다. */
  const ask = () => {
    asked = written;
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_ECHO);
    encoding.writeVarUint(encoder, asked);
    provider.ws?.send(encoding.toUint8Array(encoder));
  };
  const check = () => {
    clearTimeout(timer);
    timer = undefined;
    if (arrived === written) return;
    const online = provider.wsconnected && !joining;
    const late = !online || asked > arrived;
    if (online && asked < written) ask();
    if (late && stored < written) void store();
    if (online) timer = setTimeout(check, CHECK_MS);
  };
  provider.messageHandlers[MESSAGE_ECHO] = (_, decoder) => {
    arrived = decoding.readVarUint(decoder);
    if (arrived < written) return;
    for (const kept of own ? [own, ...sending] : sending) forget(kept).catch((error: unknown) => console.error('could not forget sent text', error));
    own = null;
    sending = [];
    failed = false;
    onChange();
  };

  doc.on('update', (_: Uint8Array, origin: unknown) => {
    if (origin === provider) return;
    written++;
    timer ??= setTimeout(check, CHECK_MS);
  });
  provider.on('status', ({ status }: { status: string }) => {
    if (status === 'disconnected') check();
    if (status !== 'connected') return;
    joining = arrived < written || !looked;
    // 끊긴 연결로 물은 것에는 답이 오지 않는다.
    asked = arrived;
    replies = 0;
    state = null;
  });
  // 창을 닫거나 다른 앱으로 넘어가면 다음 확인이 오지 않을 수 있다.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && !provider.wsconnected) check();
  });
  // 인터넷이 끊긴 것을 알면 바로 연결을 닫는다. 그대로 두면 그 뒤에 쓴 글이 쌓였다가 다시 이어질 때 맞추지 않은 채 나간다.
  window.addEventListener('offline', () => {
    if (!provider.shouldConnect) return;
    provider.disconnect();
    provider.connect();
  });
  /** 전에 보관한 글 가운데 이 문서의 것을 되살린다. 다른 문서에 넣으면 글 전체가 겹쳐 들어간다. */
  const restore = () => {
    looked = true;
    const { room } = where();
    for (const kept of left.filter((each) => each.room === room)) {
      left.splice(left.indexOf(kept), 1);
      rejoin(doc, kept.state, provider);
      sending.push(kept);
      written++;
    }
  };
  provider.messageHandlers[MESSAGE_SYNC] = (encoder, decoder, ...rest) => {
    if (!joining) return ordinary(encoder, decoder, ...rest);
    const kind = decoding.readVarUint(decoder);
    const body = decoding.readVarUint8Array(decoder);
    if (kind === syncProtocol.messageYjsSyncStep1) {
      // 서버가 무엇을 가졌는지만 적어 두고, 문서 전체를 달라고 한다.
      state = body;
      encoding.writeVarUint(encoder, MESSAGE_SYNC);
      syncProtocol.writeSyncStep1(encoder, new Y.Doc());
      return;
    }
    // 첫 답은 y-websocket이 연결하자마자 물은 것이고, 둘째가 문서 전체다. 그 전에 온 수정은 문서 전체에 들어 있다.
    if (kind !== syncProtocol.messageYjsSyncStep2 || ++replies < 2 || !state) return;
    if (!looked) restore();
    const clashes = rejoin(doc, body, provider);
    joining = false;
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep2(encoder, doc, state);
    provider.synced = true;
    queueMicrotask(() => {
      // 고친 글이 먼저 가야 서버가 겹친 자리를 찾을 수 있다.
      if (clashes.length) onClash(clashes);
      check();
    });
  };
  return () => (failed ? 'failed' : own ? 'kept' : 'none');
}
