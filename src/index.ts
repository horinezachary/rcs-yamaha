// Yamaha Console: a Yamaha digital mixer's mute groups, DCAs, stereo master and scenes on the Stream
// Deck, and every channel's name, colour, on state, fader and meter on screen. CL and QL, TF, DM3,
// DM7 and Rivage PM, over Yamaha's Remote Control Protocol (TCP 49280, no login).
//
// The desk is the source of truth, and it belongs to the audio engineer. Everything shown is read from
// it and kept only in memory: state holds the key page, config holds the desk's address, the family,
// which mute groups and DCAs go on keys, the meters switch and Allow controls (off by default). Starting,
// restoring a save, resuming after a power cut and reconnecting only read. A command goes out only when
// someone presses a key or taps the screen, and only with Allow controls on. Mute group and DCA keys act
// on one press (they are toggles that show the desk's state); the main mute and scene recalls need a
// second press within 3 seconds on the keys and a confirmation on screen.
//
// Stream Deck:
//   keys 1-10   mute groups, then DCAs (those picked in Setup). Press: mute or unmute. Red is muted
//   key 11      next page of mute groups and DCAs (with more than 10)
//   key 12      main mute: the stereo master on or off (press twice)
//   key 13      the current scene; press for the Scenes view
//   key 14      recall the previous scene in the list (press twice)
//   key 15      recall the next scene in the list (press twice)
//
// On a larger deck (controller 0.21.0+) mute groups and DCAs fill every row but the bottom one, and the
// bottom row keeps the page key first and main, scene, previous and next last, with more in between.

import { defineModule, type Ctx, type KeySetParams } from '@rcs/module-sdk';
import { Desk, type FamilyChoice, type Scene, type Strip } from './desk.js';
import { DEFAULT_PORT } from './rcp/protocol.js';
import { FAMILIES, FAMILY_IDS, KIND_LABEL, colorOf } from './rcp/families.js';
import { dbText, faderPosition } from './rcp/protocol.js';

export interface State {
  /** The page of mute group and DCA keys. */
  page: number;
}

export interface Config {
  address: string;
  port: number;
  family: FamilyChoice;
  /** Mute groups on keys, by number from 1, in order. */
  muteKeys: number[];
  /** DCAs on keys, by number from 1, in order, after the mute groups. */
  dcaKeys: number[];
  meters: boolean;
  allowControls: boolean;
}

type C = Ctx<State, Config>;
export type View = 'mutes' | 'channels' | 'scenes' | 'setup';
const VIEWS: View[] = ['mutes', 'channels', 'scenes', 'setup'];

export const KEY = { MORE: 10, MAIN: 11, SCENE: 12, PREV: 13, NEXT: 14 } as const;
export const CONFIRM_MS = 3000;
const METER_MS = 200;

export interface Grid {
  columns: number;
  rows: number;
}

/** The deck as the controller describes it. Older controllers send no size: 5 × 3. */
export function grid(ctx: { host: { deck: { columns?: number; rows?: number } } }): Grid {
  return { columns: ctx.host.deck.columns ?? 5, rows: ctx.host.deck.rows ?? 3 };
}

export interface Layout {
  keys: number;
  /** Mute group and DCA keys, in order. */
  items: number[];
  more: number;
  main: number;
  scene: number;
  prev: number;
  next: number;
}

/** Where everything goes on a deck of this size. On 5 × 3 it is KEY. */
export function layout(g: Grid): Layout {
  const keys = g.columns * g.rows;
  const bottom = (g.rows - 1) * g.columns;
  const items = Array.from({ length: bottom }, (_, i) => i);
  for (let k = bottom + 1; k < keys - 4; k++) items.push(k);
  return { keys, items, more: bottom, main: keys - 4, scene: keys - 3, prev: keys - 2, next: keys - 1 };
}

// Key colours: keys have no CSS.
const MUTED_BG = '#A3231F';
const ARMED_BG = '#3A2A0E';
const ARMED_FG = '#FFE2B0';
const DIM_BG = '#24272D';
const OFFLINE_BG = '#3A1E1C';
const ON_BG = '#1E4D2B';

/** The controller refuses a whole keys.setMany over these limits, so every face is cut to fit. */
export const LABEL_MAX = 10;
export const SUBLABEL_MAX = 12;

type Item = { kind: 'group' | 'dca'; n: number };

