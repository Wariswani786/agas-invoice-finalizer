'use strict';
// Priority access: OData for reading (and clearing the Checking box),
// Web SDK only for pressing the "Finalize Invoice/Memo AGAS" button.

const config = require('./config');

const esc = v => String(v).replace(/'/g, "''");
const key = ivnum => `AINVOICES(IVNUM='${esc(ivnum)}',DEBIT='D',IVTYPE='A')`;
const HEADER_FIELDS = 'IV,IVNUM,IVDATE,CDES,STATDES,ORDNAME,REFERENCE,TOTPRICE,Y_12253_6_ESHB,DETAILS,AIRWAYBILL,CHECKING,FINAL';

function headers() {
  const p = config.priority;
  return {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    Authorization: 'Basic ' + Buffer.from(`${p.username}:${p.password}`).toString('base64'),
  };
}

async function odata(method, path, body) {
  if (!config.priority.baseUrl) throw new Error('PRIORITY_BASE_URL not set');
  let res, text;
  for (let attempt = 0; attempt < 3; attempt++) {
    res = await fetch(`${config.priority.baseUrl}/${path.replace(/^\//, '')}`, {
      method, headers: headers(), body: body ? JSON.stringify(body) : undefined,
    });
    text = await res.text();
    if (res.status !== 429 && res.status < 500) break;
    await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
  }
  let json; try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) {
    const msg = json?.error?.message || json?.FORM?.InterfaceErrors?.text || text?.slice(0, 300);
    throw new Error(`Priority ${method} ${res.status}: ${msg}`);
  }
  return json;
}

function mapInvoice(r) {
  return {
    iv: r.IV, ivnum: r.IVNUM, ivdate: r.IVDATE ? String(r.IVDATE).slice(0, 10) : null, customer: r.CDES, status: r.STATDES,
    ordname: r.ORDNAME, reference: r.REFERENCE, total: r.TOTPRICE, channel: r.Y_12253_6_ESHB || '',
    details: r.DETAILS || '', airwaybill: r.AIRWAYBILL || '', checking: r.CHECKING || null, final: r.FINAL || null,
  };
}

/** All not-yet-final invoices in the watched Shipout statuses. */
async function listShipoutInvoices() {
  const status = config.watchStatuses.map(s => `STATDES eq '${esc(s)}'`).join(' or ');
  const filter = `(${status}) and FINAL ne 'Y'`;
  const out = [];
  for (let skip = 0; ; skip += 200) {
    const q = `AINVOICES?$filter=${encodeURIComponent(filter)}&$select=${HEADER_FIELDS}&$orderby=IVDATE&$top=200&$skip=${skip}`;
    const d = await odata('GET', q);
    const rows = d.value || [];
    out.push(...rows.map(mapInvoice));
    if (rows.length < 200) break;
  }
  return out;
}

async function getInvoice(ivnum) {
  const d = await odata('GET', `${key(ivnum)}?$select=${HEADER_FIELDS}`);
  return mapInvoice(d);
}

/** Look up by Priority's internal id (IV), which survives the renumbering on finalise. */
async function getInvoiceById(iv) {
  const d = await odata('GET', `AINVOICES?$filter=${encodeURIComponent(`IV eq ${Number(iv)}`)}&$select=${HEADER_FIELDS}&$top=1`);
  return d.value?.[0] ? mapInvoice(d.value[0]) : null;
}

/** Find the invoice for an order (any number, final or not). */
async function findByOrder(ordname) {
  const d = await odata('GET', `AINVOICES?$filter=${encodeURIComponent(`ORDNAME eq '${esc(ordname)}'`)}&$select=${HEADER_FIELDS}&$top=5`);
  return (d.value || []).map(mapInvoice);
}

async function getItems(ivnum) {
  const d = await odata('GET', `${key(ivnum)}/AINVOICEITEMS_SUBFORM`);
  return (d.value || []).map(r => ({
    line: r.KLINE, part: r.PARTNAME, desc: r.PDES, quant: Number(r.QUANT),
    balance: r[config.balanceField] === undefined ? undefined : Number(r[config.balanceField]),
  }));
}

/** Invoice Memo Remarks as plain text, or null when not configured. */
async function getMemoText(ivnum) {
  if (!config.memoSubform) return null;
  const d = await odata('GET', `${key(ivnum)}/${config.memoSubform}`);
  const rows = Array.isArray(d.value) ? d.value : [d];
  return htmlToText(rows.map(r => r.TEXT || '').join('\n'));
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/g, "'")
    .replace(/&hellip;/gi, '…').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/[ \t\u00a0]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
}

/** SOP Check D: clear the Checking box (eBay & Walmart). */
async function clearChecking(ivnum) {
  await odata('PATCH', key(ivnum), { CHECKING: null });
}

// ── Web SDK finalise ────────────────────────────────────────────────────────
let sdk = null, sdkLoggedIn = false;

