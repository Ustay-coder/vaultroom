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
import { MESSAGE_COMMAND, MESSAGE_STATUS, type Command, type RoomStatus, type SaveState } from '../shared/protocol.ts';
import { findHash, linkTarget } from '../shared/links.ts';
import { livePreview, refreshPreview, type Link } from './preview.ts';
import { docUrl, showDocs, type Docs } from './docs.ts';
import { setupHeader, showPeople, showSave, showTitle, type SaveMark } from './header.ts';
import { setupAgents } from './agents.ts';
import { setupMove } from './move.ts';
import { setupDevices } from './devices.ts';
import { setupDeleted } from './deleted.ts';
import { setupMembers } from './members.ts';
import { imageUpload, setupImageButton } from './images.ts';
import { belowToolbar, setupInsert, trackPlace } from './insert.ts';
import { listTab } from './lists.ts';
import { loadKept, type Kept } from './kept.ts';
import { rejoinOffline, type Keeping } from './reconnect.ts';
import { setupSearch } from './search.ts';
import { setupSettings } from './settings.ts';
import { showEdit } from './edited.ts';
import { overlapMarks, showOverlaps } from './overlaps.ts';
import { chosen, showUnsent } from './unsent.ts';
import { setupExport } from './export.ts';
import { setupImport } from './import.ts';
import { linkSuggestions } from './wikilinks.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
/** 단축키가 ⌘인 기기인지. 서버가 세션과 함께 알려 준다. */
let isMac = false;
/** 이만큼 지나도 문서가 안 열리면 빈 화면으로 오해하지 않게 알린다. */
const SLOW_MS = 5_000;
const COLORS = ['#c2410c', '#0f766e', '#7c3aed', '#be185d', '#1d4ed8', '#4d7c0f'];

async function start() {
  const res = await fetch('/api/session');
  if (res.status === 401) return showLogin(((await res.json()) as { login: string }).login);
  if (!res.ok) return void (document.body.textContent = await res.text());
  const { name, admin, defaultDoc, folder, importRepo, canExport, canMove, mac } = (await res.json()) as { name: string; admin: boolean; defaultDoc: string; folder: string; importRepo: string | null; canExport: boolean; canMove: boolean; mac: boolean };
  isMac = mac;
  $('#app').hidden = false;
  setupHeader();
  $('#logout').onclick = async () => {
    if ((await fetch('/api/logout', { method: 'POST' })).ok) location.reload();
  };
  setupSearch(folder, isMac);
  setupSettings();
  setupDeleted(folder);
  setupAgents();
  if (admin) setupMembers();
  if (importRepo !== null) setupImport(importRepo);
  if (canMove) setupMove();
  if (canExport) {
    setupDevices();
    setupExport();
  }
  $('#first-create').onclick = () => $('#create').click();
  showOpening('문서를 불러오는 중입니다.');
  const slow = window.setTimeout(() => showOpening('문서를 불러오는 데 오래 걸리고 있습니다.', KEPT), SLOW_MS);
  const [docs, left] = await Promise.all([showDocs(folder), loadKept(name)]);
  const unsent = chosen(left);
  const asked = unsent?.path ?? new URLSearchParams(location.search).get('doc');
  // 목록을 못 읽었으면 기본 문서가 없다고 단정하지 않는다.
  if (asked === null && docs.has(defaultDoc) === false) {
    clearTimeout(slow);
    $('#opening').hidden = true;
    $(docs.isEmpty() ? '#first' : '#empty').hidden = false;
    for (const id of ['#more-menu', '#save']) $(id).hidden = true;
    showUnsent(left);
    return;
  }
  if (unsent) history.replaceState(null, '', docUrl(unsent.path));
  open(asked ?? defaultDoc, name, docs, folder, left, unsent, () => clearTimeout(slow));
}

const KEPT = '저장된 글은 지워지지 않았습니다. 계속 다시 불러오고 있고, 연결되면 저절로 열립니다.';

