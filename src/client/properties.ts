import { StateEffect } from '@codemirror/state';
import { WidgetType, type EditorView } from '@codemirror/view';

/** 속성을 펼치거나 접는다. */
export const setOpen = StateEffect.define<boolean>();

const clean = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, '$2');

/** 접었을 때 보여 줄 한 줄 요약. YAML을 다 읽지 않고 흔한 모양만 추린다. */
function summary(yaml: string): [string, string][] {
  const found: [string, string[]][] = [];
  for (const line of yaml.split('\n').slice(1, -1)) {
    const pair = /^([^\s#:-][^:]*):(?:\s+(.*))?$/.exec(line);
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (pair) {
      const value = (pair[2] ?? '').trim();
      const list = /^\[(.*)\]$/.exec(value);
      found.push([clean(pair[1]!), (list ? list[1]!.split(',') : [/^[|>][+-]?$/.test(value) ? '' : value]).map(clean).filter(Boolean)]);
    } else if (item) found.at(-1)?.[1].push(clean(item[1]!));
  }
  return found.map(([name, values]) => [name, values.join(', ')]);
}

export class PropertiesBar extends WidgetType {
  constructor(
    readonly yaml: string,
    readonly open: boolean,
  ) {
    super();
  }
  override eq(other: PropertiesBar) {
    return other.open === this.open && (this.open || other.yaml === this.yaml);
  }
  toDOM(view: EditorView) {
    const bar = document.createElement('div');
    bar.className = 'vr-properties';
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-expanded', String(this.open));
    const name = document.createElement('b');
    name.textContent = '속성';
    button.append(name);
    if (!this.open) {
      for (const [key, value] of summary(this.yaml)) {
        const pair = document.createElement('span');
        pair.textContent = value ? `${key}: ${value}` : key;
        button.append(pair);
      }
    }
    button.onclick = () => {
      view.dispatch({ effects: setOpen.of(!this.open) });
      // 바뀐 단추로 초점을 옮겨 키보드로도 바로 다시 접을 수 있게 한다.
      view.dom.querySelector<HTMLElement>('.vr-properties button')?.focus();
    };
    bar.append(button);
    return bar;
  }
  override ignoreEvent() {
    return true;
  }
}
