// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Petter André Sjulstad
//
// Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, ECC level L,
// versions 1–12, up to 367 UTF-8 bytes). Generates a single SVG path string so
// share links can be scanned straight from desktop onto a phone without any
// external network request or third-party dependency.

/** Per-version ECC-L table: [dataCodewords, ecCodewordsPerBlock, group1Blocks, group2Blocks]. */
const VERSIONS: readonly (readonly [number, number, number, number])[] = [
  [19, 7, 1, 0],     // V1  (21×21)
  [34, 10, 1, 0],    // V2  (25×25)
  [55, 15, 1, 0],    // V3  (29×29)
  [80, 20, 1, 0],    // V4  (33×33)
  [108, 26, 1, 0],   // V5  (37×37)
  [136, 18, 2, 0],   // V6  (41×41)
  [156, 20, 2, 0],   // V7  (45×45)
  [194, 24, 2, 0],   // V8  (49×49)
  [232, 30, 2, 0],   // V9  (53×53)
  [274, 18, 2, 2],   // V10 (57×57)
  [324, 20, 4, 0],   // V11 (61×61)
  [370, 24, 2, 2],   // V12 (65×65)
];

const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
];

// GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
for (let i = 0, v = 1; i < 255; i++) {
  GF_EXP[i] = v;
  GF_EXP[i + 255] = v;
  GF_LOG[v] = i;
  v = (v << 1) ^ (v & 0x80 ? 0x11d : 0);
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  let gen = new Uint8Array([1]);
  for (let i = 0; i < ecCount; i++) {
    const next = new Uint8Array(gen.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < gen.length; j++) {
      next[j] = next[j]! ^ gen[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(gen[j]!, factor);
    }
    gen = next;
  }
  const rem = new Uint8Array(ecCount);
  for (const byte of data) {
    const lead = byte ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (lead !== 0) {
      for (let i = 0; i < ecCount; i++) rem[i] = rem[i]! ^ gfMul(gen[i + 1]!, lead);
    }
  }
  return rem;
}

function bchFormat(mask: number): number {
  // ECC level L = 01
  const data = (0b01 << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function bchVersion(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) rem ^= 0x1f25 << (i - 12);
  }
  return (version << 12) | rem;
}

function maskBit(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function penalty(grid: Uint8Array, size: number): number {
  let score = 0;
  // Rule 1: runs of 5+ same-color modules in rows and columns.
  for (let r = 0; r < size; r++) {
    let runH = 1, runV = 1;
    for (let c = 1; c < size; c++) {
      if (grid[r * size + c] === grid[r * size + c - 1]) runH++;
      else { if (runH >= 5) score += runH - 2; runH = 1; }
      if (grid[c * size + r] === grid[(c - 1) * size + r]) runV++;
      else { if (runV >= 5) score += runV - 2; runV = 1; }
    }
    if (runH >= 5) score += runH - 2;
    if (runV >= 5) score += runV - 2;
  }
  // Rule 2: 2×2 blocks of identical modules.
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r * size + c];
      if (v === grid[r * size + c + 1] && v === grid[(r + 1) * size + c] && v === grid[(r + 1) * size + c + 1]) score += 3;
    }
  }
  // Rule 4: balance of dark vs light modules.
  let dark = 0;
  for (let i = 0; i < grid.length; i++) dark += grid[i]!;
  score += Math.floor(Math.abs((dark * 100) / grid.length - 50) / 5) * 10;
  return score;
}

export interface QrMatrix {
  readonly size: number;
  readonly modules: Uint8Array;
  readonly path: string;
}

