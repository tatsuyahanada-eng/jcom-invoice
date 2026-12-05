/*
 * FILE解凍：ブラウザの中だけで、圧縮ファイルを開いて中身を取り出す（サーバーには送らない）
 *
 *  - ZIP（自己解凍 EXE を含む）・LZH（自己解凍 EXE を含む）・TAR・GZ は、このファイルで直接読む。
 *    日本の Windows で作った ZIP / LZH のファイル名（Shift_JIS）も、文字化けせずに表示できる。
 *  - RAR・7z・CAB・ISO・bz2 / xz の TAR・自己解凍形式の 7z / RAR などは、libarchive（WebAssembly）で読む。
 *
 *  openArchive(blob, name, opts) → { format, entries: [{ path, dir, size, mtime, encrypted, read() → Blob }], encrypted, setPassword(pw) }
 *  makeZip([{ path, blob }]) → Blob  （無圧縮の ZIP。ファイル名は UTF-8）
 */

const td8 = new TextDecoder("utf-8", { fatal: true });
let tdSjis = null;
try { tdSjis = new TextDecoder("shift_jis"); } catch { /* 古い環境では UTF-8 だけ */ }

/** ファイル名のバイト列を文字にする（UTF-8 として正しければ UTF-8、そうでなければ Shift_JIS） */
export function decodeName(bytes, utf8 = false) {
  if (utf8) return new TextDecoder("utf-8").decode(bytes);
  let ascii = true;
  for (const b of bytes) if (b >= 0x80) { ascii = false; break; }
  if (ascii) return String.fromCharCode(...bytes);
  try { return td8.decode(bytes); } catch { /* UTF-8 ではない */ }
  return tdSjis ? tdSjis.decode(bytes) : new TextDecoder("latin1").decode(bytes);
}

