import { groupProjectRows, type SidebarPmRow } from './board';

// Project keys include the SSH machine, but are only unique within a gateway.
export type ProjectTags = ReadonlyMap<string, readonly string[]>;
const storageKey = (scope: string) => `dudu.projects.tags.v1:${scope}`;

export function normalizeTags(values: readonly unknown[]): string[] {
  const tags = new Map<string, string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const tag = value.normalize().trim();
    if (tag && !tags.has(tag.toLowerCase())) tags.set(tag.toLowerCase(), tag);
  }
  return [...tags.values()];
}

export function readProjectTags(scope: string): ProjectTags {
  const tags = new Map<string, string[]>();
  if (!scope) return tags;
  try {
    const stored = JSON.parse(localStorage.getItem(storageKey(scope)) || '{}');
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return tags;
    for (const [key, values] of Object.entries(stored)) {
      if (!Array.isArray(values)) continue;
      const names = normalizeTags(values);
      if (names.length) tags.set(key, names);
    }
  } catch {
    // Invalid or unavailable local storage must not prevent loading the project list.
  }
  return tags;
}

export function saveProjectTags(scope: string, key: string, values: string[]): ProjectTags {
  const tags = new Map(readProjectTags(scope));
  const names = normalizeTags(values);
  if (names.length) tags.set(key, names);
  else tags.delete(key);
  // Let the editor report storage failures instead of silently losing changes.
  localStorage.setItem(storageKey(scope), JSON.stringify(Object.fromEntries(tags)));
  return tags;
}

export function projectTagOptions(rows: SidebarPmRow[], tags: ProjectTags) {
  const names = normalizeTags(rows.flatMap(row => tags.get(row.key) ?? []));
  return names.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

// null means no filter; the empty string exclusively represents untagged projects.
export function filterProjectsByTag(rows: SidebarPmRow[], tags: ProjectTags, filter: string | null) {
  if (filter === null) return rows;
  return rows.filter(row => {
    const names = tags.get(row.key) ?? [];
    return filter === '' ? !names.length : names.some(name => name.toLowerCase() === filter);
  });
}

export function groupProjectsByTag(
  rows: SidebarPmRow[],
  tags: ProjectTags,
  settledCounts?: Map<string, number>,
) {
  const { attention, online, inactive } = groupProjectRows(rows, { settledCounts });
  const groups = new Map<string, { label: string; rows: SidebarPmRow[] }>();
  for (const row of [...attention, ...online, ...inactive]) {
    const labels = tags.get(row.key);
    for (const label of labels?.length ? labels : ['']) {
      const key = label.toLowerCase();
      const group = groups.get(key);
      if (group) group.rows.push(row);
      else groups.set(key, { label, rows: [row] });
    }
  }
  return [...groups.values()].sort((a, b) =>
    !a.label ? 1 : !b.label ? -1 : a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
}
