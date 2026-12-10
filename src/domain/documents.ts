import type { LedgerEvent, TaskRecord } from '../bridge/types';
import { eventTimeUtcMs, formatLocalTimestamp, hasExplicitTimezone, type Lang, normalizeLang, squash, t } from './i18n';

export const DOC_MAX_BYTES = 1_000_000;
export const DOC_INITIAL_BYTES = 64_000;
export const MEMORY_SLUG_MAX = 40;

export const LIBRARY_ROOTS = new Set(['docs', 'repo_docs', 'research', 'instructions']);
export const MEMORY_ROOTS = new Set(['memory', 'personal']);
export const ALL_DOC_ROOTS = new Set([
  'docs',
  'repo_docs',
  'research',
  'instructions',
  'memory',
  'personal',
  'project',
  'user',
  'repo',
]);

export const MEMORY_TOPICS = ['architecture', 'ui', 'workflow', 'ops', 'reference', 'pitfalls'] as const;
export type MemoryTopic = (typeof MEMORY_TOPICS)[number] | string;

export const DEFAULT_TYPE_TOPIC: Record<string, string> = {
  project: 'architecture',
  feedback: 'workflow',
  reference: 'reference',
  pitfall: 'pitfalls',
  user: 'workflow',
};

const REPO_DOCS_DESIGN_SEGMENTS = new Set(['design', 'designs', 'rfc', 'rfcs', 'adr', 'adrs', 'architecture', 'specs']);
const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|heic|tiff?|bmp|svg|avif)$/i;
const PREVIEWABLE_IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
const NON_TEXT_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|svg|pdf)$/i;

export function fileName(path?: string | null): string {
  const raw = String(path ?? '');
  return raw.split('/').filter(Boolean).pop() || raw;
}

export function isImagePath(path?: string | null): boolean {
  return IMAGE_EXT_RE.test(String(path ?? '').trim());
}

export function isPreviewableImage(path?: string | null): boolean {
  return PREVIEWABLE_IMAGE_EXT.test(String(path ?? '').trim());
}

export function formatBytes(bytes?: number | null): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) {
    const kb = n / 1024;
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1).replace(/\.0$/, '')} KB`;
  }
  const mb = n / (1024 * 1024);
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1).replace(/\.0$/, '')} MB`;
}

export function contextDay(iso?: string | null, currentYear: string = '', clockOffsetMs: number = 0): string {
  const raw = String(iso ?? '').trim();
  if (!raw) return '';
  let localDay = raw;
  if (hasExplicitTimezone(raw) || (clockOffsetMs !== 0 && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(raw))) {
    const ms = eventTimeUtcMs({ at: raw }, clockOffsetMs);
    if (ms > 0) {
      const formatted = formatLocalTimestamp(ms);
      if (formatted) localDay = formatted;
    }
  }
  const m = /^(\d{4})-(\d{2}-\d{2})/.exec(localDay);
  if (!m) return raw;
  return currentYear && m[1] === currentYear ? m[2] : `${m[1]}-${m[2]}`;
}

export interface LibraryFileEntry {
  root: string;
  path: string;
  kind?: string;
  title?: string;
  summary?: string;
  description?: string;
  modified?: string;
  size?: number;
  writable?: boolean;
  archive?: boolean;
  hidden?: boolean;
  entries?: number;
  superseded_by?: string;
  task?: string;
  task_title?: string;
  published?: boolean;
  source?: string;
  show?: string;
  [key: string]: unknown;
}

export interface LibraryDocRow {
  key: string;
  depth: number;
  folder: boolean;
  open: boolean;
  name: string;
  title: string;
  desc: string;
  kindLabel: string;
  modified: string;
  size: string;
  readable: boolean;
  writable: boolean;
  readOnly: boolean;
  archive: boolean;
  supersededBy?: string;
  task?: string;
  taskTitle?: string;
  published?: boolean;
  root: string;
  path: string;
  file: LibraryFileEntry;
  count: number;
}

export interface LibrarySection {
  id: string;
  title: string;
  count: number;
  writable: boolean;
  readOnly: boolean;
  truncated?: boolean;
  shown?: number;
  total?: number;
  rows: LibraryDocRow[];
}

