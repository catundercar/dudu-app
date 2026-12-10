#!/usr/bin/env node
/**
 * Vendored pure ESM sync & drift gate for `dudu/shared/` -> `dudu-app/src/shared/`.
 *
 * Usage:
 *   node scripts/sync-shared.mjs --apply [--source <dir>] [--dry-run] [--json]
 *   node scripts/sync-shared.mjs --check [--source <dir>] [--offline] [--json]
 *
 * Notes:
 * - Normalizes CRLF -> LF before hashing/comparing so Windows `core.autocrlf` checkouts stay drift-free.
 * - When the external sibling `../dudu/shared` directory is absent (e.g. standalone checkout/CI),
 *   `--check` validates local `src/shared/manifest.json` and file-header SHA internal consistency.
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const REPO_ROOT = path.resolve(__dirname, '..');

export const GENERATED_PREFIX = '// GENERATED from ';
export const MANIFEST_FILENAME = 'manifest.json';
const IGNORED_NAMES = new Set(['.DS_Store', '.git', '__pycache__']);

export const MANAGED_FILES = Object.freeze([
  'tokens/surfaces.js',
  'tokens/status.js',
  'tokens/scales.js',
  'normalize/hc.js',
  'normalize/state.js',
  'normalize/taskDiff.js',
  'domain/advisor.js',
  'domain/mentions.js',
  'domain/quotes.js',
  'domain/slash.js',
  'domain/taskBuckets.js',
  'domain/paths.js',
  'domain/terminals.js',
  'domain/threads.js',
  'domain/steps.js',
  'domain/merge.js',
  'domain/ui.js',
  'types/index.d.ts',
]);

export function normalizeEol(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input);
  return text.replace(/\r\n/g, '\n');
}

export function sha256Hex(text) {
  return createHash('sha256').update(normalizeEol(text), 'utf8').digest('hex');
}

export function expectedHeader(relPosix, sourceSha12) {
  return `${GENERATED_PREFIX}shared/${relPosix}@${sourceSha12} — DO NOT EDIT DIRECTLY\n`;
}

export function renderVendored(relPosix, sourceText) {
  const normalizedBody = normalizeEol(sourceText);
  const sourceSha256 = sha256Hex(normalizedBody);
  const sourceSha12 = sourceSha256.slice(0, 12);
  const content = `${expectedHeader(relPosix, sourceSha12)}${normalizedBody}`;
  const vendoredSha256 = sha256Hex(content);
  return { content, sourceSha256, sourceSha12, vendoredSha256 };
}

export function computeBundleSha256(fileEntries) {
  const lines = Object.keys(fileEntries)
    .sort()
    .map((rel) => `${rel}:${fileEntries[rel].source_sha256}`)
    .join('\n');
  return sha256Hex(`${lines}\n`);
}

export function parseGeneratedHeader(content) {
  const normalized = normalizeEol(content);
  const nl = normalized.indexOf('\n');
  if (nl < 0) return null;
  const firstLine = normalized.slice(0, nl);
  const body = normalized.slice(nl + 1);
  const match = /^\/\/ GENERATED from shared\/([^\s@]+)@([0-9a-f]{12}) — DO NOT EDIT DIRECTLY$/.exec(firstLine);
  if (!match) return null;
  return { rel: match[1], sha12: match[2], body };
}

function resolveWorktreeMainRepo(repoRoot) {
  const dotGit = path.join(repoRoot, '.git');
  try {
    const stat = fs.statSync(dotGit);
    if (!stat.isFile()) return null;
    const raw = fs.readFileSync(dotGit, 'utf8').trim();
    const match = /^gitdir:\s*(.+)$/.exec(raw);
    if (!match) return null;
    const gitDir = path.resolve(repoRoot, match[1].trim());
    const parts = gitDir.split(path.sep);
    const wtIdx = parts.lastIndexOf('worktrees');
    if (wtIdx >= 2 && parts[wtIdx - 1] === '.git') {
      return parts.slice(0, wtIdx - 1).join(path.sep) || path.sep;
    }
  } catch {
    return null;
  }
  return null;
}

export function resolveUpstreamSharedDir(repoRoot = REPO_ROOT, explicitSource = null) {
  const rawExplicit = explicitSource ?? process.env.DUDU_SHARED_DIR ?? null;
  if (rawExplicit) {
    const resolved = path.resolve(rawExplicit);
    return {
      dir: fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : null,
      requested: resolved,
      explicit: true,
    };
  }

  const directSibling = path.resolve(repoRoot, '..', 'dudu', 'shared');
  if (fs.existsSync(directSibling) && fs.statSync(directSibling).isDirectory()) {
    return { dir: directSibling, requested: directSibling, explicit: false };
  }

  const mainRepo = resolveWorktreeMainRepo(repoRoot);
  if (mainRepo) {
    const mainSibling = path.resolve(mainRepo, '..', 'dudu', 'shared');
    if (fs.existsSync(mainSibling) && fs.statSync(mainSibling).isDirectory()) {
      return { dir: mainSibling, requested: mainSibling, explicit: false };
    }
  }

  return { dir: null, requested: directSibling, explicit: false };
}

function collectFilesRecursive(dir, root = dir, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, root, acc);
    } else if (entry.isFile()) {
      acc.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return acc;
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

function pruneEmptyDirs(dir) {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      pruneEmptyDirs(full);
      const remaining = fs.readdirSync(full).filter((n) => !IGNORED_NAMES.has(n));
      if (remaining.length === 0) {
        fs.rmdirSync(full);
      }
    }
  }
}

export function applySharedSync({
  repoRoot = REPO_ROOT,
  sourceDir = null,
  dryRun = false,
} = {}) {
  const root = path.resolve(repoRoot);
  const vendorDir = path.join(root, 'src', 'shared');
  const upstream = resolveUpstreamSharedDir(root, sourceDir);

  if (!upstream.dir) {
    return {
      ok: false,
      mode: 'apply',
      dry_run: dryRun,
      root,
      source_dir: upstream.requested,
      error: `Upstream shared directory not found: ${upstream.requested}`,
      written: [],
      unchanged_count: 0,
      deleted: [],
      missing_sources: [...MANAGED_FILES],
    };
  }

  const missingSources = [];
  const written = [];
  const unchanged = [];
  const manifestFiles = {};

  for (const rel of MANAGED_FILES) {
    const srcPath = path.join(upstream.dir, ...rel.split('/'));
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      missingSources.push(rel);
      continue;
    }
    const rawSource = fs.readFileSync(srcPath, 'utf8');
    const rendered = renderVendored(rel, rawSource);
    manifestFiles[rel] = {
      source_sha256: rendered.sourceSha256,
      source_sha12: rendered.sourceSha12,
      vendored_sha256: rendered.vendoredSha256,
    };

    const dstPath = path.join(vendorDir, ...rel.split('/'));
    const existing = fs.existsSync(dstPath) ? fs.readFileSync(dstPath, 'utf8') : null;
    if (existing !== null && existing === rendered.content) {
      unchanged.push(`src/shared/${rel}`);
      continue;
    }
    written.push(`src/shared/${rel}`);
    if (!dryRun) {
      writeAtomicUtf8(dstPath, rendered.content);
    }
  }

  if (missingSources.length === 0) {
    const manifestObj = {
      version: 1,
      source: 'dudu/shared',
      bundle_sha256: computeBundleSha256(manifestFiles),
      files: manifestFiles,
    };
    const manifestText = `${JSON.stringify(manifestObj, null, 2)}\n`;
    const manifestPath = path.join(vendorDir, MANIFEST_FILENAME);
    const existingManifest = fs.existsSync(manifestPath) ? fs.readFileSync(manifestPath, 'utf8') : null;
    if (existingManifest === manifestText) {
      unchanged.push(`src/shared/${MANIFEST_FILENAME}`);
    } else {
      written.push(`src/shared/${MANIFEST_FILENAME}`);
      if (!dryRun) {
        writeAtomicUtf8(manifestPath, manifestText);
      }
    }
  }

  const expectedSet = new Set([...MANAGED_FILES, MANIFEST_FILENAME]);
  const existingAll = collectFilesRecursive(vendorDir);
  const deleted = [];
  for (const rel of existingAll) {
    if (!expectedSet.has(rel)) {
      deleted.push(`src/shared/${rel}`);
      if (!dryRun) {
        fs.unlinkSync(path.join(vendorDir, ...rel.split('/')));
      }
    }
  }
  if (!dryRun) {
    pruneEmptyDirs(vendorDir);
  }

  return {
    ok: missingSources.length === 0,
    mode: 'apply',
    dry_run: dryRun,
    root,
    source_dir: upstream.dir,
    written,
    unchanged_count: unchanged.length,
    deleted,
    missing_sources: missingSources,
  };
}

export function checkSharedSync({
  repoRoot = REPO_ROOT,
  sourceDir = null,
  offline = false,
} = {}) {
  const root = path.resolve(repoRoot);
  const vendorDir = path.join(root, 'src', 'shared');
  const manifestPath = path.join(vendorDir, MANIFEST_FILENAME);

  const missingTargets = [];
  const manifestErrors = [];
  const localDrifted = [];
  const upstreamDrifted = [];
  const missingSources = [];
  const matched = [];

  let manifest = null;
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    manifestErrors.push(`Missing manifest: src/shared/${MANIFEST_FILENAME}`);
  } else {
    try {
      manifest = JSON.parse(normalizeEol(fs.readFileSync(manifestPath, 'utf8')));
    } catch (err) {
      manifestErrors.push(`Invalid JSON in src/shared/${MANIFEST_FILENAME}: ${err.message}`);
    }
  }

  if (manifest) {
    if (manifest.version !== 1) {
      manifestErrors.push(`Unsupported manifest version: ${manifest.version}`);
    }
    if (!manifest.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
      manifestErrors.push('Manifest missing `files` map');
    } else {
      const manifestKeys = Object.keys(manifest.files).sort();
      const expectedKeys = [...MANAGED_FILES].sort();
      if (JSON.stringify(manifestKeys) !== JSON.stringify(expectedKeys)) {
        manifestErrors.push(
          `Manifest file list mismatch (expected ${expectedKeys.length}, got ${manifestKeys.length})`,
        );
      } else {
        const expectedBundle = computeBundleSha256(manifest.files);
        if (manifest.bundle_sha256 !== expectedBundle) {
          manifestErrors.push(
            `Manifest bundle_sha256 mismatch (expected=${expectedBundle.slice(0, 12)} actual=${String(manifest.bundle_sha256 || '').slice(0, 12)})`,
          );
        }
      }
    }
  }

  const upstream = offline
    ? { dir: null, requested: null, explicit: false }
    : resolveUpstreamSharedDir(root, sourceDir);

  if (!offline && upstream.explicit && !upstream.dir) {
    manifestErrors.push(`Explicit upstream shared directory not found: ${upstream.requested}`);
  }

  for (const rel of MANAGED_FILES) {
    const dstPath = path.join(vendorDir, ...rel.split('/'));
    const dstRel = `src/shared/${rel}`;
    if (!fs.existsSync(dstPath) || !fs.statSync(dstPath).isFile()) {
      missingTargets.push(dstRel);
      continue;
    }

    const actualNormalized = normalizeEol(fs.readFileSync(dstPath, 'utf8'));
    const actualFullSha = sha256Hex(actualNormalized);
    const parsed = parseGeneratedHeader(actualNormalized);

    let fileOk = true;
    if (!parsed) {
      localDrifted.push({
        path: dstRel,
        reason: 'missing or malformed GENERATED header',
      });
      fileOk = false;
    } else {
      const bodySha = sha256Hex(parsed.body);
      if (parsed.rel !== rel) {
        localDrifted.push({
          path: dstRel,
          reason: `header path mismatch (header=${parsed.rel} expected=${rel})`,
        });
        fileOk = false;
      } else if (parsed.sha12 !== bodySha.slice(0, 12)) {
        localDrifted.push({
          path: dstRel,
          reason: `header sha12 mismatch (header=${parsed.sha12} body=${bodySha.slice(0, 12)})`,
        });
        fileOk = false;
      }
      const meta = manifest?.files?.[rel];
      if (meta) {
        if (meta.source_sha256 !== bodySha || meta.source_sha12 !== bodySha.slice(0, 12)) {
          localDrifted.push({
            path: dstRel,
            reason: `manifest source_sha256 mismatch (manifest=${String(meta.source_sha12)} body=${bodySha.slice(0, 12)})`,
          });
          fileOk = false;
        } else if (meta.vendored_sha256 !== actualFullSha) {
          localDrifted.push({
            path: dstRel,
            reason: `manifest vendored_sha256 mismatch (manifest=${String(meta.vendored_sha256 || '').slice(0, 12)} actual=${actualFullSha.slice(0, 12)})`,
          });
          fileOk = false;
        }
      }
    }

    if (upstream.dir) {
      const srcPath = path.join(upstream.dir, ...rel.split('/'));
      if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
        missingSources.push(rel);
        fileOk = false;
      } else {
        const expected = renderVendored(rel, fs.readFileSync(srcPath, 'utf8'));
        if (actualNormalized !== expected.content) {
          upstreamDrifted.push({
            path: dstRel,
            source: `shared/${rel}`,
            expected_sha12: expected.sourceSha12,
            actual_sha12: parsed ? parsed.sha12 : actualFullSha.slice(0, 12),
          });
          fileOk = false;
        }
      }
    }

    if (fileOk) {
      matched.push(dstRel);
    }
  }

  const expectedSet = new Set([...MANAGED_FILES, MANIFEST_FILENAME]);
  const extra = collectFilesRecursive(vendorDir)
    .filter((rel) => !expectedSet.has(rel))
    .map((rel) => `src/shared/${rel}`);

  const ok =
    manifestErrors.length === 0 &&
    missingSources.length === 0 &&
    missingTargets.length === 0 &&
    localDrifted.length === 0 &&
    upstreamDrifted.length === 0 &&
    extra.length === 0;

  return {
    ok,
    mode: upstream.dir ? 'check-upstream' : 'check-local',
    upstream_checked: Boolean(upstream.dir),
    source_dir: upstream.dir,
    root,
    matched_count: matched.length,
    manifest_errors: manifestErrors,
    missing_sources: missingSources,
    missing_targets: missingTargets,
    local_drifted: localDrifted,
    upstream_drifted: upstreamDrifted,
    extra,
  };
}

function formatHuman(report) {
  const lines = [];
  if (report.mode === 'apply') {
    const tag = report.dry_run ? ' (dry-run)' : '';
    if (report.error) {
      lines.push(`sync-shared --apply${tag} [ERROR]: ${report.error}`);
      return lines.join('\n');
    }
    lines.push(
      `sync-shared --apply${tag}: ${report.written.length} written, ${report.unchanged_count} unchanged, ${report.deleted.length} deleted (source: ${report.source_dir})`,
    );
    for (const rel of report.missing_sources) lines.push(`  MISSING SOURCE: ${rel}`);
    for (const rel of report.written) lines.push(`  WRITE:          ${rel}`);
    for (const rel of report.deleted) lines.push(`  DELETE:         ${rel}`);
    return lines.join('\n');
  }

  const status = report.ok ? 'OK' : 'DRIFT';
  const scope = report.upstream_checked ? `upstream=${report.source_dir}` : 'local-manifest-only';
  lines.push(
    `sync-shared --check [${status}] (${scope}): ${report.matched_count}/${MANAGED_FILES.length} matched, ` +
      `${report.manifest_errors.length} manifest errors, ${report.missing_targets.length} missing targets, ` +
      `${report.local_drifted.length} local drifted, ${report.upstream_drifted.length} upstream drifted, ${report.extra.length} extra`,
  );
  for (const err of report.manifest_errors) lines.push(`  MANIFEST:       ${err}`);
  for (const rel of report.missing_sources) lines.push(`  MISSING SOURCE: ${rel}`);
  for (const rel of report.missing_targets) lines.push(`  MISSING TARGET: ${rel}`);
  for (const item of report.local_drifted) lines.push(`  LOCAL DRIFT:    ${item.path} (${item.reason})`);
  for (const item of report.upstream_drifted) {
    lines.push(
      `  UPSTREAM DRIFT: ${item.path} <- ${item.source} (expected=${item.expected_sha12} actual=${item.actual_sha12})`,
    );
  }
  for (const rel of report.extra) lines.push(`  EXTRA:          ${rel}`);
  return lines.join('\n');
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    check: false,
    dryRun: false,
    json: false,
    offline: false,
    source: null,
    root: REPO_ROOT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') opts.apply = true;
    else if (arg === '--check') opts.check = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--source' && argv[i + 1]) opts.source = argv[++i];
    else if (arg === '--root' && argv[i + 1]) opts.root = argv[++i];
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node scripts/sync-shared.mjs (--apply | --check) [--source <dir>] [--offline] [--dry-run] [--json]');
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  if (opts.apply === opts.check) {
    console.error('Specify exactly one of --apply or --check.');
    process.exit(2);
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseArgs(process.argv.slice(2));
  const report = opts.apply
    ? applySharedSync({ repoRoot: opts.root, sourceDir: opts.source, dryRun: opts.dryRun })
    : checkSharedSync({ repoRoot: opts.root, sourceDir: opts.source, offline: opts.offline });
  console.log(opts.json ? JSON.stringify(report, null, 2) : formatHuman(report));
  process.exit(report.ok ? 0 : 1);
}
