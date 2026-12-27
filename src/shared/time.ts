const MINUTE = 60_000;

/** 한 시간 안이면 지난 시간을, 더 오래됐으면 날짜와 시각을 적는다. */
export function ago(at: number, now: number): string {
  const minutes = Math.floor((now - at) / MINUTE);
  if (minutes < 1) return '방금';
  if (minutes < 60) return `${minutes}분 전`;
  const [then, today] = [new Date(at), new Date(now)];
  const time = then.toLocaleTimeString('ko', { hour: 'numeric', minute: '2-digit' });
  if (then.toDateString() === today.toDateString()) return `오늘 ${time}`;
  const year = then.getFullYear() === today.getFullYear() ? undefined : 'numeric';
  return `${then.toLocaleDateString('ko', { year, month: 'long', day: 'numeric' })} ${time}`;
}
