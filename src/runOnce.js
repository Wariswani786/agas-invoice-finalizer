'use strict';
// One check cycle from the command line.
const config = require('./config');
const { open } = require('./db');
const { createEngine } = require('./engine');
const priority = config.mock ? require('./mock').priority : require('./priority');
const track = config.mock ? require('./mock').track : undefined;
(async () => {
  const db = await open(config.db);
  const s = await createEngine({ db, priority, track }).runCycle('cli');
  console.log(JSON.stringify(s, null, 2));
  process.exit(0);
})().catch(e => { console.error(e.message); process.exit(1); });
