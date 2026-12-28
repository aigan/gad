// @tt-about transport
// Import nothing here: a consumer copies gad/ as it is.

/**
 * The parts of Node's `IncomingMessage` and `Duplex` used here, spelled out since gad/ names no Node module.
 * @typedef {{ method?: string, headers: Record<string, string | string[] | undefined> }} IncomingMessage
 * @typedef {object} Duplex
 * @property {(event: string, listener: (...args: any[]) => void) => unknown} on
 * @property {(event: string, listener: () => void) => unknown} once
 * @property {(event: string, listener: () => void) => unknown} off
 * @property {(data: string | Uint8Array, done?: () => void) => boolean} write
 * @property {(data?: string) => unknown} end
 * @property {() => unknown} destroy
 * @property {boolean} destroyed
 * @property {boolean} writableEnded
 * @property {boolean} writableNeedDrain
 * @property {number} writableLength
 * @typedef {Duplex & { setNoDelay?: (no_delay?: boolean) => void }} Socket
 * @typedef {object} WsOptions
 * @property {number} [ping_ms]
 * @property {number} [silence_ms]
 * @property {number} [close_ms]
 * @property {number} [max_message] bytes
 * @property {(socket: Socket, bytes: Uint8Array) => boolean} [write]
 * @property {(socket: Socket) => void} [end]
 * @property {(socket: Socket) => number} [buffered] bytes still held by a write hook
 * @property {(socket: Socket) => Promise<void>} [drained] resolves once the hook hands its queued writes to the socket
 * @typedef {{ type: 'text', text: string }
 *   | { type: 'ping' | 'pong', data: Uint8Array }
 *   | { type: 'close', code: number, reason: string }
 *   | { type: 'error', code: number, why: string }} WsEvent
 */

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TEXT = 0x1;
const BINARY = 0x2;
const CLOSE = 0x8;
const PING = 0x9;
const PONG = 0xa;
const CONT = 0x0;

// Close codes that are only reported locally: RFC 6455 forbids sending them in a close frame.
const NO_CODE_RECEIVED = 1005;
const CLOSED_WITHOUT_FRAME = 1006;

const utf8 = new TextEncoder();
const strict_utf8_decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); // a sent U+FEFF is text

/**
 * The `Sec-WebSocket-Accept` value for a client's `Sec-WebSocket-Key`.
 * @param {string} key
 */
export async function accept_key(key) {
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-1', utf8.encode(key + GUID)));
  return btoa(String.fromCharCode(...digest));
}

/**
 * One unmasked server frame: `payload` a string (UTF-8) or bytes.
 * @param {number} opcode
 * @param {string | Uint8Array} [payload]
 */
export function encode_frame(opcode, payload = new Uint8Array(0), { fin = true } = {}) {
  const body = typeof payload === 'string' ? utf8.encode(payload) : payload;
  const n = body.length;
  const head = n < 126 ? 2 : n < 0x10000 ? 4 : 10;
  const out = new Uint8Array(head + n);
  out[0] = (fin ? 0x80 : 0) | opcode;
  if (n < 126) out[1] = n;
  else if (n < 0x10000) { out[1] = 126; out[2] = n >> 8; out[3] = n & 0xff; }
  else {
    out[1] = 127;
    const dv = new DataView(out.buffer);
    dv.setUint32(2, Math.floor(n / 2 ** 32));
    dv.setUint32(6, n >>> 0);
  }
  out.set(body, head);
  return out;
}

/**
 * A close frame's payload: the code and a UTF-8 reason, cut to 123 bytes
 * between characters.
 * @param {number} code
 * @param {string} [reason]
 */
export function close_payload(code, reason = '') {
  const all = utf8.encode(reason);
  let cut = Math.min(all.length, 123);
  // A continuation byte (10xxxxxx) at the cut means it falls inside a character.
  while (cut < all.length && (all[cut] & 0xc0) === 0x80) cut--;
  const r = all.subarray(0, cut);
  const out = new Uint8Array(2 + r.length);
  out[0] = code >> 8; out[1] = code & 0xff;
  out.set(r, 2);
  return out;
}

