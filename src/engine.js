'use strict';
// The loop: pull Shipout invoices from Priority, check each one (one by one),
// run SOP checks A–D, store everything, and finalise when a person asks.

const config = require('./config');
const carriers = require('./carriers');

const now = () => new Date().toISOString();
const minutesSince = iso => (iso ? (Date.now() - Date.parse(iso)) / 60000 : Infinity);
const daysSince = d => (d ? (Date.now() - Date.parse(d)) / 86400000 : 0);

function createEngine({ db, priority, track = carriers.track }) {
  const state = { running: false, lastRun: null, nextRun: null, lastError: null, lastSummary: null, timer: null, progress: null };

  async function log(level, ivnum, message) {
    console.log(`[${level}] ${ivnum ? ivnum + ' ' : ''}${message}`);
    await db.run('INSERT INTO log (at,level,ivnum,message) VALUES (?,?,?,?)', [now(), level, ivnum || null, message]).catch(() => {});
  }

  const getInv = ivnum => db.get('SELECT * FROM invoices WHERE ivnum = ?', [ivnum]);

  const UPSERT_SQL = `INSERT INTO invoices (ivnum,iv,status,ivdate,customer,ordname,reference,total,channel,details,airwaybill,checking,first_seen,last_seen,in_queue,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)
      ON CONFLICT(ivnum) DO UPDATE SET iv=excluded.iv,status=excluded.status,ivdate=excluded.ivdate,customer=excluded.customer,ordname=excluded.ordname,
      reference=excluded.reference,total=excluded.total,channel=excluded.channel,details=excluded.details,airwaybill=excluded.airwaybill,
      checking=excluded.checking,last_seen=excluded.last_seen,in_queue=1,updated_at=excluded.updated_at`;
  const upsertArgs = (inv, t) => [inv.ivnum, inv.iv ?? null, inv.status ?? null, inv.ivdate ?? null, inv.customer ?? null, inv.ordname ?? null, inv.reference ?? null,
    inv.total ?? null, inv.channel ?? null, inv.details ?? null, inv.airwaybill ?? null, inv.checking ?? null, t, t, t];

  async function upsertInv(inv, t = now()) {
    return db.run(UPSERT_SQL, upsertArgs(inv, t));
  }
  async function setFinal(ivnum, { stage = 'finalized', at = now(), by, finalIvnum = null, note = null }) {
    await db.run(`UPDATE invoices SET stage=?, finalized_at=?, finalized_by=?, final_ivnum=COALESCE(?, final_ivnum), finalize_note=?, in_queue=0, updated_at=? WHERE ivnum=?`,
      [stage, at, by, finalIvnum, note, now(), ivnum]);
  }

  function trackingNumbers(inv) {
    const seen = new Set(), out = [];
    for (const raw of [inv.details, inv.airwaybill]) {
      for (const part of String(raw || '').split(/[,;/\n]+/)) {
        const tn = carriers.clean(part);
        if (tn && !seen.has(tn)) { seen.add(tn); out.push(tn); }
      }
    }
    return out;
  }

  /** Check A for one tracking number. */
  async function checkPackage(tn, ivnum, { force = false } = {}) {
    const det = carriers.detectCarrier(tn);
    if (!det.carrier) return { tn, kind: 'fix', note: det.problem };
    if (det.carrier === 'usps') {
      const m = await db.get('SELECT * FROM usps_marks WHERE tn = ?', [tn]);
      if (m && m.moved === 1) return { tn, carrier: 'usps', kind: 'moved', label: 'Checked on usps.com', note: `USPS checked by ${m.marked_by}` };
      if (m && m.moved === 0 && minutesSince(m.marked_at) < 12 * 60) return { tn, carrier: 'usps', kind: 'not_moved', label: 'Not moving yet', note: `USPS checked by ${m.marked_by}: not moved yet` };
      return { tn, carrier: 'usps', kind: 'usps_pending', label: 'Check on usps.com', note: 'USPS: check on usps.com' };
    }
    const cached = await db.get('SELECT * FROM tracking WHERE tn = ?', [tn]);
    if (!force && cached && !cached.error && (cached.moved === 1 || minutesSince(cached.checked_at) < config.recheckMin)) {
      return { tn, carrier: det.carrier, kind: cached.moved ? 'moved' : (cached.status === 'exception' ? 'exception' : 'not_moved'), label: cached.status_label, location: cached.location, note: cached.moved_note, cached: true };
    }
    const r = await track(tn, det.carrier);
    const mv = carriers.movedBeyondOrigin(r);
    await db.run(`INSERT INTO tracking (tn,carrier,ivnum,status,status_label,location,moved,moved_note,events_json,error,checked_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(tn) DO UPDATE SET carrier=excluded.carrier,ivnum=excluded.ivnum,status=excluded.status,
      status_label=excluded.status_label,location=excluded.location,moved=excluded.moved,moved_note=excluded.moved_note,
      events_json=excluded.events_json,error=excluded.error,checked_at=excluded.checked_at`,
    [tn, det.carrier, ivnum, r.status || null, r.statusLabel || null, r.location || null, mv.moved ? 1 : 0, mv.note,
      JSON.stringify((r.events || []).slice(0, 30)), r.error || null, now()]);
    if (r.rateLimited) return { tn, carrier: det.carrier, kind: 'deferred', label: 'Carrier busy, retry next cycle', note: r.error };
    if (r.error) return { tn, carrier: det.carrier, kind: 'error', label: 'Lookup failed', note: `${det.carrier.toUpperCase()}: ${r.error}` };
    return { tn, carrier: det.carrier, kind: mv.moved ? 'moved' : (r.status === 'exception' ? 'exception' : 'not_moved'), label: r.statusLabel, location: r.location, note: mv.note };
  }

  async function checkItems(ivnum) {
    const items = await priority.getItems(ivnum);
    if (!items.length) return { b: 'fail', note: 'Invoice has no item lines' };
    if (items.some(i => i.balance === undefined || Number.isNaN(i.balance))) return { b: 'error', note: `Field ${config.balanceField} not found on invoice items` };
    const bad = items.filter(i => i.quant !== i.balance);
    if (bad.length) return { b: 'fail', note: bad.map(i => `Line ${i.line} ${i.part}: Qty ${i.quant} vs Balance ${i.balance}`).join('; ') };
    return { b: 'pass', note: `${items.length} lines match` };
  }

  /**
   * Check C. The phrase is matched loosely: case, punctuation and spacing are ignored,
   * so "Thank You… Your business is always appreciated!" matches the SOP wording.
   * Anything with letters or numbers after it is "extra text" to move to the AGAS tab.
   */
  function memoVerdict(text) {
    text = String(text || '');
    const words = config.memoPhrase.toLowerCase().match(/[a-z0-9]+/g) || [];
    const m = new RegExp(words.join('[^a-z0-9]+'), 'i').exec(text);
    if (!m) {
      if (!text.trim()) return { c: 'pass', note: 'Memo empty' };
      return { c: 'fail', note: 'Standard phrase not found in memo, please look at it' };
    }
    const extra = text.slice(m.index + m[0].length).replace(/^[^a-z0-9]+/i, '').trim();
    if (/[a-z0-9]/i.test(extra)) return { c: 'fail', note: `Extra text below standard phrase: "${extra.slice(0, 120)}"` };
    return { c: 'pass', note: 'Memo clean' };
  }

  async function checkMemo(ivnum) {
    if (!config.memoSubform) {
      const ok = await db.get('SELECT * FROM memo_confirm WHERE ivnum = ?', [ivnum]);
      return ok ? { c: 'pass', note: `Memo confirmed clean by ${ok.confirmed_by}` } : { c: 'manual', note: 'Memo not read automatically, someone must confirm it' };
    }
    return memoVerdict(await priority.getMemoText(ivnum));
  }

  /** Run SOP checks A–D on one invoice and store its stage. */
  async function evaluate(inv, { force = false } = {}) {
    const ivnum = inv.ivnum;
    const prev = (await getInv(ivnum)) || {};
    const res = { a: 'pending', an: '', b: prev.check_b || 'pending', bn: prev.check_b_note || '', c: prev.check_c || 'pending', cn: prev.check_c_note || '', d: 'n/a', dn: '', itemsAt: null };

    // Check A, tracking (one package at a time, through the rate limiter)
    const tns = trackingNumbers(inv);
    const pk = [];
    if (!tns.length) pk.push({ kind: 'fix', note: 'No tracking number on the invoice' });
    else for (const tn of tns) pk.push(await checkPackage(tn, ivnum, { force }));
    const has = k => pk.some(p => p.kind === k);
    const age = daysSince(inv.ivdate || prev.first_seen);
    if (has('fix')) res.a = 'fix';
    else if (has('error')) res.a = 'error';
    else if (has('deferred')) res.a = 'deferred';
    else if (has('exception')) res.a = 'exception';
    else if (pk.every(p => p.kind === 'moved')) res.a = 'pass';
    else if (has('usps_pending')) res.a = 'usps';
    else res.a = age > config.stuckDays ? 'stuck' : 'waiting';
    res.an = pk.map(p => (p.tn ? `${p.tn}: ` : '') + p.note).join(' | ');
    const main = pk.find(p => p.carrier) || pk[0] || {};

    // Check B, quantity vs balance to ship (fresh when A passes, else every 6 h)
    try {
      if (force || res.a === 'pass' || res.a === 'usps' || minutesSince(prev.items_checked_at) > 360) {
        const b = await checkItems(ivnum); res.b = b.b; res.bn = b.note; res.itemsAt = now();
      }
    } catch (e) { res.b = 'error'; res.bn = e.message; }

    // Check C, memo remarks (read once tracking passes, or for USPS that a person will check)
    try {
      if (res.a === 'pass' || res.a === 'usps') { const c = await checkMemo(ivnum); res.c = c.c; res.cn = c.note; }
    } catch (e) { res.c = 'error'; res.cn = e.message; }

    // Check D, Checking box (eBay/Walmart)
    if (config.uncheckStatuses.includes(inv.status)) {
      res.d = inv.checking === 'Y' ? 'will_clear' : 'pass';
      res.dn = inv.checking === 'Y' ? 'Checking box is ticked, cleared just before finalising' : 'Checking box clear';
    }

    let stage, reason;
    if (res.a === 'fix') [stage, reason] = ['fix_tracking', res.an];
    else if (res.b === 'fail') [stage, reason] = ['qty_mismatch', res.bn];
    else if (res.a === 'error' || res.b === 'error') [stage, reason] = ['error', res.a === 'error' ? res.an : res.bn];
    else if (res.a === 'exception') [stage, reason] = ['carrier_exception', res.an];
    else if (res.a === 'usps') [stage, reason] = ['usps_manual', res.c === 'fail' ? `Check USPS. Also memo: ${res.cn}` : 'Check the USPS link, then Finalise'];
    else if (res.a === 'stuck') [stage, reason] = ['stuck', `No carrier scan ${Math.floor(age)} days after shipout. ${res.an}`];
    else if (res.a === 'waiting' || res.a === 'deferred') [stage, reason] = ['waiting', res.an];
    else if (res.c === 'fail' || res.c === 'error') [stage, reason] = ['memo_cleanup', res.cn];
    else [stage, reason] = ['ready', res.c === 'manual' ? 'All checks pass. Memo needs a quick look' : 'All SOP checks pass'];

    await db.run(`UPDATE invoices SET stage=?,stage_reason=?,check_a=?,check_a_note=?,check_b=?,check_b_note=?,check_c=?,check_c_note=?,check_d=?,check_d_note=?,
      items_checked_at=COALESCE(?,items_checked_at),carrier=?,carrier_status=?,carrier_label=?,carrier_location=?,tracked_at=?,updated_at=? WHERE ivnum=?`,
    [stage, reason, res.a, res.an, res.b, res.bn, res.c, res.cn, res.d, res.dn, res.itemsAt,
      main.carrier || null, main.kind || null, main.label || main.note || null, main.location || null, now(), now(), ivnum]);
    return { ...res, stage, reason };
  }

  /** If an invoice number no longer exists it may have been finalised and renumbered (T… -> IN…). */
  async function renumberedFinal(ivnum) {
    const row = await getInv(ivnum);
    if (!row || !priority.findByOrder) return null;
    let found = null;
    if (row.iv && priority.getInvoiceById) { const f = await priority.getInvoiceById(row.iv).catch(() => null); if (f && f.final === 'Y') found = f; }
    if (!found && row.ordname) found = (await priority.findByOrder(row.ordname).catch(() => [])).find(x => x.final === 'Y') || null;
    if (found) await setFinal(ivnum, { at: row.finalized_at || now(), by: row.finalized_by || 'Priority', finalIvnum: found.ivnum, note: `Final as ${found.ivnum}` });
    return found;
  }

  /**
   * Finalise one invoice. Re-reads it live and re-runs every check first.
   * uspsConfirmed: the person looked at usps.com and saw it moving.
   */
  async function finalizeOne(ivnum, by, { uspsConfirmed = false, step = () => {} } = {}) {
    let live;
    step('Loading the invoice from Priority');
    try { live = await priority.getInvoice(ivnum); }
    catch (e) {
      const f = /404|not found/i.test(e.message) ? await renumberedFinal(ivnum) : null;
      if (f) return { ok: true, already: true, newIvnum: f.ivnum };
      throw e;
    }
    if (live.final === 'Y') { await setFinal(ivnum, { by: 'Priority', note: 'Already final in Priority' }); return { ok: true, already: true }; }
    if (!config.watchStatuses.includes(live.status)) throw new Error(`Status is now "${live.status}", not a Shipout status`);
    await upsertInv(live);

    if (uspsConfirmed) {
      for (const tn of trackingNumbers(live).filter(t => carriers.detectCarrier(t).carrier === 'usps')) {
        await db.run(`INSERT INTO usps_marks (tn,moved,marked_by,marked_at) VALUES (?,1,?,?) ON CONFLICT(tn) DO UPDATE SET moved=1, marked_by=excluded.marked_by, marked_at=excluded.marked_at`, [tn, by, now()]);
        await log('usps', ivnum, `USPS ${tn} confirmed moving by ${by}`);
      }
    }
    step(`Loaded: ${live.status}, ${live.customer}, order ${live.ordname}. Re-checking tracking, quantities and memo`);
    const ev = await evaluate(live);
    step(`Checks: A ${ev.a}, B ${ev.b}, C ${ev.c}, D ${ev.d}`);
    if (ev.stage === 'usps_manual') throw new Error('USPS package not confirmed. Check the USPS link, then use Finalise on the USPS row');
    if (ev.stage !== 'ready') throw new Error(`Not ready: ${ev.reason}`);
    if (ev.c === 'manual') throw new Error('Memo remarks not confirmed. Confirm it on the dashboard first');

    if (!config.dryRun) await log('info', ivnum, `Finalise started by ${by}`);
    if (config.dryRun) {
      await log('dry-run', ivnum, `Would finalise (requested by ${by})${ev.d === 'will_clear' ? ', clearing Checking box first' : ''}`);
      return { ok: true, dryRun: true };
    }
    const r = await priority.finalizeInvoice(ivnum, { clearChecking: ev.d === 'will_clear', step });
    if (ev.d === 'will_clear') await log('info', ivnum, 'Cleared Checking box (Check D)');
    await setFinal(ivnum, { by, finalIvnum: r.newIvnum || null, note: `Final as ${r.newIvnum || ivnum}${r.messages?.length ? '. ' + r.messages.join('; ') : ''}` });
    await log('finalized', ivnum, `Finalised by ${by}, new number ${r.newIvnum || ivnum}`);
    step(`Final in Priority as ${r.newIvnum || ivnum}`);
    return { ok: true, newIvnum: r.newIvnum };
  }

  /** Step-by-step test of ONE invoice for the dashboard. */
  async function testOne(ivnum, { execute = false, by = 'dashboard' } = {}) {
    const steps = [];
    const add = (name, ok, detail) => steps.push({ name, ok, detail });
    let live;
    try {
      live = await priority.getInvoice(ivnum);
      add('Load invoice from Priority', true, `${live.status} · ${live.customer} · order ${live.ordname} · tracking ${[live.details, live.airwaybill].filter(Boolean).join(', ') || 'none'} · Checking ${live.checking || 'clear'}`);
    } catch (e) {
      const f = /404|not found/i.test(e.message) ? await renumberedFinal(ivnum) : null;
      if (f) { add('Already final', true, `${ivnum} is already finalised in Priority as ${f.ivnum}`); return { ivnum, steps, result: `already final as ${f.ivnum}` }; }
      add('Load invoice from Priority', false, e.message); return { ivnum, steps, result: 'failed' };
    }
    if (live.final === 'Y') { add('Already final', true, 'Already finalised in Priority'); return { ivnum, steps, result: 'already final' }; }
    if (!config.watchStatuses.includes(live.status)) add('Status', false, `Status is "${live.status}", not one of ${config.watchStatuses.join(', ')}`);

    await upsertInv(live);
    let ev;
    try { ev = await evaluate(live, { force: true }); }
    catch (e) { add('SOP checks', false, e.message); return { ivnum, steps, result: 'failed' }; }
    add('Check A · carrier has the package', ev.a === 'pass', `${ev.a}: ${ev.an}`);
    add('Check B · Quantity = Balance to Ship', ev.b === 'pass', `${ev.b}: ${ev.bn}`);
    add('Check C · memo remarks', ev.c === 'pass', ev.c === 'pending' ? 'Checked once tracking passes' : `${ev.c}: ${ev.cn}`);
    add('Check D · Checking box', true, ev.d === 'n/a' ? 'Not needed for Amazon' : ev.dn);

    let acts = [];
    try { const f = await priority.sdkFind(ivnum); acts = f.activations || []; add('Web SDK: open Sales Invoices and find it', true, `Found ${f.IVNUM} (${f.STATDES})`); }
    catch (e) { add('Web SDK: open Sales Invoices and find it', false, e?.message || String(e)); }
    const finActs = acts.filter(a => /final/i.test(`${a.name} ${a.title}`));
    if (!config.finalizeProcedure || (acts.length && !acts.some(a => a.name === config.finalizeProcedure))) {
      add('Finalise button', false, `FINALIZE_PROCEDURE is "${config.finalizeProcedure || 'not set'}". Buttons found: ${finActs.map(a => `${a.name} = "${a.title}"`).join(', ') || 'none'}`);
      return { ivnum, steps, stage: ev.stage, result: 'not finalised' };
    }
    if (ev.stage === 'usps_manual') { add('Finalise', false, 'USPS: open the USPS link, and if it is moving use Finalise on its row'); return { ivnum, steps, stage: ev.stage, result: 'needs USPS check' }; }
    if (ev.stage !== 'ready') { add('Finalise', false, `Not finalising: ${ev.reason}`); return { ivnum, steps, stage: ev.stage, result: 'not finalised' }; }
    if (!execute || config.dryRun) {
      add('Finalise (dry run)', true, `Would ${ev.d === 'will_clear' ? 'untick Checking, then ' : ''}press ${config.finalizeProcedure}. Nothing changed.`);
      return { ivnum, steps, stage: ev.stage, result: 'dry run OK' };
    }
    try { const r = await finalizeOne(ivnum, by); add('Finalise in Priority', true, `Finalised. New invoice number: ${r.newIvnum || ivnum}`); return { ivnum, steps, stage: 'finalized', result: `finalised as ${r.newIvnum || ivnum}` }; }
    catch (e) { add('Finalise in Priority', false, e.message); return { ivnum, steps, stage: ev.stage, result: 'failed' }; }
  }

  /** One cycle: pull the three statuses from Priority, then check every invoice one by one. */
  async function runCycle(trigger = 'timer') {
    if (state.running) return { skipped: 'already running' };
    state.running = true;
    const awake = keepAwake();
    const started = now();
    const run = await db.run('INSERT INTO runs (started_at) VALUES (?)', [started]);
    const summary = { trigger, invoices: 0, checked: 0, stages: {}, finalized: 0, finalizeErrors: 0, dryRun: config.dryRun, mode: config.finalizeMode };
    try {
      state.progress = { done: 0, total: 0, current: 'Loading invoices from Priority' };
      const invs = await priority.listShipoutInvoices();
      summary.invoices = invs.length;
      state.progress = { done: 0, total: invs.length, current: 'Saving' };
      const t = now();
      // One round trip for all invoices (Turso may be far away).
      if (db.client?.batch) {
        await db.client.batch(invs.map(inv => ({ sql: UPSERT_SQL, args: upsertArgs(inv, t) })), 'write');
      } else for (const inv of invs) await upsertInv(inv, t);
      // Anything no longer in the three statuses left Shipout (finalised or moved in Priority).
      const left = await db.all(`SELECT ivnum FROM invoices WHERE in_queue=1 AND last_seen < ? AND finalized_at IS NULL`, [t]);
      await db.run(`UPDATE invoices SET in_queue=0, stage=CASE WHEN finalized_at IS NULL THEN 'left_shipout' ELSE stage END, updated_at=? WHERE in_queue=1 AND last_seen < ?`, [t, t]);
      // Record the ones that left because they are now final in Priority (and their new number).
      for (const { ivnum } of left) {
        const f = await renumberedFinal(ivnum).catch(() => null);
        if (f) await log('finalized', ivnum, `Seen as final in Priority, number ${f.ivnum}`);
      }

      for (const [i, inv] of invs.entries()) {
        state.progress = { done: i, total: invs.length, current: inv.ivnum };
        try {
          const ev = await evaluate(inv);
          summary.stages[ev.stage] = (summary.stages[ev.stage] || 0) + 1;
          summary.checked++;
        } catch (e) { await log('error', inv.ivnum, `Check failed: ${e.message}`); summary.stages.error = (summary.stages.error || 0) + 1; }
      }

      // The cycle never finalises. Finalising only happens when a signed-in person
      // confirms specific invoices on the dashboard (see /api/finalize).
      state.lastError = null;
      await db.run('UPDATE runs SET finished_at=?, summary_json=?, error=? WHERE id=?', [now(), JSON.stringify(summary), null, run.lastInsertRowid]);
      await log('info', null, `Cycle done: ${summary.invoices} invoices, ${JSON.stringify(summary.stages)}`);
    } catch (e) {
      state.lastError = e.message;
      await db.run('UPDATE runs SET finished_at=?, summary_json=?, error=? WHERE id=?', [now(), JSON.stringify(summary), e.message, run.lastInsertRowid]).catch(() => {});
      await log('error', null, `Cycle failed: ${e.message}`);
    } finally {
      clearInterval(awake);
      state.running = false; state.progress = null;
      state.lastRun = now(); state.lastSummary = summary;
    }
    return summary;
  }

  /**
   * Render's free plan stops an instance after 15 minutes with no visitors, which
   * would cut a check cycle in half. While a cycle runs, ping our own public URL.
   * KEEP_AWAKE=always keeps it up all the time (so the 30-minute checks never stop).
   */
  function keepAwake() {
    const url = process.env.RENDER_EXTERNAL_URL;
    if (!url) return null;
    return setInterval(() => fetch(`${url}/healthz`).catch(() => {}), 5 * 60000);
  }

  function start() {
    if (process.env.RENDER_EXTERNAL_URL && /^always$/i.test(process.env.KEEP_AWAKE || '')) {
      setInterval(() => fetch(`${process.env.RENDER_EXTERNAL_URL}/healthz`).catch(() => {}), 10 * 60000);
    }
    const tick = async () => {
      state.nextRun = null;
      await runCycle('timer');
      state.nextRun = new Date(Date.now() + config.intervalMin * 60000).toISOString();
      state.timer = setTimeout(tick, config.intervalMin * 60000);
    };
    tick();
  }
  function stop() { clearTimeout(state.timer); state.timer = null; state.nextRun = null; }

  return { memoVerdict, runCycle, evaluate, finalizeOne, testOne, start, stop, state, log, trackingNumbers, checkPackage, getInv };
}

module.exports = { createEngine };
