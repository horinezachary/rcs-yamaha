// The protocol pieces and the client on their own, against the simulated desk.
import { afterEach, describe, expect, it } from 'vitest';
import { RcpClient } from '../src/rcp/client.js';
import { FAMILIES, familyOf } from '../src/rcp/families.js';
import { dbText, faderPosition, meterBar, meterBytes, parseLine, setLine, tokenize } from '../src/rcp/protocol.js';
import { parseSceneInfo } from '../src/desk.js';
import { SimDesk } from '../src/sim/desk.js';

let sim: SimDesk | null = null;
let client: RcpClient | null = null;
afterEach(async () => {
  client?.stop();
  await sim?.close();
  sim = null;
  client = null;
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('lines', () => {
  it('keeps quoted strings whole', () => {
    expect(tokenize('OK get MIXER:Current/InCh/Label/Name 0 0 "LEAD VOX"').tokens).toEqual(['OK', 'get', 'MIXER:Current/InCh/Label/Name', '0', '0', 'LEAD VOX']);
    const l = parseLine('NOTIFY set MIXER:Current/InCh/Fader/On 3 0 0 "OFF"\r')!;
    expect(l).toMatchObject({ status: 'NOTIFY', action: 'set', address: 'MIXER:Current/InCh/Fader/On', args: ['3', '0', '0', 'OFF'] });
    expect(parseLine('')).toBeNull();
    expect(parseLine('hello there')).toBeNull();
  });

  it('quotes string values and escapes quotes', () => {
    expect(setLine('MIXER:Current/InCh/Label/Name', 0, 0, 'A "B"')).toBe('set MIXER:Current/InCh/Label/Name 0 0 "A \\"B\\""');
    expect(tokenize('"A \\"B\\""').tokens).toEqual(['A "B"']);
  });

  it('reads levels and meters', () => {
    expect(dbText(-32768)).toBe('-∞');
    expect(dbText(-1050)).toBe('-10.5');
    expect(dbText(500)).toBe('+5.0');
    expect(faderPosition(-32768)).toBe(0);
    expect(faderPosition(0)).toBeCloseTo(0.8);
    expect(faderPosition(1000)).toBe(1);
    // A type word before the values is skipped; values are two hex digits.
    expect(meterBytes(parseLine('NOTIFY mtr MIXER:Current/Mix/PostOn mtr 00 7f d8 ff')!)).toEqual([0, 127, 216, 255]);
    expect(meterBytes(parseLine('NOTIFY mtr MIXER:Current/Mix/PostOn 10 20')!)).toEqual([16, 32]);
    expect(meterBar(0)).toBe(0);
    expect(meterBar(216)).toBe(90);
    expect(meterBar(255)).toBe(100);
  });

  it('reads a scene title with or without the number repeated', () => {
    const f = FAMILIES.clql;
    expect(parseSceneInfo(f, parseLine('OK ssinfo_ex MIXER:Lib/Scene 5 "PANEL" "Four handhelds"')!, 5, null)).toMatchObject({ label: '005', name: 'PANEL', comment: 'Four handhelds' });
    expect(parseSceneInfo(f, parseLine('OK ssinfo_ex MIXER:Lib/Scene 5 "005" "PANEL" "Four handhelds"')!, 5, null)).toMatchObject({ name: 'PANEL', comment: 'Four handhelds' });
    expect(parseSceneInfo(FAMILIES.tf, parseLine('OK ssinfo_ex scene_b 7 "BAND" ""')!, 7, 'b')).toMatchObject({ label: 'B07', name: 'BAND' });
  });

  it('knows the families from product names', () => {
    expect(familyOf('CL5')).toBe('clql');
    expect(familyOf('QL1')).toBe('clql');
    expect(familyOf('TF-RACK')).toBe('tf');
    expect(familyOf('DM7 Compact')).toBe('dm7');
    expect(familyOf('DM3 Standard')).toBe('dm3');
    expect(familyOf('PM10')).toBe('pm');
    expect(familyOf('DSP-RX-EX')).toBe('pm');
    expect(familyOf('MG10XU')).toBeNull();
  });
});

describe('client', () => {
  async function connect() {
    sim = new SimDesk();
    const port = await sim.listen(0);
    client = new RcpClient('127.0.0.1', port, { requestTimeoutMs: 500, keepAliveMs: 300 });
    client.start();
    await until(() => !!client?.connected);
    return client;
  }

  it('matches answers to requests sent together', async () => {
    const c = await connect();
    const names = await Promise.all([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((ch) => c.request(`get MIXER:Current/InCh/Label/Name ${ch} 0`)));
    expect(names.map((l) => l.args[2])).toEqual(['KICK IN', 'KICK OUT', 'SNR TOP', 'SNR BOT', 'HI HAT', 'TOM 1', 'TOM 2', 'FLOOR', 'OH L', 'OH R']);
    expect(sim!.commands).toEqual([]);
  });

  it('rejects on ERROR and goes on', async () => {
    const c = await connect();
    await expect(c.request('get MIXER:Current/InCh/Fader/On 99 0')).rejects.toThrow(/refused/);
    await expect(c.request('get MIXER:Current/InCh/Fader/On 0 0')).resolves.toMatchObject({ args: ['0', '0', '1'] });
  });

  it('passes on what other clients change', async () => {
    const c = await connect();
    const seen: string[] = [];
    c.on('notify', (l) => seen.push(l.raw));
    sim!.operator('set MIXER:Current/MuteMaster/On 1 0 1');
    await until(() => seen.length > 0);
    expect(seen[0]).toBe('NOTIFY set MIXER:Current/MuteMaster/On 1 0 1');
  });

  it('reconnects when the desk drops it, and drops a desk that stops answering', async () => {
    const c = await connect();
    let drops = 0;
    c.on('disconnected', () => drops++);
    sim!.dropClients();
    await until(() => drops === 1);
    await until(() => c.connected, 4000);
    sim!.silent = true;
    // Three unanswered requests: the connection is given up and opened again.
    await Promise.allSettled([1, 2, 3].map(() => c.request('devstatus runmode')));
    await until(() => drops === 2, 4000);
    sim!.silent = false;
    await until(() => c.connected, 6000);
  });
});
