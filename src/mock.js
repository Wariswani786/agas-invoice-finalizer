'use strict';
// Fake Priority + carriers so the dashboard can be tried without touching real data.
// Run: npm run mock
const day = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const inv = (ivnum, status, ageDays, details, extra = {}) => ({
  ivnum, ivdate: day(ageDays), customer: `Test Customer ${ivnum.slice(-3)}`, status, ordname: `OR9${ivnum.slice(1)}`,
  reference: `REF-${ivnum}`, total: 19.99, channel: status === 'ShipOut Amaz' ? 'AMAZON- AGAS' : status === 'Shipout eBay' ? 'EBAY- AGAS' : 'WALMART- AGAS',
  details, airwaybill: '', checking: status === 'ShipOut Amaz' ? null : 'Y', final: null, ...extra,
});

const invoices = [
  inv('T900001', 'ShipOut Amaz', 3, '1ZMOCK0000TRANSIT1'),          // UPS moving -> ready
  inv('T900002', 'ShipOut Amaz', 1, '1ZMOCK0000DELIVER1'),          // UPS delivered -> ready
  inv('T900003', 'ShipOut Amaz', 1, '1ZMOCK0000LABEL001'),          // label only, young -> waiting
  inv('T900004', 'ShipOut Amaz', 6, '1ZMOCK0000LABEL002'),          // label only, old -> Aida
  inv('T900005', 'ShipOut Amaz', 4, '1ZMOCK0000ORIGIN01'),          // scanned only in Philadelphia -> Aida
  inv('T900006', 'Shipout eBay', 2, '777700000001'),                // FedEx moving, Checking ticked -> ready (clear D)
  inv('T900007', 'Ship walmart', 2, '777700000002'),                // FedEx moving but qty mismatch -> Alfia
  inv('T900008', 'ShipOut Amaz', 2, '9300120000000000000001'),      // USPS -> manual
  inv('T900009', 'ShipOut Amaz', 2, 'OR26042514'),                  // order number in tracking -> fix
  inv('T900010', 'ShipOut Amaz', 2, 'Z16D1R0YN17276080'),          // UPS missing leading 1 -> fix
  inv('T900011', 'ShipOut Amaz', 2, '1ZMOCK0000TRANSIT2'),          // moving but memo has extra text -> memo
  inv('T900012', 'ShipOut Amaz', 2, '777700000003'),                // FedEx exception
  inv('T900013', 'ShipOut Amaz', 2, ''),                            // no tracking
];
const finals = new Set();

const priority = {
  async listShipoutInvoices() { return invoices.filter(i => !finals.has(i.ivnum)).map(i => ({ ...i })); },
  async getInvoice(ivnum) { const i = invoices.find(x => x.ivnum === ivnum && !finals.has(x.ivnum)); if (!i) throw new Error(`Priority GET 404: The specified entity was not found`); return { ...i, iv: i.ivnum }; },
  async getInvoiceById(iv) { return finals.has(iv) ? { ...invoices.find(x => x.ivnum === iv), ivnum: 'IN' + iv.slice(1), final: 'Y' } : null; },
  async findByOrder(ord) { const i = invoices.find(x => x.ordname === ord); return i && finals.has(i.ivnum) ? [{ ...i, ivnum: 'IN' + i.ivnum.slice(1), final: 'Y' }] : []; },
  async getItems(ivnum) {
    if (ivnum === 'T900007') return [{ line: 1, part: 'G0115', quant: 2, balance: 1 }, { line: 2, part: '999', quant: 1, balance: 1 }];
    return [{ line: 1, part: 'G0115', quant: 1, balance: 1 }, { line: 2, part: '999', quant: 1, balance: 1 }];
  },
  async getMemoText(ivnum) {
    return ivnum === 'T900011' ? 'Thank you, your business is always appreciated\nCustomer asked for gift wrap' : 'Thank you, your business is always appreciated';
  },
  async clearChecking(ivnum) { invoices.find(x => x.ivnum === ivnum).checking = null; },
  async finalizeInvoice(ivnum, { clearChecking } = {}) { if (clearChecking) invoices.find(x => x.ivnum === ivnum).checking = null; finals.add(ivnum); return { newIvnum: 'IN' + ivnum.slice(1), messages: [] }; },
  async discover() { return { mock: true }; },
  async sdkFind(ivnum) { const i = invoices.find(x => x.ivnum === ivnum); if (!i) throw new Error('not found'); return { IVNUM: i.ivnum, STATDES: i.status, CHECKING: i.checking, FINAL: finals.has(ivnum) ? 'Y' : null, activations: [{ name: 'MOCK_FINALIZE', type: 'P', title: 'Finalize Invoice/Memo AGAS' }] }; },
};

const ev = (desc, city, state, type = 'I') => ({ code: type, type, desc, city, state, country: 'US', time: new Date().toISOString() });
async function track(tn, carrier) {
  const label = ev('Shipper created a label, UPS has not received the package yet.', 'Philadelphia', 'PA', 'M');
  const base = { carrier, tn };
  if (/TRANSIT/.test(tn) || tn === '777700000001' || tn === '777700000002')
    return { ...base, status: 'transit', statusLabel: 'In Transit', location: 'Harrisburg, PA', events: [ev('Departed from Facility', 'Harrisburg', 'PA'), ev('Origin Scan', 'Philadelphia', 'PA'), label] };
  if (/DELIVER/.test(tn)) return { ...base, status: 'delivered', statusLabel: 'Delivered', location: 'Austin, TX', events: [ev('Delivered', 'Austin', 'TX', 'D')] };
  if (/ORIGIN/.test(tn)) return { ...base, status: 'transit', statusLabel: 'Origin Scan', location: 'Philadelphia, PA', events: [ev('Origin Scan', 'Philadelphia', 'PA'), label] };
  if (tn === '777700000003') return { ...base, status: 'exception', statusLabel: 'Delivery exception: incorrect address', location: 'Newark, NJ', events: [ev('Delivery exception', 'Newark', 'NJ', 'X')] };
  return { ...base, status: 'label', statusLabel: 'Label Created', location: '', events: [label] };
}

module.exports = { priority, track };
