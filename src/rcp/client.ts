// A connection to one desk. Sends request lines and matches each answer to its request; passes every
// NOTIFY line on. Reconnects by itself with a growing wait.
//
// The desk answers in order, but answers carry the address and channel, so a few requests go out at
// once and an OK is matched by its content. An ERROR names only the command, so it goes to the oldest
// request with that command.

import { EventEmitter } from 'node:events';
import net from 'node:net';
import { parseLine, type Line } from './protocol.js';

export interface ClientOptions {
  /** Requests in flight at once. */
  window?: number;
  requestTimeoutMs?: number;
  connectTimeoutMs?: number;
  /** A read every so often when nothing else is going on, to notice a desk that has gone. */
  keepAliveMs?: number;
}

export class RcpError extends Error {
  constructor(
    message: string,
    readonly line?: Line
  ) {
    super(message);
  }
}

interface Pending {
  line: string;
  action: string;
  /** What an OK must start with to belong to this request: action, address, then X and Y if any. */
  match: string[];
  resolve(l: Line): void;
  reject(e: Error): void;
  timer?: NodeJS.Timeout;
  sent: boolean;
}

export interface RcpClientEvents {
  connected: [];
  disconnected: [reason: string];
  notify: [line: Line];
}

export class RcpClient extends EventEmitter<RcpClientEvents> {
  private socket: net.Socket | null = null;
  private buf = '';
  private queue: Pending[] = [];
  private inflight: Pending[] = [];
  private stopped = true;
  private retryMs = 1000;
  private retryTimer: NodeJS.Timeout | null = null;
  private kaTimer: NodeJS.Timeout | null = null;
  private timeouts = 0;
  private lastRx = 0;
  connected = false;
  lastError = '';
  readonly opts: Required<ClientOptions>;

  constructor(
    readonly host: string,
    readonly port: number,
    opts: ClientOptions = {}
  ) {
    super();
    this.opts = { window: 4, requestTimeoutMs: 3000, connectTimeoutMs: 4000, keepAliveMs: 5000, ...opts };
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.drop('stopped');
  }

  /** Sends one request line; resolves with the desk's OK, rejects on ERROR or a timeout. */
  request(line: string): Promise<Line> {
    return new Promise((resolve, reject) => {
      if (!this.connected) return reject(new RcpError('Not connected'));
      const words = line.split(' ');
      const action = words[0]!;
      // An OK repeats the command and address, and for get/set the channel and sub-index too.
      const match = action === 'get' || action === 'set' ? words.slice(0, 4) : action.startsWith('ss') ? words.slice(0, 3) : words.slice(0, 2);
      this.queue.push({ line, action, match, resolve, reject, sent: false });
      this.pump();
    });
  }

  private open(): void {
    if (this.stopped) return;
    const s = net.createConnection({ host: this.host, port: this.port });
    this.socket = s;
    s.setNoDelay(true);
    s.setKeepAlive(true, 5000);
    s.setEncoding('utf8');
    const ct = setTimeout(() => s.destroy(new Error('No answer from the desk')), this.opts.connectTimeoutMs);
    s.on('connect', () => {
      clearTimeout(ct);
      this.connected = true;
      this.retryMs = 1000;
      this.timeouts = 0;
      this.buf = '';
      this.lastRx = Date.now();
      this.lastError = '';
      this.kaTimer = setInterval(() => this.keepAlive(), Math.max(200, Math.floor(this.opts.keepAliveMs / 2)));
      this.emit('connected');
    });
    s.on('data', (chunk: string) => this.onData(chunk));
    s.on('error', (e) => {
      clearTimeout(ct);
      this.lastError = plainError(e);
    });
    s.on('close', () => {
      clearTimeout(ct);
      if (this.socket !== s) return;
      this.drop(this.lastError || 'The desk closed the connection');
      this.retry();
    });
  }