/** パスを安全な形にそろえる（\ を / に、先頭の / と .. を取り除く） */
export function cleanPath(p) {
  return String(p).replace(/\\/g, "/").split("/").filter(s => s && s !== "." && s !== "..").join("/");
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
const u64 = (b, o) => u32(b, o) + u32(b, o + 4) * 4294967296;
const bytesOf = async (blob, start, end) => new Uint8Array(await blob.slice(start, end).arrayBuffer());
const dosTime = (t, d) => (d ? new Date(1980 + (d >> 9), ((d >> 5) & 15) - 1, d & 31, t >> 11, (t >> 5) & 63, (t & 31) * 2) : null);

let CRC32 = null;
export function crc32(data, crc = 0) {
  if (!CRC32) { CRC32 = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; CRC32[n] = c >>> 0; } }
  crc = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) crc = CRC32[(crc ^ data[i]) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

async function streamToBytes(stream) {
  const parts = []; let n = 0;
  const r = stream.getReader();
  for (;;) { const { done, value } = await r.read(); if (done) break; parts.push(value); n += value.length; }
  const out = new Uint8Array(n); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
const canInflate = () => typeof DecompressionStream === "function";
const inflate = (blob, fmt) => streamToBytes(blob.stream().pipeThrough(new DecompressionStream(fmt)));

/* ------------------------------------------------------------------ 形式の判定 */

function sniff(head) {
  const s = (o, str) => [...str].every((ch, i) => head[o + i] === ch.charCodeAt(0));
  if (s(0, "PK\x03\x04") || s(0, "PK\x05\x06") || s(0, "PK\x07\x08")) return "zip";
  if (head[0] === 0x1f && head[1] === 0x8b) return "gz";
  if (s(257, "ustar")) return "tar";
  if (isLzhHeader(head, 0)) return "lzh";
  if (s(0, "Rar!\x1a\x07")) return "rar";
  if (s(0, "7z\xbc\xaf\x27\x1c")) return "7z";
  if (s(0, "MSCF")) return "cab";
  if (s(0, "BZh")) return "bz2";
  if (s(0, "\xfd7zXZ\x00")) return "xz";
  if (s(0, "MZ")) return "exe";
  return "";
}
function isLzhHeader(b, o) {
  if (o + 22 > b.length) return false;
  if (!(b[o + 2] === 0x2d && b[o + 3] === 0x6c && (b[o + 4] === 0x68 || b[o + 4] === 0x7a) && b[o + 6] === 0x2d)) return false;
  const lv = b[o + 20];
  return lv <= 2 && (lv === 2 || b[o] >= 21);
}

/* ------------------------------------------------------------------ 入口 */

/**
 * @param {Blob} blob
 * @param {string} name   元のファイル名（GZ の中身の名前を決めるのに使う）
 * @param {{ libarchive?: () => Promise<any> }} opts  libarchive を読み込む関数（RAR・7z などに使う）
 */
export async function openArchive(blob, name = "", opts = {}) {
  const head = await bytesOf(blob, 0, 4096);
  const kind = sniff(head);
  try {
    if (kind === "zip") return await openZip(blob, 0);
    if (kind === "gz" && canInflate()) return await openGz(blob, name);
    if (kind === "tar") return openTar(new Uint8Array(await blob.arrayBuffer()), "TAR");
    if (kind === "lzh") return openLzh(new Uint8Array(await blob.arrayBuffer()), 0, "LZH");
    if (kind === "exe") {   // 自己解凍形式：末尾に ZIP があるか、途中に LZH があるかを調べる
      const z = await openZip(blob, 0).catch(() => null);
      if (z) { z.format = "自己解凍 EXE（ZIP）"; return z; }
      const all = new Uint8Array(await blob.arrayBuffer());
      const lim = Math.min(all.length - 22, 8 * 1048576);
      for (let i = 2; i < lim; i++) {
        if (all[i + 2] === 0x2d && all[i + 3] === 0x6c && all[i + 6] === 0x2d && isLzhHeader(all, i)) {
          try { const r = openLzh(all, i, "自己解凍 EXE（LZH）"); if (r.entries.length) return r; } catch { /* 次の候補 */ }
        }
      }
    }
  } catch (e) {
    if (e && e.needLib) { /* ↓ libarchive で読む */ } else if (!opts.libarchive) throw e;
  }
  if (!opts.libarchive) throw new Error("この形式は読めません");
  return openWithLibarchive(blob, kind, opts.libarchive);
}

/* ------------------------------------------------------------------ ZIP */

async function openZip(blob) {
  const size = blob.size;
  const tailLen = Math.min(size, 65557);
  const tail = await bytesOf(blob, size - tailLen, size);
  let e = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 5 && tail[i + 3] === 6) { e = i; break; }
  if (e < 0) throw new Error("ZIP の目次が見つかりません");
  const eocdPos = size - tailLen + e;
  let count = u16(tail, e + 10), cdSize = u32(tail, e + 12), cdOff = u32(tail, e + 16), endPos = eocdPos;
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {   // ZIP64
    const loc = await bytesOf(blob, eocdPos - 20, eocdPos);
    if (u32(loc, 0) === 0x07064b50) {
      const z64pos = u64(loc, 8);
      let z = await bytesOf(blob, z64pos, z64pos + 56), at = z64pos;
      if (u32(z, 0) !== 0x06064b50) {   // 自己解凍形式で位置がずれているときは、探す
        const back = await bytesOf(blob, Math.max(0, eocdPos - 20 - 56), eocdPos - 20);
        at = eocdPos - 20 - back.length; z = back;
      }
      if (u32(z, 0) === 0x06064b50) { count = u64(z, 32); cdSize = u64(z, 40); cdOff = u64(z, 48); endPos = at; }
    }
  }
  const delta = endPos - cdSize - cdOff;   // 自己解凍 EXE などで、前に余分なデータがある分
  const cd = await bytesOf(blob, cdOff + delta, cdOff + delta + cdSize);
  const entries = [];
  let p = 0, encrypted = false, needLib = false;
  for (let n = 0; n < count && p + 46 <= cd.length; n++) {
    if (u32(cd, p) !== 0x02014b50) break;
    const flags = u16(cd, p + 8), method = u16(cd, p + 10);
    let csize = u32(cd, p + 20), usize = u32(cd, p + 24), lho = u32(cd, p + 42);
    const nlen = u16(cd, p + 28), xlen = u16(cd, p + 30), clen = u16(cd, p + 32);
    const nameBytes = cd.subarray(p + 46, p + 46 + nlen);
    let name = decodeName(nameBytes, !!(flags & 0x800));
    let x = p + 46 + nlen;
    const xend = x + xlen;
    while (x + 4 <= xend) {
      const id = u16(cd, x), len = u16(cd, x + 2), d = x + 4;
      if (id === 0x0001) {   // ZIP64 の大きさ・位置
        let q = d;
        if (usize === 0xffffffff) { usize = u64(cd, q); q += 8; }
        if (csize === 0xffffffff) { csize = u64(cd, q); q += 8; }
        if (lho === 0xffffffff) { lho = u64(cd, q); q += 8; }
      } else if (id === 0x7075 && len > 5) {   // Info-ZIP の UTF-8 ファイル名
        name = new TextDecoder("utf-8").decode(cd.subarray(d + 5, d + len));
      }
      x = d + len;
    }
    const dir = name.endsWith("/") || name.endsWith("\\");
    const enc = !!(flags & 1);
    if (enc) encrypted = true;
    if (!dir && (enc || (method !== 0 && method !== 8))) needLib = true;
    const crc = u32(cd, p + 16);
    const off = lho + delta;
    entries.push({
      path: cleanPath(name), dir, size: usize, csize, mtime: dosTime(u16(cd, p + 12), u16(cd, p + 14)), encrypted: enc,
      read: async () => {
        const lh = await bytesOf(blob, off, off + 30);
        if (u32(lh, 0) !== 0x04034b50) throw new Error("ZIP のデータが壊れています");
        const start = off + 30 + u16(lh, 26) + u16(lh, 28);
        const raw = blob.slice(start, start + csize);
        if (method === 0) return raw;
        const out = await inflate(raw, "deflate-raw");
        if (crc32(out) !== crc) throw new Error("展開したデータが壊れています（CRC が一致しません）");
        return new Blob([out]);
      },
    });
    p = x + clen;
  }
  if (!entries.length && count) throw new Error("ZIP の目次を読めません");
  if (needLib || !canInflate()) { const err = new Error("libarchive が必要"); err.needLib = true; err.encrypted = encrypted; throw err; }
  return { format: "ZIP", entries, encrypted: false };
}

/* ------------------------------------------------------------------ GZ / TAR */

async function openGz(blob, name) {
  const out = await inflate(blob, "gzip");
  if (looksTar(out)) return openTar(out, "TAR + GZIP");
  const h = await bytesOf(blob, 0, 1024);
  let inner = String(name || "file").replace(/\.(gz|gzip)$/i, "").replace(/\.tgz$/i, ".tar") || "file";
  if (h[3] & 0x08) {   // 元のファイル名が入っている
    let o = 10;
    if (h[3] & 0x04) o += 2 + u16(h, 10);
    const z = h.indexOf(0, o);
    if (z > o) inner = decodeName(h.subarray(o, z));
  }
  return { format: "GZIP", entries: [{ path: cleanPath(inner) || "file", dir: false, size: out.length, mtime: u32(h, 4) ? new Date(u32(h, 4) * 1000) : null, encrypted: false, read: async () => new Blob([out]) }], encrypted: false };
}
function looksTar(b) {
  if (b.length < 512) return false;
  if (String.fromCharCode(...b.subarray(257, 262)) === "ustar") return true;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : b[i];
  const rec = parseInt(new TextDecoder("latin1").decode(b.subarray(148, 156)).replace(/[^0-7]/g, ""), 8);
  return rec === sum && b[0] !== 0;
}
function tarNum(b, o, len) {
  if (b[o] & 0x80) { let v = 0; for (let i = 1; i < len; i++) v = v * 256 + b[o + i]; return v; }   // 8GB を超える大きさ（base-256）
  const s = new TextDecoder("latin1").decode(b.subarray(o, o + len)).replace(/[^0-7]/g, "");
  return s ? parseInt(s, 8) : 0;
}
const cstr = (b, o, len) => { const s = b.subarray(o, o + len); const z = s.indexOf(0); return z < 0 ? s : s.subarray(0, z); };
function openTar(b, format) {
  const entries = [];
  let p = 0, longName = null, paxPath = null;
  while (p + 512 <= b.length) {
    if (b.subarray(p, p + 512).every(x => x === 0)) break;
    const type = String.fromCharCode(b[p + 156] || 48);
    const size = tarNum(b, p + 124, 12);
    const data = p + 512;
    const next = data + Math.ceil(size / 512) * 512;
    if (type === "L") { longName = decodeName(cstr(b, data, size)); p = next; continue; }
    if (type === "x") {   // pax：長い名前・UTF-8 の名前
      const txt = new TextDecoder("utf-8").decode(b.subarray(data, data + size));
      const m = txt.match(/(?:^|\n)\d+ path=([^\n]*)/);
      if (m) paxPath = m[1];
      p = next; continue;
    }
    if (type === "g" || type === "K") { p = next; continue; }
    let name = decodeName(cstr(b, p, 100));
    const prefix = String.fromCharCode(...b.subarray(p + 257, p + 262)) === "ustar" ? decodeName(cstr(b, p + 345, 155)) : "";
    if (prefix) name = prefix + "/" + name;
    if (longName) name = longName;
    if (paxPath) name = paxPath;
    longName = paxPath = null;
    const dir = type === "5" || name.endsWith("/");
    if (type === "0" || type === "\0" || type === "7" || dir) {
      const start = data, end = data + size;
      entries.push({ path: cleanPath(name), dir, size: dir ? 0 : size, mtime: new Date(tarNum(b, p + 136, 12) * 1000), encrypted: false, read: async () => new Blob([b.subarray(start, end)]) });
    }
    p = next;
  }
  return { format, entries, encrypted: false };
}

/* ------------------------------------------------------------------ LZH（-lh0- / -lh5- / -lh6- / -lh7-） */

function openLzh(b, start, format) {
  const entries = [];
  let p = start;
  while (p < b.length && b[p] !== 0) {
    if (!isLzhHeader(b, p)) { if (entries.length) break; throw new Error("LZH のヘッダーを読めません"); }
    const method = String.fromCharCode(...b.subarray(p + 2, p + 7));
    const level = b[p + 20];
    let csize = u32(b, p + 7);
    const osize = u32(b, p + 11);
    let mtime = null, name = "", dirName = "", data, crc = null;
    const readExt = (q, firstSize) => {   // 拡張ヘッダー（ファイル名・フォルダ名・日時）
      let sz = firstSize, total = 0;
      while (sz > 0 && q + sz <= b.length) {
        const type = b[q], d = b.subarray(q + 1, q + sz - 2);
        if (type === 0x01) name = decodeLzhName(d);
        else if (type === 0x02) dirName = decodeLzhName(d);
        else if (type === 0x54 && d.length >= 4) mtime = new Date(u32(d, 0) * 1000);
        else if (type === 0x41 && d.length >= 16) { const ft = u32(d, 8) + u32(d, 12) * 4294967296; if (ft) mtime = new Date(ft / 10000 - 11644473600000); }
        total += sz; q += sz; sz = u16(b, q - 2);
      }
      return total;
    };
    if (level === 0 || level === 1) {
      const hsize = b[p];
      const nlen = b[p + 21];
      name = decodeLzhName(b.subarray(p + 22, p + 22 + nlen));
      crc = u16(b, p + 22 + nlen);
      mtime = dosTime(u16(b, p + 15), u16(b, p + 17));
      let q = p + hsize + 2;
      if (level === 1) { const ext = readExt(q, u16(b, q - 2)); q += ext; csize -= ext; }
      data = q;
    } else {
      const hsize = u16(b, p);
      mtime = new Date(u32(b, p + 15) * 1000);
      crc = u16(b, p + 21);
      readExt(p + 26, u16(b, p + 24));
      data = p + hsize;
    }
    const path = cleanPath((dirName ? dirName + "/" : "") + name);
    const dir = method === "-lhd-";
    const s = data, cs = csize;
    if (path) entries.push({
      path, dir, size: dir ? 0 : osize, csize, mtime, encrypted: false,
      read: async () => {
        const src = b.subarray(s, s + cs);
        let out;
        if (method === "-lh0-" || method === "-lz4-") out = src;
        else if (method === "-lh5-") out = lhDecode(src, osize, 13);
        else if (method === "-lh6-") out = lhDecode(src, osize, 15);
        else if (method === "-lh7-") out = lhDecode(src, osize, 16);
        else throw new Error(`この圧縮方式（${method}）には対応していません`);
        if (crc != null && crc16(out) !== crc) throw new Error("展開したデータが壊れています（CRC が一致しません）");
        return new Blob([out]);
      },
    });
    p = data + csize;
  }
  if (!entries.length) throw new Error("LZH の中身が見つかりません");
  return { format, entries, encrypted: false };
}
function decodeLzhName(bytes) {
  const c = Uint8Array.from(bytes, x => (x === 0xff ? 0x2f : x));   // 0xFF はフォルダの区切り
  return decodeName(c).replace(/\\/g, "/");
}
let CRC16 = null;
function crc16(d) {
  if (!CRC16) { CRC16 = new Uint16Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xA001 ^ (c >>> 1) : c >>> 1; CRC16[n] = c; } }
  let crc = 0;
  for (let i = 0; i < d.length; i++) crc = CRC16[(crc ^ d[i]) & 255] ^ (crc >>> 8);
  return crc;
}
/** LHA の静的ハフマン＋スライド辞書（-lh5- / -lh6- / -lh7-） */
export function lhDecode(src, osize, dicbit) {
  const NC = 510, NT = 19, TBIT = 5, CBIT = 9;
  const np = dicbit + 1, pbit = dicbit === 13 ? 4 : 5;
  const out = new Uint8Array(osize);
  let buf = 0, cnt = 0, ip = 0;
  const fill = () => { while (cnt <= 24) { buf = ((buf << 8) | (ip < src.length ? src[ip] : 0)) >>> 0; ip++; cnt += 8; } };
  const peek = n => { fill(); return (buf >>> (cnt - n)) & ((1 << n) - 1); };
  const skip = n => { cnt -= n; };
  const get = n => { if (!n) return 0; const v = peek(n); cnt -= n; return v; };
  const table = lens => {   // 正準ハフマン符号の表
    const count = new Uint16Array(17), sym = [];
    for (let l = 1; l <= 16; l++) for (let s = 0; s < lens.length; s++) if (lens[s] === l) { count[l]++; sym.push(s); }
    return { count, sym };
  };
  const decode = t => {
    if (t.single != null) return t.single;
    const v = peek(16);
    let code = 0, first = 0, index = 0;
    for (let l = 1; l <= 16; l++) {
      code = (v >>> (16 - l)) & ((1 << l) - 1);
      const c = t.count[l];
      if (code - first < c) { skip(l); return t.sym[index + code - first]; }
      index += c; first = (first + c) << 1;
    }
    throw new Error("LZH のデータが壊れています");
  };
  const readPt = (nn, nbit, special) => {
    const n = get(nbit);
    if (n === 0) { const c = get(nbit); return { single: c }; }
    const lens = new Uint8Array(nn);
    let i = 0;
    while (i < n && i < nn) {
      let c = peek(3);
      if (c === 7) { const v = peek(16); let mask = 1 << 12; while (mask & v) { mask >>= 1; c++; } skip(c - 3); } else skip(3);
      lens[i++] = c;
      if (i === special) { let z = get(2); while (z-- > 0 && i < nn) lens[i++] = 0; }
    }
    return table(lens);
  };
  const readC = pt => {
    const n = get(CBIT);
    if (n === 0) return { single: get(CBIT) };
    const lens = new Uint8Array(NC);
    let i = 0;
    while (i < n && i < NC) {
      let c = decode(pt);
      if (c <= 2) {
        c = c === 0 ? 1 : c === 1 ? get(4) + 3 : get(CBIT) + 20;
        while (c-- > 0 && i < NC) lens[i++] = 0;
      } else lens[i++] = c - 2;
    }
    return table(lens);
  };
  let pos = 0, blk = 0, cT = null, pT = null;
  while (pos < osize) {
    if (blk === 0) {
      blk = get(16);
      const pt = readPt(NT, TBIT, 3);
      cT = readC(pt);
      pT = readPt(np, pbit, -1);
      if (blk === 0) throw new Error("LZH のデータが壊れています");
    }
    blk--;
    const c = decode(cT);
    if (c < 256) { out[pos++] = c; continue; }
    let len = c - 253;   // c - 256 + 3
    let d = decode(pT);
    if (d !== 0) d = (1 << (d - 1)) + get(d - 1);
    let from = pos - d - 1;
    while (len-- > 0 && pos < osize) { out[pos++] = from < 0 ? 0x20 : out[from]; from++; }   // 辞書の初期値は空白
  }
  return out;
}

