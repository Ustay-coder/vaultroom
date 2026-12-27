import { titleOf } from '../shared/path.ts';
import { searchTerms, splitMatches, type Found, type SearchResult } from '../shared/search.ts';
import { docUrl } from './docs.ts';

const $ = <T extends HTMLElement>(selector: string) => document.querySelector<T>(selector)!;
const TYPING_MS = 200;
const READING_MS = 1000;
const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** 문서 이름과 내용 검색. top은 화면에 보이지 않는 맨 위 폴더. */
export function setupSearch(top: string) {
  const dialog = $<HTMLDialogElement>('#search-dialog');
  const input = $<HTMLInputElement>('#search-input');
  const list = $('#search-results');
  const note = $('#search-note');
  let timer = 0;
  let turn = 0;

  const show = ({ found, total, state, left }: SearchResult, terms: string[]) => {
    list.replaceChildren(...found.map((item) => row(item, terms, top)));
    note.textContent =
      state === 'failed'
        ? '일부 문서를 읽지 못했습니다. 결과가 빠졌을 수 있습니다.'
        : state === 'reading'
          ? `문서를 읽는 중입니다. 결과가 더 나올 수 있습니다.${left ? ` (남은 문서 ${left}개)` : ''}`
          : found.length < total
            ? `찾은 문서 ${total.toLocaleString('ko')}개 가운데 ${found.length}개만 보입니다. 낱말을 더 넣으면 좁혀집니다.`
            : found.length
              ? ''
              : '찾은 문서가 없습니다.';
  };

  const run = async () => {
    const mine = ++turn;
    const terms = searchTerms(input.value);
    if (!terms.length) {
      list.replaceChildren();
      note.textContent = '';
      return;
    }
    const res = await fetch(`/api/search?q=${encodeURIComponent(input.value)}`).catch(() => null);
    const result = res?.ok ? ((await res.json()) as SearchResult) : null;
    if (mine !== turn || !dialog.open) return; // 그사이 다른 낱말을 입력했다.
    if (!result) return void (note.textContent = '검색하지 못했습니다. 다시 해 주세요.');
    show(result, terms);
    if (result.state === 'reading') later(READING_MS);
  };
  const later = (ms: number) => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void run(), ms);
  };

  const open = () => {
    if (document.querySelector('dialog[open]')) return;
    dialog.showModal();
    input.select();
    void run();
  };
  $('#search').onclick = open;
  $('#search kbd').textContent = isMac ? '⌘K' : 'Ctrl K';
  window.addEventListener('keydown', (event) => {
    if (event.key.toLowerCase() !== 'k' || event.shiftKey || event.altKey || !(isMac ? event.metaKey : event.ctrlKey)) return;
    event.preventDefault();
    open();
  });
  input.addEventListener('input', () => later(TYPING_MS));
  dialog.addEventListener('close', () => clearTimeout(timer));
  dialog.addEventListener('click', (event) => event.target === dialog && dialog.close());
  dialog.addEventListener('keydown', (event) => {
    if (event.isComposing) return; // 한글을 조합하는 중에 누른 키는 입력기의 것이다.
    const links = [...list.querySelectorAll('a')];
    const at = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (event.key === 'Enter' && document.activeElement === input) links[0]?.click();
    else if (event.key === 'ArrowDown') links[Math.min(at + 1, links.length - 1)]?.focus();
    else if (event.key === 'ArrowUp' && at >= 0) (links[at - 1] ?? input).focus();
    else return;
    event.preventDefault();
  });
}

function row({ path, excerpt }: Found, terms: string[], top: string) {
  const link = document.createElement('a');
  link.href = docUrl(path);
  const folder = path.slice(top.length, path.lastIndexOf('/') + 1).replace(/\/$/, '');
  link.append(line('strong', titleOf(path), terms));
  if (folder) link.append(line('small', folder, terms));
  if (excerpt) link.append(line('span', excerpt, terms));
  const item = document.createElement('li');
  item.append(link);
  return item;
}

function line(tag: string, text: string, terms: string[]) {
  const element = document.createElement(tag);
  element.append(...splitMatches(text.normalize('NFC'), terms).map((part) => (part.match ? Object.assign(document.createElement('mark'), { textContent: part.text }) : part.text)));
  return element;
}
