import type { MoveStatus } from '../shared/protocol.ts';
import { addPanel } from './settings.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** GitHub에 두던 문서를 기록까지 Vaultroom으로 옮길 준비. GitHub에 문서를 두는 사이트의 관리자에게만 보인다. */
export function setupMove() {
  const button = $<HTMLButtonElement>('#move-start');
  const [error, note, next] = [$('#move-error'), $('#move-note'), $('#move-next')];
  let timer = 0;
  const send = async (method: string) => {
    clearTimeout(timer);
    button.disabled = true;
    const res = await fetch('/api/move', { method }).catch(() => null);
    button.disabled = false;
    error.textContent = '';
    if (!res?.ok) return void (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');
    const status = (await res.json()) as MoveStatus;
    button.disabled = status.running;
    button.textContent = status.at ? '다시 가져오기' : '기록 가져오기';
    error.textContent = status.error ?? '';
    const when = status.at && new Date(status.at).toLocaleString('ko', { dateStyle: 'medium', timeStyle: 'short' });
    note.textContent = status.running ? '가져오는 중입니다. 창을 닫아도 계속합니다.' : when ? `커밋 ${status.commits.toLocaleString('ko')}개를 가져왔습니다. ${when}` : '';
    next.hidden = status.running || !status.at;
    if (status.running) timer = window.setTimeout(() => $('#move-panel').getClientRects().length && void send('GET'), 1000);
  };
  addPanel('move', () => void send('GET'));
  button.onclick = () => void send('POST');
}
