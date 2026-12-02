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
// arrays and primitives (serializer.js), so long arrays are walked here and
// short ones handed to JSON.stringify whole. run(deadline) -> true when done.
export class JsonWriter {
  constructor(root) {
    this.parts = ['['];
    this.stack = [{ a: root, i: 0 }];
    this.ops = 0;
  }
  run(deadline = Infinity) {
    const S = this.stack,
      P = this.parts;
    while (S.length) {
      if ((++this.ops & 31) === 0 && performance.now() > deadline) return false;
      const f = S[S.length - 1];
      if (f.i >= f.a.length) {
        P.push(']');
        S.pop();
        continue;
      }
      const v = f.a[f.i];
      if (f.i > 0) P.push(',');
      f.i++;
      if (Array.isArray(v) && v.length > 24) {
        P.push('[');
        S.push({ a: v, i: 0 });
      } else P.push(JSON.stringify(v));
    }
    return true;
  }
  text() {
    return this.parts.join('');
  }
}

// json: the snapshot JSON (string); blobs: Uint8Arrays. -> Blob (the payload)
export function packPayload(json, blobs) {
  const head = new Uint8Array((4 + 4 * blobs.length + 7) & ~7);
  const dv = new DataView(head.buffer);
  dv.setUint32(0, blobs.length, true);
  const parts = [head];
  blobs.forEach((b, i) => {
    dv.setUint32(4 + 4 * i, b.byteLength, true);
    parts.push(b);
    const pad = ((b.byteLength + 7) & ~7) - b.byteLength;
    if (pad) parts.push(new Uint8Array(pad));
  });
  parts.push(json);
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

// summary: plain object; payload: Blob. -> Blob (the file)
export async function packFile(summary, payload, compress = canCompress()) {
  let body = payload;
  let flags = 0;
  if (compress) {
    try {
      body = await new Response(payload.stream().pipeThrough(new CompressionStream('gzip'))).blob();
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
