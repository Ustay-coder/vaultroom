import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import * as syncProtocol from 'y-protocols/sync';
import type { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import type { Clash } from '../shared/merge.ts';
import { MESSAGE_SYNC } from '../shared/protocol.ts';
import { rejoin } from '../shared/rejoin.ts';

/**
 * 끊긴 채 쓴 글이 있으면, 다시 연결될 때 서버의 문서를 먼저 받아 맞춘 뒤에 보낸다.
 * 바로 보내면 그사이 다른 사람이 쓴 글과 글자끼리 붙는다.
 */
export function rejoinOffline(provider: WebsocketProvider, onClash: (clashes: Clash[]) => void) {
  const { doc } = provider;
  const ordinary = provider.messageHandlers[MESSAGE_SYNC]!;
  // 끊긴 것을 브라우저가 늦게 알 수 있어, 이번 연결에서 쓴 글은 모두 닿지 않았을 수 있다고 본다.
  let edited = false;
  let joining = false;
  let replies = 0;
  let state: Uint8Array | null = null;

  doc.on('update', (_: Uint8Array, origin: unknown) => {
    if (origin !== provider) edited = true;
  });
  provider.on('status', ({ status }: { status: string }) => {
    if (status !== 'connected') return;
    joining = edited;
    replies = 0;
    state = null;
  });
  // 인터넷이 끊긴 것을 알면 바로 연결을 닫는다. 그대로 두면 그 뒤에 쓴 글이 쌓였다가 다시 이어질 때 맞추지 않은 채 나간다.
  window.addEventListener('offline', () => {
    if (!provider.shouldConnect) return;
    provider.disconnect();
    provider.connect();
  });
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
    joining = false;
    const clashes = rejoin(doc, body, provider);
    edited = false;
    encoding.writeVarUint(encoder, MESSAGE_SYNC);
    syncProtocol.writeSyncStep2(encoder, doc, state);
    provider.synced = true;
    // 고친 글이 먼저 가야 서버가 겹친 자리를 찾을 수 있다.
    if (clashes.length) queueMicrotask(() => onClash(clashes));
  };
}