/** @param {number} c */
function valid_close_code(c) {
  return (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1014) || (c >= 3000 && c <= 4999);
}

/**
 * Reads client frames from byte chunks split or joined anywhere. `push(chunk)`
 * returns the events completed so far: `{type: 'text', text}`, `{type:
 * 'ping'|'pong', data}`, `{type: 'close', code, reason}`, or one final `{type:
 * 'error', code, why}` after which it reads nothing more.
 */
export class FrameReader {
  constructor({ max_message = 16 * 1024 * 1024 } = {}) {
    this.max_message = max_message;
    this.buf = new Uint8Array(0);
    /** @type {Uint8Array[] | null} the fragments of a message in progress, or null when none is */
    this.message_fragments = null;
    this.fragment_bytes = 0;
    this.failed = false;
  }

  /**
   * @param {Uint8Array | ArrayBuffer} chunk
   * @returns {WsEvent[]}
   */
  push(chunk) {
    if (this.failed) return [];
    const c = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (this.buf.length) {
      const b = new Uint8Array(this.buf.length + c.length);
      b.set(this.buf); b.set(c, this.buf.length);
      this.buf = b;
    } else this.buf = c;

    const events = [];
    let at = 0;
    while (!this.failed) {
      const r = this.#read_frame(at);
      if (!r) break;
      at = r.next;
      if (r.event) events.push(r.event);
      if (r.event?.type === 'error') this.failed = true;
    }

    this.buf = this.failed ? new Uint8Array(0) : this.buf.subarray(at);
    return events;
  }

  /**
   * @param {number} code
   * @param {string} why
   * @returns {{ next: number, event: WsEvent }}
   */
  #fail(code, why) { return { next: 0, event: { type: 'error', code, why } }; }

  /**
   * The frame at `at`, or null while its bytes are not all here.
   * @param {number} at
   * @returns {{ next: number, event?: WsEvent } | null}
   */
  #read_frame(at) {
    const b = this.buf;
    if (b.length - at < 2) return null;
    const fin = (b[at] & 0x80) !== 0;
    const op = b[at] & 0x0f;
    if (b[at] & 0x70) return this.#fail(1002, 'reserved bits set');
    if (![CONT, TEXT, BINARY, CLOSE, PING, PONG].includes(op)) return this.#fail(1002, `opcode ${op}`);
    if (!(b[at + 1] & 0x80)) return this.#fail(1002, 'client frame not masked');
    const control = op >= 0x8;
    const short_len = b[at + 1] & 0x7f;
    if (control && (!fin || short_len > 125)) return this.#fail(1002, 'bad control frame');

    const length = this.#read_length(at);
    if (length === null || 'event' in length) return length;
    const { len, head } = length;

    if (!control) {
      const refusal = this.#check_data_frame({ op, len });
      if (refusal) return refusal;
    }