export function researchFallbackTitle(path?: string | null): string {
  const clean = String(path ?? '').replace(/^(?:evidence|docs\/research|published)\//i, '');
  if (!clean) return '';
  if (/(?:^|\/)README\.md$/i.test(clean)) {
    const parts = clean.split('/').filter(Boolean);
    return parts.length >= 2 ? parts[parts.length - 2] : clean.replace(/\.md$/i, '');
  }
  return clean.replace(/\.(md|markdown)$/i, '');
}

export function libraryDocTitle(file?: Partial<LibraryFileEntry> | null): string {
  if (!file) return '';
  if (file.root === 'research') {
    return String(file.title ?? '').trim() || researchFallbackTitle(file.path) || fileName(file.path);
  }
  if (file.root === 'instructions') return String(file.path ?? '');
  return fileName(file.path);
}

export function isWritableDoc(file?: Partial<LibraryFileEntry> | null): boolean {
  if (!file || file.kind === 'folder' || file.archive) return false;
  if (
    file.root === 'repo_docs' ||
    file.root === 'research' ||
    file.root === 'instructions' ||
    file.root === 'repo' ||
    file.root === 'local'
  ) {
    return false;
  }
  if (file.writable !== undefined) return Boolean(file.writable);
  return file.root === 'docs' || file.root === 'memory' || file.root === 'personal';
}

export function contextReadable(file?: Partial<LibraryFileEntry> | null): boolean {
  if (!file || file.kind === 'folder') return false;
  const p = String(file.path ?? '');
  if (file.show === 'image' || NON_TEXT_EXT.test(p)) return false;
  if (Number(file.size) > DOC_MAX_BYTES) return false;
  return true;
}

export function contextKindLabel(
  lang: Lang | string,
  file?: Partial<LibraryFileEntry> | null,
  count: number = 0,
): string {
  if (!file) return t(lang, 'kindFile');
  if (file.kind === 'folder') return t(lang, 'kindFolderCount', count);
  if (file.kind === 'memory') return t(lang, `memType_${String(file.type || 'project')}`);
  if (file.archive) {
    return file.entries
      ? `${t(lang, 'archiveLabel')} · ${t(lang, 'archiveEntries', file.entries)}`
      : t(lang, 'archiveLabel');
  }
  const base = fileName(file.path);
  if (base === 'MEMORY.md') return t(lang, 'kindMemoryIndex');
  if ((file.root === 'project' || file.root === 'docs') && file.path === 'decisions.md') {
    return t(lang, 'kindDecisions');
  }
  if (file.root === 'project' && file.path === 'handover.md') return t(lang, 'kindHandover');
  if (file.kind === 'md' || file.kind === 'markdown') return 'Markdown';
  if (/^(png|jpe?g|gif|webp|bmp|avif)$/i.test(String(file.kind ?? ''))) return t(lang, 'kindImage');
  const k = String(file.kind ?? '');
  return k && k !== 'file' && /^[a-z0-9]{1,8}$/i.test(k) ? k.toUpperCase() : t(lang, 'kindFile');
}

function normalizeLibraryInput(
  raw: unknown,
): { roots: Array<{ id: string; total?: number; truncated?: boolean }>; files: LibraryFileEntry[] } {
  if (Array.isArray(raw)) {
    return {
      roots: [],
      files: raw.filter(
        (f): f is LibraryFileEntry => Boolean(f && typeof f === 'object' && (f as LibraryFileEntry).root && (f as LibraryFileEntry).path),
      ),
    };
  }
  if (raw && typeof raw === 'object') {
    const obj = raw as { roots?: unknown[]; files?: unknown[] };
    const roots = Array.isArray(obj.roots)
      ? obj.roots.filter((r): r is { id: string; total?: number; truncated?: boolean } => Boolean(r && typeof r === 'object' && 'id' in r))
      : [];
    const files = Array.isArray(obj.files)
      ? obj.files.filter(
          (f): f is LibraryFileEntry => Boolean(f && typeof f === 'object' && (f as LibraryFileEntry).root && (f as LibraryFileEntry).path),
        )
      : [];
    return { roots, files };
  }
  return { roots: [], files: [] };
}

function buildDocsRows(
  items: LibraryFileEntry[],
  closed: Set<string>,
  lang: Lang,
  currentYear: string,
): LibraryDocRow[] {
  const visible = items.filter((f) => !(f.archive && f.hidden));
  const childrenOf = (dir: string) =>
    visible.filter((f) => {
      if (!dir) return !f.path.includes('/');
      return f.path.startsWith(`${dir}/`) && !f.path.slice(dir.length + 1).includes('/');
    });
  const docRank = (file: LibraryFileEntry, dir: string) => {
    if (dir === '' && file.archive) return 99;
    if (file.kind === 'folder') return 0;
    if (file.superseded_by) return 50;
    return 1;
  };

  const rows: LibraryDocRow[] = [];
  const walk = (dir: string, depth: number) => {
    const here = childrenOf(dir);
    here.sort((a, b) => {
      const ra = docRank(a, dir);
      const rb = docRank(b, dir);
      if (ra !== rb) return ra - rb;
      if (a.kind === 'folder') return a.path.localeCompare(b.path);
      return String(b.modified ?? '').localeCompare(String(a.modified ?? '')) || a.path.localeCompare(b.path);
    });
    for (const f of here) {
      const key = `${f.root}/${f.path}`;
      const folder = f.kind === 'folder';
      const count = folder ? childrenOf(f.path).length : 0;
      const open = folder ? !closed.has(key) : false;
      const title = libraryDocTitle(f);
      rows.push({
        key,
        depth,
        folder,
        open,
        name: fileName(f.path),
        title,
        desc: f.title && f.title !== title ? f.title : '',
        kindLabel: contextKindLabel(lang, f, count),
        modified: contextDay(f.modified, currentYear),
        size: folder ? '' : formatBytes(f.size),
        readable: contextReadable(f),
        writable: isWritableDoc(f),
        readOnly: !folder && !isWritableDoc(f),
        archive: Boolean(f.archive),
        supersededBy: f.superseded_by || '',
        root: f.root,
        path: f.path,
        file: f,
        count,
      });
      if (folder && open) walk(f.path, depth + 1);
    }
  };
  walk('', 0);
  return rows;
}

function buildRepoDocsRows(
  items: LibraryFileEntry[],
  closed: Set<string>,
  lang: Lang,
  currentYear: string,
): LibraryDocRow[] {
  const fileItems = items.filter((f) => f.kind !== 'folder');
  if (!fileItems.length) return [];

  const hasMultiPrefix = fileItems.some((f) => {
    const segs = f.path.split('/');
    return segs.length >= 3 && segs[0] !== 'docs' && segs[0] !== 'doc';
  });
  const stripShell =
    !hasMultiPrefix &&
    (() => {
      const seen = new Set<string>();
      for (const f of fileItems) {
        const v = f.path.replace(/^(?:docs|doc)\//, '');
        if (!v || seen.has(v)) return false;
        seen.add(v);
      }
      return true;
    })();

  type TreeNode =
    | { kind: 'folder'; vDir: string; name: string; realPath: string; key: string; design: boolean }
    | { kind: 'file'; file: LibraryFileEntry };

  const folderMap = new Map<string, Extract<TreeNode, { kind: 'folder' }>>();
  const childrenByParent = new Map<string, TreeNode[]>();
  const addChild = (parentKey: string, node: TreeNode) => {
    const list = childrenByParent.get(parentKey) || [];
    list.push(node);
    childrenByParent.set(parentKey, list);
  };

  for (const f of fileItems) {
    const stripped = stripShell && /^(?:docs|doc)\//.test(f.path);
    const visualPath = stripped ? f.path.replace(/^(?:docs|doc)\//, '') : f.path;
    const shellPrefix = stripped ? f.path.slice(0, f.path.indexOf('/') + 1) : '';
    const vParts = visualPath.split('/');
    let parentKey = '';
    for (let i = 0; i < vParts.length - 1; i++) {
      const vDir = vParts.slice(0, i + 1).join('/');
      if (!folderMap.has(vDir)) {
        const realPath = shellPrefix + vDir;
        const folderNode: Extract<TreeNode, { kind: 'folder' }> = {
          kind: 'folder',
          vDir,
          name: vParts[i],
          realPath,
          key: `repo_docs/${realPath}`,
          design: realPath.split('/').some((s) => REPO_DOCS_DESIGN_SEGMENTS.has(s.toLowerCase())),
        };
        folderMap.set(vDir, folderNode);
        addChild(parentKey, folderNode);
      }
      parentKey = vDir;
    }
    addChild(parentKey, { kind: 'file', file: f });
  }

  const largeTree = fileItems.length > 15;
  const rows: LibraryDocRow[] = [];
  const walk = (parentKey: string, depth: number) => {
    const here = childrenByParent.get(parentKey) || [];
    here.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
      if (a.kind === 'folder' && b.kind === 'folder') {
        if (a.design !== b.design) return a.design ? -1 : 1;
        return a.name.localeCompare(b.name);
      }
      if (a.kind === 'file' && b.kind === 'file') {
        return (
          String(b.file.modified ?? '').localeCompare(String(a.file.modified ?? '')) ||
          a.file.path.localeCompare(b.file.path)
        );
      }
      return 0;
    });

    for (const node of here) {
      if (node.kind === 'folder') {
        const count = (childrenByParent.get(node.vDir) || []).length;
        const defaultClosed = largeTree && !node.design;
        const open = defaultClosed ? closed.has(node.key) : !closed.has(node.key);
        const syntheticFile: LibraryFileEntry = {
          root: 'repo_docs',
          path: node.realPath,
          kind: 'folder',
          writable: false,
        };
        rows.push({
          key: node.key,
          depth,
          folder: true,
          open,
          name: node.name,
          title: node.name,
          desc: '',
          kindLabel: contextKindLabel(lang, syntheticFile, count),
          modified: '',
          size: '',
          readable: false,
          writable: false,
          readOnly: true,
          archive: false,
          root: 'repo_docs',
          path: node.realPath,
          file: syntheticFile,
          count,
        });
        if (open) walk(node.vDir, depth + 1);
      } else {
        const f = node.file;
        const title = libraryDocTitle(f);
        rows.push({
          key: `repo_docs/${f.path}`,
          depth,
          folder: false,
          open: false,
          name: fileName(f.path),
          title,
          desc: f.title && f.title !== title ? f.title : String(f.summary ?? ''),
          kindLabel: contextKindLabel(lang, f),
          modified: contextDay(f.modified, currentYear),
          size: formatBytes(f.size),
          readable: contextReadable(f),
          writable: false,
          readOnly: true,
          archive: false,
          task: f.task || '',
          taskTitle: f.task_title || '',
          root: 'repo_docs',
          path: f.path,
          file: f,
          count: 0,
        });
      }
    }
  };
  walk('', 0);
  return rows;
}

export function groupLibraryDocs(
  rawFiles: unknown,
  opts: {
    closedFolders?: Iterable<string>;
    lang?: Lang | string;
    currentYear?: string;
  } = {},
): LibrarySection[] {
  const { roots, files } = normalizeLibraryInput(rawFiles);
  const closedSet = new Set(opts.closedFolders ?? []);
  const lang = normalizeLang(opts.lang);
  const currentYear = String(opts.currentYear ?? '');

  const docsItems = files.filter((f) => f.root === 'docs');
  const repoDocsItems = files.filter((f) => f.root === 'repo_docs');
  const researchItems = files
    .filter((f) => f.root === 'research')
    .sort((a, b) => String(b.modified ?? '').localeCompare(String(a.modified ?? '')) || a.path.localeCompare(b.path));
  const instrItems = files
    .filter((f) => f.root === 'instructions')
    .sort((a, b) => a.path.localeCompare(b.path));

  const sections: LibrarySection[] = [];
  const docsFileCount = docsItems.filter((f) => f.kind !== 'folder' && !(f.archive && f.hidden)).length;
  sections.push({
    id: 'docs',
    title: t(lang, 'libraryGroupDocs'),
    count: docsFileCount,
    writable: true,
    readOnly: false,
    rows: buildDocsRows(docsItems, closedSet, lang, currentYear),
  });

  const repoDocsCount = repoDocsItems.filter((f) => f.kind !== 'folder').length;
  if (repoDocsCount > 0) {
    const rdRoot = roots.find((r) => r.id === 'repo_docs');
    sections.push({
      id: 'repo_docs',
      title: t(lang, 'libraryGroupRepoDocs'),
      count: repoDocsCount,
      shown: repoDocsCount,
      total: Number(rdRoot?.total) || repoDocsCount,
      truncated: Boolean(rdRoot?.truncated),
      writable: false,
      readOnly: true,
      rows: buildRepoDocsRows(repoDocsItems, closedSet, lang, currentYear),
    });
  }

  if (researchItems.length > 0) {
    sections.push({
      id: 'research',
      title: t(lang, 'libraryGroupResearch'),
      count: researchItems.length,
      writable: false,
      readOnly: true,
      rows: researchItems.map((f) => ({
        key: `${f.root}/${f.path}`,
        depth: 0,
        folder: false,
        open: false,
        name: fileName(f.path),
        title: libraryDocTitle(f),
        desc: String(f.summary ?? f.description ?? ''),
        kindLabel: t(lang, 'libraryGroupResearch'),
        modified: contextDay(f.modified, currentYear),
        size: formatBytes(f.size),
        readable: contextReadable(f),
        writable: false,
        readOnly: true,
        archive: false,
        task: f.task || '',
        taskTitle: f.task_title || '',
        published: Boolean(f.published),
        root: f.root,
        path: f.path,
        file: f,
        count: 0,
      })),
    });
  }

  if (instrItems.length > 0) {
    sections.push({
      id: 'instructions',
      title: t(lang, 'libraryGroupInstructions'),
      count: instrItems.length,
      writable: false,
      readOnly: true,
      rows: instrItems.map((f) => {
        const title = libraryDocTitle(f);
        return {
          key: `${f.root}/${f.path}`,
          depth: 0,
          folder: false,
          open: false,
          name: fileName(f.path),
          title,
          desc: f.title && f.title !== title ? f.title : '',
          kindLabel: contextKindLabel(lang, f),
          modified: contextDay(f.modified, currentYear),
          size: formatBytes(f.size),
          readable: contextReadable(f),
          writable: false,
          readOnly: true,
          archive: false,
          root: f.root,
          path: f.path,
          file: f,
          count: 0,
        };
      }),
    });
  }

  return sections;
}

export const libraryGroups = groupLibraryDocs;

// ---- Memory Grouping, Frontmatter & Markdown Serialization ------------------

export interface MemoryFileEntry {
  root: string;
  path: string;
  name: string;
  description?: string;
  type?: string;
  topic?: string;
  layer?: 'project' | 'personal' | string;
  modified?: string;
  size?: number;
  writable?: boolean;
  expired?: boolean;
  stale_days?: number;
  quote?: string;
  [key: string]: unknown;
}

export interface MemoryRow {
  key: string;
  depth: number;
  name: string;
  title: string;
  desc: string;
  type: string;
  typeLabel: string;
  topic: string;
  topicLabel: string;
  layer: string;
  layerLabel: string;
  modified: string;
  size: string;
  writable: boolean;
  expired: boolean;
  dimmed: boolean;
  root: string;
  path: string;
  file: MemoryFileEntry;
}

export interface MemoryTopicGroup {
  id: string;
  key: string;
  title: string;
  count: number;
  open: boolean;
  dimmed: boolean;
  rows: MemoryRow[];
}

export interface GroupedMemories {
  project: {
    id: 'project';
    title: string;
    count: number;
    open: boolean;
    primaryTopics: MemoryTopicGroup[];
    foldedTopics: MemoryTopicGroup[];
  };
  candidates: {
    id: 'candidates';
    title: string;
    count: number;
    open: boolean;
    dimmed: boolean;
    rows: Array<Record<string, unknown>>;
  };
  personal: {
    id: 'personal';
    title: string;
    count: number;
    open: boolean;
    rows: MemoryRow[];
  };
}

export function groupMemories(
  rawPayload: unknown,
  opts: {
    foldOverrides?: Map<string, boolean> | Record<string, boolean>;
    projectOpen?: boolean;
    personalOpen?: boolean;
    candidatesOpen?: boolean;
    lang?: Lang | string;
    currentYear?: string;
  } = {},
): GroupedMemories {
  const lang = normalizeLang(opts.lang);
  const currentYear = String(opts.currentYear ?? '');
  const overrides =
    opts.foldOverrides instanceof Map
      ? opts.foldOverrides
      : new Map(Object.entries(opts.foldOverrides ?? {}));

  const rawList: MemoryFileEntry[] = Array.isArray(rawPayload)
    ? (rawPayload as MemoryFileEntry[])
    : Array.isArray((rawPayload as { files?: unknown[] } | null)?.files)
      ? ((rawPayload as { files: MemoryFileEntry[] }).files)
      : [];

  const files = rawList
    .filter((m): m is MemoryFileEntry => Boolean(m && typeof m === 'object' && m.path))
    .map((m) => ({
      ...m,
      root: m.root || (m.layer === 'personal' ? 'personal' : 'memory'),
      name: m.name || fileName(m.path).replace(/\.md$/i, ''),
      layer: m.layer || (m.root === 'personal' ? 'personal' : 'project'),
      type: m.type || (m.root === 'personal' ? 'user' : 'project'),
      topic: m.topic || DEFAULT_TYPE_TOPIC[String(m.type || 'project')] || 'architecture',
    }));

  const rawTopics = Array.isArray((rawPayload as { topics?: unknown[] } | null)?.topics)
    ? ((rawPayload as { topics: Array<{ id: string; folded?: boolean }> }).topics)
    : MEMORY_TOPICS.map((id) => ({ id, folded: id === 'pitfalls' }));

  const rawCandidates = Array.isArray((rawPayload as { candidates?: unknown[] } | null)?.candidates)
    ? ((rawPayload as { candidates: Array<Record<string, unknown>> }).candidates)
    : [];

  const byModifiedDesc = (a: MemoryFileEntry, b: MemoryFileEntry) =>
    String(b.modified ?? '').localeCompare(String(a.modified ?? '')) || a.name.localeCompare(b.name);

  const projectFiles = files.filter((f) => f.layer === 'project').sort(byModifiedDesc);
  const personalFiles = files.filter((f) => f.layer === 'personal').sort(byModifiedDesc);

  const toRow = (m: MemoryFileEntry, depth: number): MemoryRow => {
    const type = String(m.type || 'project');
    const topic = String(m.topic || 'architecture');
    const typeLabel = t(lang, `memType_${type}`);
    const topicLabel = t(lang, `topic_${topic}`);
    const layerLabel = t(lang, m.layer === 'personal' ? 'memLayerUser' : 'memLayerProject');
    return {
      key: `${m.root}/${m.path}`,
      depth,
      name: m.name,
      title: m.name,
      desc: String(m.description ?? ''),
      type,
      typeLabel,
      topic,
      topicLabel,
      layer: String(m.layer),
      layerLabel,
      modified: contextDay(m.modified, currentYear),
      size: formatBytes(m.size),
      writable: m.writable !== false,
      expired: Boolean(m.expired),
      dimmed: type === 'pitfall' || Boolean(m.expired),
      root: m.root,
      path: m.path,
      file: m,
    };
  };

  const primaryTopics: MemoryTopicGroup[] = [];
  const foldedTopics: MemoryTopicGroup[] = [];

  for (const tp of rawTopics) {
    const items = projectFiles.filter((f) => f.topic === tp.id);
    if (!items.length) continue;
    const topicKey = `topic:${tp.id}`;
    const open = overrides.has(topicKey) ? Boolean(overrides.get(topicKey)) : !tp.folded;
    const group: MemoryTopicGroup = {
      id: tp.id,
      key: topicKey,
      title: t(lang, `topic_${tp.id}`),
      count: items.length,
      open,
      dimmed: Boolean(tp.folded),
      rows: items.map((m) => toRow(m, 1)),
    };
    if (tp.folded) foldedTopics.push(group);
    else primaryTopics.push(group);
  }

  const knownTopics = new Set(rawTopics.map((tp) => tp.id));
  const extraFiles = projectFiles.filter((f) => !knownTopics.has(String(f.topic)));
  if (extraFiles.length > 0) {
    const topicKey = 'topic:other';
    primaryTopics.push({
      id: 'other',
      key: topicKey,
      title: t(lang, 'topic_architecture'),
      count: extraFiles.length,
      open: overrides.has(topicKey) ? Boolean(overrides.get(topicKey)) : true,
      dimmed: false,
      rows: extraFiles.map((m) => toRow(m, 1)),
    });
  }

  return {
    project: {
      id: 'project',
      title: t(lang, 'memoryGroupProject'),
      count: projectFiles.length,
      open: opts.projectOpen !== false,
      primaryTopics,
      foldedTopics,
    },
    candidates: {
      id: 'candidates',
      title: t(lang, 'memoryGroupCandidates'),
      count: rawCandidates.length,
      open: Boolean(opts.candidatesOpen),
      dimmed: true,
      rows: rawCandidates.map((c) => ({
        ...c,
        typeLabel: t(lang, `memType_${String(c.type || 'project')}`),
        modified: contextDay(String(c.modified ?? ''), currentYear),
      })),
    },
    personal: {
      id: 'personal',
      title: t(lang, 'memoryGroupPersonal'),
      count: personalFiles.length,
      open: Boolean(opts.personalOpen),
      rows: personalFiles.map((m) => toRow(m, 0)),
    },
  };
}

export const memoryGroups = groupMemories;

function unquoteScalar(raw: string): string {
  const s = String(raw ?? '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const v: unknown = JSON.parse(s);
      if (typeof v === 'string') return v;
    } catch {
      /* fall through */
    }
    return s.slice(1, -1);
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

const KNOWN_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'node_type',
  'type',
  'topic',
  'modified',
  'by',
  'quote',
  'quote_checked',
  'verified',
  'checked',
  'expires',
  'task',
]);

