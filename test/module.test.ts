// The module against the simulated desk and the SDK's fake controller: start, restore and reconnect
// only read; commands only on an operator action with Allow controls on; keys; every family.
import { startTestModule, type TestModule } from '@rcs/module-sdk/testing';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import mod, { KEY, LABEL_MAX, SUBLABEL_MAX, layout, type Config, type State } from '../src/index.js';
import type { FamilyId } from '../src/rcp/families.js';
import { SimDesk, type SimOptions } from '../src/sim/desk.js';

let sim: TestModule<State, Config> | null = null;
let desk: SimDesk | null = null;

beforeAll(() => {
  process.env.RCS_YAMAHA_FAST = '1';
});
afterEach(async () => {
  await sim?.close();
  await desk?.close();
  sim = null;
  desk = null;
});

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = performance.now() + ms;
  while (!check()) {
    if (performance.now() > end) throw new Error(`timed out ${sim?.errors.map(String)}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const last = () => (sim ? [...sim.uiMessages].reverse().find((m) => m.message?.type === 'snapshot')?.message : null);
const MUTE = 'MIXER:Current/MuteMaster/On';
const DCA = 'MIXER:Current/DCA/Fader/On';
const ST = 'MIXER:Current/St/Fader/On';

async function start(extra: { config?: Partial<Config>; state?: State; reason?: 'boot' | 'restore' | 'user'; deck?: { columns: number; rows: number }; sim?: SimOptions } = {}) {
  desk = new SimDesk(extra.sim);
  const port = await desk.listen(0);
  sim = await startTestModule(mod, {
    config: { address: '127.0.0.1', port, family: 'auto', muteKeys: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], dcaKeys: Array.from({ length: 24 }, (_, i) => i + 1), meters: true, allowControls: true, ...extra.config },
    state: extra.state,
    reason: extra.reason,
    deck: extra.deck
  });
  await until(() => sim!.status?.connection === 'connected' && last()?.ready && !last()?.scenesLoading && last()?.scenes.length > 0);
  await sim.settle();
  return sim;
}

describe('module', () => {
  for (const reason of ['boot', 'restore', 'user'] as const) {
    it(`only reads on a ${reason} start`, async () => {
      await start({ reason, state: { page: 1 } });
      await new Promise((r) => setTimeout(r, 300));
      expect(desk!.commands).toEqual([]);
      expect(sim!.state).toEqual({ page: 1 });
    });
  }

  it('reads the desk: channels, mute groups, DCAs, scenes', async () => {
    await start({ sim: { inputs: 64 } });
    const s = last();
    expect(s.product).toBe('CL5');
    expect(s.family.id).toBe('clql');
    // A smaller model's missing inputs are left out.
    expect(s.strips.InCh).toHaveLength(64);
    expect(s.strips.InCh[19]).toMatchObject({ name: 'LEAD VOX', on: true, colorName: 'Yellow' });
    expect(s.groups).toHaveLength(8);
    expect(s.dcas[0]).toMatchObject({ n: 1, name: 'DRUMS', on: true });
    expect(s.current).toMatchObject({ num: 2, label: '002', name: 'WALK IN' });
    expect(s.scenes.map((x: any) => x.label)).toContain('021');
    expect(s.main).toMatchObject({ on: true, mixed: false });
    // Nothing in the snapshot is kept: config and state hold only the module's settings.
    expect(Object.keys(sim!.config).sort()).toEqual(['address', 'allowControls', 'dcaKeys', 'family', 'meters', 'muteKeys', 'port']);
  });

  it('puts mute groups then DCAs on keys and mutes on one press', async () => {
    await start();
    expect(sim!.keys[0]).toMatchObject({ label: 'BAND', sublabel: 'MUTE GRP 1' });
    expect(sim!.keys[8]).toMatchObject({ label: 'DRUMS', sublabel: 'DCA 1' });
    expect(sim!.keys[KEY.MORE]).toMatchObject({ label: 'MORE ▶', sublabel: 'page 1/3' });
    await sim!.press(0);
    expect(desk!.commands).toEqual([`set ${MUTE} 0 0 1`]);
    expect(desk!.value(MUTE, 0)).toBe(1);
    await until(() => sim!.keys[0]?.sublabel === 'MUTED');
    await sim!.press(8);
    expect(desk!.commands.at(-1)).toBe(`set ${DCA} 0 0 0`);
    await until(() => sim!.keys[8]?.sublabel === 'MUTED');
    // and back
    await sim!.press(8);
    expect(desk!.commands.at(-1)).toBe(`set ${DCA} 0 0 1`);
    await until(() => sim!.keys[8]?.sublabel === 'DCA 1');
  });

  it('pages and follows the keys picked in Setup', async () => {
    await start();
    await sim!.press(KEY.MORE);
    expect(sim!.state.page).toBe(1);
    expect(sim!.keys[0]).toMatchObject({ label: 'GTRS', sublabel: 'DCA 3' });
    await sim!.sendUi({ type: 'config', config: { muteKeys: [2], dcaKeys: [6, 1] } });
    // the page is clamped to the new count; keys follow the order given
    expect(sim!.state.page).toBe(0);
    expect(sim!.keys[0]).toMatchObject({ label: 'SPEECH', sublabel: 'MUTE GRP 2' });
    expect(sim!.keys[1]).toMatchObject({ label: 'VOX' });
    expect(sim!.keys[2]).toMatchObject({ label: 'DRUMS' });
    expect(sim!.keys[3]).toEqual({});
    expect(sim!.keys[KEY.MORE]).toEqual({});
    expect(desk!.commands).toEqual([]);
  });

  it('arms the main mute and sends it on a second press', async () => {
    await start();
    await sim!.press(KEY.MAIN);
    expect(desk!.commands).toEqual([]);
    expect(sim!.keys[KEY.MAIN]).toMatchObject({ label: 'MUTE MAIN?', sublabel: 'PRESS AGAIN' });
    // another key in between disarms
    await sim!.press(KEY.SCENE);
    expect(sim!.keys[KEY.MAIN]).toMatchObject({ label: 'MAIN' });
    await sim!.press(KEY.MAIN);
    await sim!.press(KEY.MAIN);
    expect(desk!.commands).toEqual([`set ${ST} 0 0 0`, `set ${ST} 1 0 0`]);
    await until(() => sim!.keys[KEY.MAIN]?.sublabel === 'MUTED');
    expect(last().main).toMatchObject({ on: false });
  });

  it('recalls the next and previous scene on a second press', async () => {
    await start();
    expect(sim!.keys[KEY.SCENE]).toMatchObject({ label: 'SCENE 002', sublabel: 'WALK IN' });
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ label: 'NEXT ▶', sublabel: '003 OPENING' });
    await sim!.press(KEY.NEXT);
    expect(desk!.commands).toEqual([]);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ label: '003?', sublabel: 'PRESS AGAIN' });
    await sim!.press(KEY.NEXT);
    expect(desk!.commands).toEqual(['ssrecall_ex MIXER:Lib/Scene 3']);
    await until(() => sim!.keys[KEY.SCENE]?.label === 'SCENE 003');
    expect(sim!.keys[KEY.PREV]).toMatchObject({ sublabel: '002 WALK IN' });
    await sim!.press(KEY.PREV);
    await sim!.press(KEY.PREV);
    expect(desk!.commands.at(-1)).toBe('ssrecall_ex MIXER:Lib/Scene 2');
    await until(() => sim!.keys[KEY.SCENE]?.label === 'SCENE 002');
  });

  it('shows changes made at the desk, and a scene recalled there', async () => {
    await start();
    desk!.operator(`set ${MUTE} 1 0 1`);
    await until(() => sim!.keys[1]?.sublabel === 'MUTED');
    desk!.operator('set MIXER:Current/DCA/Label/Name 0 0 "DRUMKIT"');
    await until(() => sim!.keys[8]?.label === 'DRUMKIT');
    // Scene 8 mutes group 1 and changes inputs; the module reads the desk again.
    desk!.operator('ssrecall_ex MIXER:Lib/Scene 8');
    await until(() => last()?.current?.name === 'BREAK' && sim!.keys[0]?.sublabel === 'MUTED');
    expect(last().strips.InCh[0].level).toBe(desk!.value('MIXER:Current/InCh/Fader/Level', 0));
    // and an armed NEXT is let go, since what it would recall has changed
    await sim!.press(KEY.NEXT);
    desk!.operator('ssrecall_ex MIXER:Lib/Scene 9');
    await until(() => sim!.keys[KEY.NEXT]?.label === 'NEXT ▶');
    expect(desk!.commands).toEqual([]);
  });

  it('sends nothing with Allow controls off', async () => {
    await start({ config: { allowControls: false } });
    for (const k of sim!.keys.filter((k) => k)) {
      expect([...(k!.label ?? '')].length).toBeLessThanOrEqual(LABEL_MAX);
      expect([...(k!.sublabel ?? '')].length).toBeLessThanOrEqual(SUBLABEL_MAX);
    }
    await sim!.press(0);
    await sim!.press(KEY.MAIN);
    await sim!.press(KEY.MAIN);
    await sim!.press(KEY.NEXT);
    await sim!.press(KEY.NEXT);
    await sim!.sendUi({ type: 'mute', kind: 'dca', n: 1, muted: true });
    await sim!.sendUi({ type: 'main', on: false });
    await sim!.sendUi({ type: 'recall', num: 5, bank: null });
    expect(desk!.commands).toEqual([]);
    expect(sim!.notifications.at(-1)!.text).toMatch(/Allow controls/);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ sublabel: 'controls off' });
  });

  it('takes commands from the screens', async () => {
    await start();
    // One at a time: while a command is on its way, others are dropped (a double click sends once).
    const send = async (m: object, n: number) => {
      await sim!.sendUi(m);
      await until(() => desk!.commands.length === n && !last()?.busy);
    };
    await send({ type: 'mute', kind: 'group', n: 3, muted: true, from: 'web' }, 1);
    await send({ type: 'main', on: false, from: 'web' }, 3);
    await send({ type: 'main', on: true, from: 'web' }, 5);
    await send({ type: 'recall', num: 7, bank: null, from: 'web' }, 6);
    expect(desk!.commands).toEqual([`set ${MUTE} 2 0 1`, `set ${ST} 0 0 0`, `set ${ST} 1 0 0`, `set ${ST} 0 0 1`, `set ${ST} 1 0 1`, 'ssrecall_ex MIXER:Lib/Scene 7']);
    await until(() => sim!.logs.some((l) => l.text === 'Recalled scene 007 "BAND SET" (the web view)'));
    // A scene that isn't on the desk is not sent.
    await sim!.sendUi({ type: 'recall', num: 150, bank: null });
    expect(desk!.commands).toHaveLength(6);
  });

  it('reads again after the desk drops the connection, and sends nothing', async () => {
    await start();
    desk!.dropClients();
    await until(() => sim!.keys[KEY.SCENE]?.label === 'OFFLINE');
    await until(() => sim!.status?.connection === 'connected' && last()?.ready, 6000);
    expect(desk!.commands).toEqual([]);
  });

  it('thins meters before they reach the screens', async () => {
    await start({ sim: { family: 'tf' } });
    const before = sim!.uiMessages.filter((m) => m.message?.type === 'meters').length;
    await new Promise((r) => setTimeout(r, 1000));
    const meters = sim!.uiMessages.filter((m) => m.message?.type === 'meters');
    // The desk sends 7 feeds ten times a second; the screens get at most five a second.
    expect(meters.length - before).toBeGreaterThan(1);
    expect(meters.length - before).toBeLessThanOrEqual(6);
    expect(meters.at(-1)!.message.meters.InCh).toHaveLength(40);
    expect(desk!.commands).toEqual([]);
  });

  const families: [FamilyId, string, string][] = [
    ['tf', 'A02', 'ssrecall_ex scene_a 5'],
    ['dm3', 'A02', 'ssrecall_ex scene_a 5'],
    ['dm7', '2', 'ssrecallt_ex scene_a "5.00"'],
    ['pm', '2', 'ssrecallt_ex MIXER:Lib/Scene "5.00"']
  ];
  for (const [family, label, recall] of families) {
    it(`speaks to a ${family} desk`, async () => {
      await start({ sim: { family } });
      expect(last().family.id).toBe(family);
      expect(last().current).toMatchObject({ label, name: 'WALK IN' });
      await sim!.sendUi({ type: 'recall', num: 5, bank: last().current.bank });
      expect(desk!.commands).toEqual([recall]);
      await until(() => last()?.current?.name === 'PANEL');
    });
  }

  it('leaves mute keys empty on a desk without mute groups or DCAs', async () => {
    await start({ sim: { family: 'dm3' } });
    expect(last().groups).toEqual([]);
    expect(last().dcas).toEqual([]);
    expect(sim!.keys[0]).toEqual({});
    expect(sim!.keys[KEY.MAIN]).toMatchObject({ label: 'MAIN' });
  });

  it('warns when Setup names another family than the desk', async () => {
    await start({ config: { family: 'tf' }, sim: { family: 'tf', product: 'CL5' } });
    expect(last().warnings[0]).toMatch(/CL5/);
  });

  it('uses every key of a larger deck', async () => {
    await start({ deck: { columns: 8, rows: 4 } });
    const L = layout({ columns: 8, rows: 4 });
    expect(L.items).toHaveLength(27);
    expect(sim!.keys[L.next]).toMatchObject({ label: 'NEXT ▶' });
    expect(sim!.keys[L.items[8]!]).toMatchObject({ label: 'DRUMS' });
    expect(sim!.keys[L.more]).toEqual({}); // 24 fit on one page
    await sim!.setDeck(5, 3);
    expect(sim!.keys[KEY.NEXT]).toMatchObject({ label: 'NEXT ▶' });
  });
});