/** Encodes a UTF-8 string (e.g. a share URL) into a scannable QR matrix + SVG path. */
export function encodeQr(text: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(text);
  let version = 0;
  for (let v = 1; v <= VERSIONS.length; v++) {
    const countBits = v <= 9 ? 8 : 16;
    const capacityBits = VERSIONS[v - 1]![0] * 8;
    if (4 + countBits + bytes.length * 8 <= capacityBits) { version = v; break; }
  }
  if (!version) return null;

  const [dataCodewords, ecPerBlock, g1, g2] = VERSIONS[version - 1]!;
  const countBits = version <= 9 ? 8 : 16;

  // Build bit stream: Byte mode (0100), byte length, payload, terminator, pad bytes.
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = dataCodewords * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const pad = [0xec, 0x11];
  for (let p = 0; bits.length < maxBits; p++) pushBits(pad[p & 1]!, 8);

  const codewords = new Uint8Array(dataCodewords);
  for (let i = 0; i < dataCodewords; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]!;
    codewords[i] = b;
  }

  // Split into RS blocks and interleave data + error correction codewords.
  const totalBlocks = g1 + g2;
  const shortLen = Math.floor(dataCodewords / totalBlocks);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < totalBlocks; b++) {
    const len = shortLen + (b >= g1 ? 1 : 0);
    const slice = codewords.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(slice);
    ecBlocks.push(rsRemainder(slice, ecPerBlock));
  }

  const stream: number[] = [];
  const maxBlockLen = shortLen + (g2 > 0 ? 1 : 0);
  for (let i = 0; i < maxBlockLen; i++) {
    for (const block of dataBlocks) if (i < block.length) stream.push(block[i]!);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) stream.push(block[i]!);
  }

  const size = 17 + version * 4;
  const fixed = new Uint8Array(size * size);
  const base = new Uint8Array(size * size);
  const setFixed = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    fixed[r * size + c] = 1;
    base[r * size + c] = dark ? 1 : 0;
  };

  // Finder patterns + separators.
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const inside = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark = inside && (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFixed(top + dr, left + dc, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns.
  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  // Alignment patterns.
  const centers = ALIGNMENT[version - 1]!;
  for (const r of centers) {
    for (const c of centers) {
      if (fixed[r * size + c]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFixed(r + dr, c + dc, dark);
        }
      }
    }
  }

  // Dark module & reserved format info cells.
  setFixed(4 * version + 9, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!fixed[8 * size + i]) setFixed(8, i, false);
      if (!fixed[i * size + 8]) setFixed(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFixed(8, size - 1 - i, false);
    if (i < 7) setFixed(size - 1 - i, 8, false);
  }

  // Version info blocks (versions >= 7).
  if (version >= 7) {
    const bitsV = bchVersion(version);
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((bitsV >>> i) & 1);
      const a = Math.floor(i / 3), b = size - 11 + (i % 3);
      setFixed(a, b, dark);
      setFixed(b, a, dark);
    }
  }

  // Place data bits in upward/downward 2-column zig-zag.
  let bitIndex = 0;
  const totalBits = stream.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc++) {
        const c = right - dc;
        if (fixed[r * size + c]) continue;
        let dark = 0;
        if (bitIndex < totalBits) {
          dark = (stream[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        base[r * size + c] = dark;
      }
    }
  }

  // Pick the lowest-penalty mask.
  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = base;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = new Uint8Array(base);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!fixed[r * size + c] && maskBit(mask, r, c)) candidate[r * size + c] = candidate[r * size + c]! ^ 1;
      }
    }
    const fmt = bchFormat(mask);
    const bit = (k: number) => (fmt >>> k) & 1;
    // Copy 1 (around top-left finder): bits 14..0.
    for (let i = 0; i <= 5; i++) {
      candidate[8 * size + i] = bit(14 - i);
      candidate[i * size + 8] = bit(i);
    }
    candidate[8 * size + 7] = bit(8);
    candidate[8 * size + 8] = bit(7);
    candidate[7 * size + 8] = bit(6);
    // Copy 2 (bottom-left vertical bits 14..8, top-right horizontal bits 7..0).
    for (let i = 0; i < 7; i++) candidate[(size - 1 - i) * size + 8] = bit(14 - i);
    for (let i = 0; i < 8; i++) candidate[8 * size + (size - 8 + i)] = bit(7 - i);
    const score = penalty(candidate, size);
    if (score < bestScore) { bestScore = score; bestMask = mask; bestGrid = candidate; }
  }
  void bestMask;

  // Run-length merge horizontal runs into a compact SVG path.
  const segments: string[] = [];
  for (let r = 0; r < size; r++) {
    let c = 0;
    while (c < size) {
      if (!bestGrid[r * size + c]) { c++; continue; }
      const start = c;
      while (c < size && bestGrid[r * size + c]) c++;
      segments.push(`M${start},${r}h${c - start}v1h-${c - start}z`);
    }
  }
  return { size, modules: bestGrid, path: segments.join("") };
}