export interface ParsedFrontmatter {
  hasFrontmatter: boolean;
  fields: Record<string, string>;
  extra: Record<string, string>;
  body: string;
}

export function parseFrontmatter(text: string): ParsedFrontmatter {
  const raw = String(text ?? '');
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { hasFrontmatter: false, fields: {}, extra: {}, body: raw };
  }
  const closeAt = normalized.indexOf('\n---', 3);
  if (closeAt < 0) {
    return { hasFrontmatter: false, fields: {}, extra: {}, body: raw };
  }
  const afterFence = closeAt + 4;
  if (afterFence < normalized.length && normalized[afterFence] !== '\n') {
    return { hasFrontmatter: false, fields: {}, extra: {}, body: raw };
  }
  const head = normalized.slice(4, closeAt);
  const body = normalized
    .slice(afterFence < normalized.length ? afterFence + 1 : afterFence)
    .replace(/^\n+/, '')
    .replace(/\s+$/, '');

  const fields: Record<string, string> = {};
  const extra: Record<string, string> = {};
  let inMeta = false;

  for (const line of head.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colon = trimmed.indexOf(':');
    if (colon <= 0) continue;
    const key = trimmed.slice(0, colon).trim();
    const val = trimmed.slice(colon + 1);
    const top = line[0] !== ' ' && line[0] !== '\t';
    if (top) inMeta = key === 'metadata' && !val.trim();
    if (!top && !inMeta) continue;
    if (top && inMeta) continue;
    const parsedVal = unquoteScalar(val);
    fields[key] = parsedVal;
    if (!top && !KNOWN_FRONTMATTER_KEYS.has(key)) extra[key] = parsedVal;
  }

  return { hasFrontmatter: true, fields, extra, body };
}

