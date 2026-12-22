'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.PRIORITY_BASE_URL = 'http://x';
const { htmlToText } = require('../src/priority');
const { createEngine } = require('../src/engine');
const { open } = require('../src/db');
const engine = createEngine({ db: null, priority: {} });

const REAL = `<style> p,div,li {margin:0cm;font-size:10.0pt;}</style> <P><STRONG>NET 30 Late Payment Warning</STRONG> for customers approved for terms.</P><B><P><BR><FONT face=Arial>Return Policy </FONT></B> - All Returns must be authorized.<BR><B>NO RETURNS AFTER ONE MONTH</B>.</P> <P><FONT face=Arial>&nbsp;</FONT></P> <P align=center><SPAN><STRONG><FONT size=2 face=Arial>Thank You… Your business is always appreciated!</FONT></STRONG></SPAN></P> <P><SPAN style="x"></SPAN><FONT face=Arial>&nbsp;</FONT></P> <P><FONT face=Arial>&nbsp;</FONT></P> `;

test('real T219912 memo passes (ellipsis, HTML, trailing blank lines)', () => {
  assert.equal(engine.memoVerdict(htmlToText(REAL)).c, 'pass');
});
test('extra text after the phrase fails', () => {
  const html = REAL.replace('</FONT></STRONG></SPAN></P>', '</FONT></STRONG></SPAN></P><P>Customer wants gift wrap</P>');
  const v = engine.memoVerdict(htmlToText(html));
  assert.equal(v.c, 'fail'); assert.match(v.note, /gift wrap/);
});
test('missing phrase fails, empty passes', () => {
  assert.equal(engine.memoVerdict('Some other note').c, 'fail');
  assert.equal(engine.memoVerdict('').c, 'pass');
});
