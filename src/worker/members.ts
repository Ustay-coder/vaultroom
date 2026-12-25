import type { Member } from '../shared/protocol.ts';
import type { Env } from './index.ts';
import { vaultName } from './vault.ts';

/** 구글이 확인해 준 계정. hd는 Google Workspace가 관리하는 계정에만 있다. */
export interface Account {
  email: string;
  hd?: string;
}

/** admin은 GOOGLE_EMAILS에 적은 사람, company는 회사 도메인 계정, added는 사이트에서 추가한 사람이다. */
export type Role = 'admin' | 'company' | 'added';

/** 설정 파일에 적은 사람. 사이트에서 뺄 수 없어 아무도 못 들어오는 일이 생기지 않는다. */
export const admins = (env: Env) => (env.GOOGLE_EMAILS ?? '').toLowerCase().split(',').map((item) => item.trim()).filter(Boolean);
export const companyDomain = (env: Env) => env.GOOGLE_DOMAIN?.trim().toLowerCase() ?? '';

/**
 * 들어올 수 없는 계정이면 null.
 *
 * 이메일 주소의 끝부분은 회사가 관리하는 계정이라는 증거가 아니므로 도메인은 hd로만 확인한다.
 * 이메일은 구글이 주인을 보증하는 주소(Gmail이거나 hd가 있는 계정)일 때만 믿는다.
 * https://developers.google.com/identity/gsi/web/guides/verify-google-id-token
 */
export async function roleOf(env: Env, { email, hd }: Account): Promise<Role | null> {
  const vouched = email.endsWith('@gmail.com') || Boolean(hd);
  if (vouched && admins(env).includes(email)) return 'admin';
  if (hd && hd === companyDomain(env)) return 'company';
  return vouched && (await env.VAULT.getByName(vaultName(env)).isMember(email)) ? 'added' : null;
}

/** 사이트에서 추가한 사람과, 그 사람이 연 편집 서버. 뺄 때 열려 있는 화면을 끊는 데 쓴다. */
export class MemberStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS members (email TEXT PRIMARY KEY, added_by TEXT NOT NULL, created_at INTEGER NOT NULL)');
    sql.exec('CREATE TABLE IF NOT EXISTS member_rooms (email TEXT NOT NULL, room TEXT NOT NULL, PRIMARY KEY (email, room)) WITHOUT ROWID');
  }

  list(): Member[] {
    return this.sql
      .exec<{ email: string; addedBy: string; createdAt: number }>('SELECT email, added_by AS addedBy, created_at AS createdAt FROM members ORDER BY created_at')
      .toArray();
  }

  has(email: string): boolean {
    return this.sql.exec('SELECT 1 FROM members WHERE email = ?', email).toArray().length > 0;
  }

  add(email: string, addedBy: string) {
    this.sql.exec('INSERT INTO members (email, added_by, created_at) VALUES (?, ?, ?)', email, addedBy, Date.now());
  }

  opened(email: string, room: string) {
    this.sql.exec('INSERT OR IGNORE INTO member_rooms (email, room) VALUES (?, ?)', email, room);
  }

  /** 그 사람이 열었던 편집 서버를 돌려준다. */
  remove(email: string): string[] {
    this.sql.exec('DELETE FROM members WHERE email = ?', email);
    return this.sql.exec<{ room: string }>('DELETE FROM member_rooms WHERE email = ? RETURNING room', email).toArray().map(({ room }) => room);
  }
}
