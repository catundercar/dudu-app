/**
 * Zero-dependency ISO/IEC 18004 QR Code encoder (Byte mode, Versions 1–10,
 * Reed-Solomon GF(256) ECC Levels M & L) and crisp SVG path renderer.
 */

import { QR_COLORS } from '../../styles/themePalettes.js';

export type QrEcLevel = 'L' | 'M';

export interface QrMatrixResult {
  version: number;
  size: number;
  ecLevel: QrEcLevel;
  mask: number;
  modules: boolean[][];
}

export interface QrSvgOptions {
  size?: number;
  quietZone?: number;
  fgColor?: string;
  bgColor?: string;
}

interface VersionBlockSpec {
  ecCodewordsPerBlock: number;
  g1Blocks: number;
  g1DataCodewords: number;
  g2Blocks: number;
  g2DataCodewords: number;
}

// ISO/IEC 18004 Table 9 — Versions 1..10 block structure
const EC_SPECS: Record<QrEcLevel, readonly VersionBlockSpec[]> = {
  // Index 0 unused; 1..10 correspond to QR Version 1..10
  M: [
    { ecCodewordsPerBlock: 0, g1Blocks: 0, g1DataCodewords: 0, g2Blocks: 0, g2DataCodewords: 0 },
    { ecCodewordsPerBlock: 10, g1Blocks: 1, g1DataCodewords: 16, g2Blocks: 0, g2DataCodewords: 0 }, // V1 (26)
    { ecCodewordsPerBlock: 16, g1Blocks: 1, g1DataCodewords: 28, g2Blocks: 0, g2DataCodewords: 0 }, // V2 (44)
    { ecCodewordsPerBlock: 26, g1Blocks: 1, g1DataCodewords: 44, g2Blocks: 0, g2DataCodewords: 0 }, // V3 (70)
    { ecCodewordsPerBlock: 18, g1Blocks: 2, g1DataCodewords: 32, g2Blocks: 0, g2DataCodewords: 0 }, // V4 (100)
    { ecCodewordsPerBlock: 24, g1Blocks: 2, g1DataCodewords: 43, g2Blocks: 0, g2DataCodewords: 0 }, // V5 (134)
    { ecCodewordsPerBlock: 16, g1Blocks: 4, g1DataCodewords: 27, g2Blocks: 0, g2DataCodewords: 0 }, // V6 (172)
    { ecCodewordsPerBlock: 18, g1Blocks: 4, g1DataCodewords: 31, g2Blocks: 0, g2DataCodewords: 0 }, // V7 (196)
    { ecCodewordsPerBlock: 22, g1Blocks: 2, g1DataCodewords: 38, g2Blocks: 2, g2DataCodewords: 39 }, // V8 (242)
    { ecCodewordsPerBlock: 22, g1Blocks: 3, g1DataCodewords: 36, g2Blocks: 2, g2DataCodewords: 37 }, // V9 (292)
    { ecCodewordsPerBlock: 26, g1Blocks: 4, g1DataCodewords: 43, g2Blocks: 1, g2DataCodewords: 44 }, // V10 (346)
  ],
  L: [
    { ecCodewordsPerBlock: 0, g1Blocks: 0, g1DataCodewords: 0, g2Blocks: 0, g2DataCodewords: 0 },
    { ecCodewordsPerBlock: 7, g1Blocks: 1, g1DataCodewords: 19, g2Blocks: 0, g2DataCodewords: 0 }, // V1 (26)
    { ecCodewordsPerBlock: 10, g1Blocks: 1, g1DataCodewords: 34, g2Blocks: 0, g2DataCodewords: 0 }, // V2 (44)
    { ecCodewordsPerBlock: 15, g1Blocks: 1, g1DataCodewords: 55, g2Blocks: 0, g2DataCodewords: 0 }, // V3 (70)
    { ecCodewordsPerBlock: 20, g1Blocks: 1, g1DataCodewords: 80, g2Blocks: 0, g2DataCodewords: 0 }, // V4 (100)
    { ecCodewordsPerBlock: 26, g1Blocks: 1, g1DataCodewords: 108, g2Blocks: 0, g2DataCodewords: 0 }, // V5 (134)
    { ecCodewordsPerBlock: 18, g1Blocks: 2, g1DataCodewords: 68, g2Blocks: 0, g2DataCodewords: 0 }, // V6 (172)
    { ecCodewordsPerBlock: 20, g1Blocks: 2, g1DataCodewords: 78, g2Blocks: 0, g2DataCodewords: 0 }, // V7 (196)
    { ecCodewordsPerBlock: 24, g1Blocks: 2, g1DataCodewords: 97, g2Blocks: 0, g2DataCodewords: 0 }, // V8 (242)
    { ecCodewordsPerBlock: 30, g1Blocks: 2, g1DataCodewords: 116, g2Blocks: 0, g2DataCodewords: 0 }, // V9 (292)
    { ecCodewordsPerBlock: 18, g1Blocks: 2, g1DataCodewords: 68, g2Blocks: 2, g2DataCodewords: 69 }, // V10 (346)
  ],
};

