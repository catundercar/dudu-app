#!/usr/bin/env node
/**
 * Style Redline Scanner for `dudu-app`.
 *
 * Scans `src/components/` (excluding `ui/`, `styles/`, and `__tests__/`) for:
 *  1. `raw-hex`: bare hexadecimal color literals (`#[0-9a-fA-F]{3,8}`)
 *  2. `hardcoded-rgba`: hardcoded `rgba(...)` color calls
 *  3. `numeric-border-radius`: numeric inline `borderRadius: <number>`
 *
 * Usage:
 *   node scripts/check-style-redlines.mjs [--mode warn|error] [--json] [--details] [--root <dir>]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_SCAN_DIR = 'src/components';
export const DEFAULT_EXCLUDE_DIRS = Object.freeze(['ui', 'styles', '__tests__']);
const SCAN_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.css']);

// Rules
const RAW_HEX_RE = /(?<![A-Za-z0-9_$\/&])#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})(?![A-Za-z0-9_-])/g;
const HARDCODED_RGBA_RE = /\brgba\s*\(/gi;
const NUMERIC_BORDER_RADIUS_RE = /\bborderRadius\s*:\s*\d+(?:\.\d+)?\b/g;

/**
 * Strip `//` and `/* ... * /` comments while preserving string literals and newlines
 * so line numbers remain 100% accurate and comments/JSDoc never cause false positives.
 */
export function stripCommentsPreserveLines(source) {
  const text = String(source ?? '');
  let out = '';
  let i = 0;
  const n = text.length;
  let quote = '';

  while (i < n) {
    const ch = text[i];
    const next = i + 1 < n ? text[i + 1] : '';

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = '';
      }
      i += 1;
      continue;
    }

    // Line comment `// ...`
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && text[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Block comment `/* ... */`
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n) {
        if (text[i] === '*' && i + 1 < n && text[i + 1] === '/') {
          i += 2;
          break;
        }
        if (text[i] === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    }
    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Scan a single file's text for style redline violations.
 */
export function scanFileContent(content, relPath = '') {
  const cleaned = stripCommentsPreserveLines(content);
  const lines = cleaned.split(/\r?\n/);
  const violations = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNo = idx + 1;

    RAW_HEX_RE.lastIndex = 0;
    let m;
    while ((m = RAW_HEX_RE.exec(line)) !== null) {
      violations.push({
        file: relPath,
        line: lineNo,
        column: m.index + 1,
        rule: 'raw-hex',
        match: m[0],
      });
    }

    HARDCODED_RGBA_RE.lastIndex = 0;
    while ((m = HARDCODED_RGBA_RE.exec(line)) !== null) {
      violations.push({
        file: relPath,
        line: lineNo,
        column: m.index + 1,
        rule: 'hardcoded-rgba',
        match: m[0],
      });
    }

    NUMERIC_BORDER_RADIUS_RE.lastIndex = 0;
    while ((m = NUMERIC_BORDER_RADIUS_RE.exec(line)) !== null) {
      violations.push({
        file: relPath,
        line: lineNo,
        column: m.index + 1,
        rule: 'numeric-border-radius',
        match: m[0],
      });
    }
  }

  return violations;
}

function collectFiles(rootDir, scanRoot, excludeSet) {
  const files = [];
  if (!fs.existsSync(scanRoot) || !fs.statSync(scanRoot).isDirectory()) {
    return files;
  }

  function walk(dir) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (excludeSet.has(entry.name)) continue;
        walk(full);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SCAN_EXTENSIONS.has(ext)) continue;
        if (/\.(?:test|spec)\.[tj]sx?$/i.test(entry.name)) continue;
        files.push(path.relative(rootDir, full).split(path.sep).join('/'));
      }
    }
  }

  walk(scanRoot);
  return files;
}

/**
 * Scan `scanDir` under `repoRoot` and produce a structured report grouped by directory and file.
 */
