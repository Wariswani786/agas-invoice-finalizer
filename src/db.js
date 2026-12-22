'use strict';
// Storage: Turso (libSQL) in production, a local libSQL file when TURSO_URL is not set.
const fs = require('fs');
const path = require('path');
const { createClient } = require('@libsql/client');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS invoices (
    ivnum TEXT PRIMARY KEY, iv INTEGER,
    status TEXT, ivdate TEXT, customer TEXT, ordname TEXT, reference TEXT,
    total REAL, channel TEXT, details TEXT, airwaybill TEXT, checking TEXT,
    carrier TEXT, carrier_status TEXT, carrier_label TEXT, carrier_location TEXT, tracked_at TEXT,
    first_seen TEXT, last_seen TEXT, in_queue INTEGER DEFAULT 1,
    stage TEXT, stage_reason TEXT,
    check_a TEXT, check_b TEXT, check_c TEXT, check_d TEXT,
    check_a_note TEXT, check_b_note TEXT, check_c_note TEXT, check_d_note TEXT,
    items_checked_at TEXT,
    finalized_at TEXT, finalized_by TEXT, final_ivnum TEXT, finalize_note TEXT,
    updated_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_inv_queue ON invoices(in_queue, stage)`,
  `CREATE TABLE IF NOT EXISTS tracking (
    tn TEXT PRIMARY KEY, carrier TEXT, ivnum TEXT, status TEXT, status_label TEXT, location TEXT,
    moved INTEGER, moved_note TEXT, events_json TEXT, error TEXT, checked_at TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_track_iv ON tracking(ivnum)`,
  `CREATE TABLE IF NOT EXISTS usps_marks (tn TEXT PRIMARY KEY, moved INTEGER, marked_by TEXT, marked_at TEXT, note TEXT)`,
  `CREATE TABLE IF NOT EXISTS memo_confirm (ivnum TEXT PRIMARY KEY, confirmed_by TEXT, confirmed_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, level TEXT, ivnum TEXT, message TEXT)`,
  `CREATE INDEX IF NOT EXISTS ix_log_iv ON log(ivnum)`,
  `CREATE TABLE IF NOT EXISTS runs (id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT, finished_at TEXT, summary_json TEXT, error TEXT)`,
  `CREATE TABLE IF NOT EXISTS api_usage (day TEXT, carrier TEXT, calls INTEGER, PRIMARY KEY (day, carrier))`,
];

// Columns added after the first version: added on start if missing.
const MIGRATIONS = [
  ['invoices', 'iv', 'INTEGER'], ['invoices', 'carrier', 'TEXT'], ['invoices', 'carrier_status', 'TEXT'],
  ['invoices', 'carrier_label', 'TEXT'], ['invoices', 'carrier_location', 'TEXT'], ['invoices', 'tracked_at', 'TEXT'],
  ['invoices', 'final_ivnum', 'TEXT'],
];

async function open({ url, authToken }) {
  if (!url) throw new Error('No database URL');
  if (url.startsWith('file:')) fs.mkdirSync(path.dirname(path.resolve(url.slice(5))), { recursive: true });
  const client = createClient({ url, authToken: authToken || undefined });
  for (const sql of SCHEMA) await client.execute(sql);
  for (const [table, col, type] of MIGRATIONS) {
    const cols = (await client.execute(`PRAGMA table_info(${table})`)).rows.map(r => r.name);
    if (!cols.includes(col)) await client.execute(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  const plain = rs => rs.rows.map(r => Object.fromEntries(rs.columns.map((c, i) => [c, r[i] ?? r[c]])));
  return {
    client,
    async all(sql, args = []) { return plain(await client.execute({ sql, args })); },
    async get(sql, args = []) { return (await this.all(sql, args))[0]; },
    async run(sql, args = []) { const r = await client.execute({ sql, args }); return { lastInsertRowid: r.lastInsertRowid != null ? Number(r.lastInsertRowid) : null, changes: r.rowsAffected }; },
    close() { client.close(); },
  };
}

module.exports = { open };