// Alignment pattern center coordinates for Versions 1..10
const ALIGNMENT_CENTERS: readonly (readonly number[])[] = [
  [],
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
];

// GF(256) lookup tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let val = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = val;
    GF_EXP[i + 255] = val;
    GF_LOG[val] = i;
    val <<= 1;
    if (val & 0x100) {
      val ^= 0x11d;
    }
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  const gen = rsGeneratorPoly(ecLen);
  const rem = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const lead = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecLen - 1] = 0;
    if (lead !== 0) {
      for (let j = 0; j < ecLen; j++) {
        rem[j] ^= gfMul(gen[j + 1], lead);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec: VersionBlockSpec): number {
  return spec.g1Blocks * spec.g1DataCodewords + spec.g2Blocks * spec.g2DataCodewords;
}

function byteModeCountBits(version: number): number {
  return version <= 9 ? 8 : 16;
}

function chooseVersionAndEc(byteLength: number, preferredEc: QrEcLevel): { version: number; ecLevel: QrEcLevel } {
  const order: QrEcLevel[] = preferredEc === 'M' ? ['M', 'L'] : ['L'];
  for (const ecLevel of order) {
    for (let version = 1; version <= 10; version++) {
      const spec = EC_SPECS[ecLevel][version];
      const capacityBits = totalDataCodewords(spec) * 8;
      const neededBits = 4 + byteModeCountBits(version) + byteLength * 8;
      if (neededBits <= capacityBits) {
        return { version, ecLevel };
      }
    }
  }
  throw new RangeError(`QR payload too long for Versions 1–10 (${byteLength} UTF-8 bytes; max 271)`);
}

function buildDataCodewords(bytes: Uint8Array, version: number, spec: VersionBlockSpec): Uint8Array {
  const targetCodewords = totalDataCodewords(spec);
  const targetBits = targetCodewords * 8;
  const bits: number[] = [];

  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode indicator: Byte mode = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, byteModeCountBits(version));
  for (let i = 0; i < bytes.length; i++) {
    pushBits(bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, targetBits - bits.length);
  pushBits(0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(targetCodewords);
  const filledBytes = bits.length >>> 3;
  for (let i = 0; i < filledBytes; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j];
    }
    out[i] = b;
  }

  // Alternating pad bytes 0xEC, 0x11
  const pads = [0xec, 0x11];
  for (let i = filledBytes; i < targetCodewords; i++) {
    out[i] = pads[(i - filledBytes) & 1];
  }

  return out;
}