/* ------------------------------------------------------------------ RAR・7z など（libarchive） */

async function openWithLibarchive(blob, kind, load) {
  const { Archive } = await load();
  let a;
  try { a = await Archive.open(blob instanceof File ? blob : new File([blob], "archive")); }
  catch (e) { throw new Error(kind === "exe" ? "この EXE は自己解凍形式の圧縮ファイルではないため、中身を取り出せません（インストーラーなど）" : "この形式は読めません（壊れているか、対応していない形式です）"); }
  let list;
  try { list = await a.getFilesArray(); }
  catch (e) { throw new Error(kind === "exe" ? "この EXE は自己解凍形式の圧縮ファイルではないため、中身を取り出せません（インストーラーなど）" : "中身の一覧を読めませんでした（壊れているか、対応していない形式です）"); }
  if (!list.length) throw new Error(kind === "exe" ? "この EXE は自己解凍形式の圧縮ファイルではないため、中身を取り出せません（インストーラーなど）" : "中身が見つかりませんでした（壊れているか、対応していない形式です）");
  let encrypted = false;
  try { encrypted = !!(await a.hasEncryptedData()); } catch { /* 判定できないだけ */ }
  const names = { rar: "RAR", "7z": "7z", cab: "CAB", bz2: "TAR + BZIP2", xz: "TAR + XZ", exe: "自己解凍 EXE", zip: "ZIP", gz: "GZIP" };
  const src = blob instanceof File ? blob : new File([blob], "archive");
  const files = list.map(x => x.file);
  const entries = list.map(({ file, path }, i) => ({
    path: cleanPath((path || "") + (file.name || "")), dir: false, size: file.size || 0, mtime: file.lastModified ? new Date(file.lastModified) : null, encrypted,
    read: async () => {
      try { return await files[i].extract(); }
      catch (e) {
        const m = String((e && e.message) || e);
        if (kind !== "zip" && /encrypt|block header size|passphrase/i.test(m)) throw new Error("パスワード付き（暗号化）の RAR・7z には対応していません。ZIP のパスワードには対応しています");
        throw new Error(encrypted ? "パスワードが違うか、取り出せませんでした" : "取り出せませんでした（壊れている可能性があります）");
      }
    },
  }));
  /* パスワード：開き直して、パスワードを設定してから一覧を取り直す（RAR・7z は、この順でないと取り出せない） */
  const setPassword = async pw => {
    const b = await Archive.open(src);
    await b.usePassword(pw);
    const l2 = await b.getFilesArray();
    l2.forEach((x, i) => { if (i < files.length) files[i] = x.file; });
    a = b;
  };
  return { format: names[kind] || "圧縮ファイル", entries, encrypted, setPassword, close: () => { try { a.close && a.close(); } catch { /* */ } } };
}

/* ------------------------------------------------------------------ 保存用の ZIP を作る（無圧縮・UTF-8 名） */

export async function makeZip(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let off = 0;
  const now = new Date();
  const dt = ((now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1)) & 0xffff, dd = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer());
    const name = enc.encode(cleanPath(f.path));
    const crc = crc32(data);
    if (off + data.length > 0xfffffff0) throw new Error("まとめて保存できるのは、合計 4GB までです");
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dt, true); lh.setUint16(12, dd, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dt, true); ch.setUint16(14, dd, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), name);
    off += 30 + name.length + data.length;
  }
  const cdSize = central.reduce((n, x) => n + x.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}
