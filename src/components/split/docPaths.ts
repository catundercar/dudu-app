import type { PmRecord } from '../../bridge/types';
import {
  isSensitiveRepoFallbackPath,
  normalizeDocLocation,
  resolveRepoDiskPath,
  resolveSafeLocalDiskPath,
  validRelParts,
  type RefLinkContext,
  type SideTab,
} from '../../domain';
import { resolvePmSlug } from './splitUtils';

/**
 * Resolves the ledger home directory for a local or remote project so `readLocalFileBase64`
 * can safely locate files under `<ledgerHome>/projects/<slug>/{docs,memory}/...` or
 * `<ledgerHome>/memory/...`. On remote machines, infers the remote ledger home from
 * `conversationPath` when available, falling back to `~/.dudu` (expanded on the remote host).
 */
export function resolveEffectiveLedgerHome(params: {
  machine?: string | null;
  mergedHome?: string | null;
  bootstrapHome?: string | null;
  conversationPath?: string | null;
}): string {
  const { machine, mergedHome, bootstrapHome, conversationPath } = params;
  if (machine) {
    const conv = String(conversationPath ?? '').trim();
    const match = /^(.*)\/projects\/[^/]+\/conversation\.jsonl$/i.exec(conv);
    if (match?.[1]) return match[1].replace(/\/+$/, '');
    return '~/.dudu';
  }
  return (mergedHome || bootstrapHome || '~/.dudu').replace(/\/+$/, '');
}

/**
 * Resolve a safe, strictly-contained disk path for an image opened in `DocTabView`.
 * Never falls back to raw `${activePmRepo}/${docPath}` concatenation and rejects
 * path traversal (`..`), missing workspace folders, or sensitive repo paths.
 */
export function resolveDocTabImageDiskPath(params: {
  effectiveRoot: string;
  docPath: string;
  slug: string;
  ledgerHome: string;
  activePmRepo: string;
  repoCtx: RefLinkContext;
}): string | null {
  const { effectiveRoot, docPath, slug, ledgerHome, activePmRepo, repoCtx } = params;
  const cleanLedgerHome = ledgerHome.replace(/\/+$/, '');
  const cleanDocPath = String(docPath ?? '').trim();
  if (!cleanDocPath) return null;

  if (effectiveRoot === 'local') {
    return resolveSafeLocalDiskPath(cleanDocPath);
  }

  if (effectiveRoot === 'docs') {
    const parts = validRelParts(cleanDocPath);
    if (!parts || !cleanLedgerHome || !slug) return null;
    return `${cleanLedgerHome}/projects/${slug}/docs/${parts.join('/')}`;
  }

  if (effectiveRoot === 'memory') {
    const parts = validRelParts(cleanDocPath);
    if (!parts || !cleanLedgerHome || !slug) return null;
    return `${cleanLedgerHome}/projects/${slug}/memory/${parts.join('/')}`;
  }

  if (effectiveRoot === 'personal') {
    const parts = validRelParts(cleanDocPath);
    if (!parts || !cleanLedgerHome) return null;
    return `${cleanLedgerHome}/memory/${parts.join('/')}`;
  }

  if (effectiveRoot === 'repo' || effectiveRoot === 'research') {
    if (isSensitiveRepoFallbackPath(cleanDocPath)) return null;
    const hasExplicitFolders = Array.isArray(repoCtx.folders);
    const hasConfiguredFolders = hasExplicitFolders
      ? repoCtx.folders!.some((f) => Boolean(f && typeof f.path === 'string' && f.path.trim()))
      : false;
    if (hasExplicitFolders && !hasConfiguredFolders) return null;
    if (!hasExplicitFolders && !activePmRepo.trim()) return null;
    return resolveRepoDiskPath(cleanDocPath, repoCtx);
  }

  return null;
}

export function splitTabRootAndPath(tab: SideTab): { root: string; path: string } {
  const payloadRoot = typeof tab.payload?.root === 'string' ? tab.payload.root : '';
  const payloadPath = typeof tab.payload?.path === 'string' ? tab.payload.path : '';
  if (payloadRoot && payloadPath) {
    return normalizeDocLocation(payloadRoot, payloadPath);
  }
  const raw = String(tab.id || '');
  const slash = raw.indexOf('/');
  if (slash > 0) {
    return normalizeDocLocation(raw.slice(0, slash), raw.slice(slash + 1));
  }
  if (tab.kind === 'memory') return normalizeDocLocation('memory', raw);
  if (tab.kind === 'repo-file') return normalizeDocLocation('repo', raw);
  return normalizeDocLocation(payloadRoot || 'docs', payloadPath || raw);
}

export function documentDiskPath(pm: PmRecord, ledgerHome: string, root: string, path: string, source?: string) {
  const loc = normalizeDocLocation(root, path);
  if (loc.root === 'local') {
    return resolveSafeLocalDiskPath(loc.path);
  }
  const parts = validRelParts(loc.path);
  if (!parts) return null;
  const slug = resolvePmSlug(pm);
  if (!slug || validRelParts(slug)?.length !== 1) return null;
  const home = resolveEffectiveLedgerHome({ machine: pm.machine, mergedHome: ledgerHome, conversationPath: pm.conversation });
  const project = home + '/projects/' + slug;
  if (loc.root === 'docs' && loc.path === 'decisions.md') return project + '/decisions.md';
  if (loc.root === 'research' && source !== 'repo') {
    if (parts[0] === 'evidence') return [project, 'research', ...parts.slice(1)].join('/');
    if (parts[0] === 'docs' && parts[1] === 'research') return [project, ...parts].join('/');
    if (parts[0] === 'published' && pm.repo) return [pm.repo, 'docs/research', ...parts.slice(1)].join('/');
  }
  return resolveDocTabImageDiskPath({
    effectiveRoot: loc.root, docPath: loc.path, slug, ledgerHome: home, activePmRepo: pm.repo || '',
    repoCtx: { repo: pm.repo, folders: pm.folders, slug, worktrees: pm.worktrees, machine: pm.machine },
  });
}
