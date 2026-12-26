// The PostgreSQL connection (settings from .env) and setting up the tables (database/schema.sql).
import pg from 'pg';
import fs from 'node:fs';
import { SCHEMA_FILE } from './paths.js';

// keep TIMESTAMP columns as plain strings (no timezone shifting)
pg.types.setTypeParser(1114, (s) => s);

pg.types.setTypeParser(20, (s) => Number(s)); // bigint -> number (file sizes)

export const pool = new pg.Pool({
  host: process.env.POSTGRES_HOST || 'localhost',
  port: Number(process.env.POSTGRES_PORT || 5432),
  database: process.env.POSTGRES_DB || 'photo_sorter',
  user: process.env.POSTGRES_USER || 'photo',
  password: process.env.POSTGRES_PASSWORD || 'change_me',
  connectionTimeoutMillis: 3000,
});

pool.on('error', (e) => console.error('db pool error:', e.message));

// Bring the database up to date once, on first use. Every statement in db/schema.sql is
// "IF NOT EXISTS", so existing data is never touched.
export let schemaReady = null;

export async function db() {
  schemaReady ??= pool.query(fs.readFileSync(SCHEMA_FILE, 'utf8'));
  try {
    await schemaReady;
  } catch (e) {
    schemaReady = null; // e.g. the database was not started yet: try again next time
    throw e;
  }
  return pool;
}

export const hasGuestMatches = async (conn) => (await conn.query("SELECT to_regclass('guest_matches') IS NOT NULL AS ok")).rows[0].ok;

// run fn(conn) as one transaction
export async function transaction(fn) {
  const conn = await (await db()).connect();
  try {
    await conn.query('BEGIN');
    const result = await fn(conn);
    await conn.query('COMMIT');
    return result;
  } catch (e) {
    await conn.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    conn.release();
  }
}
