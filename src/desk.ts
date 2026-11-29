// What the module knows about one console, all of it read from the desk and kept in memory only.
//
// On every connect it reads the model and name, every channel's name, colour, on state and fader level,
// the mute groups, the current scene and then the scene list. After that the desk pushes a NOTIFY line
// for every change made anywhere, so nothing is polled except a keep-alive read. A scene recall from
// anywhere changes most of the desk at once, so then everything is read again.
//
// The only commands are setMute (a mute group or a DCA), setMain and recall. Each is sent only when
// the module asks on an operator action, and each is followed by a read of what it changed: what is
// shown is what the desk reports back, never what was sent.

import { EventEmitter } from 'node:events';
import { RcpClient, type ClientOptions } from './rcp/client.js';
import {
  FAMILIES,
  MAIN_CHANNELS,
  MAIN_KIND,
  addr,
  colorOf,
  familyOf,
  sceneArg,
  sceneCmd,
  sceneTarget,
  type Family,
  type FamilyId,
  type Kind
} from './rcp/families.js';
import { NEG_INF, getLine, meterBar, meterBytes, paramValue, setLine, type Line } from './rcp/protocol.js';

export interface Strip {
  kind: Kind;
  /** Channel from 0. */
  ch: number;
  name: string;
  /** The desk's colour name (Blue, Orange…), '' when the kind has none. */
  color: string;
  on: boolean | null;
  /** Hundredths of a dB; -32768 is -∞. Null when not read. */
  level: number | null;
}

export interface MuteGroup {
  /** Number from 1, as on the desk. */
  n: number;
  name: string;
  on: boolean | null;
}

export interface Scene {
  num: number;
  bank: 'a' | 'b' | null;
  /** As the desk shows it: 012, A12, 12.00. */
  label: string;
  name: string;
  comment: string;
}

export interface Current {
  num: number;
  bank: 'a' | 'b' | null;
  label: string;
  name: string;
}

export type FamilyChoice = FamilyId | 'auto';

export interface DeskOptions extends ClientOptions {
  family: FamilyChoice;
  meters: boolean;
  /** How often the desk sends meters, ms. */
  meterIntervalMs?: number;
}

export interface DeskEvents {
  change: [];
  meters: [];
  status: [connection: 'connected' | 'connecting' | 'disconnected', text: string];
}

const METER_RENEW_MS = 8000;
const REREAD_DELAY_MS = 150;

export function sceneLabel(f: Family, num: number, bank: 'a' | 'b' | null): string {
  if (f.textScenes) return Number.isInteger(num) ? String(num) : num.toFixed(2);
  if (f.scenes === 'banks') return `${(bank ?? 'a').toUpperCase()}${String(num).padStart(2, '0')}`;
  return String(num).padStart(3, '0');
}

export class Desk extends EventEmitter<DeskEvents> {
  readonly client: RcpClient;
  product = '';
  deviceName = '';
  runMode = '';
  family: Family = FAMILIES.clql;
  warnings: string[] = [];
  strips = new Map<Kind, Strip[]>();
  muteGroups: MuteGroup[] = [];
  scenes: Scene[] = [];
  current: Current | null = null;
  /** Meter bars 0-100 by kind and channel, thinned: only the latest reading is kept. */
  meters = new Map<Kind, number[]>();
  /** The first full read is done since connecting. */
  ready = false;
  scenesLoading = false;
  /** A command is on its way. */
  busy = false;
  connection: 'connected' | 'connecting' | 'disconnected' = 'connecting';
  statusText = '';
  private gen = 0;
  private meterTimer: NodeJS.Timeout | null = null;
  private rereadTimer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(
    readonly host: string,
    readonly port: number,
    readonly opts: DeskOptions
  ) {
    super();
    this.client = new RcpClient(host, port, opts);
    this.client.on('connected', () => void this.onConnected());
    this.client.on('disconnected', (reason) => this.onDisconnected(reason));
    this.client.on('notify', (l) => this.onNotify(l));
  }

