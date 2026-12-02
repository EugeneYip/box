// The .wsave file (also what the save slots store):
//
//   "WSAVE\0"  u8 format  u8 flags(1 = gzip)  u32 summary length  summary JSON
//   payload (gzip-compressed when flags & 1):
//     u32 n, n x u32 blob lengths, then each typed array's bytes (every blob
//     starting on an 8-byte boundary), then the snapshot JSON to the end
//
// The summary (world, seed, year, realms, build, ...) is never compressed,
// so a file's version can be checked, and its card shown, before anything
// else is read. The file is put together as a Blob (the browser joins and
// compresses the parts; the page never holds one big copy of it).

export const FORMAT = 1;
const MAGIC = [0x57, 0x53, 0x41, 0x56, 0x45, 0x00]; // WSAVE\0
const enc = new TextEncoder();
const dec = new TextDecoder();

export class SaveError extends Error {
  constructor(message, code = 'bad') {
    super(message);
    this.code = code;
  }
}

export const canCompress = () => typeof CompressionStream === 'function';

async function gunzip(bytes) {
  if (typeof DecompressionStream !== 'function') throw new SaveError('This browser cannot open compressed saves.', 'browser');
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// The snapshot's JSON, written a slice at a time: the encoded tree is all
// arrays and primitives (serializer.js). Arrays that hold arrays are walked
// here; arrays of plain values go to JSON.stringify a run at a time. What
// each slice writes is turned into a Blob part at the end of the slice, so
// no step ever handles the whole text at once. run(deadline) -> true when
// done; then parts (Blobs) and bytes.
const RUN = 2048; // values per JSON.stringify call
export class JsonWriter {
  constructor(root, head = '', tail = '') {
    this.out = [head];
    this.parts = [];
    this.bytes = 0;
    this.stack = [];
    this.tail = tail;
    this.ops = 0;
    this.open(root);
  }
  open(a) {
    let flat = true;
    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      if (v !== null && typeof v === 'object') {
        flat = false;
        break;
      }
    }
    this.out.push('[');
    this.stack.push({ a, i: 0, flat });
  }
  flush() {
    if (!this.out.length) return;
    const b = new Blob([this.out.join('')]);
    this.bytes += b.size;
    this.parts.push(b);
    this.out = [];
  }
  run(deadline = Infinity) {
    const S = this.stack;
    while (S.length) {
      if ((++this.ops & 15) === 0 && performance.now() > deadline) {
        this.flush();
        return false;
      }
      const f = S[S.length - 1];
      const a = f.a;
      if (f.i >= a.length) {
        this.out.push(']');
        S.pop();
        continue;
      }
      if (f.flat) {
        const j = Math.min(a.length, f.i + RUN);
        const t = JSON.stringify(f.i === 0 && j === a.length ? a : a.slice(f.i, j));
        this.out.push(f.i > 0 ? ',' : '', t.slice(1, -1));
        f.i = j;
        continue;
      }
      const v = a[f.i];
      if (f.i > 0) this.out.push(',');
      f.i++;
      if (v !== null && typeof v === 'object') this.open(v);
      else this.out.push(typeof v === 'number' ? String(v) : JSON.stringify(v));
    }
    if (this.tail) this.out.push(this.tail), (this.tail = '');
    this.flush();
    return true;
  }
}

// json: the snapshot JSON (a string or Blob parts); blobs: Uint8Arrays or Blobs.
// -> Blob (the payload)
export function packPayload(json, blobs) {
  const head = new Uint8Array((4 + 4 * blobs.length + 7) & ~7);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, blobs.length, true);
  const parts = [head];
  blobs.forEach((b, i) => {
    const n = b instanceof Blob ? b.size : b.byteLength;
    dv.setUint32(4 + 4 * i, n, true);
    parts.push(b);
    const pad = ((n + 7) & ~7) - n;
    if (pad) parts.push(new Uint8Array(pad));
  });
  if (Array.isArray(json)) parts.push(...json);
  else parts.push(json);
  return new Blob(parts);
}

