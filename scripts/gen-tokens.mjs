#!/usr/bin/env node
/**
 * Generate & verify `src/styles/tokens.generated.css` from:
 * - `dudu-app` exclusive 4 base palettes (`src/styles/themePalettes.js`)
 * - Shared surface derivation (`src/shared/tokens/surfaces.js`: `tonalSurfaces`, `withAlpha`)
 * - Shared semantic status metadata (`src/shared/tokens/status.js`: `STATUS_META`)
 * - Shared geometric/typography/motion scales (`src/shared/tokens/scales.js`)
 *
 * Usage:
 *   node scripts/gen-tokens.mjs [--apply] [--dry-run] [--json]
 *   node scripts/gen-tokens.mjs --check [--json]
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  APP_RADIUS_EXTENSIONS,
  EASE_CRAFT,
  EMPHASIS_FG,
  FONT_STACKS,
  LIGHTBOX_TOKENS,
  QR_COLORS,
  THEME_CSS_EXTRAS,
  THEME_NAMES,
  THEME_PALETTES,
} from '../src/styles/themePalettes.js';
import { tonalSurfaces, withAlpha } from '../src/shared/tokens/surfaces.js';
import { STATUS_KEYS, STATUS_META, resolveStatusColor } from '../src/shared/tokens/status.js';
import { FONT_SIZE, LINE_HEIGHT, MOTION, RADIUS, SPACE } from '../src/shared/tokens/scales.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_OUTPUT_REL = 'src/styles/tokens.generated.css';

export function normalizeEol(text) {
  return String(text).replace(/\r\n/g, '\n');
}

function sha12(text) {
  return createHash('sha256').update(normalizeEol(text), 'utf8').digest('hex').slice(0, 12);
}

function formatPx(n) {
  return `${n}px`;
}

function renderScaleVars() {
  const lines = [];
  lines.push('  /* Radius Scale (from src/shared/tokens/scales.js + dudu-app extensions) */');
  for (const [key, value] of Object.entries(RADIUS)) {
    lines.push(`  --radius-${key}: ${formatPx(value)};`);
  }
  for (const [key, value] of Object.entries(APP_RADIUS_EXTENSIONS)) {
    lines.push(`  --radius-${key}: ${formatPx(value)};`);
  }
  lines.push('');
  lines.push('  /* Spacing Scale (from src/shared/tokens/scales.js) */');
  for (const [key, value] of Object.entries(SPACE)) {
    lines.push(`  --space-${key}: ${formatPx(value)};`);
  }
  lines.push('');
  lines.push('  /* Font Size Scale (from src/shared/tokens/scales.js) */');
  for (const [key, value] of Object.entries(FONT_SIZE)) {
    lines.push(`  --font-size-${key}: ${formatPx(value)};`);
  }
  lines.push('');
  lines.push('  /* Line Height Scale (from src/shared/tokens/scales.js) */');
  for (const [key, value] of Object.entries(LINE_HEIGHT)) {
    lines.push(`  --line-height-${key}: ${formatPx(value)};`);
  }
  lines.push('');
  lines.push('  /* Motion Tokens (from src/shared/tokens/scales.js) */');
  lines.push(`  --motion-fast: ${MOTION.fastMs}ms;`);
  lines.push(`  --motion-normal: ${MOTION.normalMs}ms;`);
  lines.push(`  --motion-slow: ${MOTION.slowMs}ms;`);
  lines.push(`  --motion-spin: ${MOTION.spinMs}ms;`);
  lines.push(`  --ease-craft: ${EASE_CRAFT};`);
  lines.push(`  --duration-craft: ${MOTION.normalMs}ms;`);
  lines.push('');
  lines.push('  /* Typography Stacks */');
  lines.push(`  --font-sans: ${FONT_STACKS.sans};`);
  lines.push(`  --font-mono: ${FONT_STACKS.mono};`);
  lines.push('');
  lines.push('  /* Theme-Invariant Semantic Surfaces (Emphasis, QR Code, Cinema Lightbox) */');
  lines.push(`  --on-emphasis: ${EMPHASIS_FG};`);
  lines.push(`  --qr-fg: ${QR_COLORS.fg};`);
  lines.push(`  --qr-bg: ${QR_COLORS.bg};`);
  lines.push(`  --qr-shadow: ${QR_COLORS.shadow};`);
  lines.push(`  --lightbox-backdrop: ${LIGHTBOX_TOKENS.backdrop};`);
  lines.push(`  --lightbox-bar-bg: ${LIGHTBOX_TOKENS.barBg};`);
  lines.push(`  --lightbox-fg: ${LIGHTBOX_TOKENS.fg};`);
  lines.push(`  --lightbox-fg-active: ${LIGHTBOX_TOKENS.fgActive};`);
  lines.push(`  --lightbox-fg-strong: ${LIGHTBOX_TOKENS.fgStrong};`);
  lines.push(`  --lightbox-fg-muted: ${LIGHTBOX_TOKENS.fgMuted};`);
  lines.push(`  --lightbox-fg-dim: ${LIGHTBOX_TOKENS.fgDim};`);
  lines.push(`  --lightbox-fg-disabled: ${LIGHTBOX_TOKENS.fgDisabled};`);
  lines.push(`  --lightbox-surface: ${LIGHTBOX_TOKENS.surface};`);
  lines.push(`  --lightbox-surface-hover: ${LIGHTBOX_TOKENS.surfaceHover};`);
  lines.push(`  --lightbox-surface-active: ${LIGHTBOX_TOKENS.surfaceActive};`);
  lines.push(`  --lightbox-border-subtle: ${LIGHTBOX_TOKENS.borderSubtle};`);
  lines.push(`  --lightbox-border: ${LIGHTBOX_TOKENS.border};`);
  lines.push(`  --lightbox-divider: ${LIGHTBOX_TOKENS.divider};`);
  lines.push(`  --lightbox-shadow: ${LIGHTBOX_TOKENS.shadow};`);
  return lines;
}