  start(): void {
    this.stopped = false;
    this.setStatus('connecting', `Connecting to ${this.host}…`);
    this.client.start(); // reads only, whatever the reason the module started
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    this.clearTimers();
    this.client.stop();
    this.removeAllListeners();
  }

  /** Reconnect now (Setup's Reconnect). */
  restart(): void {
    this.client.stop();
    this.client.start();
  }

  strip(kind: Kind, ch: number): Strip | undefined {
    return this.strips.get(kind)?.find((s) => s.ch === ch);
  }

  get dcas(): Strip[] {
    return this.strips.get('DCA') ?? [];
  }

  /** The stereo master: on, off, or mixed when L and R differ; null when not read. */
  get main(): { on: boolean | null; mixed: boolean; name: string } {
    const st = MAIN_CHANNELS.map((c) => this.strip(MAIN_KIND, c)).filter((s): s is Strip => !!s);
    const known = st.filter((s) => s.on !== null);
    if (!known.length) return { on: null, mixed: false, name: 'MAIN' };
    const allOn = known.every((s) => s.on);
    const allOff = known.every((s) => !s.on);
    const name = (st[0]?.name ?? '').replace(/\s*L$/i, '').trim() || 'ST';
    return { on: allOn ? true : allOff ? false : null, mixed: !allOn && !allOff, name };
  }

  private setStatus(c: 'connected' | 'connecting' | 'disconnected', text: string): void {
    this.connection = c;
    this.statusText = text;
    this.emit('status', c, text);
    this.emit('change');
  }

  private clearTimers(): void {
    if (this.meterTimer) clearInterval(this.meterTimer);
    if (this.rereadTimer) clearTimeout(this.rereadTimer);
    this.meterTimer = this.rereadTimer = null;
  }

  private onDisconnected(reason: string): void {
    this.gen++;
    this.clearTimers();
    this.ready = false;
    this.busy = false;
    this.scenesLoading = false;
    this.meters.clear();
    if (!this.stopped) this.setStatus('disconnected', `${reason}. Trying again…`);
  }

  private async onConnected(): Promise<void> {
    const gen = ++this.gen;
    this.setStatus('connecting', `Reading ${this.host}…`);
    try {
      this.product = await this.text('devinfo productname');
      this.deviceName = await this.text('devinfo devicename').catch(() => '');
      this.runMode = await this.text('devstatus runmode').catch(() => '');
      if (gen !== this.gen) return;
      this.pickFamily();
      // Rivage PM and DM7 number scenes as text ("12.00"); this only sets how this connection talks.
      if (this.family.textScenes) await this.client.request('scpmode sstype "text"').catch(() => {});
      await this.readAll(gen, true);
      if (gen !== this.gen) return;
      await this.readCurrent(gen);
      if (gen !== this.gen) return;
      this.ready = true;
      this.setStatus('connected', [this.product, this.deviceName].filter(Boolean).join(' · ') || this.host);
      this.startMeters(gen);
      await this.readScenes(gen);
    } catch (e) {
      if (gen !== this.gen) return;
      this.setStatus('disconnected', `Could not read the desk: ${(e as Error).message}`);
      // Start over after a pause rather than show half a desk.
      this.client.stop();
      setTimeout(() => !this.stopped && this.client.start(), 3000).unref?.();
    }
  }

  private pickFamily(): void {
    const seen = familyOf(this.product);
    const want = this.opts.family;
    this.warnings = [];
    if (want === 'auto') {
      this.family = FAMILIES[seen ?? 'clql'];
      if (!seen) this.warnings.push(`The desk says it is "${this.product || 'unknown'}", which this module doesn't know. It is read as CL / QL; pick the family in Setup if that is wrong.`);
    } else {
      this.family = FAMILIES[want];
      if (seen && seen !== want) this.warnings.push(`The desk says it is a ${this.product} (${FAMILIES[seen].name}), but Setup says ${FAMILIES[want].name}. Set the family to Auto.`);
    }
  }

