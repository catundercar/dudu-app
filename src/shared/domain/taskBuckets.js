// GENERATED from shared/domain/taskBuckets.js@7a08005bf5ca — DO NOT EDIT DIRECTLY
// Check both sources: recent archived tasks can still be in tasks, and older ones can
// exist only in the project's archive preview. Abandoned tasks are hidden until archived.
/** @param {{ id?: string, archived_at?: unknown }} task @param {{ has(id: string): boolean } | null} [archivedIds] */
export function isArchivedTask(task, archivedIds = null) {
  return Boolean(task?.archived_at || archivedIds?.has(task?.id));
}

/** @param {{ id?: string, status?: string, archived_at?: unknown }} task @param {{ has(id: string): boolean } | null} [archivedIds] */
export function taskBucket(task, archivedIds = null) {
  if (isArchivedTask(task, archivedIds)) return 'archived';
  switch (task?.status) {
    case 'abandoned': return 'abandoned';
    case 'done':
    case 'released':
    case 'merged':
    case 'cancelled': return 'finished';
    default: return 'open';
  }
}

export function projectArchiveIndex(pm, tasks) {
  const index = new Map();
  for (const task of pm?.archived_tasks || []) {
    if (task?.id) index.set(task.id, task);
  }
  for (const task of tasks || []) {
    if (task?.id && (task.pm || '') === (pm?.name || '') && isArchivedTask(task) && !index.has(task.id)) {
      index.set(task.id, task);
    }
  }
  return index;
}
