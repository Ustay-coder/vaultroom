import type { BackupStatus } from '../shared/protocol.ts';
import { smallButton } from './button.ts';
import { confirmButton } from './confirm.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 바뀐 글을 다른 Git 저장소로 보내는 설정. 부르면 지금 상태를 다시 보여 주는 함수를 돌려준다. */
export function setupBackup(): () => void {
  const form = $<HTMLFormElement>('#backup-form');
  const [error, state] = [$('#backup-error'), $('#backup-state')];
  const submit = form.querySelector('button')!;
  let timer = 0;

  const send = async (method: string, body?: unknown): Promise<boolean> => {
    error.textContent = '';
    const res = await fetch('/api/backup', body ? { method, body: JSON.stringify(body) } : { method }).catch(() => null);
    if (!res?.ok) {
      error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.';
      return false;
    }
    show((await res.json()) as BackupStatus);
    return true;
  };

  const show = (status: BackupStatus) => {
    clearTimeout(timer);
    if (status.url !== null && state.hidden) $('#backup-actions').replaceChildren(...actions());
    form.hidden = status.url !== null;
    state.hidden = status.url === null;
    if (status.url === null) return;
    const when = status.at && new Date(status.at).toLocaleString('ko', { dateStyle: 'medium', timeStyle: 'short' });
    $('#backup-url').textContent = status.url;
    const note = $('#backup-note');
    const text = status.running
      ? '보내는 중입니다.'
      : status.error
        ? `백업하지 못했습니다. ${status.error}. 저절로 다시 해 봅니다.${when ? ` 마지막 백업: ${when}` : ''}`
        : `마지막 백업: ${when ?? '아직 없음'}${status.latest ? '' : '. 그 뒤에 바뀐 글은 곧 보냅니다.'}`;
    if (note.textContent !== text) note.textContent = text;
    note.classList.toggle('problem', !status.running && status.error !== null);
    // 창을 닫으면 더 물어보지 않는다.
    if (status.running) timer = window.setTimeout(() => $('#export-panel').getClientRects().length && void send('GET'), 1000);
  };

  const actions = () => {
    const now = smallButton('지금 백업');
    now.onclick = () => void send('POST');
    const stop = confirmButton('자동 백업', '끄기', '정말 끄기', async () => {
      if (await send('DELETE')) $('#backup-address').focus();
    });
    return [now, stop];
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    const data = new FormData(form);
    if (await send('PUT', { url: data.get('url'), token: data.get('token') })) form.reset();
    submit.disabled = false;
  };
  $('#settings-dialog').addEventListener('close', () => form.reset());
  return () => void send('GET');
}