  private retry(): void {
    if (this.stopped || this.retryTimer) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(10000, Math.round(this.retryMs * 1.8));
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.open();
    }, wait);
  }

  private drop(reason: string): void {
    const was = this.connected;
    this.connected = false;
    if (this.kaTimer) clearInterval(this.kaTimer);
    this.kaTimer = null;
    const s = this.socket;
    this.socket = null;
    if (s) {
      s.removeAllListeners('close');
      s.destroy();
    }
    const all = [...this.inflight, ...this.queue];
    this.inflight = [];
    this.queue = [];
    for (const p of all) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new RcpError(reason));
    }
    if (was) this.emit('disconnected', reason);
  }

  private keepAlive(): void {
    if (!this.connected) return;
    if (Date.now() - this.lastRx < this.opts.keepAliveMs || this.inflight.length || this.queue.length) return;
    this.request('devstatus runmode').catch(() => {});
  }

  private pump(): void {
    const s = this.socket;
    if (!s || !this.connected) return;
    while (this.inflight.length < this.opts.window && this.queue.length) {
      const p = this.queue.shift()!;
      p.sent = true;
      p.timer = setTimeout(() => this.timedOut(p), this.opts.requestTimeoutMs);
      this.inflight.push(p);
      s.write(p.line + '\n');
    }
  }

  private timedOut(p: Pending): void {
    const i = this.inflight.indexOf(p);
    if (i < 0) return;
    this.inflight.splice(i, 1);
    p.reject(new RcpError('The desk did not answer'));
    // A desk that stops answering but keeps the connection open: start again.
    if (++this.timeouts >= 3) {
      this.lastError = 'The desk stopped answering';
      this.drop(this.lastError);
      this.retry();
      return;
    }
    this.pump();
  }

  private onData(chunk: string): void {
    this.lastRx = Date.now();
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const raw = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      const l = parseLine(raw);
      if (l) this.onLine(l);
    }
    // A runaway line without a newline is not the protocol: drop it rather than grow without end.
    if (this.buf.length > 65536) this.buf = '';
  }

  private onLine(l: Line): void {
    if (l.status === 'NOTIFY') {
      this.emit('notify', l);
      return;
    }
    let i = -1;
    if (l.status === 'ERROR') {
      i = this.inflight.findIndex((p) => p.action === l.action);
      if (i < 0) i = 0;
    } else {
      // The request with the same command and address, and the same channel or scene number if it
      // gave one; failing that, the oldest with the same command and address.
      const words = [l.action, l.address, ...l.args];
      const same = (p: Pending) => p.match[0] === l.action && unquote(p.match[1] ?? '') === l.address;
      i = this.inflight.findIndex((p) => same(p) && p.match.every((w, n) => n < 2 || unquote(w) === words[n]));
      if (i < 0) i = this.inflight.findIndex(same);
    }
    const p = this.inflight[i];
    if (!p) {
      // An OK nobody asked for (an echo, or late after a timeout): treat it as news.
      if (l.status !== 'ERROR') this.emit('notify', l);
      return;
    }
    this.inflight.splice(i, 1);
    if (p.timer) clearTimeout(p.timer);
    this.timeouts = 0;
    if (l.status === 'ERROR') p.reject(new RcpError(`The desk refused it: ${[l.address, ...l.args].join(' ').trim() || 'error'}`, l));
    else p.resolve(l);
    this.pump();
  }
}

function unquote(w: string): string {
  return w.startsWith('"') && w.endsWith('"') ? w.slice(1, -1) : w;
}

function plainError(e: Error & { code?: string }): string {
  switch (e.code) {
    case 'ECONNREFUSED':
      return 'The desk refused the connection (is it a console, not the editor?)';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'The desk cannot be reached on the network';
    case 'ETIMEDOUT':
      return 'No answer from the desk';
    case 'ENOTFOUND':
      return 'That host name was not found';
    case 'ECONNRESET':
      return 'The desk closed the connection';
  }
  return e.message || 'Connection failed';
}
