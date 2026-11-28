#!/usr/bin/env node
// npm run sim -- [--port 49280] [--host 127.0.0.1] [--family clql|tf|dm3|dm7|pm] [--inputs 64] [--name FOH]
// Starts a simulated Yamaha console. Point the module at 127.0.0.1 (and the port, if not 49280).
// Lines typed here act as the engineer at the desk, in RCP, and every client is told.

import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { FAMILY_IDS, type FamilyId } from './rcp/families.js';
import { SimDesk } from './sim/desk.js';

const { values } = parseArgs({
  options: {
    port: { type: 'string', default: '49280' },
    host: { type: 'string', default: '127.0.0.1' },
    family: { type: 'string', default: 'clql' },
    inputs: { type: 'string' },
    name: { type: 'string', default: 'FOH' }
  }
});

const family = values.family as FamilyId;
if (!FAMILY_IDS.includes(family)) {
  console.error(`--family is one of ${FAMILY_IDS.join(', ')}`);
  process.exit(1);
}
const sim = new SimDesk({ family, deviceName: values.name, ...(values.inputs ? { inputs: Number(values.inputs) } : {}) });
const port = await sim.listen(Number(values.port), values.host);
const scene = family === 'tf' || family === 'dm3' ? 'ssrecall_ex scene_a 4' : family === 'clql' ? 'ssrecall_ex MIXER:Lib/Scene 4' : `ssrecallt_ex ${family === 'dm7' ? 'scene_a' : 'MIXER:Lib/Scene'} "4.00"`;
console.log(`Simulated Yamaha ${sim.product} "${sim.deviceName}" (${sim.family.name}) on ${values.host}:${port}.`);
console.log('Type RCP lines to act as the engineer at the desk, for example:');
console.log('  set MIXER:Current/MuteMaster/On 0 0 1      mute group 1 on');
console.log('  set MIXER:Current/DCA/Fader/On 2 0 0        DCA 3 muted');
console.log('  set MIXER:Current/InCh/Label/Name 0 0 "KICK"');
console.log(`  ${scene}`);
console.log('  silent / answer                             stop or start answering');
let last = 0;
setInterval(() => {
  const n = sim.commands.length;
  if (n !== last) console.log(`${n} command(s) from clients; last: ${sim.commands.at(-1)}`);
  last = n;
}, 500);
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const l = line.trim();
  if (!l) return;
  if (l === 'silent' || l === 'answer') {
    sim.silent = l === 'silent';
    console.log(sim.silent ? 'Not answering.' : 'Answering again.');
    return;
  }
  console.log(sim.operator(l));
});