    if (b.length - at < head + 4 + len) return null;
    const mask = b.subarray(at + head, at + head + 4);
    // A copy: a node Buffer's slice is a view, and unmasking in place would
    // change the caller's bytes.
    const data = new Uint8Array(b.subarray(at + head + 4, at + head + 4 + len));
    for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
    const next = at + head + 4 + len;
    if (op === PING || op === PONG) return { next, event: { type: op === PING ? 'ping' : 'pong', data } };
    if (op === CLOSE) return this.#read_close(data, next);
    return this.#add_fragment(op, fin, data, next);
  }

  /**
   * The payload length of the frame at `at` and the bytes before its mask, or null while
   * the extended length is not all here.
   * @param {number} at
   * @returns {{ len: number, head: number } | { next: number, event: WsEvent } | null}
   */
  #read_length(at) {
    const b = this.buf;
    const short_len = b[at + 1] & 0x7f;
    if (short_len === 126) {
      if (b.length - at < 4) return null;
      const len = (b[at + 2] << 8) | b[at + 3];
      if (len < 126) return this.#fail(1002, 'non-minimal payload length');
      return { len, head: 4 };
    }
    if (short_len === 127) {
      if (b.length - at < 10) return null;
      const dv = new DataView(b.buffer, b.byteOffset + at + 2, 8);
      const hi = dv.getUint32(0);
      if (hi & 0x80000000) return this.#fail(1002, 'length high bit set');
      const len = hi * 2 ** 32 + dv.getUint32(4);
      if (len < 0x10000) return this.#fail(1002, 'non-minimal payload length');
      return { len, head: 10 };
    }
    return { len: short_len, head: 2 };
  }

  /**
   * Returns the error for a data frame that is not allowed at this point or is too big, or null
   * when the frame is accepted.
   * @param {{ op: number, len: number }} frame its opcode and payload length
   */
  #check_data_frame({ op, len }) {
    if (op === CONT && !this.message_fragments) return this.#fail(1002, 'continuation without a message');
    if (op !== CONT && this.message_fragments) return this.#fail(1002, 'new message inside a fragmented one');
    if (op === BINARY) return this.#fail(1003, 'binary frames are not accepted');
    // fragment_bytes is 0 when no message is in progress.
    if (this.fragment_bytes + len > this.max_message) return this.#fail(1009, 'message too big');
    return null;
  }

  /**
   * @param {Uint8Array} data a close frame's unmasked payload
   * @param {number} next
   * @returns {{ next: number, event: WsEvent }}
   */
  #read_close(data, next) {
    if (data.length === 1) return this.#fail(1002, 'close payload of one byte');
    if (data.length === 0) return { next, event: { type: 'close', code: NO_CODE_RECEIVED, reason: '' } };
    const code = (data[0] << 8) | data[1];
    if (!valid_close_code(code)) return this.#fail(1002, `close code ${code}`);
    let reason;
    try { reason = strict_utf8_decoder.decode(data.subarray(2)); } catch { return this.#fail(1007, 'close reason not UTF-8'); }
    return { next, event: { type: 'close', code, reason } };
  }

  /**
   * Adds a text or continuation frame's payload to the message; the final one completes it.
   * @param {number} op
   * @param {boolean} fin
   * @param {Uint8Array} data
   * @param {number} next
   * @returns {{ next: number, event?: WsEvent }}
   */
  #add_fragment(op, fin, data, next) {
    if (op === TEXT) { this.message_fragments = []; this.fragment_bytes = 0; }
    const fragments = /** @type {Uint8Array[]} */ (this.message_fragments);
    fragments.push(data);
    this.fragment_bytes += data.length;
    if (!fin) return { next };

    const whole = new Uint8Array(this.fragment_bytes);
    let o = 0;
    for (const p of fragments) { whole.set(p, o); o += p.length; }
    this.message_fragments = null;
    this.fragment_bytes = 0;
    try { return { next, event: { type: 'text', text: strict_utf8_decoder.decode(whole) } }; } catch { return this.#fail(1007, 'text not UTF-8'); }
  }
}

/**
 * @param {IncomingMessage} req
 * @param {string} name
 * @returns {string} '' when the header is absent
 */
function header(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(',') : (v ?? '');
}

/**
 * Answers an upgrade with a bare HTTP refusal and ends its socket.
 * @param {Duplex} socket
 * @param {number} status
 * @param {string} text
 * @param {{ headers?: string }} [options] `headers`: more header lines, each ending in CRLF
 */