async function sdkLogin() {
  if (!sdk) sdk = require('priority-web-sdk');
  if (sdkLoggedIn) return;
  const p = config.priority;
  if (!p.sdkUrl) throw new Error('PRIORITY_URL (Web SDK server) not set');
  const cfg = {
    url: p.sdkUrl, tabulaini: p.tabulaini, company: p.company,
    language: parseInt(process.env.PRIORITY_LANGUAGE || '3', 10),
    username: p.username, password: p.password,
  };
  if (process.env.PRIORITY_APPNAME) cfg.appname = process.env.PRIORITY_APPNAME;
  if (process.env.PRIORITY_DEVICENAME) cfg.devicename = process.env.PRIORITY_DEVICENAME;
  if (process.env.PRIORITY_APPID) cfg.appid = process.env.PRIORITY_APPID;
  if (process.env.PRIORITY_APPKEY) cfg.appkey = process.env.PRIORITY_APPKEY;
  await sdk.login(cfg);
  sdkLoggedIn = true;
}

const sdkErr = e => (e && (e.message || e.text || (typeof e === 'string' ? e : JSON.stringify(e)))) || 'Unknown Priority error';

/** Open AINVOICES in the Web SDK positioned on one invoice. */
async function openInvoiceForm(ivnum, messages) {
  await sdkLogin();
  let form;
  form = await withTimeout(sdk.formStart('AINVOICES', msg => {
    messages.push(msg);
    // Form-level warnings ("Are you sure?") are confirmed; errors are collected and fail the run.
    if (msg && msg.type === 'warning' && form) form.warningConfirm(1);
  }, () => {}, config.priority.company, 1), 60000, 'opening Sales Invoices');
  await form.setSearchFilter({ or: 0, ignorecase: 1, QueryValues: [{ field: 'IVNUM', fromval: ivnum, toval: '', op: '=', sort: 0, isdesc: 0 }] });
  const rows = await form.getRows(1);
  const table = rows?.AINVOICES || rows?.[Object.keys(rows || {})[0]] || {};
  const first = table['1'];
  if (!first || first.IVNUM !== ivnum) { await form.endCurrentForm().catch(() => {}); throw new Error(`Invoice ${ivnum} not found in the Sales Invoices form`); }
  await form.setActiveRow(1);
  return { form, row: first };
}

/** The Web SDK can leave a promise unresolved; never let a request hang on it. */
function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`Timed out after ${ms / 1000}s waiting for Priority (${what})`)), ms); })]).finally(() => clearTimeout(t));
}

/** Walk a procedure's dialogs: confirm messages, refuse anything that asks for input. */
async function runProcedure(form, ename, messages, say = () => {}) {
  let step = await withTimeout(form.activateStart(ename, 'P', () => {}), 90000, 'finalise button');
  for (let i = 0; i < 15 && step; i++) {
    if (step.type === 'end') break;
    const proc = step.proc;
    if (step.type === 'message') {
      messages.push({ type: step.messagetype, message: step.message });
      say(`Priority ${step.messagetype || 'message'}: ${step.message}`);
      if (step.messagetype === 'error') { await proc.message(0).catch(() => {}); throw new Error(`Priority: ${step.message}`); }
      step = await withTimeout(proc.message(1), 90000, 'confirmation');
      continue;
    }
    if (step.type === 'inputHelp') { step = await withTimeout(proc.inputHelp(1), 90000, 'confirmation'); continue; }
    // The finalise button should not ask for parameters. Cancel rather than guess.
    if (step.type === 'inputFields') await proc.inputFields(0, { EditFields: [] }).catch(() => {});
    else if (step.type === 'inputOptions') await proc.inputOptions(0, 0).catch(() => {});
    else if (step.type === 'reportOptions') await proc.reportOptions(0, 0).catch(() => {});
    else if (step.type === 'documentOptions') await proc.documentOptions(0, 0, 0).catch(() => {});
    throw new Error(`Finalise button asked for "${step.type}", which the system does not answer automatically`);
  }
  await withTimeout(form.activateEnd(), 20000, 'closing the button').catch(() => {});
}

const errorsIn = messages => messages.filter(m => m && (m.type === 'error' || m.messagetype === 'error')).map(m => m.message || m.text);

/**
 * Everything through the Web SDK, like a person in Priority:
 * open Sales Invoices, find the invoice, untick Checking (Check D) if asked,
 * press "Finalize Invoice/Memo AGAS", answer its confirmations, then confirm
 * through OData that FINAL = 'Y'.
 */
