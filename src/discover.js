'use strict';
// Read-only: opens one Shipout invoice through the Priority Web SDK and prints
// the field / sub-form names to put in .env. Changes nothing in Priority.
// Usage: npm run discover            (uses the oldest Shipout invoice)
//        npm run discover T220212
const priority = require('./priority');

(async () => {
  let ivnum = process.argv[2];
  if (!ivnum) {
    const list = await priority.listShipoutInvoices();
    if (!list.length) throw new Error('No Shipout invoices found');
    ivnum = list[0].ivnum;
  }
  console.log(`Looking at ${ivnum} through the Web SDK (read-only)...\n`);
  const d = await priority.discover(ivnum);
  const fin = (d.activations || []).filter(a => /final/i.test(`${a.name} ${a.title}`));
  console.log('Finalise buttons (Direct Activations) -> put the name in FINALIZE_PROCEDURE:'); console.table(fin.length ? fin : d.activations);
  console.log('Sub-forms of Sales Invoices:'); console.table(d.subForms);
  console.log('Header fields (Checking / Final / Memo):'); console.table(d.headerColumns);
  console.log('Invoice item quantity columns -> pick the one titled "Balance to Ship" for BALANCE_TO_SHIP_FIELD:'); console.table(d.itemColumns);
  console.log('Memo candidates -> the "Invoice Memo Remarks" one goes in MEMO_SUBFORM:'); console.table(d.memoCandidates.map(({ name, title, text }) => ({ name, title, text })));
  require('fs').writeFileSync('discover-result.json', JSON.stringify(d, null, 2));
  console.log('\nFull result saved to discover-result.json');
  process.exit(0);
})().catch(e => { console.error('Failed:', e.message || e); process.exit(1); });
