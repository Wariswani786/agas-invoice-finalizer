'use strict';
// UPS + FedEx tracking APIs, carrier detection (SOP section 3) and the
// "has it physically moved beyond the origin?" rule.

const config = require('./config');
const { createLimiter } = require('./ratelimit');

const limiters = {
  ups: createLimiter('UPS', { perMinute: config.rate.upsPerMinute, minGapMs: config.rate.upsGapMs, dailyCap: config.rate.upsDaily }),
  fedex: createLimiter('FedEx', { perMinute: config.rate.fedexPerMinute, minGapMs: config.rate.fedexGapMs, dailyCap: config.rate.fedexDaily }),
};
const retryAfterMs = res => {
  const v = res.headers.get('retry-after');
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n * 1000 : 30000;
};
class RateLimited extends Error {
  constructor(name) { super(`${name} is limiting requests (429). Will re-check next cycle`); this.rateLimited = true; }
}
const tokens = { ups: { t: null, exp: 0 }, fedex: { t: null, exp: 0 } };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function clean(tn) { return String(tn || '').replace(/[\s-]/g, '').toUpperCase(); }

/**
 * SOP rules: UPS starts with 1Z. USPS starts with 9 and is long (20+ digits).
 * FedEx is around 12 digits (also 15) and does not start with 1Z or 9.
 * Returns { carrier, problem } where carrier is ups|fedex|usps|null.
 */
function detectCarrier(raw) {
  const tn = clean(raw);
  if (!tn) return { carrier: null, problem: 'No tracking number' };
  if (/^OR\d+/.test(tn)) return { carrier: null, problem: 'Order number in tracking field' };
  if (/^1Z[0-9A-Z]{16}$/.test(tn)) return { carrier: 'ups' };
  if (/^Z[0-9A-Z]{16}$/.test(tn)) return { carrier: null, problem: 'Looks like UPS missing the leading "1"' };
  if (/^11Z[0-9A-Z]{16}$/.test(tn)) return { carrier: null, problem: 'Looks like UPS with an extra "1"' };
  if (/^1Z/.test(tn)) return { carrier: null, problem: `UPS number has wrong length (${tn.length})` };
  if (/^9\d{19,33}$/.test(tn)) return { carrier: 'usps' };
  if (/^\d{12}$/.test(tn) || /^\d{15}$/.test(tn)) return { carrier: 'fedex' };
  if (/^[0-8]\d{19,21}$/.test(tn)) return { carrier: 'fedex' };
  return { carrier: null, problem: 'Unrecognised tracking number format' };
}

async function upsToken() {
  if (tokens.ups.t && Date.now() < tokens.ups.exp) return tokens.ups.t;
  if (!config.ups.id) throw new Error('UPS_CLIENT_ID not set');
  const res = await fetch(`${config.ups.base}/security/v1/oauth/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${config.ups.id}:${config.ups.secret}`).toString('base64'),
    },
    body: 'grant_type=client_credentials',
  });
  const d = await res.json().catch(() => ({}));
  if (!d.access_token) throw new Error(`UPS sign-in failed (${res.status})`);
  tokens.ups = { t: d.access_token, exp: Date.now() + (Number(d.expires_in || 3600) - 120) * 1000 };
  return tokens.ups.t;
}

