export function compareVersions(a: string, b: string): number {
  if (a === b) return 0;
  const [mainA, preA] = splitPrerelease(a);
  const [mainB, preB] = splitPrerelease(b);
  const mainCmp = compareNumericSegments(mainA, mainB);
  if (mainCmp !== 0) return mainCmp;
  if (preA === null && preB === null) return 0;
  if (preA === null) return 1;
  if (preB === null) return -1;
  const partsA = preA.split('.');
  const partsB = preB.split('.');
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const pa = partsA[i];
    const pb = partsB[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) {
      const diff = Number(pa) - Number(pb);
      if (diff !== 0) return diff;
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (pa !== pb) {
      return pa < pb ? -1 : 1;
    }
  }
  return 0;
}

export function compareBuildNumbers(a: string, b: string): number {
  if (a === b) return 0;
  const segA = a.split('.');
  const segB = b.split('.');
  if (segA.every((s) => /^\d+$/.test(s)) && segB.every((s) => /^\d+$/.test(s))) {
    for (let i = 0; i < Math.max(segA.length, segB.length); i++) {
      const x = BigInt(segA[i] ?? '0');
      const y = BigInt(segB[i] ?? '0');
      if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }
  const numA = Number(a);
  const numB = Number(b);
  if (!Number.isNaN(numA) && !Number.isNaN(numB) && numA !== numB) return numA < numB ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

export function maxBuildNumber(numbers: string[]): string | null {
  let best: string | null = null;
  for (const n of numbers) {
    if (best === null || compareBuildNumbers(n, best) > 0) best = n;
  }
  return best;
}

export function nextBuildNumber(existing: string[], reserved: Set<string> = new Set()): string {
  const occupied = new Set(existing);
  const pureInts = existing.filter((n) => /^\d+$/.test(n)).map((n) => BigInt(n));
  let next = pureInts.length > 0 ? pureInts.reduce((a, b) => (a > b ? a : b)) + 1n : 1n;
  while (occupied.has(String(next)) || reserved.has(String(next))) {
    next += 1n;
  }
  return String(next);
}

function splitPrerelease(v: string): [string, string | null] {
  const idx = v.indexOf('-');
  if (idx < 0) return [v, null];
  return [v.slice(0, idx), v.slice(idx + 1)];
}

function compareNumericSegments(a: string, b: string): number {
  const sa = a.split('.');
  const sb = b.split('.');
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const xa = sa[i] ?? '0';
    const xb = sb[i] ?? '0';
    if (/^\d+$/.test(xa) && /^\d+$/.test(xb)) {
      const diff = Number(xa) - Number(xb);
      if (diff !== 0) return diff;
    } else if (xa !== xb) {
      return xa < xb ? -1 : 1;
    }
  }
  return 0;
}
