// Yamaha's Remote Control Protocol (RCP): text lines over TCP port 49280, no login.
//
//   get MIXER:Current/InCh/Fader/On 0 0         -> OK get MIXER:Current/InCh/Fader/On 0 0 1
//   set MIXER:Current/InCh/Fader/On 0 0 0       -> OK set MIXER:Current/InCh/Fader/On 0 0 0
//                                                  (every other client: NOTIFY set ... 0 0 0)
//   sscurrent_ex MIXER:Lib/Scene                -> OK sscurrent_ex MIXER:Lib/Scene 12
//   ssinfo_ex MIXER:Lib/Scene 12                -> OK ssinfo_ex MIXER:Lib/Scene 12 "Act 1" "comment"
//   anything wrong                              -> ERROR <command> <reason>
//
// The first number after an address is the channel (X), the second the sub-index (Y), both from 0.
// Strings are in double quotes. Levels are hundredths of a dB, -32768 for -∞.

export const DEFAULT_PORT = 49280;
export const NEG_INF = -32768;

export type Status = 'OK' | 'OKM' | 'NOTIFY' | 'ERROR';

export interface Line {
  status: Status;
  /** get, set, sscurrent_ex, ssinfo_ex, mtr, devinfo, … */
  action: string;
  /** The address or the devinfo/devstatus item, when there is one. */
  address: string;
  /** Everything after the address, quotes removed. */
  args: string[];
  /** Which of args were in quotes (a quoted "1" is text, not a number). */
  quoted: boolean[];
  raw: string;
}

/** Splits a line on spaces, keeping quoted strings (with spaces in them) whole. */
export function tokenize(line: string): { tokens: string[]; quoted: boolean[] } {
  const tokens: string[] = [];
  const quoted: boolean[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    while (i < n && (line[i] === ' ' || line[i] === '\t')) i++;
    if (i >= n) break;
    if (line[i] === '"') {
      let j = i + 1;
      let out = '';
      while (j < n && line[j] !== '"') {
        // A backslash keeps the next character (a quote inside a name).
        if (line[j] === '\\' && j + 1 < n) j++;
        out += line[j];
        j++;
      }
      tokens.push(out);
      quoted.push(true);
      i = j + 1;
    } else {
      let j = i;
      while (j < n && line[j] !== ' ' && line[j] !== '\t') j++;
      tokens.push(line.slice(i, j));
      quoted.push(false);
      i = j;
    }
  }
  return { tokens, quoted };
}

/** One line from the desk. Null for a blank line or one that doesn't start with a status. */
export function parseLine(raw: string): Line | null {
  const line = raw.replace(/\r$/, '');
  const { tokens, quoted } = tokenize(line);
  if (tokens.length < 2) return null;
  const status = tokens[0]!.toUpperCase() as Status;
  if (!['OK', 'OKM', 'NOTIFY', 'ERROR'].includes(status)) return null;
  return { status, action: tokens[1]!, address: tokens[2] ?? '', args: tokens.slice(3), quoted: quoted.slice(3), raw: line };
}

/** A string argument, quoted. Quotes and backslashes inside it are escaped. */
export function quote(s: string): string {
  return `"${s.replace(/[\\"]/g, (c) => '\\' + c)}"`;
}

export function getLine(address: string, x: number, y = 0): string {
  return `get ${address} ${x} ${y}`;
}

export function setLine(address: string, x: number, y: number, value: number | string): string {
  return `set ${address} ${x} ${y} ${typeof value === 'string' ? quote(value) : String(value)}`;
}

/** The value of a get/set answer or notification (args are X, Y, value, maybe a text form). */
export function paramValue(l: Line): { x: number; y: number; value: string } | null {
  if (l.args.length < 3) return null;
  const x = Number(l.args[0]);
  const y = Number(l.args[1]);
  if (!Number.isInteger(x) || !Number.isInteger(y)) return null;
  return { x, y, value: l.args[2]! };
}

/** "-10.00 dB" style text for a level in hundredths of a dB. */
export function dbText(level: number | null): string {
  if (level === null || !Number.isFinite(level)) return '';
  if (level <= NEG_INF) return '-∞';
  const db = level / 100;
  return (db > 0 ? '+' : '') + db.toFixed(1);
}

/**
 * Where a fader sits, 0 (bottom, -∞) to 1 (top, +10 dB), for drawing only. Yamaha faders spread the
 * upper range out; this follows the usual console scale closely enough to read at a glance.
 */
const FADER_LAW: [number, number][] = [
  [-60, 0.04],
  [-50, 0.1],
  [-40, 0.18],
  [-30, 0.28],
  [-20, 0.42],
  [-10, 0.6],
  [-5, 0.7],
  [0, 0.8],
  [5, 0.9],
  [10, 1]
];
export function faderPosition(level: number | null): number {
  if (level === null || level <= NEG_INF) return 0;
  return interpolate(FADER_LAW, level / 100);
}

/**
 * A meter reading (one byte, sent in hex) to dB. Points from the Companion module's table
 * (wtMtrTable.json, MIT licence); not checked against a desk.
 */
const METER_DB: [number, number][] = [
  [0, -120],
  [8, -95],
  [16, -70],
  [24, -57],
  [32, -49],
  [40, -43],
  [48, -39],
  [56, -35],
  [64, -31],
  [96, -24],
  [128, -17.6],
  [160, -11.2],
  [192, -4.8],
  [216, 0],
  [232, 3.5],
  [240, 9],
  [255, 24]
];
export function meterDb(byte: number): number {
  return interpolate(METER_DB, byte);
}

/** A meter reading as a bar, 0 to 100: -60 dB and below empty, 0 dB at 90, over 0 dB above that. */
export function meterBar(byte: number): number {
  const db = meterDb(byte);
  if (db <= -60) return 0;
  if (db >= 0) return Math.min(100, Math.round(90 + db));
  return Math.round(((db + 60) / 60) * 90);
}

function interpolate(points: [number, number][], v: number): number {
  if (v <= points[0]![0]) return points[0]![1];
  for (let i = 1; i < points.length; i++) {
    const [x1, y1] = points[i]!;
    const [x0, y0] = points[i - 1]!;
    if (v <= x1) return y0 + ((v - x0) / (x1 - x0)) * (y1 - y0);
  }
  return points[points.length - 1]![1];
}

/** Meter bytes from an "mtr" notification: the two-digit hex values after the address. */
export function meterBytes(l: Line): number[] {
  const out: number[] = [];
  for (const a of l.args) {
    if (/^[0-9a-fA-F]{2}$/.test(a)) out.push(parseInt(a, 16));
    else if (out.length) break; // values are one run; anything before them (a type word) is skipped
  }
  return out;
}
