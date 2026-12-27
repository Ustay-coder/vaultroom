import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { yamlFrontmatter } from '@codemirror/lang-yaml';
import { EditorView, basicSetup } from 'codemirror';
import { keymap, placeholder } from '@codemirror/view';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';
import { isDocPath, isInside, titleOf } from '../shared/path.ts';
import { MESSAGE_COMMAND, MESSAGE_STATUS, type Command, type RoomStatus } from '../shared/protocol.ts';
import { findHash, linkTarget } from '../shared/links.ts';
import { livePreview, refreshPreview, type Link } from './preview.ts';
import { docUrl, showDocs, type Docs } from './docs.ts';
import { setupAgents } from './agents.ts';
import { setupMembers } from './members.ts';
import { imageUpload, setupImageButton } from './images.ts';
import { listTab } from './lists.ts';
import { setupSearch } from './search.ts';
import { showEdit } from './edited.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
const COLORS = ['#c2410c', '#0f766e', '#7c3aed', '#be185d', '#1d4ed8', '#4d7c0f'];

async function start() {
  const res = await fetch('/api/session');
  if (res.status === 401) return showLogin(((await res.json()) as { login: string }).login);
  if (!res.ok) return void (document.body.textContent = await res.text());
  const { name, admin, defaultDoc, folder } = (await res.json()) as { name: string; admin: boolean; defaultDoc: string; folder: string };
  $('#app').hidden = false;
  $('#logout').onclick = async () => {
    if ((await fetch('/api/logout', { method: 'POST' })).ok) location.reload();
  };
  setupSearch(folder);
  setupAgents();
  if (admin) setupMembers();
  const docs = await showDocs(folder);
  const asked = new URLSearchParams(location.search).get('doc');
  // 목록을 못 읽었으면 기본 문서가 없다고 단정하지 않는다.
  if (asked === null && docs.has(defaultDoc) === false) {
    $('#empty').hidden = false;
    for (const id of ['#rename', '#image', '#save']) $(id).hidden = true;
    return;
  }
  open(asked ?? defaultDoc, name, docs, folder);
}

const LOGIN_ERRORS: Record<string, string> = {
  account: '허용된 구글 계정으로만 들어올 수 있습니다. 다른 계정을 골라 주세요.',
  canceled: '로그인을 취소했습니다.',
  expired: '로그인 시간이 지났습니다. 다시 해 주세요.',
  google: '구글 로그인을 마치지 못했습니다. 다시 해 주세요.',
};

function showLogin(kind: string) {
  const form = $<HTMLFormElement>('#login');
  form.hidden = false;
  if (kind === 'google') {
    const here = new URL(location.href);
    const reason = here.searchParams.get('login-error');
    if (reason) $('#login-error').textContent = LOGIN_ERRORS[reason] ?? LOGIN_ERRORS['google']!;
    here.searchParams.delete('login-error');
    const link = $<HTMLAnchorElement>('#google-login');
    link.href = `/api/auth/google?next=${encodeURIComponent(here.pathname + here.search + here.hash)}`;
    link.hidden = false;
    return;
  }
  $('#key-login').hidden = false;
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const res = await fetch('/api/login', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(form))) });
    if (res.ok) location.reload();
    else $('#login-error').textContent = await res.text();
  });
}