function interleaveWithEcc(dataCodewords: Uint8Array, spec: VersionBlockSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (let i = 0; i < spec.g1Blocks; i++) {
    const slice = dataCodewords.subarray(offset, offset + spec.g1DataCodewords);
    offset += spec.g1DataCodewords;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < spec.g2Blocks; i++) {
    const slice = dataCodewords.subarray(offset, offset + spec.g2DataCodewords);
    offset += spec.g2DataCodewords;
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, spec.ecCodewordsPerBlock));
  }

  const totalBlocks = dataBlocks.length;
  const maxDataLen = Math.max(spec.g1DataCodewords, spec.g2DataCodewords);
  const totalOut = dataCodewords.length + totalBlocks * spec.ecCodewordsPerBlock;
  const result = new Uint8Array(totalOut);
  let pos = 0;

  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < totalBlocks; b++) {
      if (col < dataBlocks[b].length) {
        result[pos++] = dataBlocks[b][col];
      }
    }
  }
  for (let col = 0; col < spec.ecCodewordsPerBlock; col++) {
    for (let b = 0; b < totalBlocks; b++) {
      result[pos++] = ecBlocks[b][col];
    }
  }

  return result;
}

function drawFunctionPatterns(
  version: number,
  size: number,
  modules: boolean[][],
  isFunction: boolean[][],
): void {
  const setFunc = (row: number, col: number, dark: boolean) => {
    if (row < 0 || row >= size || col < 0 || col >= size) return;
    modules[row][col] = dark;
    isFunction[row][col] = true;
  };

  // Finder patterns + 1-module white separators at three corners
  const drawFinder = (top: number, left: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunc(6, i, i % 2 === 0);
    setFunc(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version];
  for (const cr of centers) {
    for (const cc of centers) {
      const overlapsFinder =
        (cr === 6 && cc === 6) ||
        (cr === 6 && cc === size - 7) ||
        (cr === size - 7 && cc === 6);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // Dark module + reserve format info modules
  setFunc(size - 8, 8, true);
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      if (!isFunction[i][8]) setFunc(i, 8, false);
      if (!isFunction[8][i]) setFunc(8, i, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(size - 1 - i, 8, false);
  }

  // Version info blocks (Versions 7..10): BCH(18, 6) with generator 0x1F25
  if (version >= 7) {
    let rem = version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) {
        rem ^= 0x1f25 << (i - 12);
      }
    }
    const bits18 = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = Boolean((bits18 >>> i) & 1);
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(a, b, dark);
      setFunc(b, a, dark);
    }
  }
}

function drawFormatBits(ecLevel: QrEcLevel, mask: number, size: number, modules: boolean[][]): void {
  // Format EC indicator: L = 01 (1), M = 00 (0)
  const ecBits = ecLevel === 'L' ? 0b01 : 0b00;
  const data5 = (ecBits << 3) | mask;
  let rem = data5 << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  const bits15 = ((data5 << 10) | rem) ^ 0x5412;
  const bit = (i: number) => Boolean((bits15 >>> i) & 1);

  // Copy 1 around top-left finder
  for (let i = 0; i <= 5; i++) modules[i][8] = bit(i);
  modules[7][8] = bit(6);
  modules[8][8] = bit(7);
  modules[8][7] = bit(8);
  for (let i = 9; i <= 14; i++) modules[8][14 - i] = bit(i);

  // Copy 2 under top-right & beside bottom-left finders
  for (let i = 0; i <= 7; i++) modules[8][size - 1 - i] = bit(i);
  for (let i = 8; i <= 14; i++) modules[size - 15 + i][8] = bit(i);
  modules[size - 8][8] = true;
}

