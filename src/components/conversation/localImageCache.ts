import { useEffect, useState, useSyncExternalStore } from 'react';
import tauriBridge from '../../bridge/tauri';
import {
  parseExternalLocalFilePath,
  parseRefLink,
  resolveLocalRelativePath,
  resolveRepoDiskPath,
  type RefLinkContext,
  type RefLinkFolder,
} from '../../domain';

function gatewaySession() {
  return JSON.stringify([tauriBridge.getActiveHostId(), tauriBridge.getActiveHostEpoch()]);
}

function imageKey(session: string, machine: string | null | undefined, path: string) {
  return JSON.stringify([session, machine || null, path]);
}

let cachedSession = '';
const MAX_DESKTOP_IMAGES = 160;
const MAX_MOBILE_IMAGES = 20;
const resolvedDataUrlCache = new Map<string, string>();
const inflightRequests = new Map<string, Promise<string | null>>();

function rememberDataUrl(cacheKey: string, dataUrl: string): void {
  if (resolvedDataUrlCache.has(cacheKey)) {
    resolvedDataUrlCache.delete(cacheKey);
  } else if (resolvedDataUrlCache.size >= (tauriBridge.isIosOrMobilePlatform() ? MAX_MOBILE_IMAGES : MAX_DESKTOP_IMAGES)) {
    const oldest = resolvedDataUrlCache.keys().next().value;
    if (oldest !== undefined) {
      resolvedDataUrlCache.delete(oldest);
    }
  }
  resolvedDataUrlCache.set(cacheKey, dataUrl);
}

export function clearLocalImageCache(): void {
  resolvedDataUrlCache.clear();
  inflightRequests.clear();
}

export interface ResolveImagePathOptions {
  repo?: string | null;
  folders?: RefLinkFolder[] | null;
  ledgerHome?: string | null;
  slug?: string | null;
  baseRoot?: string | null;
  baseDir?: string | null;
}

