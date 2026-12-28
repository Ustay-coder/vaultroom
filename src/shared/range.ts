import * as Y from 'yjs';

/** 앞뒤에서 글이 바뀌어도 같은 글을 계속 가리키는 구간. JSON으로 보내고 저장한다. */
export interface TextRange {
  from: unknown;
  to: unknown;
}

/** 비어 있지 않은 [from, to)를 기억한다. 바로 앞이나 뒤에 이어 쓴 글은 들어가지 않는다. */
export const rangeAt = (text: Y.Text, from: number, to: number): TextRange => ({
  from: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, from)),
  to: Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, to, -1)),
});

/** 지금 문서에서의 위치. 그 글이 모두 지워졌거나 아직 받지 못했으면 null. */
export function findRange(doc: Y.Doc, range: TextRange): { from: number; to: number } | null {
  const [from, to] = [range.from, range.to].map((each) => Y.createAbsolutePositionFromRelativePosition(Y.createRelativePositionFromJSON(each), doc)?.index);
  return from !== undefined && to !== undefined && from < to ? { from, to } : null;
}
