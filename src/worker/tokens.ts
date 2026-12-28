import type { AgentToken } from '../shared/protocol.ts';

const PREFIX = 'vr_';
const COLUMNS = 'id, name, owner, created_at AS createdAt';

/** 에이전트마다 하나씩 주는 접속 토큰. 저장소가 새도 쓸 수 없게 해시만 둔다. */
export class TokenStore {
  constructor(private readonly sql: SqlStorage) {
    sql.exec('CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, owner TEXT NOT NULL, created_at INTEGER NOT NULL)');
    // 처음 배포한 표에는 만든 사람의 이메일이 없다.
    if (!sql.exec<{ name: string }>('PRAGMA table_info(tokens)').toArray().some(({ name }) => name === 'email')) sql.exec('ALTER TABLE tokens ADD COLUMN email TEXT');
  }

  list(): AgentToken[] {
    return this.sql.exec<AgentToken & Record<string, SqlStorageValue>>(`SELECT ${COLUMNS} FROM tokens ORDER BY created_at`).toArray();
  }

  async add(name: string, owner: string, email: string | null): Promise<string> {
    const token = PREFIX + randomToken();
    this.sql.exec('INSERT INTO tokens (id, hash, name, owner, email, created_at) VALUES (?, ?, ?, ?, ?, ?)', crypto.randomUUID(), await tokenHash(token), name, owner, email, Date.now());
    return token;
  }

  remove(id: string) {
    this.sql.exec('DELETE FROM tokens WHERE id = ?', id);
  }

  removeOf(email: string) {
    this.sql.exec('DELETE FROM tokens WHERE email = ?', email);
  }

  async find(token: string): Promise<AgentToken | null> {
    if (!token.startsWith(PREFIX)) return null;
    return this.sql.exec<AgentToken & Record<string, SqlStorageValue>>(`SELECT ${COLUMNS} FROM tokens WHERE hash = ?`, await tokenHash(token)).toArray()[0] ?? null;
  }
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const randomToken = () => toHex(crypto.getRandomValues(new Uint8Array(32)));
/** 토큰이 256비트 난수라서 느린 해시가 필요 없다. */
export const tokenHash = async (token: string) => toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))));