export function refuse_upgrade(socket, status, text, { headers = '' } = {}) {
  socket.end(`HTTP/1.1 ${status} ${text}\r\n${headers}Connection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/**
 * Completes the handshake of an http `upgrade` (`req`, `socket`, `head`) and
 * resolves to a `WsSocket`, or refuses it with 400 or 426 and resolves to null.
 * Call `start()` on the result once its handlers are set.
 * @param {IncomingMessage} req
 * @param {Socket} socket
 * @param {Uint8Array} head
 * @param {WsOptions} [opts]
 */
export async function upgrade(req, socket, head, opts = {}) {
  const key = header(req, 'sec-websocket-key');
  if (req.method !== 'GET' || header(req, 'upgrade').toLowerCase() !== 'websocket'
    || !/(^|,)\s*upgrade\s*(,|$)/i.test(header(req, 'connection'))) {
    refuse_upgrade(socket, 400, 'Bad Request');
    return null;
  }
  if (header(req, 'sec-websocket-version') !== '13') {
    refuse_upgrade(socket, 426, 'Upgrade Required', { headers: 'Sec-WebSocket-Version: 13\r\n' });
    return null;
  }

  let raw;
  try { raw = atob(key); } catch { raw = ''; }
  if (raw.length !== 16) { refuse_upgrade(socket, 400, 'Bad Request'); return null; }

  const accept = await accept_key(key);
  if (socket.destroyed) return null;
  const ws = new WsSocket(socket, head, opts);
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return ws;
}

/**
 * One server-side WebSocket over a node socket. Set `on_message(text)` and
 * `on_close(code, reason)`, then `start()`. `on_closing()` marks the end of
 * text I/O, before the TCP socket closes. `ping_ms` and `silence_ms` are the
 * heartbeat (wire.md § Transport), `close_ms` how long a close waits for the
 * peer's close, and an ended socket for its `close` event, before the socket is
 * destroyed. `write(socket, bytes)` and `end(socket)`
 * replace the socket's own, together, so an end never overtakes a write (the
 * browser smoke splits and joins frames with them). A hook that queues writes
 * also supplies `buffered(socket)` and `drained(socket)`. A synchronous hook
 * writes to the socket before returning.
 */
export class WsSocket {
  /**
   * @param {Socket} socket
   * @param {Uint8Array | null} head bytes read past the upgrade request, or null
   * @param {WsOptions} [options]
   */
  constructor(socket, head, { ping_ms = 20_000, silence_ms = 60_000, close_ms = 1000, max_message, write, end, buffered, drained } = {}) {
    if (write != null && typeof end !== 'function') throw new TypeError('a WebSocket write hook needs an end hook');
    if ((buffered != null || drained != null) && (typeof buffered !== 'function' || typeof drained !== 'function')) {
      throw new TypeError('WebSocket write hook backpressure needs both buffered and drained hooks');
    }
    this.socket = socket;
    this.ping_ms = ping_ms;
    this.silence_ms = silence_ms;
    this.close_ms = close_ms;
    this.head = head?.length ? new Uint8Array(head) : null;
    this.reader = new FrameReader({ max_message });
    this.write_fn = write ?? ((sock, bytes) => sock.write(bytes));
    this.end_fn = end ?? ((sock) => sock.end());
    this.buffered_fn = buffered;
    this.drained_fn = drained;
    /** @type {(text: string) => void} */
    this.on_message = () => {};
    this.on_closing = () => {};
    this.on_control_write = () => {};
    /** @type {(code: number, reason: string) => void} */
    this.on_close = () => {};
    this.closing = false; // a close frame was sent
    this.closed = false;
    this.ended = false; // the socket was ended: no frame follows
    this.close_code = CLOSED_WITHOUT_FRAME;
    this.close_reason = '';
    this.last_received_at = Date.now();
    /** @type {ReturnType<typeof setTimeout>[]} */
    this.timers = [];
  }

  start() {
    const s = this.socket;
    s.setNoDelay?.(true);
    s.on('data', (chunk) => this.#receive(chunk));
    s.on('close', () => this.#finish_close());
    s.on('error', () => this.#begin_close(this.close_code, this.close_reason));
    s.on('end', () => { if (!this.closed) this.#end(); });

    const beat = setInterval(() => {
      if (Date.now() - this.last_received_at >= this.silence_ms) {
        this.#begin_close(CLOSED_WITHOUT_FRAME, 'silent');
        s.destroy();
        return;
      }
      if (!this.closing) this.#control(PING);
    }, this.ping_ms);
    beat.unref?.();
    this.timers.push(beat);

    if (this.head) { const h = this.head; this.head = null; this.#receive(h); }
    return this;
  }

  /** Whether the text transport can accept a new message. */
  get writable() { return !this.closing && !this.closed && !this.#unwritable; }

  /**
   * Sends one text message and returns the write hook's result, or false if text I/O has ended.
   * @param {string} text
   */
  send(text) {
    if (!this.writable) return false;
    return this.#send_frame(TEXT, text);
  }

  /** Bytes held by the write hook or socket. */
  get buffered() { return this.socket.writableLength + (this.buffered_fn?.(this.socket) ?? 0); }

  /**
   * Resolves once the writes queued now have flushed through the hook and socket, or the socket closes.
   * @returns {Promise<void>}
   */
  drained() {
    const socket = this.socket;
    if (this.closed || socket.destroyed || !this.buffered) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const clean = () => { socket.off('drain', done); socket.off('close', done); };
      const done = () => { clean(); resolve(); };
      const failed = (/** @type {unknown} */ error) => { clean(); reject(error); };
      const wait_socket = () => {
        if (socket.destroyed || !socket.writableLength) { done(); return; }
        // Node emits `drain` only after a `write` returned false. Otherwise the callback of an
        // empty write, which runs after the writes before it, tells when they are flushed.
        // An ended socket takes no more writes: `close` resolves it.
        if (socket.writableNeedDrain) socket.once('drain', done);
        else if (!socket.writableEnded) socket.write(new Uint8Array(0), done);
      };
      socket.once('close', done);
      try {
        if (this.drained_fn && this.buffered_fn?.(socket)) this.drained_fn(socket).then(wait_socket).catch(failed);
        else wait_socket();
      } catch (e) { failed(e); }
    });
  }

  /**
   * Whether the socket takes no more frames. A write after the end errors it, which drops the
   * bytes still queued. `ended` covers a given `end` that ends the socket later.
   */
  get #unwritable() {
    return this.ended || this.socket.destroyed || this.socket.writableEnded;
  }

  /** Sends close and ends the socket on the peer's close, or after `close_ms`. */
  close(code = 1000, reason = '') {
    // No close frame follows an end or a destroy, so the recorded code and reason stay.
    if (this.closing || this.closed || this.#unwritable) return;
    this.#begin_close(code, reason);
    this.#send_frame(CLOSE, close_payload(code, reason));
    this.#destroy_later();
  }

  /** @param {number} code @param {string} reason */
  #begin_close(code, reason) {
    if (this.closing || this.closed) return;
    this.closing = true;
    this.close_code = code;
    this.close_reason = reason;
    this.on_closing();
  }

  #destroy_later() {
    const t = setTimeout(() => this.socket.destroy(), this.close_ms);
    t.unref?.();
    this.timers.push(t);
  }

  /**
   * @param {number} op
   * @param {string | Uint8Array} [payload]
   */
  #send_frame(op, payload) {
    if (this.#unwritable) return false;
    return this.write_fn(this.socket, encode_frame(op, payload));
  }

  /** @param {number} op @param {Uint8Array} [payload] */
  #control(op, payload) {
    this.#send_frame(op, payload);
    this.on_control_write();
  }

  #end() {
    if (this.ended) return;
    this.ended = true;
    this.#begin_close(this.close_code, this.close_reason);
    this.end_fn(this.socket);
    this.#destroy_later(); // a peer that keeps TCP open would hold off the `close` event
  }

  /** @param {Uint8Array} chunk */
  #receive(chunk) {
    this.last_received_at = Date.now();
    for (const e of this.reader.push(chunk)) {
      if (this.closed) return;
      if (e.type === 'text') { if (!this.closing) this.on_message(e.text); }
      else if (e.type === 'ping') { if (!this.closing) this.#control(PONG, e.data); }
      else if (e.type === 'close') {
        if (!this.closing) {
          this.#begin_close(e.code, e.reason);
          this.#send_frame(CLOSE, e.code === NO_CODE_RECEIVED ? new Uint8Array(0) : close_payload(e.code));
        }
        this.#end();
        return;
      } else if (e.type === 'error') { this.close(e.code, e.why); return; }
    }
  }

  #finish_close() {
    if (this.closed) return;
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.on_close(this.close_code, this.close_reason);
  }
}