  /** A devinfo/devstatus answer's text. */
  private async text(line: string): Promise<string> {
    const l = await this.client.request(line);
    return l.args[0] ?? '';
  }

  private async get(address: string, ch: number): Promise<string> {
    const l = await this.client.request(getLine(address, ch, 0));
    return paramValue(l)?.value ?? '';
  }

  /**
   * Reads every channel, DCA and mute group. On the first read after connecting, channels the desk
   * refuses are left out (a CL3 has fewer inputs than a CL5); later reads only update.
   */
  private async readAll(gen: number, first: boolean): Promise<void> {
    const f = this.family;
    const jobs: Promise<void>[] = [];
    const strips = new Map<Kind, Strip[]>();
    for (const k of f.kinds) {
      const list: Strip[] = [];
      strips.set(k.kind, list);
      for (let ch = 0; ch < k.count; ch++) {
        const old = this.strip(k.kind, ch);
        const s: Strip = old && !first ? { ...old } : { kind: k.kind, ch, name: '', color: '', on: null, level: null };
        jobs.push(
          this.get(addr(k.kind, 'on'), ch).then(
            (v) => {
              s.on = v === '1';
              list.push(s);
            },
            () => {
              if (!first && old) list.push(s);
            }
          )
        );
        jobs.push(this.get(addr(k.kind, 'name'), ch).then((v) => void (s.name = v), noop));
        if (k.color) jobs.push(this.get(addr(k.kind, 'color'), ch).then((v) => void (s.color = v), noop));
        if (k.level) jobs.push(this.get(addr(k.kind, 'level'), ch).then((v) => void (s.level = toLevel(v)), noop));
      }
    }
    const groups: MuteGroup[] = [];
    for (let i = 0; i < f.muteGroups; i++) {
      const old = this.muteGroups.find((g) => g.n === i + 1);
      const g: MuteGroup = old && !first ? { ...old } : { n: i + 1, name: '', on: null };
      jobs.push(
        this.get(addr('MuteMaster', 'on'), i).then(
          (v) => {
            g.on = v === '1';
            groups.push(g);
          },
          () => {
            if (!first && old) groups.push(g);
          }
        )
      );
      if (f.muteNames) jobs.push(this.get(addr('MuteMaster', 'name'), i).then((v) => void (g.name = v), noop));
    }
    await Promise.all(jobs);
    if (gen !== this.gen) return;
    for (const list of strips.values()) list.sort((a, b) => a.ch - b.ch);
    groups.sort((a, b) => a.n - b.n);
    this.strips = strips;
    this.muteGroups = groups;
    this.emit('change');
  }

  /** Which scene is current. On banked desks only the bank in use answers. */
  private async readCurrent(gen: number): Promise<void> {
    const f = this.family;
    const banks: ('a' | 'b' | null)[] = f.scenes === 'banks' ? ['a', 'b'] : [null];
    let cur: Current | null = null;
    for (const bank of banks) {
      try {
        const l = await this.client.request(`${sceneCmd(f, 'sscurrent')} ${sceneTarget(f, bank)}`);
        const num = parseFloat(l.args[0] ?? '');
        if (!Number.isFinite(num) || num < 0) continue;
        cur = { num, bank, label: sceneLabel(f, num, bank), name: '' };
        break;
      } catch {
        // the bank not in use, or no scene recalled yet
      }
    }
    if (cur) cur.name = (await this.sceneInfo(cur.num, cur.bank).catch(() => null))?.name ?? this.scenes.find((s) => s.num === cur!.num && s.bank === cur!.bank)?.name ?? '';
    if (gen !== this.gen) return;
    this.current = cur;
    this.emit('change');
  }