/** 문서를 열기 전 본문 자리에 보여 주는 안내. */
function showOpening(title: string, help = '', detail = '') {
  const section = $('#opening');
  section.hidden = false;
  section.classList.toggle('problem', help !== '' || detail !== '');
  for (const [selector, text] of [['strong', title], ['p', help], ['small', detail]] as const) {
    const element = section.querySelector(selector)!;
    // 다시 시도할 때마다 화면 낭독기가 같은 안내를 되풀이해 읽지 않게 한다.
    if (element.textContent !== text) element.textContent = text;
  }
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

/** left는 전에 보내지 못한 글이고, unsent는 그중 지금 보내려고 고른 글이다. settled는 문서가 열렸거나 못 여는 이유를 알았을 때 부른다. */
function open(path: string, name: string, docs: Docs, folder: string, left: Kept[], unsent: Kept | undefined, settled: () => void) {
  if (!isDocPath(path) || !isInside(path, folder)) {
    settled();
    return void (document.body.textContent = '열 수 없는 문서 경로입니다.');
  }
  const showPath = () => {
    document.title = titleOf(path);
    showTitle(path.slice(folder.length).replace(/\.md$/, ''));
    docs.setCurrent(path);
  };
  showPath();

  const doc = new Y.Doc();
  const text = doc.getText('md');
  const provider = new WebsocketProvider(`${location.origin.replace(/^http/, 'ws')}/ws`, encodeURIComponent(path), doc, {
    disableBc: true,
    params: unsent ? { room: unsent.room } : {},
  });
  const color = COLORS[doc.clientID % COLORS.length]!;
  provider.awareness.setLocalStateField('user', { name, color, colorLight: `${color}33` });

  let room: RoomStatus | null = null;
  let opened = false;
  let editor: EditorView | null = null;
  let problem: SaveError | null = null;
  let keeping = (): Keeping => 'none';
  const render = () => {
    const save = room?.save;
    // 장애 중에 다시 저장해 보는 동안에는 안내를 그대로 둔다.
    if (save?.kind === 'error') problem = save;
    else if (save?.kind !== 'saving') problem = null;
    renderStatus(room, provider.wsconnected, opened, problem, keeping());
    if (opened || !problem) return;
    settled();
    if (problem.retry) showOpening('저장소에 연결하지 못해 문서를 아직 열지 못했습니다.', KEPT, problem.message);
    else showOpening('이 문서는 여기에서 열 수 없습니다.', '', problem.message);
  };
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
    if (editor) showOverlaps(editor, doc, room.overlaps);
  };
  provider.on('status', render);
  provider.awareness.on('change', () => renderPeople(provider));

  const send = (command: Command) => {
    const encoder = encoding.createEncoder();
    encoding.writeVarUint(encoder, MESSAGE_COMMAND);
    encoding.writeVarString(encoder, command);
    provider.ws?.send(encoding.toUint8Array(encoder));
  };
  keeping = rejoinOffline(provider, {
    where: () => ({ name, path, room: room!.room }),
    left,
    onClash: (clashes) => send(`clash:${JSON.stringify(clashes)}`),
    onChange: render,
  });
  $('#rename').onclick = () => docs.askRename(path);
  $('#delete').onclick = () => docs.askDelete(path);
  $('#save').onclick = () => send('save');
  window.addEventListener('keydown', (event) => {
    // 한글 입력 중에는 key가 'ㄴ'이라서 자판의 자리로 본다.
    if (event.code !== 'KeyS' || event.shiftKey || event.altKey || !(isMac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault(); // 브라우저의 페이지 저장 창을 막는다.
    if (!event.repeat) send('save');
  });
  $('#removed button').onclick = () => send('restore');
  render();
  renderPeople(provider);

  // 원본을 받기 전에는 편집기를 만들지 않는다. 빈 문서에 쓴 글이 원본과 섞이는 일을 막는다.
  provider.once('sync', () => {
    opened = true;
    settled();
    showUnsent(left, unsent);
    $('#opening').hidden = true;
    render();
    const resolve = (link: Link) => {
      const target = linkTarget(link, path, docs.files());
      // 보여 주지 않는 폴더의 문서는 만들 수도 없다.
      return target?.kind === 'new' && !isInside(target.path, folder) ? null : target;
    };
    const goTo = (hash: string) => {
      const line = hash ? findHash(view.state.doc.toString().split('\n'), hash) : -1;
      if (line >= 0) view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(line + 1).from, { y: 'start', yMargin: 16 }) });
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
        linkSuggestions(() => ({ source: path, files: docs.files(), top: folder })),
        belowToolbar,
        overlapMarks(send),
        yCollab(text, provider.awareness),
      ],
    });
    editor = view;
    if (room) showOverlaps(view, doc, room.overlaps);
    const place = trackPlace(view);
    setupImageButton(view, images, place);
    setupInsert(view, place);
    docs.onChange(() => view.dispatch({ effects: refreshPreview.of(null) }));
    goTo(decodeHash(location.hash.slice(1)));
    // 빈 문서는 바로 쓸 수 있게 한다. 글이 있는 문서는 읽으러 왔을 수 있어 커서를 두지 않는다.
    if (!view.state.doc.length && document.activeElement === document.body && !document.querySelector('.menu-open')) view.focus();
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

