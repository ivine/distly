import { deflateRawSync, deflateSync, gzipSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function makeStoredZip(files: Record<string, Buffer>, compress = false): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, 'utf8');
    const method = compress ? 8 : 0;
    const data = compress ? deflateRawSync(content) : content;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc32(content), 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    const local = Buffer.concat([lh, nameBuf, data]);
    locals.push(local);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc32(content), 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(content.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([ch, nameBuf]));
    offset += local.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(centrals.length, 8);
  end.writeUInt16LE(centrals.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

export function buildAxmlManifest(attrs: { package?: string; versionName?: string; versionCode?: number }): Buffer {
  const strings = ['manifest', 'package', 'versionName', 'versionCode', 'http://schemas.android.com/apk/res/android'];
  if (attrs.package) strings.push(attrs.package);
  if (attrs.versionName) strings.push(attrs.versionName);
  if (attrs.versionCode !== undefined) strings.push('android');
  const idxOf = (s: string) => strings.indexOf(s);

  const encoded: Buffer[] = [];
  const offsets: number[] = [];
  let pos = 0;
  for (const s of strings) {
    const u16 = Buffer.alloc(2);
    u16.writeUInt16LE(s.length, 0);
    const body = Buffer.from(s, 'utf16le');
    const term = Buffer.alloc(2);
    const raw = Buffer.concat([u16, body, term]);
    const pad = Buffer.alloc(align4(raw.length) - raw.length);
    offsets.push(pos);
    encoded.push(raw, pad);
    pos += raw.length + pad.length;
  }
  const strData = Buffer.concat(encoded);
  const poolHeaderSize = 28 + strings.length * 4;
  const poolSize = poolHeaderSize + strData.length;
  const pool = Buffer.alloc(poolHeaderSize);
  pool.writeUInt16LE(0x0001, 0);
  pool.writeUInt16LE(28, 2);
  pool.writeUInt32LE(poolSize, 4);
  pool.writeUInt32LE(strings.length, 8);
  pool.writeUInt32LE(0, 12);
  pool.writeUInt32LE(0, 16); // UTF-16
  pool.writeUInt32LE(poolHeaderSize, 20);
  pool.writeUInt32LE(0, 24);
  for (let i = 0; i < strings.length; i++) pool.writeUInt32LE(offsets[i], 28 + i * 4);
  const poolFull = Buffer.concat([pool, strData]);

  const list: { name: string; raw?: string; intVal?: number }[] = [];
  if (attrs.package !== undefined) list.push({ name: 'package', raw: attrs.package });
  if (attrs.versionName !== undefined) list.push({ name: 'versionName', raw: attrs.versionName });
  if (attrs.versionCode !== undefined) list.push({ name: 'versionCode', intVal: attrs.versionCode });

  const elemSize = 36 + list.length * 20;
  const el = Buffer.alloc(elemSize);
  el.writeUInt16LE(0x0182, 0);
  el.writeUInt16LE(36, 2);
  el.writeUInt32LE(elemSize, 4);
  el.writeUInt32LE(1, 8);
  el.writeUInt32LE(0xffffffff, 12);
  el.writeUInt32LE(0xffffffff, 16);
  el.writeUInt32LE(idxOf('manifest'), 20);
  el.writeUInt16LE(20, 24);
  el.writeUInt16LE(20, 26);
  el.writeUInt16LE(list.length, 28);
  list.forEach((a, i) => {
    const p = 36 + i * 20;
    el.writeUInt32LE(idxOf('http://schemas.android.com/apk/res/android'), p);
    el.writeUInt32LE(idxOf(a.name), p + 4);
    if (a.raw !== undefined) {
      el.writeUInt32LE(idxOf(a.raw), p + 8);
      el.writeUInt16LE(8, p + 12);
      el.writeUInt8(0x03, p + 15);
      el.writeUInt32LE(idxOf(a.raw), p + 16);
    } else {
      el.writeUInt32LE(0xffffffff, p + 8);
      el.writeUInt16LE(8, p + 12);
      el.writeUInt8(0x10, p + 15);
      el.writeUInt32LE(a.intVal!, p + 16);
    }
  });

  const total = 8 + poolFull.length + el.length;
  const xml = Buffer.alloc(8);
  xml.writeUInt16LE(0x0003, 0);
  xml.writeUInt16LE(8, 2);
  xml.writeUInt32LE(total, 4);
  return Buffer.concat([xml, poolFull, el]);
}

export function buildCpioNewc(entries: Record<string, Buffer>): Buffer {
  const chunks: Buffer[] = [];
  let ino = 1;
  const emit = (name: string, data: Buffer, mode = 0o100644) => {
    const nameBuf = Buffer.from(name + '\0', 'utf8');
    const fields = [
      '070701',
      ino.toString(16).padStart(8, '0'),
      mode.toString(16).padStart(8, '0'),
      '00000000', '00000000', '00000001', '00000000',
      data.length.toString(16).padStart(8, '0'),
      '00000000', '00000000', '00000000', '00000000',
      nameBuf.length.toString(16).padStart(8, '0'),
      '00000000',
    ].join('');
    const header = Buffer.from(fields, 'ascii');
    const namePad = Buffer.alloc(align4(110 + nameBuf.length) - 110 - nameBuf.length);
    const dataPad = Buffer.alloc(align4(data.length) - data.length);
    chunks.push(header, nameBuf, namePad, data, dataPad);
    ino++;
  };
  for (const [k, v] of Object.entries(entries)) emit(k, v);
  emit('TRAILER!!!', Buffer.alloc(0));
  return Buffer.concat(chunks);
}

export function buildPkg(payloadCpioGz: Buffer): Buffer {
  const toc = `<toc><file><name>Payload</name><data><offset>0</offset><size>${payloadCpioGz.length}</size><length>${payloadCpioGz.length}</length><encoding style="application/x-gzip"/></data></file></toc>`;
  const tocBuf = Buffer.from(toc, 'utf8');
  const tocComp = deflateSync(tocBuf);
  const head = Buffer.alloc(28);
  head.write('xar!', 0, 'ascii');
  head.writeUInt16BE(28, 4);
  head.writeUInt16BE(1, 6);
  head.writeBigUInt64BE(BigInt(tocComp.length), 8);
  head.writeBigUInt64BE(BigInt(tocBuf.length), 16);
  head.writeUInt32BE(0, 24);
  return Buffer.concat([head, tocComp, payloadCpioGz]);
}

export function makeDmgBytes(sizeKb = 64): Buffer {
  const buf = Buffer.alloc(sizeKb * 1024);
  buf.write('koly', sizeKb * 1024 - 512, 'ascii');
  return buf;
}
