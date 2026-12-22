'use strict';
require('dotenv').config();
const path = require('path');

const list = (v, d) => String(v ?? d).split('|').map(s => s.trim()).filter(Boolean);
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|y)$/i.test(v));
const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const e = process.env;

const config = {
  mock: process.argv.includes('--mock') || bool(e.MOCK, false),
  priority: {
    baseUrl: (e.PRIORITY_BASE_URL || '').replace(/\/$/, ''),
    username: e.PRIORITY_USERNAME || '',
    password: e.PRIORITY_PASSWORD || '',
    sdkUrl: (e.PRIORITY_URL || '').replace(/\/$/, ''),
    tabulaini: e.PRIORITY_TABULAINI || 'tabula.ini',
    company: e.PRIORITY_COMPANY || 'agas',
  },
  ups: { id: e.UPS_CLIENT_ID || '', secret: e.UPS_CLIENT_SECRET || '', base: (e.UPS_BASE_URL || 'https://onlinetools.ups.com').replace(/\/$/, '') },
  fedex: {
    id: e.FEDEX_CLIENT_ID || '', secret: e.FEDEX_CLIENT_SECRET || '',
    base: (e.FEDEX_ENV || 'production') === 'production' ? 'https://apis.fedex.com' : 'https://apis-sandbox.fedex.com',
  },
  db: { url: e.TURSO_URL || e.TURSO_DATABASE_URL || '', authToken: e.TURSO_TOKEN || e.TURSO_AUTH_TOKEN || '' },
  rate: {
    upsPerMinute: int(e.UPS_PER_MINUTE, 40), upsGapMs: int(e.UPS_MIN_GAP_MS, 1000), upsDaily: int(e.UPS_DAILY_CAP, 0),
    fedexPerMinute: int(e.FEDEX_PER_MINUTE, 40), fedexGapMs: int(e.FEDEX_MIN_GAP_MS, 1000), fedexDaily: int(e.FEDEX_DAILY_CAP, 0),
  },
  sessionSecret: e.SESSION_SECRET || '',
  dashboardUsers: e.DASHBOARD_USERS || '',
  watchStatuses: list(e.WATCH_STATUSES, 'ShipOut Amaz|Shipout eBay|Ship walmart'),
  uncheckStatuses: list(e.UNCHECK_STATUSES, 'Shipout eBay|Ship walmart'),
  origin: { city: (e.ORIGIN_CITY || 'Philadelphia').toUpperCase(), state: (e.ORIGIN_STATE || 'PA').toUpperCase() },
  // pickup = any real carrier scan counts as moved (pickup/origin scan). origin = must be scanned outside the origin city.
  moveRule: (e.MOVE_RULE || 'pickup').toLowerCase() === 'origin' ? 'origin' : 'pickup',
  finalizeMode: (e.FINALIZE_MODE || 'review').toLowerCase() === 'auto' ? 'auto' : 'review',
  dryRun: bool(e.DRY_RUN, true),
  finalizeProcedure: (e.FINALIZE_PROCEDURE || '').trim(),
  maxFinalizePerCycle: int(e.MAX_FINALIZE_PER_CYCLE, 25),
  balanceField: e.BALANCE_TO_SHIP_FIELD || 'TQUANT',
  memoSubform: (e.MEMO_SUBFORM || '').trim(),
  memoPhrase: e.MEMO_STANDARD_PHRASE || 'Thank you, your business is always appreciated',
  stuckDays: int(e.STUCK_DAYS, 2),
  port: int(e.PORT, 4100),
  intervalMin: int(e.CHECK_INTERVAL_MINUTES, 30),
  recheckMin: int(e.RECHECK_MINUTES, 25),
  dashboardPassword: e.DASHBOARD_PASSWORD || '',
  dbFile: path.resolve(e.DB_FILE || './data/finalizer.db'),
};
if (!config.db.url) config.db.url = 'file:' + config.dbFile;

if (config.mock) {
  config.dbFile = path.resolve(e.MOCK_DB_FILE || './data/mock.db');
  config.db = { url: 'file:' + config.dbFile, authToken: '' };
  config.finalizeProcedure = config.finalizeProcedure || 'MOCK_FINALIZE';
  config.memoSubform = config.memoSubform || 'MOCK_MEMO_SUBFORM';
}

module.exports = config;
