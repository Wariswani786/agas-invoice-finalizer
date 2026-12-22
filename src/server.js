'use strict';
const path = require('path');
const express = require('express');
const crypto = require('crypto');
const config = require('./config');
const { open } = require('./db');
const { createEngine } = require('./engine');
const auth = require('./auth');
const carriers = require('./carriers');

const priority = config.mock ? require('./mock').priority : require('./priority');
const track = config.mock ? require('./mock').track : undefined;

const jobs = new Map(); // finalise jobs in progress or recently finished
const LISTS = {
  ready: `stage='ready'`,
  usps: `stage='usps_manual'`,
  waiting: `stage='waiting'`,
  aida: `check_a='stuck'`,
  alfia: `check_b='fail'`,
  memo: `stage='memo_cleanup' OR (stage='ready' AND check_c='manual')`,
  fix: `stage IN ('fix_tracking','error','carrier_exception')`,
};

async function main() {
  const db = await open(config.db);
  const engine = createEngine({ db, priority, track });
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));

  app.get('/healthz', (req, res) => res.json({ ok: true }));
  app.get('/login', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'login.html')));
  app.post('/login', (req, res) => {
    const name = auth.check(req.body?.name, req.body?.password);
    if (!name) return res.redirect('/login?e=1');
    auth.issue(res, name);
    res.redirect('/');
  });
  app.post('/logout', (req, res) => { res.clearCookie(auth.COOKIE); res.redirect('/login'); });
  app.use(auth.guard);
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: 'index.html' }));

  const who = req => String(req.user || req.body?.by || 'dashboard').slice(0, 40);
  const withTracking = async rows => {
    if (!rows.length) return rows;
    const tr = await db.all(`SELECT tn,ivnum,carrier,status,status_label,location,moved,moved_note,error,checked_at FROM tracking WHERE ivnum IN (${rows.map(() => '?').join(',')})`, rows.map(r => r.ivnum));
    return rows.map(r => ({ ...r, tns: engine.trackingNumbers(r), tracking: tr.filter(t => t.ivnum === r.ivnum) }));
  };

  app.get('/api/status', async (req, res) => {
    const counts = {};
    for (const [k, w] of Object.entries(LISTS)) counts[k] = (await db.get(`SELECT COUNT(*) n FROM invoices WHERE in_queue=1 AND (${w})`)).n;
    counts.total = (await db.get('SELECT COUNT(*) n FROM invoices WHERE in_queue=1')).n;
    counts.finalized = (await db.get(`SELECT COUNT(*) n FROM invoices WHERE stage='finalized'`)).n;
    counts.finalizedToday = (await db.get(`SELECT COUNT(*) n FROM invoices WHERE stage='finalized' AND finalized_at >= ?`, [new Date(Date.now() - 86400000).toISOString()])).n;
    const byCarrier = await db.all(`SELECT COALESCE(carrier,'none') carrier, COUNT(*) n FROM invoices WHERE in_queue=1 GROUP BY 1`);
    const byStatus = await db.all(`SELECT status, COUNT(*) n FROM invoices WHERE in_queue=1 GROUP BY 1`);
    res.json({
      user: req.user, authEnabled: auth.enabled(),
      mock: config.mock, mode: config.finalizeMode, dryRun: config.dryRun, intervalMin: config.intervalMin, moveRule: config.moveRule,
      finalizeProcedure: config.finalizeProcedure, memoAuto: !!config.memoSubform, watch: config.watchStatuses,
      running: engine.state.running, finalizing: [...jobs.values()].filter(j => !j.done).length, progress: engine.state.progress, lastRun: engine.state.lastRun, nextRun: engine.state.nextRun,
      lastError: engine.state.lastError, lastSummary: engine.state.lastSummary, counts, byCarrier, byStatus,
      rate: carriers.rateStats(), db: config.db.url.startsWith('libsql') ? 'Turso' : 'local file',
    });
  });

  app.get('/api/list/:name', async (req, res) => {
    const name = req.params.name;
    let rows;
    if (name === 'finalized') rows = await db.all(`SELECT * FROM invoices WHERE stage='finalized' ORDER BY finalized_at DESC LIMIT 1000`);
    else if (name === 'all') rows = await db.all(`SELECT * FROM invoices WHERE in_queue=1 ORDER BY ivdate`);
    else if (LISTS[name]) rows = await db.all(`SELECT * FROM invoices WHERE in_queue=1 AND (${LISTS[name]}) ORDER BY ivdate`);
    else return res.status(404).json({ error: 'Unknown list' });
    rows = await withTracking(rows);
    if (req.query.format === 'csv') {
      const cols = ['ivnum', 'final_ivnum', 'ivdate', 'customer', 'status', 'channel', 'ordname', 'reference', 'total', 'tns', 'carrier', 'carrier_label', 'stage', 'stage_reason', 'check_a_note', 'check_b_note', 'check_c_note', 'finalized_at', 'finalized_by'];
      const cell = v => `"${String(Array.isArray(v) ? v.join(' ') : v ?? '').replace(/"/g, '""')}"`;
      res.set('Content-Type', 'text/csv').set('Content-Disposition', `attachment; filename="${({ aida: 'not-tracking-arooj', fix: 'fix-in-priority-kavi-shiekh', alfia: 'qty-mismatch-alfia-gloria' })[name] || name}-${new Date().toISOString().slice(0, 10)}.csv"`);
      return res.send([cols.join(','), ...rows.map(r => cols.map(c => cell(r[c])).join(','))].join('\n'));
    }
    res.json(rows);
  });

  app.get('/api/invoice/:ivnum', async (req, res) => {
    const inv = await engine.getInv(req.params.ivnum);
    if (!inv) return res.status(404).json({ error: 'Not found' });
    const tracking = (await db.all('SELECT * FROM tracking WHERE ivnum=?', [inv.ivnum])).map(t => ({ ...t, events: JSON.parse(t.events_json || '[]') }));
    const log = await db.all('SELECT * FROM log WHERE ivnum=? ORDER BY id DESC LIMIT 50', [inv.ivnum]);
    res.json({ ...inv, tns: engine.trackingNumbers(inv), tracking, log });
  });

  app.post('/api/run', async (req, res) => {
    if (engine.state.running) return res.json({ running: true });
    engine.runCycle(`manual (${who(req)})`);
    res.json({ started: true });
  });

  app.post('/api/usps/:tn', async (req, res) => {
    const moved = req.body?.moved ? 1 : 0;
    await db.run(`INSERT INTO usps_marks (tn,moved,marked_by,marked_at,note) VALUES (?,?,?,?,?)
      ON CONFLICT(tn) DO UPDATE SET moved=excluded.moved, marked_by=excluded.marked_by, marked_at=excluded.marked_at, note=excluded.note`,
    [req.params.tn, moved, who(req), new Date().toISOString(), req.body?.note || null]);
    const inv = await db.get(`SELECT * FROM invoices WHERE in_queue=1 AND (details LIKE ? OR airwaybill LIKE ?)`, [`%${req.params.tn}%`, `%${req.params.tn}%`]);
    await engine.log('usps', inv?.ivnum, `USPS ${req.params.tn} marked ${moved ? 'moving' : 'not moving yet'} by ${who(req)}`);
    const ev = inv ? await engine.evaluate(inv).catch(e => ({ error: e.message })) : null;
    res.json({ ok: true, invoice: inv?.ivnum, stage: ev?.stage });
  });

  app.post('/api/memo/:ivnum/confirm', async (req, res) => {
    await db.run(`INSERT INTO memo_confirm (ivnum,confirmed_by,confirmed_at) VALUES (?,?,?) ON CONFLICT(ivnum) DO UPDATE SET confirmed_by=excluded.confirmed_by, confirmed_at=excluded.confirmed_at`,
      [req.params.ivnum, who(req), new Date().toISOString()]);
    await engine.log('memo', req.params.ivnum, `Memo confirmed clean by ${who(req)}`);
    const inv = await engine.getInv(req.params.ivnum);
    const ev = inv ? await engine.evaluate(inv).catch(e => ({ error: e.message })) : null;
    res.json({ ok: true, stage: ev?.stage });
  });

  app.post('/api/recheck/:ivnum', async (req, res) => {
    const inv = await engine.getInv(req.params.ivnum);
    if (!inv) return res.status(404).json({ error: 'Not found' });
    res.json(await engine.evaluate(inv, { force: true }).catch(e => ({ error: e.message })));
  });

  app.post('/api/finalize', async (req, res) => {
    const ivnums = Array.isArray(req.body?.ivnums) ? req.body.ivnums.map(String).slice(0, 100) : [];
    const uspsConfirmed = !!req.body?.uspsConfirmed;
    // Every invoice must be named again in the confirmation the person accepted.
    const confirmed = Array.isArray(req.body?.confirmedIvnums) ? req.body.confirmedIvnums.map(String) : [];
    if (!ivnums.length || req.body?.confirmed !== true || ivnums.some(iv => !confirmed.includes(iv)))
      return res.status(400).json({ error: 'Each invoice must be confirmed before it is finalised' });
    // Run in the background and let the page poll for live steps, so a long finalise never looks stuck.
    const id = crypto.randomBytes(8).toString('hex'), t0 = Date.now();
    const job = { id, by: who(req), dryRun: config.dryRun, startedAt: new Date().toISOString(), done: false, steps: [], results: [] };
    jobs.set(id, job);
    (async () => {
      for (const ivnum of ivnums) {
        const step = text => job.steps.push({ ivnum, text, sec: Math.round((Date.now() - t0) / 100) / 10 });
        try { job.results.push({ ivnum, ...(await engine.finalizeOne(ivnum, job.by, { uspsConfirmed, step })) }); }
        catch (e) { step(`Failed: ${e.message}`); await engine.log('error', ivnum, `Finalise failed: ${e.message}`).catch(() => {}); job.results.push({ ivnum, ok: false, error: e.message }); }
      }
      job.done = true; job.finishedAt = new Date().toISOString();
      setTimeout(() => jobs.delete(id), 60 * 60 * 1000);
    })();
    res.json({ jobId: id });
  });

  app.get('/api/finalize/job/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'This finalise job is no longer on the server (the app may have restarted). Check the Finalised list.' });
    res.json(job);
  });

  app.post('/api/test-invoice', async (req, res) => {
    const ivnum = String(req.body?.ivnum || '').trim().toUpperCase();
    if (!/^[A-Z]{0,3}\d+$/.test(ivnum)) return res.status(400).json({ error: 'Enter an invoice number like T219912' });
    const execute = req.body?.execute === true && req.body?.confirmed === true && req.body?.confirmedIvnums?.[0] === ivnum;
    res.json(await engine.testOne(ivnum, { execute, by: who(req) }));
  });

  app.get('/api/log', async (req, res) => res.json(await db.all('SELECT * FROM log ORDER BY id DESC LIMIT 400')));
  app.get('/api/runs', async (req, res) => res.json(await db.all('SELECT * FROM runs ORDER BY id DESC LIMIT 50')));

  app.listen(config.port, () => {
    console.log(`AGAS invoice finaliser on :${config.port}  db=${config.db.url.split('?')[0].replace(/\/\/.*@/, '//')} mode=${config.finalizeMode} dryRun=${config.dryRun}${config.mock ? ' MOCK DATA' : ''}${auth.enabled() ? '' : ' NO LOGIN'}`);
    if (!process.env.NO_AUTOSTART) engine.start();
  });
}

main().catch(e => { console.error('Startup failed:', e.message); process.exit(1); });