async function fedexToken() {
  if (tokens.fedex.t && Date.now() < tokens.fedex.exp) return tokens.fedex.t;
  if (!config.fedex.id) throw new Error('FEDEX_CLIENT_ID not set');
  const res = await fetch(`${config.fedex.base}/oauth/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: config.fedex.id, client_secret: config.fedex.secret }).toString(),
  });
  const d = await res.json().catch(() => ({}));
  if (!d.access_token) throw new Error(`FedEx sign-in failed (${res.status})`);
  tokens.fedex = { t: d.access_token, exp: Date.now() + (Number(d.expires_in || 3600) - 120) * 1000 };
  return tokens.fedex.t;
}

const loc = (city, state, country) => [city, state, country].filter(Boolean).join(', ');

async function trackUPS(tn) {
  let res, data;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = await upsToken();
    res = await limiters.ups.schedule(() => fetch(`${config.ups.base}/api/track/v1/details/${encodeURIComponent(tn)}?locale=en_US&returnSignature=false&returnMilestones=false`, {
      headers: { Authorization: `Bearer ${token}`, transId: `agas-fin-${Date.now()}`, transactionSrc: 'AGASFinalizer' },
    }));
    data = await res.json().catch(() => ({}));
    if (res.status === 401) { tokens.ups.t = null; continue; }
    if (res.status === 429) { limiters.ups.pause(Math.max(60000, retryAfterMs(res))); throw new RateLimited('UPS'); }
    if (res.status < 500) break;
    await sleep(2000 * (attempt + 1));
  }
  if (!res.ok) throw new Error(data?.response?.errors?.[0]?.message || `UPS error ${res.status}`);
  const pkg = data?.trackResponse?.shipment?.[0]?.package?.[0];
  if (!pkg) {
    const warn = data?.trackResponse?.shipment?.[0]?.warnings?.[0]?.message;
    throw new Error(warn || 'UPS returned no package data');
  }
  const events = (pkg.activity || []).map(a => {
    const ad = a.location?.address || {};
    return {
      code: a.status?.code || '', type: a.status?.type || '', desc: a.status?.description || '',
      city: ad.city || '', state: ad.stateProvince || '', country: ad.countryCode || '',
      time: [a.date, a.time].filter(Boolean).join(' '),
    };
  });
  const latest = events[0] || {};
  const delivered = (pkg.currentStatus?.type || latest.type) === 'D' || /delivered/i.test(pkg.currentStatus?.description || latest.desc);
  return {
    carrier: 'ups', tn,
    status: delivered ? 'delivered' : classify(latest.type || latest.code, pkg.currentStatus?.description || latest.desc),
    statusLabel: pkg.currentStatus?.description || latest.desc || 'Unknown',
    location: loc(latest.city, latest.state, latest.country),
    events,
  };
}

async function trackFedEx(tn) {
  let res, data;
  for (let attempt = 0; attempt < 4; attempt++) {
    const token = await fedexToken();
    res = await limiters.fedex.schedule(() => fetch(`${config.fedex.base}/track/v1/trackingnumbers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-locale': 'en_US' },
      body: JSON.stringify({ includeDetailedScans: true, trackingInfo: [{ trackingNumberInfo: { trackingNumber: tn } }] }),
    }));
    data = await res.json().catch(() => ({}));
    if (res.status === 401) { tokens.fedex.t = null; continue; }
    if (res.status === 429) { limiters.fedex.pause(Math.max(60000, retryAfterMs(res))); throw new RateLimited('FedEx'); }
    if (res.status < 500) break;
    await sleep(2000 * (attempt + 1));
  }
  if (!res.ok) throw new Error(data?.errors?.[0]?.message || `FedEx error ${res.status}`);
  const r = data?.output?.completeTrackResults?.[0]?.trackResults?.[0];
  if (!r) throw new Error('FedEx returned no data');
  if (r.error) throw new Error(r.error.message || r.error.code || 'FedEx tracking error');
  const events = (r.scanEvents || []).map(e => ({
    code: e.eventType || '', type: e.derivedStatusCode || '', desc: e.eventDescription || '',
    city: e.scanLocation?.city || '', state: e.scanLocation?.stateOrProvinceCode || '', country: e.scanLocation?.countryCode || '',
    time: e.date || '',
  }));
  const s = r.latestStatusDetail || {};
  const sl = s.scanLocation || {};
  return {
    carrier: 'fedex', tn,
    status: s.code === 'DL' ? 'delivered' : classify(s.code, s.description),
    statusLabel: s.description || 'Unknown',
    location: loc(sl.city, sl.stateOrProvinceCode, sl.countryCode),
    events,
  };
}

/** Map a carrier code/description to one of: delivered, transit, label, exception, unknown. */
function classify(code, desc) {
  const d = String(desc || '').toLowerCase();
  const c = String(code || '').toUpperCase();
  if (/delivered/.test(d) && !/pickup|attempt/.test(d)) return 'delivered';
  if (/exception|returned|return to sender|refused|unable|damaged|cancel/.test(d) || ['X', 'RS', 'CA', 'DE', 'SE'].includes(c)) return 'exception';
  if (/label|shipper created|shipment information sent|order processed|has not received|not yet received/.test(d) || ['M', 'MV', 'P', 'OC'].includes(c)) return 'label';
  if (/transit|departed|arrived|out for delivery|on the way|picked up|origin scan|destination scan|processing|loaded|on fedex vehicle|at local/.test(d) || ['I', 'IT', 'O', 'AR', 'DP', 'OD', 'PU', 'AF'].includes(c)) return 'transit';
  return 'unknown';
}

const LABEL_ONLY = /label created|shipper created|shipment information sent|order processed|ready for ups|label has been created|we have your shipment information/i;

/**
 * SOP section 3 / Check A: the package must show physical movement beyond the
 * origin (Philadelphia, PA). Delivered always counts. Otherwise at least one
 * real scan (not a label/info event) must be outside the origin city.
 */
function movedBeyondOrigin(result, origin = config.origin, rule = config.moveRule) {
  if (!result || result.error) return { moved: false, note: result?.error || 'No tracking data' };
  if (result.status === 'delivered') return { moved: true, note: 'Delivered' };
  if (result.status === 'exception') return { moved: false, note: `Carrier exception: ${result.statusLabel}` };
  const scans = (result.events || []).filter(e => e.desc && !LABEL_ONLY.test(e.desc) && e.type !== 'M');
  if (!scans.length) return { moved: false, note: `No carrier scan yet (${result.statusLabel})` };
  if (rule === 'pickup') { const s0 = scans[0]; return { moved: true, note: `Carrier scan: ${s0.desc}${s0.city ? ` (${loc(s0.city, s0.state)})` : ''}` }; }
  const away = scans.find(e => e.city && !(e.city.toUpperCase() === origin.city && (!e.state || e.state.toUpperCase() === origin.state)));
  if (away) return { moved: true, note: `Scanned in ${loc(away.city, away.state)}: ${away.desc}` };
  return { moved: false, note: `Only scanned at origin (${origin.city}, ${origin.state})` };
}

async function track(tn, carrier) {
  try {
    const lim = limiters[carrier];
    if (lim && lim.stats().pausedUntil) throw new RateLimited(lim.name);
    if (carrier === 'ups') return await trackUPS(tn);
    if (carrier === 'fedex') return await trackFedEx(tn);
    return { carrier, tn, error: 'Not an API carrier' };
  } catch (err) {
    return { carrier, tn, error: err.message, rateLimited: !!err.rateLimited };
  }
}

const rateStats = () => [limiters.ups.stats(), limiters.fedex.stats()];

module.exports = { rateStats, clean, detectCarrier, track, classify, movedBeyondOrigin, LABEL_ONLY };
