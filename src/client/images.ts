import type { Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import * as Y from 'yjs';
import { MAX_IMAGE_BYTES } from '../shared/path.ts';
import { cellEnd } from './table.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const DONE_MS = 8000;

interface Options {
  text: Y.Text;
  path: () => string;
  /** 새 그림이 파일 목록에 들어와야 화면에 보인다. */
  refresh: () => Promise<void>;
}

/** 그림을 붙여 넣거나 끌어다 놓으면 저장소에 올리고 그 자리에 링크를 쓴다. */
export function imageUpload(options: Options): Extension {
  return EditorView.domEventHandlers({
    paste(event, view) {
      const files = images(event.clipboardData);
      // 표 계산 프로그램은 글과 그림을 함께 복사한다. 글이 있으면 글을 붙여 넣는다.
      if (!files.length || event.clipboardData?.getData('text/plain')) return false;
      void upload(view, files, view.state.selection.main.head, options);
      return true;
    },
    drop(event, view) {
      const files = [...(event.dataTransfer?.files ?? [])];
      if (!files.length) return false;
      event.preventDefault(); // 그림이 아니어도 브라우저가 그 파일로 넘어가지 않게 한다.
      void upload(view, files, view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head, options);
      return true;
    },
  });
}

export function setupImageButton(view: EditorView, options: Options) {
  const input = $<HTMLInputElement>('#image-file');
  const button = $<HTMLButtonElement>('#image');
  button.disabled = false;
  // 본문을 누른 적이 없으면 커서는 문서 맨 앞에 있을 뿐, 넣을 자리를 고른 것이 아니다.
  let placed = view.hasFocus;
  view.contentDOM.addEventListener('focusin', () => (placed = true), { once: true });
  // 그려 놓은 표에서 일어난 일은 편집기가 받지 않는다.
  view.contentDOM.addEventListener('paste', (event) => {
    const at = cellEnd(view, event.target);
    if (at === null || !images(event.clipboardData).length || event.clipboardData?.getData('text/plain')) return;
    event.preventDefault();
    void upload(view, images(event.clipboardData), at, options);
  });
  view.contentDOM.addEventListener('drop', (event) => {
    const at = cellEnd(view, event.target);
    const files = [...(event.dataTransfer?.files ?? [])];
    if (at === null || !files.length) return;
    event.preventDefault();
    void upload(view, files, at, options);
  });
  button.onclick = () => input.click();
  input.onchange = () => {
    const files = [...(input.files ?? [])];
    input.value = ''; // 같은 그림을 다시 골라도 알 수 있게 한다.
    if (files.length) void upload(view, files, placed ? view.state.selection.main.head : view.state.doc.length, options);
  };
}

const images = (data: DataTransfer | null) => [...(data?.files ?? [])].filter((file) => file.type.startsWith('image/'));

async function upload(view: EditorView, files: File[], at: number, { text, path, refresh }: Options) {
  // 올리는 동안 다른 사람이 앞쪽을 고쳐도 같은 자리에 넣는다.
  const place = Y.createRelativePositionFromTypeIndex(text, Math.max(at, frontmatterEnd(view.state.doc.toString())));
  const links: string[] = [];
  const problems: string[] = [];
  say(`그림을 올리는 중입니다${files.length > 1 ? ` (${files.length}개)` : ''}`);
  for (const file of files) {
    if (file.size > MAX_IMAGE_BYTES) {
      problems.push(`${file.name}: 10MB까지 올릴 수 있습니다`);
      continue;
    }
    const query = new URLSearchParams({ doc: path(), name: file.name });
    const res = await fetch(`/api/images?${query}`, { method: 'POST', body: file }).catch(() => null);
    if (res?.ok) links.push(((await res.json()) as { link: string }).link);
    else problems.push(`${file.name}: ${res ? await res.text() : '서버에 연결하지 못했습니다'}`);
  }
  if (links.length) {
    await refresh();
    const found = Y.createAbsolutePositionFromRelativePosition(place, text.doc!);
    insert(view, links.join('\n'), found?.index ?? view.state.doc.length);
  }
  say(problems.join('\n'), problems.length > 0);
}

/**
 * 제목이나 표 같은 줄의 모양이 깨지지 않게 그림을 따로 한 줄에 둔다. 줄 맨 앞이면 그 줄 위에, 아니면 아래에 넣는다. 표의 칸 안에서는 줄을 나누지 않는다.
 * 커서는 그림 다음 줄로 옮긴다. 커서가 있는 줄에서는 그림 대신 원문이 보이기 때문이다.
 */
function insert(view: EditorView, link: string, at: number) {
  const { doc, selection } = view.state;
  const line = doc.lineAt(at);
  const above = at === line.from || !line.text.trim();
  const inCell = at > line.from && at < line.to && line.text.trimStart().startsWith('|');
  const from = above || inCell ? at : line.to;
  const all = inCell ? link.replaceAll('\n', ' ') : `${above ? '' : '\n'}${link}\n`;
  const stayed = selection.main.empty && (selection.main.head === at || !view.hasFocus);
  view.dispatch({ changes: { from, insert: all }, ...(stayed ? { selection: { anchor: from + all.length } } : {}), scrollIntoView: stayed });
}

/** 문서 맨 앞의 속성(YAML)은 반드시 첫 줄부터 시작해야 해서 그 앞이나 안에 넣지 않는다. */
const frontmatterEnd = (doc: string) => /^---\n(?:[\s\S]*?\n)?---(?:\n|$)/.exec(doc)?.[0].length ?? 0;

let hide = 0;
function say(message: string, isError = false) {
  const note = $('#upload-note');
  note.textContent = message;
  note.classList.toggle('error', isError);
  clearTimeout(hide);
  if (isError) hide = window.setTimeout(() => (note.textContent = ''), DONE_MS);
}