export function slugifyMemoryName(raw?: string | null): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/\.md$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MEMORY_SLUG_MAX)
    .replace(/-+$/, '');
}

export function uniqueMemorySlug(baseSlug: string, taken?: Iterable<string>): string {
  const base = slugifyMemoryName(baseSlug) || 'memory';
  const used = new Set<string>();
  if (taken) {
    for (const item of taken) used.add(String(item).toLowerCase());
  }
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const prefix = base.slice(0, Math.max(1, MEMORY_SLUG_MAX - suffix.length)).replace(/-+$/, '') || 'm';
    const cand = `${prefix}${suffix}`;
    if (!used.has(cand)) return cand;
  }
}

const MEMORY_META_OUT = ['modified', 'by', 'quote', 'quote_checked', 'verified', 'checked', 'expires', 'task'];
const MEMORY_BARE_KEYS = new Set(['node_type', 'type', 'topic', 'modified', 'quote_checked', 'checked', 'expires']);

export function buildMemoryMarkdown(input: {
  name?: string;
  description?: string;
  type?: string;
  topic?: string;
  body?: string;
  existingRaw?: string;
}): string {
  const parsed = input.existingRaw
    ? parseFrontmatter(input.existingRaw)
    : { hasFrontmatter: false, fields: {} as Record<string, string>, extra: {} as Record<string, string>, body: '' };
  const prev = parsed.fields;
  const slug = slugifyMemoryName(input.name) || prev.name || 'memory';
  const desc = squash(input.description) || squash(prev.description) || slug;
  const cleanBody = String(input.body ?? '').replace(/\r\n/g, '\n').trim() || desc;
  const memType = String(input.type || prev.type || 'project');
  const memTopic = String(input.topic || prev.topic || DEFAULT_TYPE_TOPIC[memType] || 'architecture');

  const metaEntries: Array<[string, string]> = [['node_type', 'memory']];
  for (const [k, v] of Object.entries(parsed.extra)) {
    if (v) metaEntries.push([k, v]);
  }
  metaEntries.push(['type', memType]);
  metaEntries.push(['topic', memTopic]);
  for (const k of MEMORY_META_OUT) {
    if (prev[k]) metaEntries.push([k, prev[k]]);
  }

  return [
    '---',
    `name: ${slug}`,
    `description: ${JSON.stringify(desc)}`,
    'metadata:',
    ...metaEntries.map(([k, v]) => `  ${k}: ${MEMORY_BARE_KEYS.has(k) ? String(v) : JSON.stringify(String(v))}`),
    '---',
    '',
    cleanBody,
    '',
  ].join('\n');
}

// ---- Reference Link Parsing & Auto-Open Doc Extraction ----------------------

export interface RefLinkFolder {
  path: string;
  alias?: string;
  git?: boolean;
}

export interface RefLinkContext {
  repo?: string;
  folders?: RefLinkFolder[];
  ledgerHome?: string;
  homeDir?: string;
  slug?: string;
  conversation?: string;
  worktrees?: string | string[] | null;
  machine?: string;
}

export type ParsedRefLink =
  | { kind: 'thread'; target: string }
  | { kind: 'session'; target: string }
  | { kind: 'library'; target: string; root: string; path: string }
  | { kind: 'file'; target: string; path: string };

export function normalizeDocRoot(root?: string | null): string {
  const r = String(root ?? '').trim();
  if (r === 'repo_docs' || r === 'instructions') return 'repo';
  if (r === 'project') return 'docs';
  if (r === 'user') return 'personal';
  return r || 'docs';
}

/**
 * Normalizes a `(root, path)` document locator into canonical `pm.py` / ledger roots:
 * - `project/MEMORY.md` or `docs/MEMORY.md` -> `memory/MEMORY.md`
 * - `project/memory/<file>.md` -> `memory/<file>.md`
 * - `user/<file>.md` -> `personal/<file>.md`
 * - `repo_docs/...` / `instructions/...` -> `repo/...`
 */
export function normalizeDocLocation(
  rawRoot?: string | null,
  rawPath?: string | null,
): { root: string; path: string } {
  const trimmedRoot = String(rawRoot ?? '').trim();
  if (trimmedRoot === 'local') {
    return { root: 'local', path: String(rawPath ?? '').trim() };
  }
  const trimmedPath = String(rawPath ?? '').trim().replace(/^\/+/, '');
  if (trimmedRoot === 'project' && trimmedPath.startsWith('memory/')) {
    return { root: 'memory', path: trimmedPath.slice('memory/'.length) };
  }
  if ((trimmedRoot === 'project' || trimmedRoot === 'docs') && trimmedPath === 'MEMORY.md') {
    return { root: 'memory', path: 'MEMORY.md' };
  }
  return { root: normalizeDocRoot(trimmedRoot), path: trimmedPath };
}

function decodeRefTarget(raw: string): string {
  try {
    return decodeURIComponent(String(raw ?? ''));
  } catch {
    return '';
  }
}

function normalizeFsPath(raw?: string | null): string {
  let s = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!s) return '';
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  if (s.length > 1) s = s.replace(/\/+$/, '');
  return s;
}

function stripBasePrefix(fullPath: string, basePath: string): string | null {
  const base = normalizeFsPath(basePath);
  if (!base) return null;
  const isWin = /^[A-Za-z]:\//.test(base) || /^[A-Za-z]:\//.test(fullPath);
  const fullCmp = isWin ? fullPath.toLowerCase() : fullPath;
  const baseCmp = isWin ? base.toLowerCase() : base;
  const prefix = baseCmp.endsWith('/') ? baseCmp : `${baseCmp}/`;
  if (!fullCmp.startsWith(prefix)) return null;
  return fullPath.slice(prefix.length);
}

function folderLeafName(path?: string | null): string {
  const norm = normalizeFsPath(path);
  if (!norm) return '';
  const parts = norm.split('/').filter(Boolean);
  return parts[parts.length - 1] || '';
}

function inferLedgerHome(ctx?: RefLinkContext | null): string {
  const conv = normalizeFsPath(ctx?.conversation || '');
  const slug = String(ctx?.slug || '').trim();
  if (conv && slug) {
    const marker = `/projects/${slug}/`;
    const idx = conv.lastIndexOf(marker);
    if (idx > 0) return conv.slice(0, idx);
  }
  const direct = normalizeFsPath(ctx?.ledgerHome || '');
  if (direct) return direct;
  return '';
}

function inferHomeDir(ctx?: RefLinkContext | null): string {
  if (!ctx || typeof ctx !== 'object') return '';
  const direct = normalizeFsPath(ctx.homeDir || '');
  if (direct) return direct;
  const ledgerHome = inferLedgerHome(ctx);
  if (ledgerHome) {
    const m = /^(.+)\/(?:\.claude\/pm|\.dudu)$/.exec(ledgerHome);
    if (m && m[1]) return m[1];
  }
  const wtRaw = Array.isArray(ctx.worktrees) ? ctx.worktrees[0] : ctx.worktrees;
  const worktrees = normalizeFsPath(typeof wtRaw === 'string' ? wtRaw : '');
  if (worktrees) {
    const m = /^(.+)\/\.herdr\/worktrees(?:\/.*)?$/.exec(worktrees);
    if (m && m[1]) return m[1];
  }
  const candidates: string[] = [];
  if (Array.isArray(ctx.folders)) {
    for (const f of ctx.folders) {
      if (f?.path) candidates.push(f.path);
    }
  }
  if (ctx.repo) candidates.push(ctx.repo);
  for (const raw of candidates) {
    const norm = normalizeFsPath(raw);
    const m = /^((?:\/(?:home|Users)\/[^/]+)|(?:[A-Za-z]:\/Users\/[^/]+)|(?:\/root))(?:\/|$)/.exec(norm);
    if (m && m[1]) return m[1];
  }
  return '';
}

