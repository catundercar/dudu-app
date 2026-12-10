// GENERATED from shared/normalize/taskDiff.js@c8bc3c006111 — DO NOT EDIT DIRECTLY
// Task change pages use opaque selectors. Display paths never identify a v1 patch.
export const TASK_DIFF_SCHEMA = 'task-diff/v1';
export const CHANGE_SCOPES = ['committed', 'working', 'untracked'];
const stages = { committed: ['committed'], working: ['staged', 'unstaged'], untracked: ['untracked'] };

function requireShape(ok) {
  if (!ok) throw new Error('invalid_diff_response');
}

function text(value) {
  return typeof value === 'string' && value.length > 0;
}

function page(data, view, expected) {
  requireShape(data && typeof data === 'object');
  if (!('schema' in data) && !expected && text(data.state)) return { ...data, legacy: true };
  requireShape(data.schema === TASK_DIFF_SCHEMA);
  if (data.error) {
    requireShape(text(data.error.code));
    throw new Error(data.error.code);
  }
  requireShape(data.view === view && text(data.state) && text(data.project) && text(data.task)
    && text(data.snapshot) && (data.next_cursor === null || text(data.next_cursor)));
  for (const key of ['project', 'task', 'snapshot', 'repo_id', 'file_id', 'stage']) {
    if (expected?.[key]) requireShape(data[key] === expected[key]);
  }
  return data;
}

export function normalizeTouched(rows) {
  requireShape(Array.isArray(rows));
  return rows.map(row => {
    requireShape(text(row?.path) && text(row.operation) && text(row.availability));
    return { path: row.path, operation: row.operation, availability: row.availability, evidence: row.evidence };
  });
}

export function normalizeChangeSummary(data, expected) {
  const result = page(data, 'summary', expected);
  if (!result.schema) {
    const files = result.files || [];
    return { ...result, repos: [{ repo_id: null, alias: result.branch, branch: result.branch,
      state: result.state, files: files.length, plus: result.insertions, minus: result.deletions,
      counts: { committed: files.length, working: result.uncommitted, untracked: null } }], touched: [] };
  }
  requireShape(Array.isArray(data.repos) && Array.isArray(data.warnings)
    && data.warnings.every(w => text(w?.code)));
  for (const repo of data.repos) {
    requireShape(text(repo?.repo_id) && text(repo.alias) && text(repo.state) && text(repo.ownership)
      && CHANGE_SCOPES.every(scope => repo.counts && Object.hasOwn(repo.counts, scope)));
  }
  return { ...data, touched: normalizeTouched(data.touched) };
}

export function normalizeChangeFiles(data, expected) {
  const result = page(data, 'files', expected);
  if (!result.schema) {
    return { ...result, repo_id: null, files: (result.files || []).map(file => ({ ...file, path_key: file.path, scope: 'committed',
      parts: [{ file_id: null, stage: 'committed', preview: file.binary ? 'binary' : 'text',
        plus: file.insertions, minus: file.deletions }] })) };
  }
  requireShape(text(data.repo_id));
  if (expected?.list === 'commits' || (!expected && Array.isArray(data.commits))) {
    requireShape(Array.isArray(data.commits) && data.commits.every(c => text(c?.oid)));
  } else {
    requireShape(Array.isArray(data.files));
    for (const row of data.files) {
      requireShape(text(row?.path_key) && text(row.path) && text(row.status) && CHANGE_SCOPES.includes(row.scope)
        && Array.isArray(row.parts) && row.parts.length
        && row.parts.every(p => text(p?.file_id) && stages[row.scope].includes(p.stage) && text(p.preview)));
    }
  }
  return data;
}

export function normalizeChangePatch(data, expected) {
  const result = page(data, 'patch', expected);
  requireShape(Array.isArray(result.lines));
  if (!result.schema) return { ...result, stage: 'committed' };
  requireShape(text(data.repo_id) && text(data.file_id) && Object.values(stages).flat().includes(data.stage)
    && data.lines.every(line => typeof line?.text === 'string' && text(line.kind)));
  const hasMore = Boolean(data.next_cursor);
  const unfinishedLine = !hasMore && data.lines.at(-1)?.continued === true;
  return { ...data, has_more: hasMore, truncated_lines: Boolean(data.truncated_lines || unfinishedLine),
    binary: data.reason === 'binary' };
}
