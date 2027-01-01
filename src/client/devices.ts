import type { AgentToken } from '../shared/protocol.ts';
import { confirmButton } from './confirm.ts';
import { copyBlock } from './copy.ts';
import { addPanel } from './settings.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** 내 컴퓨터의 옵시디언이나 Git을 잇는 설정. 문서를 Vaultroom에 직접 두는 사이트의 관리자에게만 보인다. */
export function setupDevices() {
  const form = $<HTMLFormElement>('#devices-form');
  const [error, made] = [$('#devices-error'), $('#device-setup')];
  const send = async (method: string, body?: unknown): Promise<Response | null> => {
    error.textContent = '';
    const res = await fetch('/api/devices', body ? { method, body: JSON.stringify(body) } : { method }).catch(() => null);
    if (res?.ok) return res;
    error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.';
    return null;
  };

  const refresh = async () => {
    const res = await send('GET');
    if (!res) return;
    const devices = (await res.json()) as AgentToken[];
    $('#devices-list').replaceChildren(
      ...devices.map(({ id, name, owner, createdAt }) => {
        const item = document.createElement('li');
        const label = Object.assign(document.createElement('span'), { textContent: `${name} (${owner}, ${new Date(createdAt).toLocaleDateString('ko')})` });
        const remove = confirmButton(name, '연결 끊기', '정말 끊기', async () => {
          if (await send('DELETE', { id })) await refresh();
        });
        item.append(label, remove);
        return item;
      }),
    );
  };

  addPanel('devices', () => void refresh());
  // 열쇠는 다시 볼 수 없으므로 창을 닫으면 화면에서도 지운다.
  $('#settings-dialog').addEventListener('close', () => {
    made.replaceChildren();
    form.reset();
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    const res = await send('POST', Object.fromEntries(new FormData(form)));
    if (!res) return;
    const { key } = (await res.json()) as { key: string };
    const url = new URL('/vault.git', location.origin);
    url.username = 'vaultroom';
    url.password = key;
    form.reset();
    await refresh();
    made.replaceChildren(
      copyBlock('터미널에 붙여 넣으세요', '받은 vault 폴더를 옵시디언에서 여세요. 이 명령은 지금만 볼 수 있습니다. 가진 사람은 모든 문서를 고칠 수 있으니 다른 사람에게 보내지 마세요.', '명령 복사', `git clone ${url} vault`),
    );
    made.scrollIntoView({ block: 'nearest' });
  };
}
