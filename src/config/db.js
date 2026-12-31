import 'dotenv/config';
import pg from 'pg';

const { Pool } = pg;

const pool = new Pool({
  host:     process.env.DB_HOST     || 'localhost',
  port:     process.env.DB_PORT     ? Number(process.env.DB_PORT) : 5432,
  user:     process.env.DB_USER     || 'postgres',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME     || 'holdkart',
  max: 10,
});

// ── MySQL-compatibility query wrapper ───────────────────────────────────────
// The rest of the codebase was originally written against mysql2/promise
// and uses `?` positional placeholders plus `const [rows] = await db.query(...)`
// (mysql2 returns [rows, fields] for SELECT and [resultSetHeader] for
// INSERT/UPDATE/DELETE, where resultSetHeader has .insertId / .affectedRows).
// Rather than rewriting every call site for node-postgres's $1/$2 style and
// different result shape, this wrapper translates the SQL and mimics the
// same return shape, so `db.query(sql, params)` keeps working everywhere.

// Convert `?` placeholders to $1, $2... while ignoring `?` inside string literals.
function convertPlaceholders(sql) {
  let out = '';
  let count = 0;
  let inSingle = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (ch === "'" ) inSingle = !inSingle;
    if (ch === '?' && !inSingle) {
      count += 1;
      out += '$' + count;
    } else {
      out += ch;
    }
  }
  return out;
}

const INSERT_RE = /^\s*INSERT\s+INTO\s+([a-zA-Z_][a-zA-Z0-9_]*)/i;

const query = async (sql, params = []) => {
  let text = convertPlaceholders(sql);
  const isInsert = INSERT_RE.test(text);
  const alreadyHasReturning = /RETURNING/i.test(text);

  if (isInsert && !alreadyHasReturning) {
    // Strip a single trailing semicolon (if present) then append RETURNING id
    // so we can emulate mysql2's `result.insertId`. Every table in this schema
    // uses `id` as its identity primary key.
    text = text.replace(/;\s*$/, '') + ' RETURNING id';
  }

  const result = await pool.query(text, params);
  const rows = result.rows;

  if (isInsert || /^\s*(UPDATE|DELETE)\b/i.test(text)) {
    const meta = {
      affectedRows: result.rowCount,
      insertId: isInsert && rows[0] ? rows[0].id : undefined,
    };
    return [meta, rows];
  }

  return [rows, result.fields];
};

// ── getConnection (transaction support) ─────────────────────────────────────
// BUG FIX: this file only ever exposed the pooled `query()` helper, which
// runs every statement on whichever client the pool hands it — so a
// SELECT ... FOR UPDATE followed by an UPDATE could land on two different
// physical connections and the row lock would be meaningless, and there was
// no way to make a check-then-write sequence atomic at all. campaignService's
// joinCampaign/startOrJoinCampaign/addToDeal need exactly that (lock the
// campaign row, verify remaining slots, insert holds, bump current_hold) to
// stop concurrent joins from overselling a deal's target. Mirrors the same
// mysql2-style getConnection/beginTransaction/commit/rollback/release shim
// already used in the seller backend's db.js.
const runOnExecutor = async (executor, sql, params = []) => {
  let text = convertPlaceholders(sql);
  const isInsert = INSERT_RE.test(text);
  const alreadyHasReturning = /RETURNING/i.test(text);

  if (isInsert && !alreadyHasReturning) {
    text = text.replace(/;\s*$/, '') + ' RETURNING id';
  }

  const result = await executor(text, params);
  const rows = result.rows;

  if (isInsert || /^\s*(UPDATE|DELETE)\b/i.test(text)) {
    const meta = {
      affectedRows: result.rowCount,
      insertId: isInsert && rows[0] ? rows[0].id : undefined,
    };
    return [meta, rows];
  }

  return [rows, result.fields];
};

const getConnection = async () => {
  const client = await pool.connect();
  return {
    query: (sql, params = []) => runOnExecutor((t, p) => client.query(t, p), sql, params),
    beginTransaction: () => client.query('BEGIN'),
    commit: () => client.query('COMMIT'),
    rollback: () => client.query('ROLLBACK'),
    release: () => client.release(),
  };
};

export default { query, getConnection, pool };