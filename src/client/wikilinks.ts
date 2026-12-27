import { acceptCompletion, autocompletion, pickedCompletion, type Completion, type CompletionContext, type CompletionResult } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { EditorState, Prec, type Extension, type TransactionSpec } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { linkName, linkTarget, type FileIndex } from '../shared/links.ts';
import { folderOf, isDocPath, isImage, isInside, titleOf } from '../shared/path.ts';
import { keystrokes } from '../shared/typing.ts';

const MAX_OPTIONS = 50;
const byName = new Intl.Collator('ko', { numeric: true }).compare;

export interface Suggestion {
  /** [[ ]] 안에 쓸 글. */
  link: string;
  title: string;
  folder: string;
  isNew: boolean;
}

interface Place {
  /** 지금 문서. */
  source: string;
  files: FileIndex;
  /** 웹에 보여 주는 맨 위 폴더. */
  top: string;
}

/** 띄어 쓴 낱말이 이름이나 폴더에 모두 든 문서. 이름이 그 글로 시작하는 것, 같은 폴더의 것부터 보여 준다. */
export function suggest(query: string, embed: boolean, { source, files, top }: Place): Suggestion[] {
  const wanted = keystrokes(query.trim());
  const terms = wanted.split(/\s+/).filter(Boolean);
  const found: { path: string; title: string; rank: number }[] = [];
  let same = false;
  for (const path of files.paths()) {
    if (path === source || !(isDocPath(path) || (embed && isImage(path)))) continue;
    const title = titleOf(path);
    const name = keystrokes(title);
    const whole = keystrokes(path.slice(top.length).replace(/\.md$/, ''));
    if (!terms.every((term) => whole.includes(term))) continue;
    same ||= name === wanted || whole === wanted;
    const match = name === wanted ? 0 : name.startsWith(wanted) ? 1 : terms.every((term) => name.includes(term)) ? 2 : 3;
    found.push({ path, title, rank: match * 2 + (folderOf(path) === folderOf(source) ? 0 : 1) });
  }
  found.sort((a, b) => a.rank - b.rank || byName(a.title, b.title) || byName(a.path, b.path));

  const suggestions: Suggestion[] = [];
  for (const { path, title } of found) {
    const link = linkName(path, source, files);
    if (link !== null) suggestions.push({ link, title, folder: folderOf(path).slice(top.length, -1), isNew: false });
    if (suggestions.length === MAX_OPTIONS) break;
  }
  const name = query.trim();
  const target = same || embed || !name ? null : linkTarget({ wiki: true, target: name }, source, files);
  if (target?.kind === 'new' && isInside(target.path, top)) {
    suggestions.push({ link: name, title: name, folder: folderOf(target.path).slice(top.length, -1), isNew: true });
  }
  return suggestions;
}

/** 커서 앞에서 아직 이름을 쓰고 있는 위키 링크. #이나 | 뒤는 이름이 아니다. */
function openLink(state: EditorState, pos: number) {
  const line = state.doc.lineAt(pos);
  const match = /(!?)\[\[([^[\]\n|#^]*)$/.exec(line.text.slice(0, pos - line.from));
  if (!match) return null;
  for (let node = syntaxTree(state).resolveInner(pos, -1); node.parent; node = node.parent) {
    if (['FencedCode', 'CodeBlock', 'InlineCode', 'Frontmatter'].includes(node.name)) return null;
  }
  return { from: pos - match[2]!.length, query: match[2]!, embed: match[1] === '!' };
}

/** 고른 이름으로 링크를 마치고 커서를 링크 뒤에 둔다. 이미 닫힌 링크면 커서 뒤에 남은 옛 이름도 바꾼다. */
export function completeLink(state: EditorState, from: number, pos: number, link: string): TransactionSpec {
  const after = state.sliceDoc(pos, state.doc.lineAt(pos).to);
  const closed = /^([^[\]|#^]*)((?:\\?[|#^][^[\]]*)?\]\])/.exec(after);
  const to = pos + (closed ? closed[1]!.length : after.startsWith(']') ? 1 : 0);
  const insert = closed ? link : `${link}]]`;
  return {
    changes: { from, to, insert },
    selection: { anchor: from + insert.length + (closed ? closed[2]!.length : 0) },
    scrollIntoView: true,
    userEvent: 'input.complete',
  };
}

/** [[를 치면 문서 후보를 보여 준다. */
export function linkSuggestions(place: () => Place): Extension {
  const source = ({ state, pos }: Pick<CompletionContext, 'state' | 'pos'>): CompletionResult | null => {
    const open = openLink(state, pos);
    if (!open) return null;
    const options = suggest(open.query, open.embed, place()).map(
      ({ link, title, folder, isNew }): Completion => ({
        label: link,
        displayLabel: isNew ? `'${title}' 새 문서로 연결` : title,
        detail: folder,
        apply: (view, completion, from) =>
          view.dispatch(view.state.update(completeLink(view.state, from, view.state.selection.main.head, link), { annotations: pickedCompletion.of(completion) })),
      }),
    );
    // 다시 묻는 동안 후보가 멈춰 있지 않게 글자를 칠 때마다 바로 새로 찾는다.
    return { from: open.from, options, filter: false, update: (_, __, ___, context) => source(context) };
  };
  return [
    autocompletion({ override: [source], icons: false, tooltipClass: () => 'vr-suggestions' }),
    EditorState.phrases.of({ Completions: '연결할 문서' }),
    // 목록 안에서 Tab은 들여쓰기지만, 후보가 떠 있으면 고르는 키다.
    Prec.highest(keymap.of([{ key: 'Tab', run: acceptCompletion }])),
  ];
}