function expandBasePath(basePath: string | undefined, homeDir: string): string {
  const norm = normalizeFsPath(basePath || '');
  if (!norm) return '';
  if (norm === '~') return homeDir || '';
  if (norm.startsWith('~/')) return homeDir ? `${homeDir}/${norm.slice(2)}` : '';
  return norm;
}

export function validRelParts(rel: string, allowGit: boolean = false): string[] | null {
  if (!rel || rel.startsWith('/') || rel.endsWith('/') || rel.includes('\\') || rel.includes('\0')) {
    return null;
  }
  const parts = rel.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || (!allowGit && p === '.git'))) return null;
  return parts;
}

const SENSITIVE_FALLBACK_DIRS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.kube', '.docker']);
const SENSITIVE_FALLBACK_BASENAME_EXACT = new Set([
  '.env',
  '.envrc',
  '.git-credentials',
  '.npmrc',
  '.pypirc',
  '.netrc',
  '.htpasswd',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'master.key',
]);
const ALLOWED_ENV_TEMPLATE_BASENAMES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
]);
const SENSITIVE_FALLBACK_BASENAME_RE =
  /^(?:\.env\..+|id_(?:rsa|ed25519|ecdsa|dsa).*|service-account.*\.json|.*\.tfstate.*|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/i;

/**
 * Returns true if a relative repository path points to a sensitive secret/key/dot-config file
 * that must NEVER be read via `DocTabView`'s unindexed disk fallback (e.g. `.git/`, `.env*`,
 * `*.pem`, `*.key`, `id_rsa*`, `.git-credentials`). `.env.example` / `.env.sample` and normal
 * workspace docs like `evidence/` and `briefs/` are allowed.
 */
export function isSensitiveRepoFallbackPath(relPath?: string | null): boolean {
  const norm = String(relPath ?? '').trim().replace(/\\/g, '/');
  if (!norm) return true;
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return true;
  for (const seg of parts) {
    const low = seg.toLowerCase();
    if (low === '..' || SENSITIVE_FALLBACK_DIRS.has(low)) return true;
  }
  const base = parts[parts.length - 1].toLowerCase();
  if (ALLOWED_ENV_TEMPLATE_BASENAMES.has(base)) return false;
  if (SENSITIVE_FALLBACK_BASENAME_EXACT.has(base)) return true;
  if (SENSITIVE_FALLBACK_BASENAME_RE.test(base)) return true;
  return false;
}

/**
 * Resolves a `--root repo` relative path (`<rel>` for single-folder projects,
 * `<alias>/<rel>` for multi-folder projects) to an absolute filesystem path
 * strictly within the project's registered folder(s). Returns `null` if invalid.
 */
export function resolveRepoDiskPath(
  docPath: string,
  ctx?: RefLinkContext | null,
): string | null {
  if (!ctx || typeof ctx !== 'object') return null;
  const parts = validRelParts(String(docPath ?? '').trim());
  if (!parts) return null;

  const homeDir = inferHomeDir(ctx);
  const foldersList = Array.isArray(ctx.folders)
    ? ctx.folders.filter((f) => Boolean(f && typeof f.path === 'string' && f.path.trim()))
    : [];

  let baseDir = '';
  let relParts = parts;

  if (foldersList.length >= 2) {
    if (parts.length < 2) return null;
    const alias = parts[0];
    const matched = foldersList.find(
      (f) => String(f.alias || folderLeafName(f.path) || 'folder') === alias,
    );
    if (!matched) return null;
    baseDir = expandBasePath(matched.path, homeDir) || normalizeFsPath(matched.path);
    relParts = parts.slice(1);
  } else if (foldersList.length === 1) {
    baseDir = expandBasePath(foldersList[0].path, homeDir) || normalizeFsPath(foldersList[0].path);
  } else if (ctx.repo) {
    baseDir = expandBasePath(ctx.repo, homeDir) || normalizeFsPath(ctx.repo);
  }

  if (!baseDir) return null;
  const rel = relParts.join('/');
  return baseDir.endsWith('/') ? `${baseDir}${rel}` : `${baseDir}/${rel}`;
}

const LEGACY_LIBRARY_ROOTS: Record<string, string> = { project: 'docs', user: 'personal' };

function normalizeLibraryRootPath(
  root: string,
  path: string,
): Extract<ParsedRefLink, { kind: 'library' | 'file' }> | null {
  let r = root;
  let p = path;
  if (r === 'repo_docs' || r === 'instructions') {
    if (!validRelParts(p)) return null;
    return { kind: 'file', target: p, path: p };
  }
  if (r === 'project' && p.startsWith('memory/')) {
    r = 'memory';
    p = p.slice('memory/'.length);
  } else if (LEGACY_LIBRARY_ROOTS[r]) {
    r = LEGACY_LIBRARY_ROOTS[r];
  }
  if (!ALL_DOC_ROOTS.has(r) || r === 'repo') return null;
  if (r === 'docs' && /^research\/.+/i.test(p)) {
    r = 'research';
    p = `docs/research/${p.slice('research/'.length)}`;
  } else if (r === 'research' && !p.includes('/') && /\.(?:md|markdown)$/i.test(p)) {
    p = `docs/research/${p}`;
  }
  if (!validRelParts(p, true)) return null;
  return { kind: 'library', target: `${r}/${p}`, root: r, path: p };
}

function resolveAbsoluteFileRef(absPath: string, ctx: RefLinkContext | null): ParsedRefLink | null {
  if (!ctx || typeof ctx !== 'object') return null;
  const norm = normalizeFsPath(absPath);
  if (!norm) return null;
  if (norm.split('/').includes('..')) return null;

  const ledgerHome = inferLedgerHome(ctx);
  const homeDir = inferHomeDir(ctx);
  const slug = String(ctx.slug ?? '').trim();

  if (ledgerHome && slug && !slug.includes('/') && !slug.includes('..')) {
    const projRel = stripBasePrefix(norm, `${ledgerHome}/projects/${slug}`);
    if (projRel) {
      const parts = validRelParts(projRel, true);
      if (!parts) return null;
      if (parts[0] === 'docs' && parts.length >= 2) {
        if (parts[1].toLowerCase() === 'research' && parts.length >= 3) {
          const rPath = `docs/research/${parts.slice(2).join('/')}`;
          return { kind: 'library', target: `research/${rPath}`, root: 'research', path: rPath };
        }
        const dPath = parts.slice(1).join('/');
        return { kind: 'library', target: `docs/${dPath}`, root: 'docs', path: dPath };
      }
      if (parts.length === 1 && parts[0] === 'decisions.md') {
        return { kind: 'library', target: 'docs/decisions.md', root: 'docs', path: 'decisions.md' };
      }
      if (parts[0] === 'research' && parts.length === 3 && parts[2] === 'README.md') {
        const rPath = `${parts[1]}/${parts[2]}`;
        return { kind: 'library', target: `research/${rPath}`, root: 'research', path: rPath };
      }
      if (parts[0] === 'memory' && parts.length === 2 && parts[1].endsWith('.md') && parts[1] !== 'MEMORY.md') {
        return { kind: 'library', target: `memory/${parts[1]}`, root: 'memory', path: parts[1] };
      }
      return null;
    }
    const personalRel = stripBasePrefix(norm, `${ledgerHome}/memory`);
    if (personalRel) {
      const parts = validRelParts(personalRel, true);
      if (parts && parts.length === 1 && parts[0].endsWith('.md') && parts[0] !== 'MEMORY.md') {
        return { kind: 'library', target: `personal/${parts[0]}`, root: 'personal', path: parts[0] };
      }
      return null;
    }
  }

  const foldersList = Array.isArray(ctx.folders)
    ? ctx.folders.filter((f) => Boolean(f && typeof f.path === 'string' && f.path.trim()))
    : [];
  if (foldersList.length >= 2) {
    let best: { baseLen: number; ref: Extract<ParsedRefLink, { kind: 'file' }> } | null = null;
    for (const f of foldersList) {
      const base = expandBasePath(f.path, homeDir) || normalizeFsPath(f.path);
      if (!base) continue;
      const rel = stripBasePrefix(norm, base);
      if (rel && validRelParts(rel)) {
        if (!best || base.length > best.baseLen) {
          const alias = String(f.alias || folderLeafName(base) || 'folder');
          const target = `${alias}/${rel}`;
          best = { baseLen: base.length, ref: { kind: 'file', target, path: target } };
        }
      }
    }
    if (best) return best.ref;
  } else if (foldersList.length === 1) {
    const base = expandBasePath(foldersList[0].path, homeDir) || normalizeFsPath(foldersList[0].path);
    const singleRel = stripBasePrefix(norm, base);
    if (singleRel) {
      if (!validRelParts(singleRel)) return null;
      return { kind: 'file', target: singleRel, path: singleRel };
    }
  }

  const repoBase = expandBasePath(ctx.repo, homeDir) || normalizeFsPath(ctx.repo || '');
  const repoRel = stripBasePrefix(norm, repoBase);
  if (repoRel) {
    if (!validRelParts(repoRel)) return null;
    return { kind: 'file', target: repoRel, path: repoRel };
  }

  return null;
}

function resolveTildeFileRef(tildePath: string, ctx: RefLinkContext | null): ParsedRefLink | null {
  if (!ctx || typeof ctx !== 'object') return null;
  const norm = normalizeFsPath(tildePath);
  if (!norm || !norm.startsWith('~/')) return null;
  if (norm.split('/').includes('..')) return null;

  const ledgerHome = inferLedgerHome(ctx);
  const ledgerMatch = /^~\/(?:\.dudu|\.claude\/pm)\/(.+)$/.exec(norm);
  if (ledgerMatch && ledgerHome) {
    const resolved = resolveAbsoluteFileRef(`${ledgerHome}/${ledgerMatch[1]}`, ctx);
    if (resolved) return resolved;
  }

  const homeDir = inferHomeDir(ctx);
  if (homeDir) {
    const resolved = resolveAbsoluteFileRef(`${homeDir}/${norm.slice(2)}`, ctx);
    if (resolved) return resolved;
  }

  // Fallback: match directly when `ctx.repo` or `ctx.folders` themselves use `~/...` notation
  const foldersList = Array.isArray(ctx.folders)
    ? ctx.folders.filter((f) => Boolean(f && typeof f.path === 'string' && f.path.trim()))
    : [];
  if (foldersList.length >= 2) {
    for (const f of foldersList) {
      const base = normalizeFsPath(f.path);
      if (!base.startsWith('~/')) continue;
      const rel = stripBasePrefix(norm, base);
      if (rel && validRelParts(rel)) {
        const alias = String(f.alias || folderLeafName(base) || 'folder');
        const target = `${alias}/${rel}`;
        return { kind: 'file', target, path: target };
      }
    }
  } else if (foldersList.length === 1) {
    const base = normalizeFsPath(foldersList[0].path);
    if (base.startsWith('~/')) {
      const rel = stripBasePrefix(norm, base);
      if (rel && validRelParts(rel)) return { kind: 'file', target: rel, path: rel };
    }
  }
  const repoNorm = normalizeFsPath(ctx.repo || '');
  if (repoNorm.startsWith('~/')) {
    const rel = stripBasePrefix(norm, repoNorm);
    if (rel && validRelParts(rel)) return { kind: 'file', target: rel, path: rel };
  }

  return null;
}

export const REF_LINK_KNOWN_SCHEMES = new Set([
  'http',
  'https',
  'mailto',
  'file',
  'thread',
  'session',
  'library',
  'doc',
  'quote',
]);

const REF_LINK_DANGEROUS_SCHEMES = new Set(['javascript', 'vbscript', 'data', 'blob', 'about']);

export function extractKnownRefScheme(url?: string | null): { scheme: string; rest: string } | null {
  const raw = String(url ?? '').trim();
  const match = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(raw);
  if (!match) return null;
  const scheme = match[1].toLowerCase();
  if (!REF_LINK_KNOWN_SCHEMES.has(scheme)) return null;
  return { scheme, rest: match[2] };
}

export function isDangerousRefScheme(url?: string | null): boolean {
  const raw = String(url ?? '').trim();
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(raw);
  return Boolean(match && REF_LINK_DANGEROUS_SCHEMES.has(match[1].toLowerCase()));
}

export function stripPathLineSuffix(input: string): string {
  return String(input ?? '').replace(/:L?\d+(?::\d+)?(?:-L?\d+(?::\d+)?)?$/i, '');
}

export function parseRefLink(url?: string | null, ctx: RefLinkContext | null = null): ParsedRefLink | null {
  const raw = String(url ?? '').trim();
  if (!raw || isDangerousRefScheme(raw)) return null;

  const known = extractKnownRefScheme(raw);
  if (!known) {
    if (raw.startsWith('#') || raw.startsWith('?')) return null;
    const noFrag = stripPathLineSuffix(raw.split(/[?#]/)[0]);
    const decoded = decodeRefTarget(noFrag);
    if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null;
    if (decoded === '~' || decoded.startsWith('~/')) {
      return resolveTildeFileRef(decoded, ctx);
    }
    if (decoded.startsWith('/')) {
      return resolveAbsoluteFileRef(decoded, ctx);
    }
    const clean = decoded.replace(/^(?:\.\/)+/, '');
    if (!/\.(?:md|markdown|png|jpe?g|webp|gif)$/i.test(clean) || !validRelParts(clean)) return null;
    return { kind: 'file', target: clean, path: clean };
  }

  const kind = known.scheme;
  const rest = known.rest;
  if (kind === 'thread') {
    const id = decodeRefTarget(rest.replace(/^\/\//, '').replace(/\/+$/, ''));
    if (!id || id.includes('..') || /\s{2,}/.test(id)) return null;
    return { kind: 'thread', target: id };
  }
  if (kind === 'session') {
    const decoded = decodeRefTarget(rest.replace(/^\/\//, ''));
    if (!decoded || decoded.includes('..') || /\s/.test(decoded)) return null;
    return { kind: 'session', target: decoded };
  }
  if (kind === 'library' || kind === 'doc') {
    const decoded = decodeRefTarget(stripPathLineSuffix(rest.split(/[?#]/)[0]).replace(/^\/\//, ''));
    if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null;
    const slash = decoded.indexOf('/');
    if (kind === 'library') {
      if (slash <= 0) return null;
      return normalizeLibraryRootPath(decoded.slice(0, slash), decoded.slice(slash + 1));
    }
    if (slash > 0) {
      const head = decoded.slice(0, slash);
      const tail = decoded.slice(slash + 1);
      if (head === 'repo') return null;
      if (ALL_DOC_ROOTS.has(head) || LEGACY_LIBRARY_ROOTS[head]) {
        return normalizeLibraryRootPath(head, tail);
      }
    }
    return normalizeLibraryRootPath('docs', decoded);
  }
  if (kind === 'file') {
    const noFrag = stripPathLineSuffix(rest.split(/[?#]/)[0]);
    const absMatch = /^\/\/(?:localhost|127\.0\.0\.1)?(\/.*)$/i.exec(noFrag);
    if (absMatch) {
      const rawAbs = decodeRefTarget(absMatch[1]).replace(/\/+$/, '');
      if (!rawAbs || rawAbs.includes('\0')) return null;
      if (rawAbs.startsWith('/~/')) {
        return resolveTildeFileRef(rawAbs.slice(1), ctx);
      }
      return resolveAbsoluteFileRef(rawAbs, ctx);
    }
    if (noFrag.startsWith('//')) {
      const hostless = decodeRefTarget(noFrag.slice(2)).replace(/\\/g, '/').replace(/\/+$/, '');
      if (!hostless || hostless.includes('\0')) return null;
      if (hostless === '~' || hostless.startsWith('~/')) {
        return resolveTildeFileRef(hostless, ctx);
      }
      if (/^[A-Za-z]:\//.test(hostless)) {
        return resolveAbsoluteFileRef(hostless, ctx);
      }
      return null;
    }
    const decoded = decodeRefTarget(noFrag);
    if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return null;
    if (decoded === '~' || decoded.startsWith('~/')) {
      return resolveTildeFileRef(decoded, ctx);
    }
    if (decoded.startsWith('/') || /^[A-Za-z]:\//.test(decoded)) {
      return resolveAbsoluteFileRef(decoded, ctx);
    }
    if (!validRelParts(decoded)) return null;
    return { kind: 'file', target: decoded, path: decoded };
  }
  return null;
}

function safeDecodeUriPath(raw: string): string {
  try {
    return decodeURIComponent(String(raw ?? ''));
  } catch {
    return String(raw ?? '');
  }
}

function normalizeExternalLocalPath(candidate: string): string | null {
  let s = String(candidate ?? '').trim().replace(/\\/g, '/');
  if (!s || s.includes('\0')) return null;
  if (s.startsWith('/~/')) {
    s = s.slice(1);
  } else if (/^\/[A-Za-z]:\//.test(s)) {
    s = s.slice(1);
  }
  if (s.length > 1) {
    s = s.replace(/\/+$/, '');
  }
  const isPosixAbs = s.startsWith('/') && !s.startsWith('//') && s.length > 1;
  const isTildePath = s.startsWith('~/') && s.length > 2;
  const isWinAbs = /^[A-Za-z]:\/.+/.test(s);
  if (!isPosixAbs && !isTildePath && !isWinAbs) return null;
  const segments = s.split('/');
  if (segments.includes('..')) return null;
  return s;
}

/**
 * Extracts a normalized local/remote filesystem path from a `file://` URL, absolute POSIX path,
 * tilde path (`~/...`), or Windows drive path (`C:/...`), stripping `#L...` / `:line` suffixes
 * and rejecting traversal (`..`), NUL bytes, remote `file://host/...` URLs, and dangerous schemes.
 */
export function parseExternalLocalFilePath(url?: string | null): string | null {
  const raw = String(url ?? '').trim();
  if (!raw || isDangerousRefScheme(raw)) return null;

  const known = extractKnownRefScheme(raw);
  if (known) {
    if (known.scheme !== 'file') return null;
    const noFrag = stripPathLineSuffix(known.rest.split(/[?#]/)[0]);
    const absMatch = /^\/\/(?:localhost|127\.0\.0\.1)?(\/.*)$/i.exec(noFrag);
    if (absMatch) {
      return normalizeExternalLocalPath(safeDecodeUriPath(absMatch[1]));
    }
    if (noFrag.startsWith('//')) {
      const hostless = safeDecodeUriPath(noFrag.slice(2)).replace(/\\/g, '/');
      if (hostless.startsWith('~/') || /^[A-Za-z]:\//.test(hostless)) {
        return normalizeExternalLocalPath(hostless);
      }
      return null;
    }
    const decoded = safeDecodeUriPath(noFrag);
    return normalizeExternalLocalPath(decoded);
  }

  if (raw.startsWith('#') || raw.startsWith('?') || raw.startsWith('//')) return null;
  const noFrag = stripPathLineSuffix(raw.split(/[?#]/)[0]);
  const decoded = safeDecodeUriPath(noFrag);
  return normalizeExternalLocalPath(decoded);
}

/**
 * Validates that an external `local` root path is a normalized absolute/tilde path with no
 * traversal and does not target sensitive credential/key/secret files.
 */
export function resolveSafeLocalDiskPath(rawPath?: string | null): string | null {
  const norm = normalizeExternalLocalPath(String(rawPath ?? ''));
  if (!norm) return null;
  if (isSensitiveRepoFallbackPath(norm)) return null;
  return norm;
}

/**
 * Resolves a relative link/image path against an absolute/tilde `local` base directory
 * (e.g. `/Users/user-a/.gemini/antigravity-cli/brain/<conv>` + `./shot.png`) while preserving
 * the leading `/`, `~/`, or `C:/` prefix and preventing traversal past the root.
 */
/**
 * Decodes a base64 payload as UTF-8 text, returning `null` if the payload looks binary
 * (contains NUL bytes in the leading 4 KiB) or cannot be decoded.
 */
export function decodeBase64Utf8(b64: string): string | null {
  try {
    const clean = String(b64 ?? '').replace(/\s+/g, '');
    if (!clean) return '';
    let bytes: Uint8Array;
    if (typeof atob === 'function') {
      const bin = atob(clean);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        bytes[i] = bin.charCodeAt(i);
      }
    } else if (typeof Buffer !== 'undefined') {
      bytes = new Uint8Array(Buffer.from(clean, 'base64'));
    } else {
      return null;
    }
    const sampleLen = Math.min(bytes.length, 4096);
    for (let i = 0; i < sampleLen; i += 1) {
      if (bytes[i] === 0) return null;
    }
    if (typeof TextDecoder !== 'undefined') {
      return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    }
    return typeof Buffer !== 'undefined' ? Buffer.from(bytes).toString('utf8') : null;
  } catch {
    return null;
  }
}

export function resolveLocalRelativePath(
  baseDir: string | null | undefined,
  rel: string,
): string | null {
  const normBase = normalizeExternalLocalPath(String(baseDir ?? ''));
  if (!normBase) return null;
  const cleanRel = String(rel ?? '').trim().replace(/\\/g, '/');
  if (!cleanRel || cleanRel.includes('\0')) return null;

  let prefix = '';
  let rest = normBase;
  if (normBase.startsWith('~/')) {
    prefix = '~/';
    rest = normBase.slice(2);
  } else if (/^[A-Za-z]:\//.test(normBase)) {
    prefix = normBase.slice(0, 3);
    rest = normBase.slice(3);
  } else if (normBase.startsWith('/')) {
    prefix = '/';
    rest = normBase.slice(1);
  } else {
    return null;
  }

  const stack = rest.split('/').filter(Boolean);
  for (const seg of cleanRel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  if (stack.length === 0) return null;
  return `${prefix}${stack.join('/')}`;
}

export interface AutoOpenDocRef {
  tab: 'library' | 'memory';
  root: string;
  path: string;
  key: string;
  kind: 'doc' | 'image';
  name: string;
}

const MD_IMAGE_OR_LINK_RE = /(!?)\[([^\]\r\n]*)\]\(([^)\r\n]+)\)/g;
const AUTO_OPEN_LIB_ROOTS = new Set(['docs', 'repo_docs', 'research', 'project', 'memory', 'personal']);

export function extractAutoOpenDocRefs(
  markdown: string,
  ctx: RefLinkContext | null = null,
  opts: { limit?: number } = {},
): AutoOpenDocRef[] {
  const src = String(markdown ?? '');
  const cap = Math.max(0, opts.limit ?? 6);
  if (!src || cap === 0) return [];

  const byKey = new Map<string, AutoOpenDocRef>();
  const order: AutoOpenDocRef[] = [];

  const pushUrl = (rawUrl: string) => {
    const cleanUrl = rawUrl.trim().replace(/^<|>$/g, '').split(/\s+"/)[0];
    if (!cleanUrl) return;
    const parsed = parseRefLink(cleanUrl, ctx);
    if (!parsed || (parsed.kind !== 'library' && parsed.kind !== 'file')) return;

    if (isPreviewableImage(parsed.path)) {
      const root = parsed.kind === 'library' ? parsed.root : 'repo';
      const key = `${root}/${parsed.path}`;
      if (byKey.has(key) || order.length >= cap) return;
      const item: AutoOpenDocRef = {
        tab: 'library',
        root,
        path: parsed.path,
        key,
        kind: 'image',
        name: fileName(parsed.path),
      };
      byKey.set(key, item);
      order.push(item);
      return;
    }

    if (parsed.kind === 'library' && AUTO_OPEN_LIB_ROOTS.has(parsed.root)) {
      const isMem = parsed.root === 'memory' || parsed.root === 'personal';
      const key = `${parsed.root}/${parsed.path}`;
      if (byKey.has(key) || order.length >= cap) return;
      const item: AutoOpenDocRef = {
        tab: isMem ? 'memory' : 'library',
        root: parsed.root,
        path: parsed.path,
        key,
        kind: 'doc',
        name: fileName(parsed.path),
      };
      byKey.set(key, item);
      order.push(item);
      return;
    }

    if (parsed.kind === 'file' && /^docs\/.+\.(?:md|markdown)$/i.test(parsed.path)) {
      const key = `repo/${parsed.path}`;
      if (byKey.has(key) || order.length >= cap) return;
      const item: AutoOpenDocRef = {
        tab: 'library',
        root: 'repo',
        path: parsed.path,
        key,
        kind: 'doc',
        name: fileName(parsed.path),
      };
      byKey.set(key, item);
      order.push(item);
    }
  };

  let inFence = false;
  let fenceChar = '';
  for (const line of src.split('\n')) {
    const fMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fMatch[1][0];
      } else if (fMatch[1][0] === fenceChar) {
        inFence = false;
        fenceChar = '';
      }
      continue;
    }
    if (inFence) continue;
    const segments = line.split(/(`[^`]*`)/g);
    for (let i = 0; i < segments.length; i += 2) {
      const chunk = segments[i];
      if (!chunk) continue;
      MD_IMAGE_OR_LINK_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = MD_IMAGE_OR_LINK_RE.exec(chunk)) !== null) {
        pushUrl(m[3]);
      }
    }
  }

  return order;
}

export function autoOpenEventKey(ev?: LedgerEvent | null): string {
  if (!ev || typeof ev !== 'object') return '';
  const msgId = ev.msg_id ?? ev.client_msg_id;
  if (msgId) return `msg:${String(msgId)}`;
  if (ev.seq !== undefined && ev.seq !== null && Number.isFinite(Number(ev.seq))) {
    return `seq:${Number(ev.seq)}`;
  }
  const type = String(ev.type ?? ev.kind ?? '');
  const at = String(ev.at ?? ev.ts ?? '');
  const task = String(ev.task ?? '');
  const text = String(ev.text ?? '').slice(0, 80);
  return `ev:${type}|${at}|${task}|${text}`;
}

export function seedAutoOpenState(events: LedgerEvent[] = []): { seen: Set<string>; minSeq: number; minAt: string } {
  const seen = new Set<string>();
  let minSeq = 0;
  let minAt = '';
  for (const ev of events) {
    const k = autoOpenEventKey(ev);
    if (k) seen.add(k);
    const seq = Number(ev?.seq);
    if (Number.isFinite(seq) && seq > minSeq) minSeq = seq;
    const at = String(ev?.at ?? ev?.ts ?? '');
    if (at && at > minAt) minAt = at;
  }
  return { seen, minSeq, minAt };
}

export function pickAutoOpenTarget(
  events: LedgerEvent[],
  ctx: RefLinkContext | null,
  opts: {
    seenKeys?: Set<string> | null;
    minSeq?: number;
    minAt?: string;
    tasks?: TaskRecord[];
    editingDirty?: boolean;
  } = {},
): { eventKey: string; target: AutoOpenDocRef | null; newKeys: string[] } {
  const seen = opts.seenKeys ?? new Set<string>();
  const seqFloor = Number(opts.minSeq) || 0;
  const atFloor = String(opts.minAt ?? '');
  const taskById = new Map((opts.tasks ?? []).map((tk) => [tk.id, tk]));
  const newKeys: string[] = [];
  let chosen: { eventKey: string; target: AutoOpenDocRef } | null = null;

  for (const ev of events ?? []) {
    if (!ev) continue;
    const type = ev.type ?? ev.kind;
    const isPm = type === 'pm';
    const isBlockedQuestion = type === 'question' || (type === 'thread' && ev.status === 'blocked');
    if (!isPm && !isBlockedQuestion) continue;
    const key = autoOpenEventKey(ev);
    if (!key || seen.has(key)) continue;

    const evSeq = ev.seq !== undefined && ev.seq !== null && Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : null;
    const evAt = String(ev.at ?? ev.ts ?? '');
    if ((evSeq !== null && seqFloor > 0 && evSeq <= seqFloor) || (evSeq === null && atFloor && evAt && evAt <= atFloor)) {
      newKeys.push(key);
      continue;
    }
    if (isBlockedQuestion && ev.task) {
      const tk = taskById.get(ev.task);
      if (tk && tk.status && tk.status !== 'blocked') {
        newKeys.push(key);
        continue;
      }
    }
    newKeys.push(key);
    if (opts.editingDirty) continue;
    const refs = extractAutoOpenDocRefs(ev.text ?? '', ctx);
    if (!refs.length) continue;
    const preferred = refs.find((r) => r.kind === 'image') || refs[0];
    chosen = { eventKey: key, target: preferred };
  }

  return { eventKey: chosen?.eventKey ?? '', target: chosen?.target ?? null, newKeys };
}

// ---- Image Lightbox Layout & Zoom Stepping ----------------------------------

export const LIGHTBOX_ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4] as const;
export const LIGHTBOX_MIN_ZOOM = 0.1;
export const LIGHTBOX_MAX_ZOOM = 4;
export const LIGHTBOX_CANVAS_PADDING = 24;

export interface LightboxZoomState {
  mode: 'fit' | 'scale';
  scale: number;
  [key: string]: unknown;
}

export interface LightboxLayout {
  fitScale: number;
  effectiveScale: number;
  percent: number;
  width: number;
  height: number;
  canvasWidth: number;
  canvasHeight: number;
  padLeft: number;
  padTop: number;
  overflowX: boolean;
  overflowY: boolean;
  scrollable: boolean;
  isFit: boolean;
  isActual: boolean;
  canZoomIn: boolean;
  canZoomOut: boolean;
}

export function createImageLightboxState(opts: Partial<LightboxZoomState> = {}): LightboxZoomState {
  const mode = opts.mode === 'scale' ? 'scale' : 'fit';
  const rawScale = Number(opts.scale);
  const scale =
    Number.isFinite(rawScale) && rawScale > 0
      ? Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, rawScale))
      : 1;
  return { ...opts, mode, scale };
}

export function computeLightboxLayout(opts: {
  naturalW?: number;
  naturalH?: number;
  viewportW?: number;
  viewportH?: number;
  mode?: 'fit' | 'scale';
  scale?: number;
  padding?: number;
} = {}): LightboxLayout {
  const vpW = Math.max(240, Math.round(Number(opts.viewportW) || 960));
  const vpH = Math.max(180, Math.round(Number(opts.viewportH) || 640));
  const pad = Math.max(0, Math.round(Number(opts.padding ?? LIGHTBOX_CANVAS_PADDING)));
  const availW = Math.max(64, vpW - pad * 2);
  const availH = Math.max(64, vpH - pad * 2);
  const nw = Math.max(0, Number(opts.naturalW) || 0);
  const nh = Math.max(0, Number(opts.naturalH) || 0);
  const fitScale = nw > 0 && nh > 0 ? Math.min(1, availW / nw, availH / nh) : 1;
  const isFit = opts.mode !== 'scale';
  const clampedScale = Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, Number(opts.scale) || 1));
  const effectiveScale = isFit ? fitScale : clampedScale;
  const width = nw > 0 && nh > 0 ? Math.max(1, Math.round(nw * effectiveScale)) : Math.min(availW, 480);
  const height = nw > 0 && nh > 0 ? Math.max(1, Math.round(nh * effectiveScale)) : Math.min(availH, 320);
  const canvasWidth = Math.max(vpW, width + pad * 2);
  const canvasHeight = Math.max(vpH, height + pad * 2);
  const padLeft = Math.max(pad, Math.floor((canvasWidth - width) / 2));
  const padTop = Math.max(pad, Math.floor((canvasHeight - height) / 2));
  const overflowX = width + pad * 2 > vpW + 1;
  const overflowY = height + pad * 2 > vpH + 1;

  return {
    fitScale,
    effectiveScale,
    percent: Math.max(1, Math.round(effectiveScale * 100)),
    width,
    height,
    canvasWidth,
    canvasHeight,
    padLeft,
    padTop,
    overflowX,
    overflowY,
    scrollable: overflowX || overflowY,
    isFit,
    isActual: !isFit && Math.abs(effectiveScale - 1) < 0.005,
    canZoomIn: effectiveScale < LIGHTBOX_MAX_ZOOM - 0.005,
    canZoomOut: effectiveScale > LIGHTBOX_MIN_ZOOM + 0.005,
  };
}

export function stepLightboxZoom(
  state: LightboxZoomState,
  direction: number,
  fitScale: number = 1,
): LightboxZoomState {
  const cur =
    state?.mode === 'scale'
      ? Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, Number(state.scale) || 1))
      : Number(fitScale) > 0
        ? Number(fitScale)
        : 1;

  let next = cur;
  if (direction > 0) {
    const found = LIGHTBOX_ZOOM_STEPS.find((s) => s > cur * 1.02);
    next = found !== undefined ? found : LIGHTBOX_MAX_ZOOM;
  } else if (direction < 0) {
    let found: number | null = null;
    for (let i = LIGHTBOX_ZOOM_STEPS.length - 1; i >= 0; i--) {
      if (LIGHTBOX_ZOOM_STEPS[i] < cur / 1.02) {
        found = LIGHTBOX_ZOOM_STEPS[i];
        break;
      }
    }
    next = found !== null ? found : LIGHTBOX_MIN_ZOOM;
  }
  next = Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, next));
  return { ...(state || {}), mode: 'scale', scale: next };
}

export function toggleLightboxFitActual(state: LightboxZoomState, fitScale: number = 1): LightboxZoomState {
  if (!state || state.mode !== 'scale') {
    return { ...(state || {}), mode: 'scale', scale: 1 };
  }
  return { ...state, mode: 'fit', scale: Number(fitScale) > 0 ? Number(fitScale) : 1 };
}

export function cycleLightboxZoomPreset(state: LightboxZoomState, fitScale: number = 1): LightboxZoomState {
  if (!state || state.mode !== 'scale') {
    return { ...(state || {}), mode: 'scale', scale: 1 };
  }
  const cur = Number(state.scale) || 1;
  if (cur < 0.98) return { ...state, mode: 'scale', scale: 1 };
  if (cur < 1.48) return { ...state, mode: 'scale', scale: 1.5 };
  if (cur < 1.98) return { ...state, mode: 'scale', scale: 2 };
  return { ...state, mode: 'fit', scale: Number(fitScale) > 0 ? Number(fitScale) : 1 };
}