interface Armed {
  key: number;
  what: 'main' | 'prev' | 'next';
  /** The scene the key would recall, or the main state it would set. */
  scene?: { num: number; bank: 'a' | 'b' | null };
  on?: boolean;
  timer: NodeJS.Timeout;
}

interface Runtime {
  desk: Desk | null;
  view: View;
  armed: Armed | null;
  drawTimer: NodeJS.Timeout | null;
  meterTimer: NodeJS.Timeout | null;
  lastScene: string;
  ctx: C;
}
let rt: Runtime | null = null;

const ADDRESS_RE = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
export function validAddress(a: unknown): a is string {
  return typeof a === 'string' && (a === '' || ADDRESS_RE.test(a));
}

const nums = (v: unknown, max: number, fallback: number[]): number[] =>
  Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= max))] : fallback;

function cfg(ctx: C): Config {
  const c = ctx.config ?? ({} as Config);
  return {
    address: c.address ?? '',
    port: c.port ?? DEFAULT_PORT,
    family: c.family === 'auto' || FAMILY_IDS.includes(c.family as never) ? c.family : 'auto',
    muteKeys: nums(c.muteKeys, 12, range(12)),
    dcaKeys: nums(c.dcaKeys, 24, range(24)),
    meters: c.meters ?? true,
    allowControls: c.allowControls ?? false
  };
}

function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i + 1);
}

function desk(): Desk | null {
  return rt?.desk ?? null;
}

function ready(): boolean {
  return !!desk()?.ready;
}

function short(s: string | undefined, n: number): string {
  const chars = [...(s ?? '')];
  return chars.length > n ? chars.slice(0, n).join('') : chars.join('');
}

function quiet(p: Promise<unknown>): void {
  p.catch(() => {}); // the controller may be gone
}

// ---- what is on the keys -------------------------------------------------------------------------

/** The mute groups and DCAs picked for keys that this desk has, groups first. */
export function keyItems(ctx: C): Item[] {
  const d = desk();
  if (!d) return [];
  const c = cfg(ctx);
  const groups = c.muteKeys.filter((n) => d.muteGroups.some((g) => g.n === n)).map((n) => ({ kind: 'group' as const, n }));
  const dcas = c.dcaKeys.filter((n) => d.dcas.some((s) => s.ch === n - 1)).map((n) => ({ kind: 'dca' as const, n }));
  return [...groups, ...dcas];
}

function perPage(ctx: C): number {
  return layout(grid(ctx)).items.length;
}

function pages(ctx: C): number {
  return Math.max(1, Math.ceil(keyItems(ctx).length / perPage(ctx)));
}

async function clampPage(ctx: C): Promise<void> {
  // Only once the desk has been read: before that every page looks empty, and a restored page would be lost.
  if (!ready()) return;
  if (ctx.state.value.page >= pages(ctx)) await ctx.state.patch({ page: 0 });
}

/** The scenes before and after the current one in the list (the first one when none is current). */
export function neighbours(d: Desk): { prev: Scene | null; next: Scene | null } {
  const list = d.scenes.filter((s) => !d.current || s.bank === d.current.bank || d.family.scenes !== 'banks');
  if (!list.length) return { prev: null, next: null };
  const cur = d.current;
  if (!cur) return { prev: null, next: list[0]! };
  const prev = [...list].reverse().find((s) => s.num < cur.num) ?? null;
  const next = list.find((s) => s.num > cur.num) ?? null;
  return { prev, next };
}

// ---- connection --------------------------------------------------------------------------------

/** (Re)connects to the configured desk. Reads only. */
function connect(ctx: C, force = false): void {
  if (!rt) return;
  const c = cfg(ctx);
  const old = rt.desk;
  if (old && !force && old.host === c.address && old.port === c.port && old.opts.family === c.family && old.opts.meters === c.meters) return;
  old?.stop();
  rt.desk = null;
  disarm();
  if (!c.address) {
    quiet(ctx.status('disconnected', 'Set the desk address in Setup'));
    soon(ctx);
    return;
  }
  const fast = Number(process.env.RCS_YAMAHA_FAST) > 0; // shorter waits for tests
  const d = new Desk(c.address, c.port, {
    family: c.family,
    meters: c.meters,
    ...(fast ? { requestTimeoutMs: 800, keepAliveMs: 1000 } : {})
  });
  rt.desk = d;
  const r = rt;
  d.on('status', (connection, text) => {
    if (r.desk !== d) return;
    quiet(ctx.status(connection, text));
  });
  d.on('change', () => {
    if (r.desk !== d || rt !== r) return;
    // A scene recalled (from anywhere) moves what PREV and NEXT would recall.
    const sceneNow = d.current ? `${d.current.bank}${d.current.num}` : '';
    if (sceneNow !== r.lastScene) {
      r.lastScene = sceneNow;
      if (r.armed && r.armed.what !== 'main') disarm();
    }
    soon(ctx);
  });
  d.on('meters', () => r.desk === d && meters(ctx));
  d.start();
}

