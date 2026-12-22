'use strict';
// Login for the dashboard. Users come from DASHBOARD_USERS="waris:pass1,aida:pass2"
// (or DASHBOARD_PASSWORD for one shared login). Sessions are signed cookies.
const crypto = require('crypto');
const config = require('./config');

const COOKIE = 'agas_fin';
const DAYS = 14;

function users() {
  const map = new Map();
  for (const pair of String(config.dashboardUsers).split(',')) {
    const i = pair.indexOf(':');
    if (i > 0) map.set(pair.slice(0, i).trim().toLowerCase(), pair.slice(i + 1).trim());
  }
  if (!map.size && config.dashboardPassword) map.set('*', config.dashboardPassword);
  return map;
}
const enabled = () => users().size > 0;
const secret = () => config.sessionSecret || crypto.createHash('sha256').update('agas-fin:' + [...users().values()].join('|')).digest('hex');
const sign = v => crypto.createHmac('sha256', secret()).update(v).digest('base64url');
const safeEq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

function check(name, password) {
  const u = users();
  const n = String(name || '').trim().toLowerCase();
  if (u.has('*')) return n && safeEq(password, u.get('*')) ? n : null;
  return u.has(n) && safeEq(password, u.get(n)) ? n : null;
}

function issue(res, name) {
  const exp = Date.now() + DAYS * 86400000;
  const v = Buffer.from(JSON.stringify({ n: name, e: exp })).toString('base64url');
  res.cookie(COOKIE, `${v}.${sign(v)}`, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production' || !!process.env.RENDER, maxAge: DAYS * 86400000 });
}

function read(req) {
  const raw = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(COOKIE + '='));
  if (!raw) return null;
  const [v, s] = decodeURIComponent(raw.slice(COOKIE.length + 1)).split('.');
  if (!v || !s || !safeEq(s, sign(v))) return null;
  try { const d = JSON.parse(Buffer.from(v, 'base64url').toString()); return d.e > Date.now() ? d.n : null; } catch { return null; }
}

/** Express middleware: sets req.user, blocks everything but /login and /healthz when not signed in. */
function guard(req, res, next) {
  if (!enabled()) { req.user = null; return next(); }
  if (req.path === '/login' || req.path === '/healthz' || req.path === '/login.html') return next();
  const u = read(req);
  if (u) { req.user = u; return next(); }
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in' });
  return res.redirect('/login');
}

module.exports = { enabled, check, issue, guard, COOKIE };