  private async sceneInfo(num: number, bank: 'a' | 'b' | null): Promise<Scene | null> {
    const f = this.family;
    const l = await this.client.request(`${sceneCmd(f, 'ssinfo')} ${sceneTarget(f, bank)} ${sceneArg(f, num)}`);
    return parseSceneInfo(f, l, num, bank);
  }

  /** Every stored scene's number and title. Empty scenes answer ERROR and are left out. */
  private async readScenes(gen: number): Promise<void> {
    const f = this.family;
    this.scenesLoading = true;
    this.emit('change');
    const bank = f.scenes === 'banks' ? (this.current?.bank ?? 'a') : null;
    const found: Scene[] = [];
    const jobs: Promise<void>[] = [];
    for (let n = f.sceneMin; n <= f.sceneMax; n++) {
      jobs.push(
        this.sceneInfo(n, bank).then(
          (s) => void (s && found.push(s)),
          () => {}
        )
      );
    }
    await Promise.all(jobs);
    if (gen !== this.gen) return;
    found.sort((a, b) => a.num - b.num);
    this.scenes = found;
    this.scenesLoading = false;
    if (this.current && !this.current.name) this.current.name = found.find((s) => s.num === this.current!.num)?.name ?? '';
    this.emit('change');
  }

  /** Reads the scene list again (Scenes' Reload). */
  reloadScenes(): void {
    if (this.ready && !this.scenesLoading) void this.readScenes(this.gen);
  }

  private scheduleReread(): void {
    if (this.rereadTimer) return;
    const gen = this.gen;
    this.rereadTimer = setTimeout(() => {
      this.rereadTimer = null;
      if (gen !== this.gen || !this.ready) return;
      void this.readAll(gen, false).then(() => this.readCurrent(gen)).catch(noop);
    }, REREAD_DELAY_MS);
  }

  // ---- what the desk pushes ----------------------------------------------------------------------

  private onNotify(l: Line): void {
    if (!this.ready) return; // the first full read will see it
    if (l.action === 'set' || l.action === 'get') return this.applyParam(l);
    if (l.action === 'mtr') return this.applyMeters(l);
    if (/^sscurrentt?_ex$/.test(l.action) || /^ssrecallt?_ex$/.test(l.action)) {
      // Someone recalled a scene: most of the desk has changed.
      this.scheduleReread();
      return;
    }
    if (/^ssupdatet?_ex$/.test(l.action) || /^ss(info|delete|copy|paste)t?_ex$/.test(l.action)) {
      // A scene was stored or changed: read the list again.
      this.reloadScenes();
    }
  }

  private applyParam(l: Line): void {
    const p = paramValue(l);
    if (!p) return;
    const m = /^MIXER:Current\/([A-Za-z]+)\/(Fader\/On|Fader\/Level|Label\/Name|Label\/Color|On)$/.exec(l.address);
    if (!m) return;
    const [, kind, what] = m;
    if (kind === 'MuteMaster') {
      const g = this.muteGroups.find((x) => x.n === p.x + 1);
      if (!g) return;
      if (what === 'On') g.on = p.value === '1';
      else if (what === 'Label/Name') g.name = p.value;
      else return;
      this.emit('change');
      return;
    }
    const s = this.strip(kind as Kind, p.x);
    if (!s) return;
    if (what === 'Fader/On') s.on = p.value === '1';
    else if (what === 'Fader/Level') s.level = toLevel(p.value);
    else if (what === 'Label/Name') s.name = p.value;
    else if (what === 'Label/Color') s.color = p.value;
    else return;
    this.emit('change');
  }

  private applyMeters(l: Line): void {
    const k = this.family.kinds.find((x) => x.meter && l.address === x.meter);
    if (!k) return;
    this.meters.set(k.kind, meterBytes(l).map(meterBar));
    this.emit('meters');
  }