function renderThemeBlock(themeName) {
  const palette = THEME_PALETTES[themeName];
  const extras = THEME_CSS_EXTRAS[themeName];
  const tonal = tonalSurfaces(palette);
  const selector =
    themeName === 'graphite'
      ? `:root,\n[data-theme="${themeName}"]`
      : `[data-theme="${themeName}"]`;

  const lines = [
    `${selector} {`,
    `  color-scheme: ${tonal.dark ? 'dark' : 'light'};`,
    '',
    '  /* Surface & Spatial Hierarchy */',
    `  --canvas: ${palette.canvas};`,
    `  --chrome: ${palette.chrome};`,
    `  --background: ${palette.background};`,
    `  --surface: ${palette.surface};`,
    `  --raised: ${palette.raised};`,
    '',
    '  /* Hairlines & Dividers */',
    `  --border: ${palette.border};`,
    `  --border-subtle: ${extras.borderSubtle};`,
    '',
    '  /* Typography Hierarchy */',
    `  --foreground: ${palette.foreground};`,
    `  --muted: ${palette.muted};`,
    `  --dim: ${palette.dim};`,
    '',
    '  /* Interactive States */',
    `  --hover: ${extras.hover};`,
    `  --selected: ${extras.selected};`,
    '',
    '  /* Brand & Primary Actions */',
    `  --accent: ${palette.accent};`,
    `  --accent-fg: ${palette.accentFg};`,
    `  --solid: ${palette.solid};`,
    `  --solid-fg: ${palette.solidFg};`,
    '',
    '  /* Semantic Statuses */',
    `  --working: ${palette.working};`,
    `  --blocked: ${palette.blocked};`,
    `  --done: ${palette.done};`,
    '',
    '  /* ANSI Palette (Diffs, Project Badges, Terminal Accents) */',
    `  --ansi1: ${palette.ansi1};`,
    `  --ansi2: ${palette.ansi2};`,
    `  --ansi3: ${palette.ansi3};`,
    `  --ansi4: ${palette.ansi4};`,
    `  --ansi5: ${palette.ansi5};`,
    `  --ansi6: ${palette.ansi6};`,
    '',
    '  /* Elevation & Scrims */',
    `  --scrim: ${extras.scrim};`,
    `  --scrim-soft: ${extras.scrimSoft};`,
    `  --shadow-control: ${extras.shadowControl};`,
    `  --shadow-card: ${extras.shadowCard};`,
    `  --shadow-float: ${extras.shadowFloat};`,
    `  --shadow-modal: ${extras.shadowModal};`,
    `  --shadow-sheet: ${extras.shadowSheet};`,
    '',
    '  /* Derived Tonal Micro-Surfaces (from src/shared/tokens/surfaces.js tonalSurfaces) */',
    `  --tonal-well: ${tonal.well};`,
    `  --tonal-tab-bar: ${tonal.tabBar};`,
    `  --tonal-pod: ${tonal.pod};`,
    `  --tonal-pod-well: ${tonal.podWell};`,
    `  --tonal-card: ${tonal.card};`,
    `  --tonal-chip: ${tonal.chip};`,
    `  --tonal-chip-hover: ${tonal.chipHover};`,
    `  --tonal-chip-open: ${tonal.chipOpen};`,
    `  --tonal-chip-open-border: ${tonal.chipOpenBorder};`,
    `  --tonal-seg-active: ${tonal.segActive};`,
    `  --tonal-soft-chip: ${tonal.softChip};`,
    `  --tonal-soft-chip-hover: ${tonal.softChipHover};`,
    `  --tonal-pill-muted: ${tonal.pillMuted};`,
    `  --tonal-hairline: ${tonal.hairline};`,
    `  --tonal-group-bg: ${tonal.tonalGroupBg};`,
    `  --tonal-card-bg: ${tonal.tonalCardBg};`,
    '',
    '  /* Derived Semantic Status Pills (from src/shared/tokens/status.js STATUS_META) */',
  ];

  const modeKey = tonal.dark ? 'dark' : 'light';
  for (const statusKey of STATUS_KEYS) {
    const meta = STATUS_META[statusKey];
    const fg = resolveStatusColor(statusKey, palette);
    const bg = withAlpha(fg, meta.bgAlpha[modeKey]);
    const border = withAlpha(fg, meta.borderAlpha[modeKey]);
    lines.push(`  --status-${statusKey}-fg: ${fg};`);
    lines.push(`  --status-${statusKey}-bg: ${bg};`);
    lines.push(`  --status-${statusKey}-border: ${border};`);
  }

  lines.push('}');
  return lines.join('\n');
}