async function finalizeInvoice(ivnum, { clearChecking: uncheck = false, step = () => {} } = {}) {
  if (!config.finalizeProcedure) throw new Error('FINALIZE_PROCEDURE is not set, so the system cannot press the finalise button');
  const before = await getInvoice(ivnum);
  const iv = before.iv;
  if (!iv) throw new Error(`Could not read Priority's internal id for ${ivnum}`);
  const messages = [];
  let form;
  try {
    step('Opening Sales Invoices in Priority (Web SDK)');
    ({ form } = await openInvoiceForm(ivnum, messages));
    step('Found the invoice in the form');
    if (uncheck) {
      await form.fieldUpdate('CHECKING', '');
      await form.saveRow(0);
      messages.push({ type: 'information', message: 'Checking box cleared' });
    }
    step(`Pressing "${config.finalizeProcedure}" and answering its confirmations`);
    await runProcedure(form, config.finalizeProcedure, messages, step);
    step('Button finished');
    const errs = errorsIn(messages);
    if (errs.length) throw new Error(`Priority: ${errs.join('; ')}`);
  } catch (e) {
    if (/session|login|expired|connect|timed out/i.test(sdkErr(e))) sdkLoggedIn = false;
    // The button may have worked even if the SDK never answered: check Priority before failing.
    const check = await getInvoiceById(iv).catch(() => null);
    if (check?.final === 'Y') return { newIvnum: check.ivnum, messages: [`Priority did not answer (${sdkErr(e)}), but the invoice is final`] };
    throw new Error(sdkErr(e));
  } finally {
    if (form) await withTimeout(form.endCurrentForm(), 15000, 'closing the form').catch(() => {});
  }
  // Finalising gives the invoice a new number (e.g. T219912 -> IN264043816),
  // so confirm by Priority's internal id (IV), which does not change.
  step('Reading the invoice back from Priority to confirm it is final');
  const after = await getInvoiceById(iv);
  if (!after) throw new Error(`Finalise ran but invoice id ${iv} could not be found afterwards. Check ${ivnum} in Priority`);
  if (after.final !== 'Y') throw new Error('Finalise ran but Priority still shows the invoice as not final');
  return { newIvnum: after.ivnum, messages: messages.map(m => m?.message || m?.text).filter(Boolean) };
}

/** Direct activations on the form (the SDK fills form.activations as "ENAME.P" -> { title }). */
function listActivations(form) {
  return Object.entries(form.activations || {}).map(([k, v]) => {
    const dot = k.lastIndexOf('.');
    return { name: k.slice(0, dot), type: k.slice(dot + 1), title: v?.title || '' };
  });
}

/** Read-only: can the Web SDK log in and find this invoice in Sales Invoices? */
async function sdkFind(ivnum) {
  const messages = [];
  const { form, row } = await openInvoiceForm(ivnum, messages);
  const activations = listActivations(form);
  await form.endCurrentForm().catch(() => {});
  return { IVNUM: row.IVNUM, STATDES: row.STATDES, CHECKING: row.CHECKING, FINAL: row.FINAL, activations };
}

/**
 * Read-only look at the Sales Invoices form through the Web SDK, to find the
 * names this system needs (Balance to Ship column, memo sub-form, Checking field).
 * Changes nothing.
 */
async function discover(ivnum) {
  const messages = [];
  const out = { subForms: [], headerColumns: [], itemColumns: [], memoCandidates: [] };
  const { form, row } = await openInvoiceForm(ivnum, messages);
  try {
    out.invoice = { IVNUM: row.IVNUM, STATDES: row.STATDES };
    out.activations = listActivations(form);
    out.subForms = Object.entries(form.subForms || {}).map(([name, s]) => ({ name, title: s.title, text: !!s.text }));
    out.headerColumns = Object.entries(form.columns || {}).map(([name, c]) => ({ name, title: c.title }))
      .filter(c => /check|final|memo|remark|track/i.test(`${c.name} ${c.title}`));
    out.memoCandidates = out.subForms.filter(s => s.text || /memo|remark|text/i.test(`${s.name} ${s.title}`));
    const items = out.subForms.find(s => /^AINVOICEITEMS/.test(s.name));
    if (items) {
      const sub = await form.startSubForm(items.name, () => {}, () => {});
      out.itemColumns = Object.entries(sub.columns || {}).map(([name, c]) => ({ name, title: c.title }))
        .filter(c => /quant|balance|ship|qty/i.test(`${c.name} ${c.title}`));
      const r = await sub.getRows(1).catch(() => null);
      out.itemSample = r ? Object.values(r)[0]?.['1'] : null;
      await sub.endCurrentForm().catch(() => {});
    }
    for (const m of out.memoCandidates) {
      try {
        const sub = await form.startSubForm(m.name, () => {}, () => {});
        const r = await sub.getRows(1).catch(() => null);
        m.sample = JSON.stringify(r).slice(0, 400);
        await sub.endCurrentForm().catch(() => {});
      } catch (e) { m.error = sdkErr(e); }
    }
  } finally {
    await form.endCurrentForm().catch(() => {});
  }
  return out;
}

module.exports = { listShipoutInvoices, getInvoice, getInvoiceById, findByOrder, getItems, getMemoText, clearChecking, finalizeInvoice, discover, sdkFind, odata, htmlToText };