/** Draws soon, once, however many changes arrive meanwhile (a scene recall changes hundreds). */
function soon(ctx: C): void {
  if (!rt || rt.drawTimer) return;
  const r = rt;
  r.drawTimer = setTimeout(() => {
    r.drawTimer = null;
    if (rt !== r) return;
    quiet(clampPage(ctx).then(() => draw(ctx)));
  }, 40);
}

/** Meters go to the screens at most five times a second, apart from the snapshot. */
function meters(ctx: C): void {
  if (!rt || rt.meterTimer) return;
  const r = rt;
  r.meterTimer = setTimeout(() => {
    r.meterTimer = null;
    const d = r.desk;
    if (rt !== r || !d?.ready) return;
    const m: Record<string, number[]> = {};
    for (const [kind, bars] of d.meters) m[kind] = bars;
    quiet(ctx.ui.send({ type: 'meters', meters: m }));
  }, METER_MS);
}

// ---- drawing -----------------------------------------------------------------------------------

function stripView(s: Strip) {
  return {
    ch: s.ch,
    name: s.name,
    colorName: s.color,
    color: colorOf(s.color),
    on: s.on,
    level: s.level,
    db: dbText(s.level),
    pos: Math.round(faderPosition(s.level) * 1000) / 1000
  };
}

export function snapshot(ctx: C) {
  const d = desk();
  const c = cfg(ctx);
  const live = ready() && !!d;
  const items = keyItems(ctx);
  return {
    type: 'snapshot',
    connection: d?.connection ?? 'disconnected',
    statusText: d?.statusText ?? (c.address ? '' : 'Set the desk address in Setup'),
    ready: live,
    busy: !!d?.busy,
    product: d?.product ?? '',
    deviceName: d?.deviceName ?? '',
    runMode: d?.runMode ?? '',
    family: d ? { id: d.family.id, name: d.family.name } : null,
    families: FAMILY_IDS.map((id) => ({ id, name: FAMILIES[id].name })),
    warnings: d?.warnings ?? [],
    kinds: live ? d!.family.kinds.filter((k) => (d!.strips.get(k.kind)?.length ?? 0) > 0).map((k) => ({ kind: k.kind, label: KIND_LABEL[k.kind], meters: !!k.meter && c.meters })) : [],
    strips: live ? Object.fromEntries([...d!.strips].map(([k, list]) => [k, list.map(stripView)])) : {},
    groups: live ? d!.muteGroups.map((g) => ({ n: g.n, name: g.name || `MUTE ${g.n}`, on: g.on })) : [],
    dcas: live ? d!.dcas.map((s) => ({ ...stripView(s), n: s.ch + 1, name: s.name || `DCA ${s.ch + 1}` })) : [],
    main: live ? d!.main : null,
    scenes: live ? d!.scenes : [],
    scenesLoading: !!d?.scenesLoading,
    current: live ? d!.current : null,
    neighbours: live ? neighbours(d!) : { prev: null, next: null },
    onKeys: items.map((i) => `${i.kind}${i.n}`),
    meters: live && d!.hasMeters(),
    config: c,
    page: ctx.state.value.page,
    perPage: perPage(ctx),
    view: rt?.view ?? 'mutes'
  };
}

function fit(f: KeySetParams): KeySetParams {
  return { ...f, ...(f.label !== undefined ? { label: short(f.label, LABEL_MAX) } : {}), ...(f.sublabel !== undefined ? { sublabel: short(f.sublabel, SUBLABEL_MAX) } : {}) };
}

function sceneText(s: { label: string; name: string } | null): string {
  return s ? `${s.label} ${s.name}`.trim() : '—';
}