export function generateTokensCss() {
  const sections = [
    '/* ==========================================================================',
    ' * GENERATED by scripts/gen-tokens.mjs — DO NOT EDIT DIRECTLY',
    ' * Sources: src/styles/themePalettes.js + src/shared/tokens/{surfaces,status,scales}.js',
    ' * Themes: graphite (default dark), ink, moss, paper (crisp warm light)',
    ' * ========================================================================== */',
    '',
    ':root {',
    ...renderScaleVars(),
    '}',
    '',
    ...THEME_NAMES.map((name) => renderThemeBlock(name)).flatMap((block, idx, arr) =>
      idx < arr.length - 1 ? [block, ''] : [block],
    ),
    '',
  ];
  return sections.join('\n');
}

function writeAtomicUtf8(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmp = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    fs.writeFileSync(tmp, content, 'utf8');
    fs.renameSync(tmp, targetPath);
  } finally {
    if (fs.existsSync(tmp)) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
    }
  }
}

export function checkTokensCss({
  repoRoot = REPO_ROOT,
  outputRel = DEFAULT_OUTPUT_REL,
} = {}) {
  const root = path.resolve(repoRoot);
  const outPath = path.join(root, ...outputRel.split('/'));
  const expected = generateTokensCss();
  const expectedSha12 = sha12(expected);

  if (!fs.existsSync(outPath) || !fs.statSync(outPath).isFile()) {
    return {
      ok: false,
      mode: 'check',
      path: outputRel,
      reason: 'missing generated file',
      expected_sha12: expectedSha12,
      actual_sha12: null,
    };
  }

  const actual = normalizeEol(fs.readFileSync(outPath, 'utf8'));
  const actualSha12 = sha12(actual);
  const ok = actual === expected;
  return {
    ok,
    mode: 'check',
    path: outputRel,
    reason: ok ? null : 'content drift',
    expected_sha12: expectedSha12,
    actual_sha12: actualSha12,
  };
}

export function applyTokensCss({
  repoRoot = REPO_ROOT,
  outputRel = DEFAULT_OUTPUT_REL,
  dryRun = false,
} = {}) {
  const root = path.resolve(repoRoot);
  const outPath = path.join(root, ...outputRel.split('/'));
  const expected = generateTokensCss();
  const expectedSha12 = sha12(expected);
  const existing = fs.existsSync(outPath) ? normalizeEol(fs.readFileSync(outPath, 'utf8')) : null;
  const changed = existing !== expected;

  if (changed && !dryRun) {
    writeAtomicUtf8(outPath, expected);
  }

  return {
    ok: true,
    mode: 'apply',
    dry_run: dryRun,
    path: outputRel,
    changed,
    sha12: expectedSha12,
  };
}

function formatHuman(report) {
  if (report.mode === 'check') {
    if (report.ok) {
      return `gen-tokens --check [OK]: ${report.path} matches (${report.expected_sha12})`;
    }
    return `gen-tokens --check [DRIFT]: ${report.path} (${report.reason}; expected=${report.expected_sha12} actual=${report.actual_sha12 ?? 'missing'})`;
  }
  const tag = report.dry_run ? ' (dry-run)' : '';
  const verb = report.changed ? 'WRITTEN' : 'UNCHANGED';
  return `gen-tokens${tag} [${verb}]: ${report.path} (${report.sha12})`;
}

function parseArgs(argv) {
  const opts = {
    check: false,
    dryRun: false,
    json: false,
    root: REPO_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--apply') opts.check = false;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/gen-tokens.mjs [--apply | --check] [--dry-run] [--json]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseArgs(process.argv.slice(2));
  const report = opts.check
    ? checkTokensCss({ repoRoot: opts.root })
    : applyTokensCss({ repoRoot: opts.root, dryRun: opts.dryRun });
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatHuman(report));
  process.exit(report.ok ? 0 : 1);
}