export function resolveRelativeDocPath(baseDir: string | null | undefined, rel: string): string {
  if (!baseDir || rel.startsWith('/')) return rel.replace(/^\/+/, '');
  const stack = baseDir.split('/').filter(Boolean);
  for (const seg of rel.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  return stack.join('/');
}

/**
 * Resolves a Markdown image href or staged attachment path to either a direct web URL (`data:`, `https?:`)
 * or a concrete filesystem path on the target machine.
 */
export function resolveImageSourceTarget(
  rawHref: string,
  opts: ResolveImagePathOptions = {},
): { kind: 'direct'; url: string } | { kind: 'local'; path: string } | null {
  const trimmed = String(rawHref ?? '').trim();
  if (!trimmed) return null;

  if (/^(?:data:|blob:|https?:\/\/)/i.test(trimmed)) {
    return { kind: 'direct', url: trimmed };
  }

  const externalLocalPath = parseExternalLocalFilePath(trimmed);
  if (externalLocalPath) {
    return { kind: 'local', path: externalLocalPath };
  }

  const refCtx: RefLinkContext = {
    repo: opts.repo ?? undefined,
    folders: opts.folders ?? undefined,
    ledgerHome: opts.ledgerHome ?? undefined,
    slug: opts.slug ?? undefined,
  };
  const parsed = parseRefLink(trimmed, refCtx);
  const hasExplicitScheme = /^[a-z][a-z0-9+.-]*:/i.test(trimmed);
  if (parsed?.kind === 'library') {
    const ledgerHome = String(opts.ledgerHome ?? '~/.dudu').replace(/\/+$/, '');
    const slug = String(opts.slug ?? '').trim();
    const repo = String(opts.repo ?? '').replace(/\/+$/, '');
    if ((parsed.root === 'repo_docs' || parsed.root === 'instructions' || parsed.root === 'research') && repo) {
      return { kind: 'local', path: `${repo}/${parsed.path}` };
    }
    if (parsed.root === 'personal') {
      return { kind: 'local', path: `${ledgerHome}/memory/${parsed.path}` };
    }
    if (slug) {
      if (parsed.root === 'memory') {
        return { kind: 'local', path: `${ledgerHome}/projects/${slug}/memory/${parsed.path}` };
      }
      return { kind: 'local', path: `${ledgerHome}/projects/${slug}/docs/${parsed.path}` };
    }
  }

  // Relative image path inside an explicit document root (`local`, `docs`, `memory`, `personal`, `repo_docs`, etc.)
  const repo = String(opts.repo ?? '').replace(/\/+$/, '');
  const ledgerHome = String(opts.ledgerHome ?? '~/.dudu').replace(/\/+$/, '');
  const slug = String(opts.slug ?? '').trim();
  if (!hasExplicitScheme && (opts.baseRoot || opts.baseDir)) {
    const rawRel = trimmed.replace(/^(?:\.\/)+/, '').split(/[?#]/)[0];
    if (opts.baseRoot === 'local' && opts.baseDir && rawRel) {
      const localPath = resolveLocalRelativePath(opts.baseDir, rawRel);
      if (localPath) {
        return { kind: 'local', path: localPath };
      }
    }
    const cleanRel = rawRel ? resolveRelativeDocPath(opts.baseDir, rawRel) : '';
    if (cleanRel) {
      if (opts.baseRoot === 'docs' && ledgerHome && slug) {
        return { kind: 'local', path: `${ledgerHome}/projects/${slug}/docs/${cleanRel}` };
      }
      if (opts.baseRoot === 'memory' && ledgerHome && slug) {
        return { kind: 'local', path: `${ledgerHome}/projects/${slug}/memory/${cleanRel}` };
      }
      if (opts.baseRoot === 'personal' && ledgerHome) {
        return { kind: 'local', path: `${ledgerHome}/memory/${cleanRel}` };
      }
      if (repo) {
        return { kind: 'local', path: `${repo}/${cleanRel}` };
      }
    }
  }

  if (parsed?.kind === 'file') {
    const rel = opts.baseDir ? resolveRelativeDocPath(opts.baseDir, parsed.path) : parsed.path;
    const fromFolders = resolveRepoDiskPath(rel, refCtx);
    if (fromFolders) {
      return { kind: 'local', path: fromFolders };
    }
    if (repo) {
      return { kind: 'local', path: `${repo}/${rel}` };
    }
    return { kind: 'local', path: rel };
  }

  // Relative image path inside project repo (no explicit doc root)
  const rawRel = trimmed.replace(/^(?:\.\/)+/, '').split(/[?#]/)[0];
  if (repo && rawRel && !rawRel.includes('..') && !hasExplicitScheme) {
    return { kind: 'local', path: `${repo}/${rawRel}` };
  }

  return null;
}

export function getCachedLocalImage(
  filePath: string,
  machine?: string | null,
): string | null {
  const cleanPath = String(filePath ?? '').trim();
  if (!cleanPath) return null;
  const session = gatewaySession();
  if (cachedSession !== session) {
    clearLocalImageCache();
    cachedSession = session;
    return null;
  }
  return resolvedDataUrlCache.get(imageKey(session, machine, cleanPath)) ?? null;
}

export async function loadCachedLocalImage(
  filePath: string,
  machine?: string | null,
): Promise<string | null> {
  const cleanPath = String(filePath ?? '').trim();
  if (!cleanPath) return null;
  const session = gatewaySession();
  if (cachedSession !== session) {
    clearLocalImageCache();
    cachedSession = session;
  }
  const cacheKey = imageKey(session, machine, cleanPath);

  const hit = resolvedDataUrlCache.get(cacheKey);
  if (hit) return hit;

  const existingPromise = inflightRequests.get(cacheKey);
  if (existingPromise) return existingPromise;

  const req = tauriBridge
    .readLocalFileBase64(cleanPath, machine ?? null)
    .then((res) => {
      if (!res?.dataBase64 || session !== gatewaySession() || inflightRequests.get(cacheKey) !== req) return null;
      const mime = res.mime && res.mime !== 'application/octet-stream' ? res.mime : 'image/png';
      const dataUrl = `data:${mime};base64,${res.dataBase64}`;
      rememberDataUrl(cacheKey, dataUrl);
      return dataUrl;
    })
    .catch(() => null)
    .finally(() => {
      if (inflightRequests.get(cacheKey) === req) inflightRequests.delete(cacheKey);
    });

  inflightRequests.set(cacheKey, req);
  return req;
}

export function useLocalImageSrc(
  rawHref: string | null | undefined,
  opts: ResolveImagePathOptions & { machine?: string | null } = {},
): { src: string | null; resolvedPath: string | null; loading: boolean; failed: boolean } {
  const target = rawHref ? resolveImageSourceTarget(rawHref, opts) : null;
  const directUrl = target?.kind === 'direct' ? target.url : null;
  const localPath = target?.kind === 'local' ? target.path : null;
  const machine = opts.machine ?? null;
  const session = useSyncExternalStore(tauriBridge.onActiveHostChange, gatewaySession, gatewaySession);
  const cacheKey = localPath ? imageKey(session, machine, localPath) : '';
  const [result, setResult] = useState<{ key: string; src: string | null } | null>(null);
  const cached = cacheKey ? resolvedDataUrlCache.get(cacheKey) : null;
  const current = result?.key === cacheKey ? result : null;

  useEffect(() => {
    if (!localPath) return;
    let cancelled = false;
    void loadCachedLocalImage(localPath, machine).then(src => {
      if (!cancelled) setResult({ key: cacheKey, src });
    });
    return () => { cancelled = true; };
  }, [cacheKey, localPath, machine]);

  return {
    src: directUrl ?? cached ?? current?.src ?? null,
    resolvedPath: localPath,
    loading: Boolean(localPath && !cached && !current),
    failed: Boolean(rawHref && !directUrl && !cached && (!localPath || current?.src === null)),
  };
}