export function keyFaces(ctx: C): KeySetParams[] {
  const d = desk();
  const live = ready() && !!d;
  const c = cfg(ctx);
  const L = layout(grid(ctx));
  const faces: KeySetParams[] = [];
  const items = keyItems(ctx);
  const page = ctx.state.value.page;
  const armed = rt?.armed ?? null;

  for (const [i, k] of L.items.entries()) {
    const it = items[page * L.items.length + i];
    if (!live || !it) {
      faces.push({ index: k });
      continue;
    }
    if (it.kind === 'group') {
      const g = d!.muteGroups.find((x) => x.n === it.n)!;
      faces.push({ index: k, label: g.name || `MUTE ${g.n}`, sublabel: g.on ? 'MUTED' : `MUTE GRP ${g.n}`, background: g.on ? MUTED_BG : DIM_BG });
    } else {
      const s = d!.strip('DCA', it.n - 1)!;
      const muted = s.on === false;
      // Not tinted with the DCA's colour: a red DCA would look muted.
      faces.push({ index: k, label: s.name || `DCA ${it.n}`, sublabel: muted ? 'MUTED' : `DCA ${it.n}`, background: muted ? MUTED_BG : DIM_BG });
    }
  }

  if (live && pages(ctx) > 1) faces.push({ index: L.more, label: 'MORE ▶', sublabel: `page ${page + 1}/${pages(ctx)}` });
  else faces.push({ index: L.more });

  if (!live) {
    faces.push({ index: L.main }, { index: L.scene, label: 'OFFLINE', sublabel: c.address || 'no address', background: OFFLINE_BG }, { index: L.prev }, { index: L.next });
    return faces.map(fit);
  }

  const main = d!.main;
  if (armed?.what === 'main') faces.push({ index: L.main, label: armed.on ? 'MAIN ON?' : 'MUTE MAIN?', sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG });
  else
    faces.push({
      index: L.main,
      label: 'MAIN',
      sublabel: main.mixed ? 'L/R DIFFER' : main.on === false ? 'MUTED' : `${main.name} ON`,
      background: main.on === false || main.mixed ? MUTED_BG : ON_BG
    });

  const cur = d!.current;
  faces.push({ index: L.scene, label: cur ? `SCENE ${cur.label}` : 'SCENE', sublabel: cur?.name || (d!.scenesLoading ? 'reading…' : '—') });

  const { prev, next } = neighbours(d!);
  const nav = (index: number, what: 'prev' | 'next', target: Scene | null, label: string): KeySetParams => {
    if (armed?.what === what && armed.key === index) return { index, label: target ? `${target.label}?` : '?', sublabel: 'PRESS AGAIN', background: ARMED_BG, color: ARMED_FG };
    if (!target) return { index, label, sublabel: 'none', background: DIM_BG };
    return { index, label, sublabel: c.allowControls ? sceneText(target) : 'controls off', background: DIM_BG };
  };
  faces.push(nav(L.prev, 'prev', prev, '◀ PREV'), nav(L.next, 'next', next, 'NEXT ▶'));
  return faces.map(fit);
}

export async function draw(ctx: C, clientId?: string): Promise<void> {
  // The screens are drawn even if the keys are refused.
  const keys = clientId ? Promise.resolve() : ctx.keys.setMany(keyFaces(ctx));
  await ctx.ui.send(snapshot(ctx), clientId);
  await keys;
}

// ---- operator actions: the only things that send commands -----------------------------------------

function mayControl(ctx: C): boolean {
  if (!ready()) {
    quiet(ctx.notify('Not connected to the desk', 'warning'));
    return false;
  }
  if (!cfg(ctx).allowControls) {
    quiet(ctx.notify('Controls are off. Turn on Allow controls in Setup.', 'warning'));
    return false;
  }
  return !desk()!.busy;
}

async function setMute(ctx: C, kind: 'group' | 'dca', n: number, muted: boolean, who: string): Promise<void> {
  if (!mayControl(ctx)) return;
  const d = desk()!;
  const name = kind === 'group' ? d.muteGroups.find((g) => g.n === n)?.name || `MUTE ${n}` : d.strip('DCA', n - 1)?.name || `DCA ${n}`;
  try {
    await d.setMute(kind, n, muted);
    await ctx.log('info', `${kind === 'group' ? 'Mute group' : 'DCA'} ${n} "${name}" ${muted ? 'muted' : 'unmuted'} (${who})`);
  } catch (e) {
    await ctx.notify(`Not sent: ${(e as Error).message}`, 'error');
  }
  await draw(ctx);
}

