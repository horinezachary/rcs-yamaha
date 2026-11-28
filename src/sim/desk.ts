// A simulated Yamaha console for development and tests: speaks RCP on TCP like a real desk, with
// channels, DCAs, mute groups, a stored scene list and moving meters, for any of the families in
// rcp/families.ts. Every client sees every other client's changes as NOTIFY lines, so another
// connection (`nc 127.0.0.1 49280`) or operator() plays the engineer at the desk.
//
// What it answers is the protocol as Yamaha documents it and the Companion module uses it. Some
// details (the exact ERROR words, the meter line's layout, what an empty scene answers) are guesses
// that have not been checked against a console; see the module's README.

import net from 'node:net';
import { FAMILIES, addr, sceneTarget, type Family, type FamilyId, type Kind } from '../rcp/families.js';
import { NEG_INF, quote, tokenize } from '../rcp/protocol.js';

interface Param {
  value: string | number;
  string: boolean;
  min: number;
  max: number;
}

interface SimScene {
  name: string;
  comment: string;
  /** Values the scene sets on recall, by param key. */
  values: Map<string, string | number>;
}

const INPUT_NAMES = [
  'KICK IN', 'KICK OUT', 'SNR TOP', 'SNR BOT', 'HI HAT', 'TOM 1', 'TOM 2', 'FLOOR', 'OH L', 'OH R',
  'BASS DI', 'BASS MIC', 'GTR 1', 'GTR 2', 'KEYS L', 'KEYS R', 'TRK L', 'TRK R', 'CLICK', 'LEAD VOX',
  'BV 1', 'BV 2', 'BV 3', 'PODIUM', 'HH 1', 'HH 2', 'HH 3', 'HH 4', 'LAV 1', 'LAV 2', 'LAV 3', 'LAV 4',
  'LAV 5', 'LAV 6', 'VIDEO L', 'VIDEO R', 'WALKIN L', 'WALKIN R', 'AUD L', 'AUD R'
];
const INPUT_COLORS = ['Red', 'Red', 'Red', 'Red', 'Red', 'Red', 'Red', 'Red', 'Red', 'Red', 'Green', 'Green', 'Orange', 'Orange', 'Purple', 'Purple', 'Cyan', 'Cyan', 'Cyan', 'Yellow', 'Yellow', 'Yellow', 'Yellow', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Blue', 'Magenta', 'Magenta', 'Cyan', 'Cyan', 'Green', 'Green'];
const DCA_NAMES = ['DRUMS', 'BASS', 'GTRS', 'KEYS', 'TRACKS', 'VOX', 'BVS', 'SPEECH', 'VIDEO', 'FX', 'AUDIENCE', 'WALK IN'];
const DCA_COLORS = ['Red', 'Green', 'Orange', 'Purple', 'Cyan', 'Yellow', 'Yellow', 'Blue', 'Magenta', 'Cyan', 'Green', 'Cyan'];
const GROUP_NAMES = ['BAND', 'SPEECH', 'FX', 'PLAYBACK', 'VIDEO', 'AUDIENCE', 'MUTE 7', 'MUTE 8', 'MUTE 9', 'MUTE 10', 'MUTE 11', 'MUTE 12'];
const MIX_NAMES = ['MON 1', 'MON 2', 'MON 3', 'MON 4', 'IEM 1L', 'IEM 1R', 'IEM 2L', 'IEM 2R', 'REV 1', 'REV 2', 'DLY', 'SUB'];
const MTRX_NAMES = ['FILL L', 'FILL R', 'DELAY', 'LOBBY', 'REC L', 'REC R', 'PRESS', 'STREAM'];
const SCENES: [number, string, string][] = [
  [1, 'PRESHOW', 'Before doors'],
  [2, 'WALK IN', 'Music bed up'],
  [3, 'OPENING', 'Band and host'],
  [4, 'KEYNOTE', 'Podium + lav 1'],
  [5, 'PANEL', 'Four handhelds'],
  [6, 'AWARDS', 'Host + video'],
  [7, 'BAND SET', 'Full band'],
  [8, 'BREAK', 'Walk in music'],
  [9, 'CLOSE', 'Host'],
  [10, 'WALK OUT', 'Music bed'],
  [20, 'SOUNDCHECK', ''],
  [21, 'LINE CHECK', '']
];

const key = (address: string, x: number, y = 0) => `${address}|${x}|${y}`;

export interface SimOptions {
  family?: FamilyId;
  product?: string;
  deviceName?: string;
  /** Fewer inputs than the family's most, like a smaller model (a CL3 has 64). */
  inputs?: number;
}

export class SimDesk {
  readonly family: Family;
  product: string;
  deviceName: string;
  readonly params = new Map<string, Param>();
  readonly scenes = new Map<string, SimScene>();
  current: { num: number; bank: 'a' | 'b' | null } = { num: 2, bank: null };
  /** Every line from a client that changes the desk (set, scene recall), in order. */
  readonly commands: string[] = [];
  /** Lines from operator() are not counted in commands. */
  silent = false;
  private server: net.Server | null = null;
  private clients = new Set<net.Socket>();
  private meterSubs = new Map<net.Socket, Map<string, { timer: NodeJS.Timeout; until: number }>>();
  private t = 0;

  constructor(opts: SimOptions = {}) {
    this.family = FAMILIES[opts.family ?? 'clql'];
    this.product = opts.product ?? { clql: 'CL5', tf: 'TF5', dm3: 'DM3', dm7: 'DM7', pm: 'PM10' }[this.family.id];
    this.deviceName = opts.deviceName ?? 'FOH';
    if (this.family.scenes === 'banks') this.current.bank = 'a';
    this.build(opts.inputs);
  }

  private build(inputs?: number): void {
    const f = this.family;
    const str = (address: string, x: number, v: string) => this.params.set(key(address, x), { value: v, string: true, min: 0, max: 0 });
    const num = (address: string, x: number, v: number, min: number, max: number) => this.params.set(key(address, x), { value: v, string: false, min, max });
    for (const k of f.kinds) {
      const count = k.kind === 'InCh' && inputs ? Math.min(inputs, k.count) : k.count;
      for (let ch = 0; ch < count; ch++) {
        const { name, color, level, on } = this.defaults(k.kind, ch);
        num(addr(k.kind, 'on'), ch, on ? 1 : 0, 0, 1);
        str(addr(k.kind, 'name'), ch, name);
        if (k.color) str(addr(k.kind, 'color'), ch, color);
        if (k.level) num(addr(k.kind, 'level'), ch, level, NEG_INF, 1000);
      }
    }
    for (let i = 0; i < f.muteGroups; i++) {
      num(addr('MuteMaster', 'on'), i, 0, 0, 1);
      if (f.muteNames) str(addr('MuteMaster', 'name'), i, GROUP_NAMES[i] ?? `MUTE ${i + 1}`);
    }
    // Stored scenes. Each sets every input's on state and level, a little differently, and the masters.
    const bank = f.scenes === 'banks' ? 'a' : null;
    if (f.sceneMin === 0) this.scenes.set(this.sceneKey(0, bank), { name: 'Initial Data', comment: '', values: new Map() });
    for (const [n, name, comment] of SCENES) {
      const values = new Map<string, string | number>();
      const inCount = f.kinds.find((x) => x.kind === 'InCh')!.count;
      for (let ch = 0; ch < inCount; ch++) {
        if (!this.params.has(key(addr('InCh', 'on'), ch))) continue;
        values.set(key(addr('InCh', 'on'), ch), (ch + n) % 7 === 0 ? 0 : 1);
        values.set(key(addr('InCh', 'level'), ch), -500 - ((ch * 37 + n * 113) % 1500));
      }
      for (const d of this.channelsOf('DCA')) values.set(key(addr('DCA', 'on'), d), 1);
      for (let i = 0; i < f.muteGroups; i++) values.set(key(addr('MuteMaster', 'on'), i), n === 8 && i === 0 ? 1 : 0);
      this.scenes.set(this.sceneKey(n, bank), { name, comment, values });
    }
  }

  private channelsOf(kind: Kind): number[] {
    const k = this.family.kinds.find((x) => x.kind === kind);
    if (!k) return [];
    return Array.from({ length: k.count }, (_, i) => i).filter((i) => this.params.has(key(addr(kind, 'on'), i)));
  }

  private defaults(kind: Kind, ch: number): { name: string; color: string; level: number; on: boolean } {
    switch (kind) {
      case 'InCh':
        return { name: INPUT_NAMES[ch] ?? `ch ${ch + 1}`, color: INPUT_COLORS[ch] ?? 'Blue', level: ch < INPUT_NAMES.length ? -500 - ((ch * 53) % 900) : NEG_INF, on: ch < INPUT_NAMES.length && ch !== 18 };
      case 'StInCh':
        return { name: ['PB L', 'PB R', 'RTN 1L', 'RTN 1R'][ch] ?? `ST${ch + 1}`, color: 'Cyan', level: -1000, on: true };
      case 'FxRtnCh':
        return { name: `FX ${ch + 1}`, color: 'Purple', level: -1200, on: true };
      case 'Mix':
        return { name: MIX_NAMES[ch] ?? `MX ${ch + 1}`, color: 'Orange', level: 0, on: ch < MIX_NAMES.length };
      case 'Mtrx':
        return { name: MTRX_NAMES[ch] ?? `MT ${ch + 1}`, color: 'Orange', level: -300, on: ch < MTRX_NAMES.length };
      case 'St':
        return { name: ['ST L', 'ST R', 'MONO', 'ST B R'][ch] ?? `ST ${ch + 1}`, color: 'Orange', level: 0, on: true };
      case 'Mono':
        return { name: 'MONO', color: 'Orange', level: -600, on: true };
      case 'DCA':
        return { name: DCA_NAMES[ch] ?? `DCA ${ch + 1}`, color: DCA_COLORS[ch] ?? 'Yellow', level: ch < DCA_NAMES.length ? -250 * (ch % 3) : NEG_INF, on: true };
    }
  }

  private sceneKey(num: number, bank: 'a' | 'b' | null): string {
    return `${bank ?? ''}${num}`;
  }

  /** A setting's value, by address and channel. */
  value(address: string, x: number, y = 0): string | number | undefined {
    return this.params.get(key(address, x, y))?.value;
  }

  listen(port = 49280, host = '127.0.0.1'): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((s) => this.accept(s));
      this.server = server;
      server.on('error', reject);
      server.listen(port, host, () => resolve((server.address() as net.AddressInfo).port));
    });
  }

  async close(): Promise<void> {
    for (const subs of this.meterSubs.values()) for (const s of subs.values()) clearInterval(s.timer);
    this.meterSubs.clear();
    for (const c of this.clients) c.destroy();
    this.clients.clear();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.server = null;
  }

  /** Drops every connection (a desk rebooting or a cable pulled), keeping the server up. */
  dropClients(): void {
    for (const c of this.clients) c.destroy();
  }

  get clientCount(): number {
    return this.clients.size;
  }

  private accept(s: net.Socket): void {
    this.clients.add(s);
    s.setEncoding('utf8');
    let buf = '';
    s.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '').trim();
        buf = buf.slice(nl + 1);
        if (line && !this.silent) this.handle(line, s);
      }
    });
    const gone = () => {
      this.clients.delete(s);
      const subs = this.meterSubs.get(s);
      if (subs) for (const x of subs.values()) clearInterval(x.timer);
      this.meterSubs.delete(s);
    };
    s.on('close', gone);
    s.on('error', gone);
  }

  /** The engineer at the desk (or another app) does something: every client gets the NOTIFY. */
  operator(line: string): string {
    let out = '';
    this.handle(line, null, (l) => (out = l));
    return out;
  }

  private send(s: net.Socket | null, line: string, reply?: (l: string) => void): void {
    if (s) {
      if (!s.destroyed) s.write(line + '\n');
    } else reply?.(line);
  }

  private notifyOthers(from: net.Socket | null, line: string): void {
    for (const c of this.clients) if (c !== from && !c.destroyed) c.write(line + '\n');
  }

  private handle(line: string, s: net.Socket | null, reply?: (l: string) => void): void {
    const { tokens } = tokenize(line);
    const [cmd, a1, a2, a3] = tokens;
    const f = this.family;
    const out = (l: string) => this.send(s, l, reply);
    switch (cmd) {
      case 'get': {
        const x = Number(a2);
        const y = Number(a3 ?? 0);
        const p = this.params.get(key(a1 ?? '', x, y));
        if (!p) return out(`ERROR get ${this.knownAddress(a1) ? 'InvalidArgument' : 'UnknownAddress'}`);
        return out(`OK get ${a1} ${x} ${y} ${p.string ? quote(String(p.value)) : p.value}`);
      }
      case 'set': {
        const x = Number(a2);
        const y = Number(a3 ?? 0);
        const p = this.params.get(key(a1 ?? '', x, y));
        if (!p || tokens.length < 5) return out(`ERROR set ${p ? 'WrongFormat' : 'InvalidArgument'}`);
        const raw = tokens[4]!;
        if (p.string) p.value = raw.slice(0, 64);
        else {
          const n = Number(raw);
          if (!Number.isFinite(n)) return out('ERROR set WrongFormat');
          p.value = Math.max(p.min, Math.min(p.max, Math.round(n)));
        }
        if (s) this.commands.push(line);
        const v = p.string ? quote(String(p.value)) : p.value;
        out(`OK set ${a1} ${x} ${y} ${v}`);
        this.notifyOthers(s, `NOTIFY set ${a1} ${x} ${y} ${v}`);
        return;
      }
      case 'devinfo': {
        const v = { productname: this.product, devicename: this.deviceName, version: 'V5.81', serialno: 'SIM0001' }[a1 ?? ''];
        return v === undefined ? out('ERROR devinfo InvalidArgument') : out(`OK devinfo ${a1} ${quote(v)}`);
      }
      case 'devstatus':
        if (a1 === 'runmode') return out('OK devstatus runmode "normal"');
        if (a1 === 'error') return out('OK devstatus error "none"');
        return out('ERROR devstatus InvalidArgument');
      case 'scpmode':
        return out(`OK scpmode ${tokens.slice(1).join(' ')}`);
      case 'mtrstart':
        return this.meterStart(s, a1 ?? '', Number(a2) || 100, out);
      case 'sscurrent_ex':
      case 'sscurrentt_ex': {
        if ((cmd === 'sscurrentt_ex') !== f.textScenes) return out(`ERROR ${cmd} UnknownCommand`);
        const bank = this.bankOf(a1);
        if (bank === undefined) return out(`ERROR ${cmd} InvalidArgument`);
        if (f.scenes === 'banks' && bank !== this.current.bank) return out(`ERROR ${cmd} InvalidArgument`);
        return out(`OK ${cmd} ${a1} ${this.numText(this.current.num)}`);
      }
      case 'ssinfo_ex':
      case 'ssinfot_ex': {
        if ((cmd === 'ssinfot_ex') !== f.textScenes) return out(`ERROR ${cmd} UnknownCommand`);
        const bank = this.bankOf(a1);
        const n = parseFloat(a2 ?? '');
        const sc = bank === undefined ? undefined : this.scenes.get(this.sceneKey(n, bank));
        if (!sc) return out(`ERROR ${cmd} InvalidArgument`);
        return out(`OK ${cmd} ${a1} ${this.numText(n)} ${quote(sc.name)} ${quote(sc.comment)}`);
      }
      case 'ssrecall_ex':
      case 'ssrecallt_ex': {
        if ((cmd === 'ssrecallt_ex') !== f.textScenes) return out(`ERROR ${cmd} UnknownCommand`);
        const bank = this.bankOf(a1);
        const n = parseFloat(a2 ?? '');
        const sc = bank === undefined ? undefined : this.scenes.get(this.sceneKey(n, bank));
        if (!sc) return out(`ERROR ${cmd} InvalidArgument`);
        if (s) this.commands.push(line);
        this.current = { num: n, bank: bank ?? null };
        for (const [k, v] of sc.values) {
          const p = this.params.get(k);
          if (!p || p.value === v) continue;
          p.value = v;
          const [address, x, y] = k.split('|');
          // The desk tells every client what changed, the one that recalled too.
          const note = `NOTIFY set ${address} ${x} ${y} ${p.string ? quote(String(v)) : v}`;
          this.notifyOthers(null, note);
        }
        out(`OK ${cmd} ${a1} ${this.numText(n)}`);
        this.notifyOthers(s, `NOTIFY ${cmd.replace('recall', 'current')} ${a1} ${this.numText(n)}`);
        return;
      }
    }
    out(`ERROR ${cmd ?? ''} UnknownCommand`.trim());
  }

  private knownAddress(a: string | undefined): boolean {
    if (!a) return false;
    for (const k of this.params.keys()) if (k.startsWith(a + '|')) return true;
    return false;
  }

  /** The bank a scene command names; undefined when it names the wrong kind of target. */
  private bankOf(target: string | undefined): 'a' | 'b' | null | undefined {
    const f = this.family;
    if (f.scenes === 'banks') return target === 'scene_a' ? 'a' : target === 'scene_b' ? 'b' : undefined;
    return target === sceneTarget(f, null) ? null : undefined;
  }

  private numText(n: number): string {
    return this.family.textScenes ? n.toFixed(2) : String(n);
  }

  /** Stores a scene (as an engineer would): every client is told. */
  storeScene(num: number, name: string, comment = ''): void {
    const bank = this.family.scenes === 'banks' ? (this.current.bank ?? 'a') : null;
    this.scenes.set(this.sceneKey(num, bank), { name, comment, values: new Map() });
    const cmd = this.family.textScenes ? 'ssupdatet_ex' : 'ssupdate_ex';
    this.notifyOthers(null, `NOTIFY ${cmd} ${sceneTarget(this.family, bank)} ${this.numText(num)}`);
  }

  // ---- meters --------------------------------------------------------------------------------------

  private meterStart(s: net.Socket | null, address: string, interval: number, out: (l: string) => void): void {
    const k = this.family.kinds.find((x) => x.meter === address);
    if (!k) return out('ERROR mtrstart InvalidArgument');
    out(`OK mtrstart ${address} ${interval}`);
    if (!s) return;
    let subs = this.meterSubs.get(s);
    if (!subs) this.meterSubs.set(s, (subs = new Map()));
    const old = subs.get(address);
    // A feed runs for 10 seconds after the last mtrstart, like the X32's /xremote.
    const until = Date.now() + 10000;
    if (old) {
      old.until = until;
      return;
    }
    const entry = {
      until,
      timer: setInterval(() => {
        if (Date.now() > entry.until || s.destroyed) {
          clearInterval(entry.timer);
          subs!.delete(address);
          return;
        }
        if (!this.silent) s.write(`NOTIFY mtr ${address} mtr ${this.meterValues(k.kind).join(' ')}\n`);
      }, Math.max(20, interval))
    };
    subs.set(address, entry);
  }

  private meterValues(kind: Kind): string[] {
    this.t++;
    const k = this.family.kinds.find((x) => x.kind === kind)!;
    const out: string[] = [];
    for (let ch = 0; ch < k.count; ch++) {
      const on = this.value(addr(kind, 'on'), ch);
      const level = Number(this.value(addr(kind, 'level'), ch) ?? NEG_INF);
      let v = 0;
      if (on === 1 && level > NEG_INF) {
        const wobble = Math.sin((this.t + ch * 7) / 3) * 18 + Math.sin((this.t * 3 + ch) / 5) * 8;
        v = Math.round(Math.max(0, Math.min(235, 175 + level / 40 + wobble)));
      }
      out.push(v.toString(16).padStart(2, '0'));
    }
    return out;
  }
}