function maskCondition(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function computePenaltyScore(modules: boolean[][]): number {
  const n = modules.length;
  let score = 0;

  // Rule 1: runs of >=5 same-color modules in rows and cols
  for (let r = 0; r < n; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) score += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) score += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of identical modules
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const color = modules[r][c];
      if (
        color === modules[r][c + 1] &&
        color === modules[r + 1][c] &&
        color === modules[r + 1][c + 1]
      ) {
        score += 3;
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like patterns preceded or followed by 4 light modules
  const isFinderRunAt = (line: boolean[], idx: number): boolean => {
    const core =
      line[idx] &&
      !line[idx + 1] &&
      line[idx + 2] &&
      line[idx + 3] &&
      line[idx + 4] &&
      !line[idx + 5] &&
      line[idx + 6];
    if (!core) return false;
    const leftWhite =
      idx >= 4 && !line[idx - 1] && !line[idx - 2] && !line[idx - 3] && !line[idx - 4];
    const rightWhite =
      idx + 10 < line.length &&
      !line[idx + 7] &&
      !line[idx + 8] &&
      !line[idx + 9] &&
      !line[idx + 10];
    return leftWhite || rightWhite;
  };

  for (let r = 0; r < n; r++) {
    const rowLine = modules[r];
    for (let i = 0; i <= n - 7; i++) {
      if (isFinderRunAt(rowLine, i)) score += 40;
    }
  }
  for (let c = 0; c < n; c++) {
    const colLine = modules.map((row) => row[c]);
    for (let i = 0; i <= n - 7; i++) {
      if (isFinderRunAt(colLine, i)) score += 40;
    }
  }

  // Rule 4: dark/light balance
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) darkCount++;
    }
  }
  const total = n * n;
  const k = Math.ceil(Math.abs(darkCount * 20 - total * 10) / total) - 1;
  if (k > 0) {
    score += k * 10;
  }

  return score;
}

export function encodeQrMatrix(text: string, preferredEc: QrEcLevel = 'M'): QrMatrixResult {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const { version, ecLevel } = chooseVersionAndEc(bytes.length, preferredEc);
  const spec = EC_SPECS[ecLevel][version];
  const size = 17 + version * 4;

  const dataCw = buildDataCodewords(bytes, version, spec);
  const allCodewords = interleaveWithEcc(dataCw, spec);

  const baseModules: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const isFunction: boolean[][] = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  drawFunctionPatterns(version, size, baseModules, isFunction);

  // Place interleaved bits in upward/downward 2-column zig-zag
  let bitIdx = 0;
  const totalBits = allCodewords.length * 8;
  let upward = true;

  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol = 5; // Skip vertical timing column
    }
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = rightCol - dx;
        if (!isFunction[row][col]) {
          let dark = false;
          if (bitIdx < totalBits) {
            dark = Boolean((allCodewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1);
            bitIdx++;
          }
          baseModules[row][col] = dark;
        }
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 masks and pick lowest penalty
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestGrid: boolean[][] = baseModules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row, r) =>
      row.map((cell, c) => (!isFunction[r][c] && maskCondition(mask, r, c) ? !cell : cell)),
    );
    drawFormatBits(ecLevel, mask, size, candidate);
    const penalty = computePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  return {
    version,
    size,
    ecLevel,
    mask: bestMask,
    modules: bestGrid,
  };
}

export function buildQrSvgPath(
  modules: boolean[][],
  quietZone = 4,
): { viewBoxSize: number; pathData: string } {
  const n = modules.length;
  const pad = Math.max(0, Math.floor(quietZone));
  const parts: string[] = [];

  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (modules[r][c]) {
        parts.push(`M${c + pad} ${r + pad}h1v1h-1z`);
      }
    }
  }

  return {
    viewBoxSize: n + pad * 2,
    pathData: parts.join(''),
  };
}

export function renderQrSvg(text: string, options?: QrSvgOptions): string {
  const px = options?.size ?? 192;
  const quietZone = options?.quietZone ?? 4;
  const fg = options?.fgColor ?? QR_COLORS.fg;
  const bg = options?.bgColor ?? QR_COLORS.bg;

  const matrix = encodeQrMatrix(text);
  const { viewBoxSize, pathData } = buildQrSvgPath(matrix.modules, quietZone);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" shape-rendering="crispEdges" role="img" aria-label="QR Code">`,
    `<rect width="${viewBoxSize}" height="${viewBoxSize}" fill="${bg}"/>`,
    `<path d="${pathData}" fill="${fg}"/>`,
    `</svg>`,
  ].join('');
}
