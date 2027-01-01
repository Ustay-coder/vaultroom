import { setupBackup } from './backup.ts';
import { copyBlock } from './copy.ts';
import { addPanel } from './settings.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 문서를 통째로 가지고 나가는 설정. 문서를 Vaultroom에 직접 두는 사이트의 관리자에게만 보인다. */
export function setupExport() {
  const submit = $<HTMLButtonElement>('#export-key');
  const [error, command] = [$('#export-error'), $('#export-command')];
  const showBackup = setupBackup();
  addPanel('export', () => {
    showBackup();
    error.textContent = '';
    command.replaceChildren();
  });
  submit.onclick = async () => {
    error.textContent = '';
    submit.disabled = true;
    const res = await fetch('/api/export-key', { method: 'POST' }).catch(() => null);
    submit.disabled = false;
    if (!res?.ok) return void (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');
    const { key } = (await res.json()) as { key: string };
    const url = new URL('/vault.git', location.origin);
    url.username = 'vaultroom';
    url.password = key;
    command.replaceChildren(copyBlock('터미널에 붙여 넣으세요', '24시간 동안 쓸 수 있습니다. 가진 사람은 모든 문서를 읽을 수 있으니 다른 사람에게 보내지 마세요.', '명령 복사', `git clone ${url} vault`));
    command.scrollIntoView({ block: 'nearest' });
  };
}