  /** Meter feeds lapse after a while on the desk, so they are asked for again every few seconds. */
  private startMeters(gen: number): void {
    if (!this.opts.meters) return;
    const kinds = this.family.kinds.filter((k) => k.meter);
    if (!kinds.length) return;
    const interval = this.opts.meterIntervalMs ?? 100;
    const ask = () => {
      if (gen !== this.gen) return;
      for (const k of kinds) this.client.request(`mtrstart ${k.meter} ${interval}`).catch(noop);
    };
    ask();
    this.meterTimer = setInterval(ask, METER_RENEW_MS);
  }

  hasMeters(): boolean {
    return this.opts.meters && this.family.kinds.some((k) => k.meter);
  }

  // ---- commands: only on an operator action --------------------------------------------------------

  private async command(lines: string[], after: () => Promise<void>): Promise<void> {
    if (!this.ready) throw new Error('Not connected to the desk');
    this.busy = true;
    this.emit('change');
    try {
      for (const line of lines) await this.client.request(line);
    } finally {
      this.busy = false;
      // Show what the desk now says, whether or not the command went through.
      await after().catch(noop);
      this.emit('change');
    }
  }

  /** A mute group on (muted) or off, or a DCA muted (on = false) or not. */
  async setMute(kind: 'group' | 'dca', n: number, muted: boolean): Promise<void> {
    if (kind === 'group') {
      const g = this.muteGroups.find((x) => x.n === n);
      if (!g) throw new Error(`The desk has no mute group ${n}`);
      const a = addr('MuteMaster', 'on');
      return this.command([setLine(a, n - 1, 0, muted ? 1 : 0)], async () => {
        const v = (await this.get(a, n - 1)) === '1';
        const now = this.muteGroups.find((x) => x.n === n);
        if (now) now.on = v;
      });
    }
    const s = this.strip('DCA', n - 1);
    if (!s) throw new Error(`The desk has no DCA ${n}`);
    const a = addr('DCA', 'on');
    return this.command([setLine(a, n - 1, 0, muted ? 0 : 1)], async () => {
      const v = (await this.get(a, n - 1)) === '1';
      const now = this.strip('DCA', n - 1);
      if (now) now.on = v;
    });
  }

  /** The stereo master's L and R on (true) or off. */
  async setMain(on: boolean): Promise<void> {
    const chans = MAIN_CHANNELS.filter((c) => this.strip(MAIN_KIND, c));
    if (!chans.length) throw new Error('The desk has no stereo master');
    const a = addr(MAIN_KIND, 'on');
    return this.command(
      chans.map((c) => setLine(a, c, 0, on ? 1 : 0)),
      async () => {
        for (const c of chans) {
          const v = (await this.get(a, c)) === '1';
          const now = this.strip(MAIN_KIND, c);
          if (now) now.on = v;
        }
      }
    );
  }

  async recall(num: number, bank: 'a' | 'b' | null): Promise<void> {
    const f = this.family;
    const gen = this.gen;
    return this.command([`${sceneCmd(f, 'ssrecall')} ${sceneTarget(f, bank)} ${sceneArg(f, num)}`], async () => {
      await this.readCurrent(gen);
      this.scheduleReread();
    });
  }
}

function noop(): void {}

function toLevel(v: string): number | null {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(NEG_INF, Math.round(n)) : null;
}

/**
 * An ssinfo answer: the number, then quoted title and comment. Some firmware puts the number in again
 * as text first; that is skipped.
 */
export function parseSceneInfo(f: Family, l: Line, num: number, bank: 'a' | 'b' | null): Scene | null {
  const rest = l.args.slice(1);
  const q = rest.filter((_, i) => l.quoted[i + 1]);
  let texts = q.length ? q : rest;
  if (texts.length >= 3 && /^\d+(\.\d+)?$/.test(texts[0]!)) texts = texts.slice(1);
  const name = (texts[0] ?? '').trim();
  if (/^no ?data$/i.test(name)) return null;
  return { num, bank, label: sceneLabel(f, num, bank), name, comment: (texts[1] ?? '').trim() };
}

export { colorOf };
