/* קליקרים — PostgreSQL access. Quizzes and rooms are stored as JSON documents keyed by id/code. */
'use strict';
const { Pool } = require('pg');

const url = process.env.DATABASE_URL;
const pool = url ? new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false }, max: 5 }) : null;

async function init() {
  if (!pool) { console.warn('DATABASE_URL is not set: running with in-memory storage only'); return; }
  await pool.query(`CREATE TABLE IF NOT EXISTS quizzes (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE INDEX IF NOT EXISTS quizzes_owner_idx ON quizzes(owner)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS rooms (
    code TEXT PRIMARY KEY, quiz_id TEXT, data JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  console.log('database ready');
}

/* in-memory fallback so the server also runs without a database (local development) */
const mem = { quizzes: new Map(), rooms: new Map() };

const quizzes = {
  async list(owner) {
    if (!pool) return [...mem.quizzes.values()].filter(q => q.owner === owner).map(q => q.data);
    const r = await pool.query('SELECT data FROM quizzes WHERE owner=$1 ORDER BY updated_at DESC', [owner]);
    return r.rows.map(x => x.data);
  },
  async get(id, owner) {
    if (!pool) { const q = mem.quizzes.get(id); return q && q.owner === owner ? q.data : null; }
    const r = await pool.query('SELECT data FROM quizzes WHERE id=$1 AND owner=$2', [id, owner]);
    return r.rows[0] ? r.rows[0].data : null;
  },
  async upsert(id, owner, data) {
    if (!pool) { mem.quizzes.set(id, { owner, data }); return; }
    await pool.query(`INSERT INTO quizzes(id, owner, data) VALUES ($1,$2,$3)
      ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now() WHERE quizzes.owner=EXCLUDED.owner`, [id, owner, data]);
  },
  async remove(id, owner) {
    if (!pool) { const q = mem.quizzes.get(id); if (q && q.owner === owner) mem.quizzes.delete(id); return; }
    await pool.query('DELETE FROM quizzes WHERE id=$1 AND owner=$2', [id, owner]);
  },
};

const rooms = {
  async get(code) {
    if (!pool) return mem.rooms.get(code) || null;
    const r = await pool.query('SELECT data FROM rooms WHERE code=$1', [code]);
    return r.rows[0] ? r.rows[0].data : null;
  },
  async save(room) {
    if (!pool) { mem.rooms.set(room.code, room); return; }
    await pool.query(`INSERT INTO rooms(code, quiz_id, data) VALUES ($1,$2,$3)
      ON CONFLICT (code) DO UPDATE SET data=EXCLUDED.data, updated_at=now()`, [room.code, room.quizId, room]);
  },
  async exists(code) {
    if (!pool) return mem.rooms.has(code);
    const r = await pool.query('SELECT 1 FROM rooms WHERE code=$1', [code]);
    return r.rowCount > 0;
  },
  async cleanup() {
    if (!pool) return;
    await pool.query(`DELETE FROM rooms WHERE updated_at < now() - interval '2 days'`);
  },
};

module.exports = { init, quizzes, rooms, hasDb: !!pool };
