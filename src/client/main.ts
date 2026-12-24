import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { EditorView, basicSetup } from 'codemirror';
import { keymap } from '@codemirror/view';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import { isDocPath } from '../shared/path.ts';
import { MESSAGE_COMMAND, MESSAGE_STATUS, type Command, type RoomStatus } from '../shared/protocol.ts';
import { livePreview } from './preview.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const COLORS = ['#c2410c', '#0f766e', '#7c3aed', '#be185d', '#1d4ed8', '#4d7c0f'];

async function start() {
  const res = await fetch('/api/session');
  if (res.status === 401) return showLogin();
  if (!res.ok) return void (document.body.textContent = await res.text());
  const { name, defaultDoc } = (await res.json()) as { name: string; defaultDoc: string };
  open(new URLSearchParams(location.search).get('doc') ?? defaultDoc, name);
}

function showLogin() {
  const form = $<HTMLFormElement>('#login');
  form.hidden = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const res = await fetch('/api/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    if (res.ok) location.reload();
    else $('#login-error').textContent = await res.text();
  });
}

function open(path: string, name: string) {
  if (!isDocPath(path)) return void (document.body.textContent = '열 수 없는 문서 경로입니다.');
  document.title = path;
  $('#title').textContent = path.replace(/\.md$/, '');
  $('#app').hidden = false;

  const doc = new Y.Doc();
  const text = doc.getText('md');
  const provider = new WebsocketProvider(`${location.origin.replace(/^http/, 'ws')}/ws`, encodeURIComponent(path), doc, { disableBc: true });
  const color = COLORS[doc.clientID % COLORS.length]!;
  provider.awareness.setLocalStateField('user', { name, color, colorLight: `${color}33` });

  let room: RoomStatus | null = null;
  const render = () => renderStatus(room, provider.wsconnected);
  provider.messageHandlers[MESSAGE_STATUS] = (_, decoder) => {
    room = JSON.parse(decoding.readVarString(decoder)) as RoomStatus;
    render();
  };
  provider.on('status', render);
  provider.awareness.on('change', () => renderPeople(provider));

  const send = (command: Command) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_COMMAND);
    encoding.writeVarString(encoder, command);
    provider.ws?.send(encoding.toUint8Array(encoder));
  };
  $('#save').onclick = () => send('save');
  $('#removed button').onclick = () => send('restore');
  $('#conflict > button').onclick = () => send('dismiss-conflict');
  render();
  renderPeople(provider);

  // 원본을 받기 전에는 편집기를 만들지 않는다. 빈 문서에 쓴 글이 원본과 섞이는 일을 막는다.
  provider.once('sync', () => {
    new EditorView({
      parent: $('#editor'),
      doc: text.toString(),
      extensions: [
        keymap.of(yUndoManagerKeymap),
        basicSetup,
        EditorView.theme({ '.cm-gutters': { display: 'none' }, '.cm-activeLine': { backgroundColor: 'transparent' } }),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({ 'aria-label': '문서 내용' }),
        yamlFrontmatter({ content: markdown({ base: markdownLanguage }) }),
        livePreview,
        yCollab(text, provider.awareness),
      ],
    });
  });
}

function renderStatus(room: RoomStatus | null, connected: boolean) {
  const save = room?.save;
  $('#status').textContent = !connected && save?.kind !== 'error'
    ? '연결 중입니다. 쓴 내용은 연결되면 전송됩니다.'
    : !save
      ? '불러오는 중'
      : { saved: '저장됨', dirty: '저장 대기 중', saving: '저장하는 중', removed: '저장 안 됨', error: `저장소 오류: ${save.kind === 'error' ? save.message : ''}` }[save.kind];
  $('#removed').hidden = save?.kind !== 'removed';
  $('#conflict').hidden = !room?.conflict;
  $('#conflict-web').textContent = room?.conflict?.web ?? '';
  $('#conflict-remote').textContent = room?.conflict?.remote ?? '';
}

function renderPeople(provider: WebsocketProvider) {
  $('#people').replaceChildren(
    ...[...provider.awareness.getStates().values()]
      .filter((state) => state['user'])
      .map(({ user }) => {
        const item = document.createElement('li');
        item.textContent = user.name;
        item.style.setProperty('--color', user.color);
        return item;
      }),
  );
}

void start();