function open(path: string, name: string, docs: Docs, folder: string) {
  if (!isDocPath(path) || !isInside(path, folder)) return void (document.body.textContent = '열 수 없는 문서 경로입니다.');
  const showPath = () => {
    document.title = titleOf(path);
    $('#title').textContent = path.slice(folder.length).replace(/\.md$/, '');
    docs.setCurrent(path);
  };
  showPath();

  const doc = new Y.Doc();
  const text = doc.getText('md');
  const provider = new WebsocketProvider(`${location.origin.replace(/^http/, 'ws')}/ws`, encodeURIComponent(path), doc, { disableBc: true });
  const color = COLORS[doc.clientID % COLORS.length]!;
  provider.awareness.setLocalStateField('user', { name, color, colorLight: `${color}33` });

  let room: RoomStatus | null = null;
  const render = () => renderStatus(room, provider.wsconnected);
  provider.messageHandlers[MESSAGE_STATUS] = (_, decoder) => {
    room = JSON.parse(decoding.readVarString(decoder)) as RoomStatus;
    // 다시 접속할 때 이름이 바뀐 뒤라도 같은 문서로 가게 한다.
    provider.params = { room: room.room };
    if (room.path !== path) {
      path = room.path;
      provider.roomname = encodeURIComponent(path);
      history.replaceState(null, '', docUrl(path));
      showPath();
      void docs.refresh();
    }
    render();
    showEdit(room.edit);
  };
  provider.on('status', render);
  provider.awareness.on('change', () => renderPeople(provider));

  const send = (command: Command) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_COMMAND);
    encoding.writeVarString(encoder, command);
    provider.ws?.send(encoding.toUint8Array(encoder));
  };
  $('#rename').onclick = () => docs.askRename(path);
  $('#delete').onclick = () => docs.askDelete(path);
  $('#save').onclick = () => send('save');
  $('#save').title = isMac ? '⌘S' : 'Ctrl S';
  window.addEventListener('keydown', (event) => {
    // 한글 입력 중에는 key가 'ㄴ'이라서 자판의 자리로 본다.
    if (event.code !== 'KeyS' || event.shiftKey || event.altKey || !(isMac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault(); // 브라우저의 페이지 저장 창을 막는다.
    if (!event.repeat) send('save');
  });
  $('#removed button').onclick = () => send('restore');
  $('#conflict > button').onclick = () => send('dismiss-conflict');
  render();
  renderPeople(provider);

  // 원본을 받기 전에는 편집기를 만들지 않는다. 빈 문서에 쓴 글이 원본과 섞이는 일을 막는다.
  provider.once('sync', () => {
    const resolve = (link: Link) => {
      const target = linkTarget(link, path, docs.files());
      // 보여 주지 않는 폴더의 문서는 만들 수도 없다.
      return target?.kind === 'new' && !isInside(target.path, folder) ? null : target;
    };
    const goTo = (hash: string) => {
      const line = hash ? findHash(view.state.doc.toString().split('\n'), hash) : -1;
      if (line >= 0) view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(line + 1).from, { y: 'start', yMargin: 80 }) });
    };
    const follow = (link: Link) => {
      const target = resolve(link);
      if (!target) return;
      if (target.kind === 'external') window.open(target.url, '_blank', 'noopener,noreferrer');
      else if (target.path === path) goTo(target.hash);
      else if (isDocPath(target.path)) location.href = docUrl(target.path) + (target.hash ? `#${encodeURIComponent(target.hash)}` : '');
      else window.open(fileUrl(target.path), '_blank', 'noopener');
    };
    const images = { text, path: () => path, refresh: docs.refresh };
    const view = new EditorView({
      parent: $('#editor'),
      doc: text.toString(),
      extensions: [
        keymap.of(yUndoManagerKeymap),
        listTab,
        basicSetup,
        EditorView.theme({ '.cm-gutters': { display: 'none' }, '.cm-activeLine': { backgroundColor: 'transparent' } }),
        EditorView.lineWrapping,
        placeholder('여기에 쓰세요'),
        EditorView.contentAttributes.of({ 'aria-label': '문서 내용' }),
        yamlFrontmatter({ content: markdown({ base: markdownLanguage }) }),
        livePreview({ resolve, follow, fileUrl }),
        imageUpload(images),
        yCollab(text, provider.awareness),
      ],
    });
    setupImageButton(view, images);
    docs.onChange(() => view.dispatch({ effects: refreshPreview.of(null) }));
    goTo(decodeHash(location.hash.slice(1)));
    // 빈 문서는 바로 쓸 수 있게 한다. 글이 있는 문서는 읽으러 왔을 수 있어 커서를 두지 않는다.
    if (!view.state.doc.length && document.activeElement === document.body) view.focus();
  });
}

const fileUrl = (path: string) => `/api/files/${path.split('/').map(encodeURIComponent).join('/')}`;

function decodeHash(hash: string) {
  try {
    return decodeURIComponent(hash);
  } catch {
    return hash;
  }
}

function renderStatus(room: RoomStatus | null, connected: boolean) {
  const save = room?.save;
  $('#status').textContent = !connected && save?.kind !== 'error'
    ? '연결 중입니다. 쓴 내용은 연결되면 전송됩니다.'
    : !save
      ? '불러오는 중'
      : room.isNew && save.kind === 'saved'
        ? '아직 없는 문서입니다. 글을 쓰면 만들어집니다.'
        : { saved: '저장됨', dirty: '닫아도 자동 저장됩니다', saving: '저장하는 중', removed: '저장 안 됨', error: `저장소 오류: ${save.kind === 'error' ? save.message : ''}` }[save.kind];
  // 저장소에 있는 문서만 지울 수 있다.
  $('#delete').hidden = !save || room!.isNew || save.kind === 'removed';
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
