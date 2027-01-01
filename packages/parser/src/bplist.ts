type PlistValue = null | boolean | number | string | Buffer | Date | PlistValue[] | { [key: string]: PlistValue };

function readSizedInt(buf: Buffer, offset: number, size: number): number {
  if (size === 1) return buf.readUInt8(offset);
  if (size === 2) return buf.readUInt16BE(offset);
  if (size === 4) return buf.readUInt32BE(offset);
  if (size === 8) {
    const big = buf.readBigUInt64BE(offset);
    return big > BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : Number(big);
  }
  throw new Error(`不支持的整数宽度: ${size}`);
}

export function parseBinaryPlist(buf: Buffer): unknown {
  if (buf.length < 40 || buf.toString('ascii', 0, 6) !== 'bplist') {
    throw new Error('不是 binary plist');
  }
  const trailer = buf.subarray(buf.length - 32);
  const offsetIntSize = trailer[6];
  const objectRefSize = trailer[7];
  if (![1, 2, 4, 8].includes(offsetIntSize) || ![1, 2, 4, 8].includes(objectRefSize)) {
    throw new Error(`不支持的 plist 宽度: offset=${offsetIntSize} ref=${objectRefSize}`);
  }
  const objectCount = Number(trailer.readBigUInt64BE(8));
  const topObject = Number(trailer.readBigUInt64BE(16));
  const offsetTableOffset = Number(trailer.readBigUInt64BE(24));
  const dataEnd = buf.length - 32;
  if (
    !Number.isSafeInteger(objectCount) || objectCount <= 0 ||
    !Number.isSafeInteger(offsetTableOffset) || offsetTableOffset < 8 ||
    offsetTableOffset + objectCount * offsetIntSize > dataEnd ||
    !Number.isSafeInteger(topObject) || topObject >= objectCount
  ) {
    throw new Error('plist trailer 边界无效');
  }
  const offsets: number[] = [];
  for (let i = 0; i < objectCount; i++) {
    offsets.push(readSizedInt(buf, offsetTableOffset + i * offsetIntSize, offsetIntSize));
  }
  const readRef = (pos: number) => {
    if (pos < 0 || pos + objectRefSize > dataEnd) throw new Error('plist 引用越界');
    const ref = readSizedInt(buf, pos, objectRefSize);
    if (ref >= objectCount) throw new Error('plist 对象引用越界');
    return ref;
  };
  const memo = new Map<number, unknown>();

  function parseObj(index: number): unknown {
    if (memo.has(index)) return memo.get(index);
    const pos = offsets[index];
    if (pos === undefined || pos >= buf.length) throw new Error('plist 对象偏移越界');
    const marker = buf[pos];
    const type = marker >> 4;
    const info = marker & 0xf;
    let result: unknown;
    switch (type) {
      case 0x0:
        result = info === 0x8 ? false : info === 0x9 ? true : null;
        break;
      case 0x1:
        result = readSizedInt(buf, pos + 1, 1 << info);
        break;
      case 0x2:
        result = info === 2 ? buf.readFloatBE(pos + 1) : buf.readDoubleBE(pos + 1);
        break;
      case 0x3:
        result = new Date((buf.readDoubleBE(pos + 1) + 978307200) * 1000);
        break;
      case 0x4:
      case 0x5:
      case 0x6: {
        const [len, headerLen] = readLength(buf, pos, info);
        if (type === 0x4) result = buf.subarray(pos + headerLen, pos + headerLen + len);
        else if (type === 0x5) result = buf.toString('ascii', pos + headerLen, pos + headerLen + len);
        else result = swapUtf16(buf, pos + headerLen, len);
        break;
      }
      case 0x8:
        result = readSizedInt(buf, pos + 1, info + 1);
        break;
      case 0xa:
      case 0xc: {
        const [len, headerLen] = readLength(buf, pos, info);
        const arr: unknown[] = [];
        for (let i = 0; i < len; i++) {
          arr.push(parseObj(readRef(pos + headerLen + i * objectRefSize)));
        }
        result = arr;
        break;
      }
      case 0xd: {
        const [len, headerLen] = readLength(buf, pos, info);
        const obj: Record<string, unknown> = {};
        for (let i = 0; i < len; i++) {
          const key = String(parseObj(readRef(pos + headerLen + i * objectRefSize)));
          const val = parseObj(readRef(pos + headerLen + (len + i) * objectRefSize));
          obj[key] = val;
        }
        result = obj;
        break;
      }
      default:
        throw new Error(`未知 plist 类型 0x${type.toString(16)}`);
    }
    memo.set(index, result);
    return result;
  }

  return parseObj(topObject);
}

function readLength(buf: Buffer, pos: number, info: number): [number, number] {
  if (info < 0xf) return [info, 1];
  const intMarker = buf[pos + 1];
  if (intMarker >> 4 !== 0x1) throw new Error('plist 扩展长度格式错误');
  const intSize = 1 << (intMarker & 0xf);
  return [readSizedInt(buf, pos + 2, intSize), 2 + intSize];
}

function swapUtf16(buf: Buffer, pos: number, len: number): string {
  const raw = Buffer.from(buf.subarray(pos, pos + len * 2));
  raw.swap16();
  return raw.toString('utf16le');
}
