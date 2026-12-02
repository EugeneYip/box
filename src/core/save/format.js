// The .wsave file (also what the save slots store):
//
//   "WSAVE\0"  u8 format  u8 flags(1 = gzip)  u32 summary length  summary JSON
//   payload (gzip-compressed when flags & 1):
//     u32 JSON length, the snapshot JSON (serializer.js), then each typed
//     array's bytes, every blob starting on an 8-byte boundary
//
// The summary (world, seed, year, realms, build, ...) is never compressed,
// so a file's version can be checked, and its card shown, before anything
// else is read.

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

async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}
async function gunzip(bytes) {
  if (typeof DecompressionStream !== 'function') throw new SaveError('This browser cannot open compressed saves.', 'browser');
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// json: the snapshot as a string; blobs: Uint8Arrays. -> Uint8Array payload
export function packPayload(json, blobs) {
  const jb = enc.encode(json);
  let size = 4 + jb.length;
  size = (size + 7) & ~7;
  const offs = [];
  for (const b of blobs) {
    offs.push(size);
    size += (b.byteLength + 7) & ~7;
  }
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, jb.length, true);
  out.set(jb, 4);
  for (let i = 0; i < blobs.length; i++) out.set(blobs[i], offs[i]);
  return out;
}

// -> { json (string), blobs: Uint8Array views }; lens: each blob's length
export function unpackPayload(bytes, lensOf) {
  if (bytes.length < 4) throw new SaveError('The save file is cut short.');
  const n = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
  if (4 + n > bytes.length) throw new SaveError('The save file is cut short.');
  const json = dec.decode(bytes.subarray(4, 4 + n));
  const data = JSON.parse(json);
  const lens = lensOf(data) || [];
  let off = (4 + n + 7) & ~7;
  const blobs = [];
  for (const len of lens) {
    if (off + len > bytes.length) throw new SaveError('The save file is cut short.');
    blobs.push(bytes.subarray(off, off + len));
    off += (len + 7) & ~7;
  }
  return { data, blobs };
}

// summary: plain object; payload: Uint8Array. -> Uint8Array (the file)
export async function packFile(summary, payload, compress = canCompress()) {
  let body = payload;
  let flags = 0;
  if (compress) {
    try {
      body = await gzip(payload);
      flags |= 1;
    } catch {
      body = payload;
    }
  }
  const sb = enc.encode(JSON.stringify(summary));
  const out = new Uint8Array(6 + 2 + 4 + sb.length + body.length);
  out.set(MAGIC, 0);
  out[6] = FORMAT;
  out[7] = flags;
  new DataView(out.buffer).setUint32(8, sb.length, true);
  out.set(sb, 12);
  out.set(body, 12 + sb.length);
  return out;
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
    out = unpackPayload(body, (d) => d.blobs);
  } catch (err) {
    if (err instanceof SaveError) throw err;
    throw new SaveError('The save file is damaged (its contents cannot be read).');
  }
  return { summary: head.summary, ...out };
}
