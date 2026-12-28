import type { AgentToken } from '../shared/protocol.ts';
import { confirmButton } from './confirm.ts';
import { copyBlock } from './copy.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;

/** AI 에이전트가 쓸 접속 토큰을 만들고 없애는 창. */
export function setupAgents() {
  const dialog = $<HTMLDialogElement>('#agents-dialog');
  const form = $<HTMLFormElement>('#agents-form');
  const input = $<HTMLInputElement>('#agent-name');
  const error = $('#agents-error');
  const send = (method: string, body?: unknown) => fetch('/api/tokens', body ? { method, body: JSON.stringify(body) } : { method }).catch(() => null);
  const fail = async (res: Response | null) => (error.textContent = res ? await res.text() : '서버에 연결하지 못했습니다. 다시 해 주세요.');

  const refresh = async () => {
    const res = await send('GET');
    if (!res?.ok) return void (await fail(res));
    const tokens = (await res.json()) as AgentToken[];
    $('#agents-list').replaceChildren(
      ...tokens.map(({ id, name, owner, createdAt }) => {
        const item = document.createElement('li');
        const label = document.createElement('span');
        label.textContent = `${name} (${owner}, ${new Date(createdAt).toLocaleDateString('ko')})`;
        const remove = confirmButton(name, '연결 끊기', '정말 끊기', async () => {
          const gone = await send('DELETE', { id });
          if (gone?.ok) await refresh();
          else await fail(gone);
        });
        item.append(label, remove);
        return item;
      }),
    );
  };

  $('#agents').onclick = () => {
    error.textContent = '';
    $('#agent-token').hidden = true;
    form.reset();
    dialog.showModal();
    void refresh();
  };
  $('#agents-close').onclick = () => dialog.close();
  // 토큰은 다시 볼 수 없으므로 창을 닫으면 화면에서도 지운다.
  dialog.addEventListener('close', () => $('#agent-setup').replaceChildren());
  form.onsubmit = async (event) => {
    event.preventDefault();
    error.textContent = '';
    const res = await send('POST', { name: input.value });
    if (!res?.ok) return void (await fail(res));
    const { token } = (await res.json()) as { token: string };
    const url = `${location.origin}/mcp`;
    const codex = ['[mcp_servers.vaultroom]', `url = "${url}"`, 'bearer_token_env_var = "VAULTROOM_TOKEN"'].join('\n');
    $('#agent-setup').replaceChildren(
      copyBlock('Claude Code', '터미널에서 실행합니다.', '명령 복사', `claude mcp add --transport http vaultroom ${url} --header "Authorization: Bearer ${token}"`),
      copyBlock('Codex', '~/.codex/config.toml에 추가하고, 환경 변수 VAULTROOM_TOKEN에 아래 토큰을 넣습니다.', '설정 복사', codex),
      copyBlock('토큰', '', '토큰 복사', token),
    );
    const made = $('#agent-token');
    made.hidden = false;
    form.reset();
    await refresh();
    // 목록이 늘어난 뒤에 옮겨야 만든 토큰이 화면 밖으로 밀리지 않는다.
    made.focus({ preventScroll: true });
    made.scrollIntoView({ block: 'nearest' });
  };
}
