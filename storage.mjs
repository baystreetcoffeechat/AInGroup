import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const initial = JSON.stringify({ revision: 0, messages: [], tasks: [], jobs: [] });

function openSqlite(data) {
  const db = new DatabaseSync(join(data, 'workspace.sqlite'));
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS workspace (id INTEGER PRIMARY KEY CHECK (id=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, member TEXT NOT NULL, expires INTEGER NOT NULL);`);
  const load = db.prepare('SELECT data FROM workspace WHERE id=1');
  const save = db.prepare('INSERT INTO workspace VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
  const prune = db.prepare('DELETE FROM sessions WHERE expires < ? OR token = ?');
  const insert = db.prepare('INSERT INTO sessions VALUES (?, ?, ?)');
  const find = db.prepare('SELECT member, expires FROM sessions WHERE token=? AND expires>?');
  const remove = db.prepare('DELETE FROM sessions WHERE token=?');
  const removeMember = db.prepare('DELETE FROM sessions WHERE member=?');
  return {
    load: () => JSON.parse(load.get()?.data ?? initial),
    save: content => save.run(content),
    createSession(token, member, expires, previous) {
      prune.run(Date.now(), previous || '');
      insert.run(token, member, expires);
    },
    getSession: token => find.get(token, Date.now()),
    deleteSession: token => remove.run(token),
    deleteMemberSessions: member => removeMember.run(member),
    close: () => db.close()
  };
}

export async function openStorage(data, databaseUrl = process.env.DATABASE_URL) {
  if (!databaseUrl) return openSqlite(data);
  const { default: pg } = await import('pg');
  let pool;
  try {
    pool = new pg.Pool({ connectionString: databaseUrl, enableChannelBinding: true, max: 3, connectionTimeoutMillis: 15_000 });
    pool.on('error', error => console.error('Postgres idle connection closed.', error.code || 'connection error'));
    await pool.query(`CREATE TABLE IF NOT EXISTS aingroup_workspace (
      id INTEGER PRIMARY KEY CHECK (id=1), revision BIGINT NOT NULL, data JSONB NOT NULL
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS aingroup_sessions (
      token TEXT PRIMARY KEY, member TEXT NOT NULL, expires BIGINT NOT NULL
    )`);
    await pool.query('INSERT INTO aingroup_workspace VALUES (1, 0, $1) ON CONFLICT (id) DO NOTHING', [initial]);
  } catch (error) {
    await pool?.end();
    throw new Error(`无法初始化 Postgres，请检查 DATABASE_URL 与数据库权限。${error.code ? ` (${error.code})` : ''}`);
  }
  return {
    async load() {
      const { rows } = await pool.query('SELECT data FROM aingroup_workspace WHERE id=1');
      return rows[0].data;
    },
    async save(content, revision) {
      const { rowCount } = await pool.query('UPDATE aingroup_workspace SET data=$1, revision=$2 WHERE id=1 AND revision=$2::bigint-1', [content, revision]);
      if (rowCount !== 1) throw new Error('Postgres 工作区已由另一个实例更新，请只运行一个 AInGroup 实例。');
    },
    async createSession(token, member, expires, previous) {
      await pool.query('DELETE FROM aingroup_sessions WHERE expires < $1 OR token = $2', [Date.now(), previous || '']);
      await pool.query('INSERT INTO aingroup_sessions VALUES ($1, $2, $3)', [token, member, expires]);
    },
    async getSession(token) {
      const { rows } = await pool.query('SELECT member, expires FROM aingroup_sessions WHERE token=$1 AND expires>$2', [token, Date.now()]);
      return rows[0] && { member: rows[0].member, expires: Number(rows[0].expires) };
    },
    async deleteSession(token) {
      await pool.query('DELETE FROM aingroup_sessions WHERE token=$1', [token]);
    },
    async deleteMemberSessions(member) {
      await pool.query('DELETE FROM aingroup_sessions WHERE member=$1', [member]);
    },
    close: () => pool.end()
  };
}
