function decodeEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function parseXmlPlist(xml: string): unknown {
  const body = xml.replace(/<\?xml[\s\S]*?\?>/g, '').replace(/<!DOCTYPE[\s\S]*?>/g, '');
  const rootMatch = body.match(/<plist[^>]*>([\s\S]*)<\/plist>/);
  const inner = rootMatch ? rootMatch[1] : body;
  const pos = { i: 0 };

  function skipWs() {
    while (pos.i < inner.length && /\s/.test(inner[pos.i])) pos.i++;
  }

  function parseValue(): unknown {
    skipWs();
    if (inner.startsWith('<dict>', pos.i)) {
      pos.i += 6;
      const obj: Record<string, unknown> = {};
      while (true) {
        skipWs();
        if (inner.startsWith('</dict>', pos.i)) {
          pos.i += 7;
          break;
        }
        if (inner.startsWith('<key>', pos.i)) {
          pos.i += 5;
          const end = inner.indexOf('</key>', pos.i);
          const key = decodeEntities(inner.slice(pos.i, end).trim());
          pos.i = end + 6;
          obj[key] = parseValue();
        } else {
          throw new Error('XML plist dict 格式错误');
        }
      }
      return obj;
    }
    if (inner.startsWith('<array>', pos.i)) {
      pos.i += 7;
      const arr: unknown[] = [];
      while (true) {
        skipWs();
        if (inner.startsWith('</array>', pos.i)) {
          pos.i += 8;
          break;
        }
        arr.push(parseValue());
      }
      return arr;
    }
    for (const [tag, val] of [
      ['<true/>', true],
      ['<false/>', false],
    ] as const) {
      if (inner.startsWith(tag, pos.i)) {
        pos.i += tag.length;
        return val;
      }
    }
    const simple = inner.slice(pos.i).match(/^<(string|integer|real|date|data)>([\s\S]*?)<\/\1>/);
    if (simple) {
      pos.i += simple[0].length;
      const raw = decodeEntities(simple[2].trim());
      if (simple[1] === 'integer') return Number(raw);
      if (simple[1] === 'real') return Number(raw);
      if (simple[1] === 'data') return Buffer.from(raw, 'base64');
      return raw;
    }
    throw new Error('无法识别的 XML plist 节点');
  }

  return parseValue();
}