// -> { data (the snapshot), blobs: Uint8Array views }
export function unpackPayload(bytes) {
  const cut = () => new SaveError('The save file is cut short.');
  if (bytes.length < 4) throw cut();
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = dv.getUint32(0, true);
  if (4 + 4 * n > bytes.length) throw cut();
  let off = (4 + 4 * n + 7) & ~7;
  const blobs = [];
  for (let i = 0; i < n; i++) {
    const len = dv.getUint32(4 + 4 * i, true);
    if (off + len > bytes.length) throw cut();
    blobs.push(bytes.subarray(off, off + len));
    off += (len + 7) & ~7;
  }
  const data = JSON.parse(dec.decode(bytes.subarray(off)));
  return { data, blobs };
}

// gzip a Blob a piece at a time, with a pause between pieces (`pause`), so the
// compressor never holds the page for long (a piped stream runs piece after
// piece in one go: 50-100 ms tasks on a large world).
const PIECE = 256 * 1024;
async function gzipBlob(blob, pause) {
  const cs = new CompressionStream('gzip');
  if (!pause) return new Response(blob.stream().pipeThrough(cs)).blob();
  const w = cs.writable.getWriter();
  const out = new Response(cs.readable).blob();
  out.catch(() => {}); // (a failed write rejects it too: handled below)
  try {
    for (let at = 0; at < blob.size; at += PIECE) {
      await w.write(new Uint8Array(await blob.slice(at, at + PIECE).arrayBuffer()));
      await pause();
    }
    await w.close();
  } catch (err) {
    w.abort(err).catch(() => {});
    throw err;
  }
  return out;
}

// summary: plain object; payload: Blob; pause: () => Promise (between
// pieces of the compression; none: straight through). -> Blob (the file)
export async function packFile(summary, payload, compress = canCompress(), pause = null) {
  let body = payload;
  let flags = 0;
  if (compress) {
    try {
      body = await gzipBlob(payload, pause);
      flags |= 1;
    } catch {
      body = payload;
    }
  }
  const sb = enc.encode(JSON.stringify(summary));
  const head = new Uint8Array(12 + sb.length);
  head.set(MAGIC, 0);
  head[6] = FORMAT;
  head[7] = flags;
  new DataView(head.buffer).setUint32(8, sb.length, true);
  head.set(sb, 12);
  return new Blob([head, body], { type: 'application/octet-stream' });
}

// The summary alone (no decompression). Throws SaveError.
export function readSummary(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  if (bytes.length < 12 || MAGIC.some((m, i) => bytes[i] !== m)) throw new SaveError('This is not a Worldseed save file.', 'notsave');
  const format = bytes[6];
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(8, true);
  if (12 + n > bytes.length) throw new SaveError('The save file is cut short.');
  let summary;
  try {
    summary = JSON.parse(dec.decode(bytes.subarray(12, 12 + n)));
  } catch {
    throw new SaveError('The save file is damaged.');
  }
  if (!summary || typeof summary !== 'object') throw new SaveError('The save file is damaged.');
  return { format, flags: bytes[7], summary, bodyAt: 12 + n };
}

// The whole file -> { summary, data, blobs }. Throws SaveError.
export async function unpackFile(bytes) {
  if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
  const head = readSummary(bytes);
  if (head.format !== FORMAT) throw new SaveError(`This save was made by a ${head.format > FORMAT ? 'newer' : 'older'} version of Worldseed (save format ${head.format}; this version reads format ${FORMAT}).`, 'version');
  let body = bytes.subarray(head.bodyAt);
  if (head.flags & 1) {
    try {
      body = await gunzip(body);
    } catch (err) {
      if (err instanceof SaveError) throw err;
      throw new SaveError('The save file is damaged (it cannot be uncompressed).');
    }
  }
  let out;
  try {
    out = unpackPayload(body);
  } catch (err) {
    if (err instanceof SaveError) throw err;
    throw new SaveError('The save file is damaged (its contents cannot be read).');
  }
  return { summary: head.summary, ...out };
}
