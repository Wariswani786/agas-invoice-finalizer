'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { detectCarrier, movedBeyondOrigin, classify } = require('../src/carriers');

test('carrier detection follows the SOP', () => {
  assert.equal(detectCarrier('1Z16D1R0YN17276080').carrier, 'ups');
  assert.equal(detectCarrier('9300120787713588595789').carrier, 'usps');
  assert.equal(detectCarrier('383861835634').carrier, 'fedex');
  assert.match(detectCarrier('Z16D1R0YN17276080').problem, /missing the leading/);
  assert.match(detectCarrier('11Z16D1R0YN17276080').problem, /extra/);
  assert.match(detectCarrier('OR26042514').problem, /Order number/);
  assert.match(detectCarrier('').problem, /No tracking/);
});

const origin = { city: 'PHILADELPHIA', state: 'PA' };
const e = (desc, city, state, type = 'I') => ({ desc, city, state, type });

test('label created only is not moved', () => {
  const r = { status: 'label', statusLabel: 'Label Created', events: [e('Shipper created a label, UPS has not received the package yet.', 'Philadelphia', 'PA', 'M')] };
  assert.equal(movedBeyondOrigin(r, origin).moved, false);
});
test('origin scan in Philadelphia only is not moved', () => {
  const r = { status: 'transit', statusLabel: 'Origin Scan', events: [e('Origin Scan', 'Philadelphia', 'PA')] };
  assert.equal(movedBeyondOrigin(r, origin, 'origin').moved, false);
  assert.equal(movedBeyondOrigin(r, origin, 'pickup').moved, true);
});
test('scan outside Philadelphia is moved', () => {
  const r = { status: 'transit', statusLabel: 'In Transit', events: [e('Departed from Facility', 'Harrisburg', 'PA'), e('Origin Scan', 'Philadelphia', 'PA')] };
  assert.equal(movedBeyondOrigin(r, origin).moved, true);
});
test('delivered is moved, exception is not', () => {
  assert.equal(movedBeyondOrigin({ status: 'delivered', events: [] }, origin).moved, true);
  assert.equal(movedBeyondOrigin({ status: 'exception', statusLabel: 'Returned', events: [e('Returned', 'Newark', 'NJ')] }, origin).moved, false);
});
test('classify', () => {
  assert.equal(classify('M', 'Shipper created a label'), 'label');
  assert.equal(classify('I', 'Departed from Facility'), 'transit');
  assert.equal(classify('D', 'Delivered'), 'delivered');
});