export function scanStyleRedlines({
  repoRoot = REPO_ROOT,
  scanDir = DEFAULT_SCAN_DIR,
  excludeDirs = DEFAULT_EXCLUDE_DIRS,
  mode = 'warn',
} = {}) {
  const root = path.resolve(repoRoot);
  const scanRoot = path.join(root, ...scanDir.split('/'));
  const excludeSet = new Set(excludeDirs);
  const relFiles = collectFiles(root, scanRoot, excludeSet);

  const countsByRule = {
    'raw-hex': 0,
    'hardcoded-rgba': 0,
    'numeric-border-radius': 0,
  };
  const byDirectoryMap = new Map();
  const byFile = [];
  let totalViolations = 0;

  for (const relPath of relFiles) {
    const absPath = path.join(root, ...relPath.split('/'));
    const content = fs.readFileSync(absPath, 'utf8');
    const violations = scanFileContent(content, relPath);
    if (violations.length === 0) continue;

    const fileCounts = {
      'raw-hex': 0,
      'hardcoded-rgba': 0,
      'numeric-border-radius': 0,
    };
    for (const v of violations) {
      fileCounts[v.rule] += 1;
      countsByRule[v.rule] += 1;
    }
    totalViolations += violations.length;

    const dir = path.posix.dirname(relPath);
    const dirBucket = byDirectoryMap.get(dir) ?? {
      directory: dir,
      total: 0,
      files: 0,
      'raw-hex': 0,
      'hardcoded-rgba': 0,
      'numeric-border-radius': 0,
    };
    dirBucket.total += violations.length;
    dirBucket.files += 1;
    dirBucket['raw-hex'] += fileCounts['raw-hex'];
    dirBucket['hardcoded-rgba'] += fileCounts['hardcoded-rgba'];
    dirBucket['numeric-border-radius'] += fileCounts['numeric-border-radius'];
    byDirectoryMap.set(dir, dirBucket);

    byFile.push({
      file: relPath,
      directory: dir,
      total: violations.length,
      ...fileCounts,
      violations,
    });
  }

  const byDirectory = [...byDirectoryMap.values()].sort(
    (a, b) => b.total - a.total || a.directory.localeCompare(b.directory),
  );
  byFile.sort((a, b) => b.total - a.total || a.file.localeCompare(b.file));

  const ok = mode === 'error' ? totalViolations === 0 : true;

  return {
    ok,
    mode,
    scan_dir: scanDir,
    excluded_dirs: [...excludeSet],
    scanned_files: relFiles.length,
    violating_files: byFile.length,
    total_violations: totalViolations,
    counts_by_rule: countsByRule,
    by_directory: byDirectory,
    by_file: byFile,
  };
}

export function formatHuman(report, { details = false } = {}) {
  const statusTag =
    report.total_violations === 0
      ? 'OK'
      : report.mode === 'error'
        ? 'FAIL'
        : 'WARN';
  const lines = [
    `check-style-redlines --mode ${report.mode} [${statusTag}]: ${report.total_violations} violation(s) across ${report.violating_files}/${report.scanned_files} file(s)`,
    `  rules: raw-hex=${report.counts_by_rule['raw-hex']}, hardcoded-rgba=${report.counts_by_rule['hardcoded-rgba']}, numeric-border-radius=${report.counts_by_rule['numeric-border-radius']}`,
  ];

  if (report.by_directory.length > 0) {
    lines.push('', 'By directory:');
    for (const d of report.by_directory) {
      lines.push(
        `  ${d.directory}: ${d.total} (hex=${d['raw-hex']}, rgba=${d['hardcoded-rgba']}, borderRadius=${d['numeric-border-radius']}, files=${d.files})`,
      );
    }
  }

  if (report.by_file.length > 0) {
    lines.push('', 'By file:');
    for (const f of report.by_file) {
      lines.push(
        `  ${f.file}: ${f.total} (hex=${f['raw-hex']}, rgba=${f['hardcoded-rgba']}, borderRadius=${f['numeric-border-radius']})`,
      );
      if (details) {
        for (const v of f.violations) {
          lines.push(`    L${v.line}:${v.column} [${v.rule}] ${v.match}`);
        }
      }
    }
  }

  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    mode: 'warn',
    json: false,
    details: false,
    root: REPO_ROOT,
    dir: DEFAULT_SCAN_DIR,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--mode' && argv[i + 1]) {
      const val = argv[++i];
      if (val !== 'warn' && val !== 'error') {
        console.error(`Invalid --mode value: ${val} (expected 'warn' or 'error')`);
        process.exit(2);
      }
      opts.mode = val;
    } else if (arg.startsWith('--mode=')) {
      const val = arg.slice('--mode='.length);
      if (val !== 'warn' && val !== 'error') {
        console.error(`Invalid --mode value: ${val} (expected 'warn' or 'error')`);
        process.exit(2);
      }
      opts.mode = val;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--details') {
      opts.details = true;
    } else if (arg === '--root' && argv[i + 1]) {
      opts.root = argv[++i];
    } else if (arg === '--dir' && argv[i + 1]) {
      opts.dir = argv[++i];
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        'Usage: node scripts/check-style-redlines.mjs [--mode warn|error] [--json] [--details] [--root <dir>] [--dir <rel>]',
      );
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
  const report = scanStyleRedlines({
    repoRoot: opts.root,
    scanDir: opts.dir,
    mode: opts.mode,
  });
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatHuman(report, { details: opts.details }));
  process.exit(report.ok ? 0 : 1);
}
