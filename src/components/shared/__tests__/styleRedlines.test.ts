import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REPO_ROOT,
  scanFileContent,
  scanStyleRedlines,
  stripCommentsPreserveLines,
} from '../../../../scripts/check-style-redlines.mjs';

const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'check-style-redlines.mjs');

describe('scripts/check-style-redlines.mjs', () => {
  const tempDirs: string[] = [];

  function makeTempRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dudu-style-redlines-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips comments while preserving string literals and exact line numbers', () => {
    const sample = [
      '// comment with #fff and rgba(0, 0, 0, 0.5) and borderRadius: 8',
      '/* block comment',
      ' * #123456 rgba(1,2,3,0.4) borderRadius: 12',
      ' */',
      "const ok = { color: 'var(--foreground)', url: 'https://example.com' };",
      "const bad = { color: '#ffffff', backgroundColor: 'rgba(0, 0, 0, 0.5)', borderRadius: 10 };",
    ].join('\n');

    const stripped = stripCommentsPreserveLines(sample);
    expect(stripped.split('\n').length).toBe(sample.split('\n').length);

    const violations = scanFileContent(sample, 'src/components/demo/Sample.tsx');
    expect(violations).toHaveLength(3);
    expect(violations.map((v) => ({ line: v.line, rule: v.rule, match: v.match }))).toEqual([
      { line: 6, rule: 'raw-hex', match: '#ffffff' },
      { line: 6, rule: 'hardcoded-rgba', match: 'rgba(' },
      { line: 6, rule: 'numeric-border-radius', match: 'borderRadius: 10' },
    ]);
  });

  it('excludes ui/, styles/, and __tests__/ while scanning other directories', () => {
    const root = makeTempRepo();
    const write = (rel: string, content: string) => {
      const full = path.join(root, ...rel.split('/'));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    };

    write('src/components/ui/Button.tsx', "export const x = { color: '#fff', borderRadius: 8 };");
    write('src/components/styles/extra.css', '.a { color: #112233; background: rgba(0,0,0,0.5); }');
    write('src/components/demo/__tests__/Demo.test.tsx', "const c = '#abc';");
    write(
      'src/components/demo/Feature.tsx',
      "export const style = { color: '#ff00aa', bg: 'rgba(1, 2, 3, 0.4)', borderRadius: 12 };",
    );
    write(
      'src/components/shared/Clean.tsx',
      "export const style = { color: 'var(--foreground)', borderRadius: 'var(--radius-md)' };",
    );

    const report = scanStyleRedlines({ repoRoot: root, mode: 'error' });
    expect(report.ok).toBe(false);
    expect(report.scanned_files).toBe(2);
    expect(report.violating_files).toBe(1);
    expect(report.total_violations).toBe(3);
    expect(report.counts_by_rule).toEqual({
      'raw-hex': 1,
      'hardcoded-rgba': 1,
      'numeric-border-radius': 1,
    });
    expect(report.by_directory[0].directory).toBe('src/components/demo');
    expect(report.by_file[0].file).toBe('src/components/demo/Feature.tsx');
  });

  it('CLI exits 0 in --mode warn and exits 1 in --mode error when violations exist (0 when clean)', () => {
    const root = makeTempRepo();
    const file = path.join(root, 'src', 'components', 'page', 'Dirty.tsx');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "const s = { color: '#fff', borderRadius: 6 };", 'utf8');

    const warnOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--mode', 'warn', '--root', root, '--json'],
      { encoding: 'utf8' },
    );
    const warnJson = JSON.parse(warnOut);
    expect(warnJson.ok).toBe(true);
    expect(warnJson.total_violations).toBe(2);

    let errStatus: number | undefined;
    try {
      execFileSync(process.execPath, [SCRIPT_PATH, '--mode', 'error', '--root', root], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      errStatus = (err as { status?: number }).status;
    }
    expect(errStatus).toBe(1);

    // Clean file passes --mode error with exit 0
    fs.writeFileSync(file, "const s = { color: 'var(--foreground)' };", 'utf8');
    const cleanOut = execFileSync(
      process.execPath,
      [SCRIPT_PATH, '--mode', 'error', '--root', root, '--json'],
      { encoding: 'utf8' },
    );
    const cleanJson = JSON.parse(cleanOut);
    expect(cleanJson.ok).toBe(true);
    expect(cleanJson.total_violations).toBe(0);
  });

  it('enforces zero style redline violations across all of src/components/ in --mode error and wires package.json check:styles to error mode', () => {
    const report = scanStyleRedlines({
      repoRoot: REPO_ROOT,
      mode: 'error',
    });
    expect(report.total_violations).toBe(0);
    expect(report.violating_files).toBe(0);
    expect(report.ok).toBe(true);

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')) as {
      scripts?: Record<string, string>;
    };
    expect(pkg.scripts?.['check:styles']).toContain('--mode error');
  });
});