async function setMain(ctx: C, on: boolean, who: string): Promise<void> {
  if (!mayControl(ctx)) return;
  try {
    await desk()!.setMain(on);
    await ctx.log('info', `Main ${on ? 'on' : 'muted'} (${who})`);
  } catch (e) {
    await ctx.notify(`Not sent: ${(e as Error).message}`, 'error');
  }
  await draw(ctx);
}

async function recall(ctx: C, num: number, bank: 'a' | 'b' | null, who: string): Promise<void> {
  if (!mayControl(ctx)) return;
  const d = desk()!;
  const s = d.scenes.find((x) => x.num === num && x.bank === bank);
  if (!s) {
    await ctx.notify('That scene is not on the desk', 'warning');
    return;
  }
  try {
    await d.recall(num, bank);
    await ctx.log('info', `Recalled scene ${s.label} "${s.name}" (${who})`);
  } catch (e) {
    await ctx.notify(`Scene not recalled: ${(e as Error).message}`, 'error');
  }
  await draw(ctx);
}

function disarm(): void {
  if (!rt?.armed) return;
  clearTimeout(rt.armed.timer);
  rt.armed = null;
}

/** Main and scene keys: the first press arms, a second press of the same key within 3 s sends. */
async function pressArmed(ctx: C, index: number, what: 'main' | 'prev' | 'next'): Promise<void> {
  if (!rt) return;
  const d = desk();
  if (!d?.ready) return;
  if (!cfg(ctx).allowControls) {
    disarm();
    await ctx.notify('Controls are off. Turn on Allow controls in Setup.', 'warning');
    return draw(ctx);
  }
  const target = what === 'main' ? null : neighbours(d)[what];
  if (what !== 'main' && !target) return;
  const on = what === 'main' ? d.main.on !== true : undefined; // muted or mixed: put it back on
  const a = rt.armed;
  if (a && a.key === index && a.what === what && (what === 'main' ? a.on === on : a.scene?.num === target!.num && a.scene?.bank === target!.bank)) {
    disarm();
    if (what === 'main') await setMain(ctx, on!, 'the panel keys');
    else await recall(ctx, target!.num, target!.bank, 'the panel keys');
    return;
  }
  disarm();
  const r = rt;
  r.armed = {
    key: index,
    what,
    ...(target ? { scene: { num: target.num, bank: target.bank } } : {}),
    ...(on !== undefined ? { on } : {}),
    timer: setTimeout(() => {
      if (rt !== r || r.armed?.key !== index) return;
      r.armed = null;
      quiet(draw(ctx));
    }, CONFIRM_MS)
  };
  await draw(ctx); // the key says PRESS AGAIN; nothing is sent yet
}

// ---- the module's own settings -----------------------------------------------------------------

async function setConfig(ctx: C, changes: Partial<Config>): Promise<void> {
  const next = { ...cfg(ctx) };
  if (changes.address !== undefined) {
    const a = String(changes.address).trim();
    if (!validAddress(a)) {
      await ctx.notify('That is not an IP address or host name', 'warning');
      return draw(ctx);
    }
    next.address = a;
  }
  if (changes.port !== undefined) {
    const p = Number(changes.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      await ctx.notify('Port must be 1 to 65535', 'warning');
      return draw(ctx);
    }
    next.port = p;
  }
  if (changes.family !== undefined) {
    if (changes.family !== 'auto' && !FAMILY_IDS.includes(changes.family as never)) return draw(ctx);
    next.family = changes.family;
  }
  if (changes.muteKeys !== undefined) next.muteKeys = nums(changes.muteKeys, 12, next.muteKeys);
  if (changes.dcaKeys !== undefined) next.dcaKeys = nums(changes.dcaKeys, 24, next.dcaKeys);
  if (changes.meters !== undefined) next.meters = !!changes.meters;
  if (changes.allowControls !== undefined) {
    next.allowControls = !!changes.allowControls;
    if (!next.allowControls) disarm();
  }
  await ctx.setConfig(next);
  connect(ctx);
  await clampPage(ctx);
  await draw(ctx);
}

/** Moves the strip highlight when the UI changed view itself; older hosts lack strip.select. */
function highlight(ctx: C, view: View): void {
  const strip = ctx.strip as typeof ctx.strip & { select?(id: string): Promise<void> };
  void strip.select?.(view).catch(() => {});
}