type SaveError = Extract<SaveState, { kind: 'error' }>;

function renderStatus(room: RoomStatus | null, connected: boolean, opened: boolean, problem: SaveError | null, keeping: Keeping) {
  const save = room?.save;
  const SAVE = { saved: '저장됨', dirty: '닫아도 자동 저장됩니다', saving: '저장하는 중', removed: '저장 안 됨', error: '저장소 오류' };
  const OFFLINE: Record<Keeping, string> = {
    none: '연결 중. 쓴 글은 연결되면 보냅니다',
    kept: '연결 중. 쓴 글은 이 기기에 보관했습니다',
    failed: '연결 중. 연결될 때까지 창을 닫지 마세요',
  };
  const status = (): [mark: SaveMark, text: string, wordy?: boolean] => {
    if (!opened) return problem ? ['problem', '문서를 열지 못함'] : ['none', '불러오는 중'];
    if (!connected) return ['problem', OFFLINE[keeping], true];
    if (!room) return ['none', '불러오는 중'];
    if (problem) return ['problem', SAVE.error];
    const { kind } = room.save;
    if (room.isNew && kind === 'saved') return ['none', '아직 없는 문서입니다. 쓰면 만들어집니다.', true];
    return [kind === 'removed' || kind === 'error' ? 'problem' : kind, SAVE[kind]];
  };
  const [mark, text, wordy = false] = status();
  showSave(mark, text, isMac ? '⌘S' : 'Ctrl S', wordy);
  // 서버와도 끊겼으면 지금 쓰는 글이 보관된다고 말할 수 없다.
  const outage = opened && connected ? problem : null;
  $('#outage').hidden = !outage;
  if (outage) {
    $('#outage p').textContent = outage.retry
      ? '저장소에 연결하지 못하고 있습니다. 계속 쓰셔도 됩니다. 쓴 글은 서버에 보관했다가 연결되면 저절로 저장합니다.'
      : '저장소에 저장하지 못하고 있습니다. 쓴 글은 서버에 보관돼 있습니다. 아래 이유를 해결하면 저장됩니다.';
    $('#outage small').textContent = outage.message;
  }
  // 저장소에 있는 문서만 지울 수 있다.
  $('#delete').hidden = !opened || !save || room!.isNew || save.kind === 'removed';
  $('#removed').hidden = save?.kind !== 'removed';
}

function renderPeople(provider: WebsocketProvider) {
  showPeople([...provider.awareness.getStates().values()].filter((state) => state['user']).map((state) => state['user']));
}

void start();