async function setView(ctx: C, view: unknown): Promise<void> {
  if (!rt || !VIEWS.includes(view as View)) return;
  rt.view = view as View;
  highlight(ctx, rt.view);
  await draw(ctx);
}

export default defineModule<State, Config>({
  // The panel UI fills a taller screen too (1824×1080 on a 16:9 one). Controllers before 0.22.0 ignore it.
  fullPanel: true,
  // Every key of a larger deck: more mute groups and DCAs. Older controllers ignore this and send 15 keys.
  fullDeck: true,

  // The deck changed size: an armed key may have moved and the pages changed.
  async deck(ctx) {
    disarm();
    await clampPage(ctx);
    await ctx.keys.clear();
    await draw(ctx);
  },

  async start(ctx) {
    rt?.desk?.stop();
    rt = { desk: null, view: 'mutes', armed: null, drawTimer: null, meterTimer: null, lastScene: '', ctx };
    await ctx.state.init({ page: 0 });
    await ctx.strip.set([
      { id: 'mutes', label: 'Mutes', icon: 'assets/mutes.svg' },
      { id: 'channels', label: 'Channels', icon: 'assets/channels.svg' },
      { id: 'scenes', label: 'Scenes', icon: 'assets/scenes.svg' },
      { id: 'setup', label: 'Setup', icon: 'assets/setup.svg' }
    ]);
    connect(ctx); // reads only: no commands on start, whatever the reason
    await draw(ctx);
  },

  stop() {
    if (!rt) return;
    disarm();
    if (rt.drawTimer) clearTimeout(rt.drawTimer);
    if (rt.meterTimer) clearTimeout(rt.meterTimer);
    rt.desk?.stop();
    rt = null;
  },

  async keysOwned(ctx, owned) {
    if (!owned) disarm();
    else await draw(ctx);
  },

  async key(ctx, { index, action }) {
    if (action !== 'down' || !rt) return;
    const L = layout(grid(ctx));
    const slot = L.items.indexOf(index);
    if (slot >= 0) {
      disarm();
      const it = keyItems(ctx)[ctx.state.value.page * L.items.length + slot];
      const d = desk();
      if (!it || !d) return;
      // One press: these are toggles that show what the desk says.
      if (it.kind === 'group') await setMute(ctx, 'group', it.n, !d.muteGroups.find((g) => g.n === it.n)?.on, 'the panel keys');
      else await setMute(ctx, 'dca', it.n, d.strip('DCA', it.n - 1)?.on !== false, 'the panel keys');
      return;
    }
    if (index === L.more) {
      disarm();
      if (pages(ctx) > 1) await ctx.state.patch({ page: (ctx.state.value.page + 1) % pages(ctx) });
      return draw(ctx);
    }
    if (index === L.scene) {
      disarm();
      return setView(ctx, 'scenes');
    }
    if (index === L.main) return pressArmed(ctx, index, 'main');
    if (index === L.prev) return pressArmed(ctx, index, 'prev');
    if (index === L.next) return pressArmed(ctx, index, 'next');
  },

  async strip(ctx, id) {
    await setView(ctx, id);
  },

  async client(ctx, { clientId, action }) {
    if (action === 'connect') await draw(ctx, clientId);
  },

  async ui(ctx, { clientId, message: m }) {
    if (!rt || typeof m !== 'object' || m === null) return;
    const who = m.from === 'web' ? 'the web view' : 'the panel';
    switch (m.type) {
      case 'hello':
        return draw(ctx, clientId);
      case 'view':
        return setView(ctx, m.view);
      case 'mute': {
        const n = Number(m.n);
        if ((m.kind !== 'group' && m.kind !== 'dca') || !Number.isInteger(n)) return;
        return setMute(ctx, m.kind, n, !!m.muted, who);
      }
      case 'main':
        // From a screen that already asked the operator to confirm.
        return setMain(ctx, !!m.on, who);
      case 'recall': {
        const num = Number(m.num);
        const bank = m.bank === 'a' || m.bank === 'b' ? m.bank : null;
        if (!Number.isFinite(num)) return;
        return recall(ctx, num, bank, who);
      }
      case 'config':
        return setConfig(ctx, m.config ?? {});
      case 'reconnect':
        connect(ctx, true);
        return draw(ctx);
      case 'reload-scenes':
        desk()?.reloadScenes();
        return;
    }
  }
});
