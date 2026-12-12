import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { marked, type Token, type Tokens } from 'marked';
import { Check, Copy, ExternalLink, FileText, Hash, ImageOff, Quote } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { PmRecord, TaskRecord } from '../../bridge/types';
import {
  collectProjectHelpers,
  createTerminalRefResolver,
  decorateThreadLinks,
  extractKnownRefScheme,
  findTerminalRefs,
  fileName,
  formatQuoteScopeLabel,
  highlightSegments,
  isDangerousRefScheme,
  isImagePath,
  type Lang,
  locateQuoteRange,
  normalizeDocRoot,
  normalizeQuote,
  parseExternalLocalFilePath,
  parseRefLink,
  parseStandaloneTerminalRef,
  type QuoteItem,
  type RefLinkContext,
  resolveLocalRelativePath,
  resolveThreadRef,
  stripPathLineSuffix,
  t,
  type TerminalRefTarget,
  threadLink,
  validRelParts,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import type { InlineRemarkAnchorRect } from '../conversation/InlineQuoteRemarkPopover';
import {
  getCachedLocalImage,
  loadCachedLocalImage,
  resolveImageSourceTarget,
  resolveRelativeDocPath,
  useLocalImageSrc,
} from '../conversation/localImageCache';
import styles from './MarkdownContent.module.css';
import { MermaidBlock } from './MermaidBlock';
import { isMermaidLanguage } from './mermaidSupport';

export interface ParagraphQuoteContext {
  eventKey: string;
  rawMarkdown: string;
  author?: string;
  time?: string;
  activeRemarkAnchorKey?: string | null;
  onAddQuote: (quote: QuoteItem, anchorRect?: InlineRemarkAnchorRect | null) => void;
}

export interface MarkdownContentProps {
  markdown: string;
  pm?: PmRecord | null;
  tasks?: TaskRecord[];
  lang?: Lang;
  alreadyDecorated?: boolean;
  /** Controls GFM single-newline `<br>` breaks (default `true` for chat, `false` for docs). */
  breaks?: boolean;
  /** Enable clickable bare `#123` thread chips when matching a project task (default `true`). */
  enableBareThreads?: boolean;
  /** Render sanitized HTML blocks/tags (e.g. `<details>`, `<table>`, `<img>`) in document mode. Defaults to `true` when `baseRoot`/`baseDir` is set, `false` in chat. */
  allowHtml?: boolean;
  quoteContext?: ParagraphQuoteContext | null;
  onJumpToEvent?: (eventKey: string) => void;
  /** Optional document root (`docs`, `repo_docs`, `research`, `memory`, `repo`, `local`) for relative link/image resolution. */
  baseRoot?: string;
  /** Optional directory relative to `baseRoot` for relative link/image resolution. */
  baseDir?: string;
  /** Optional explicit remote machine override (used when `pm` is null, e.g. Quick Workspace). */
  machine?: string | null;
  /** Optional handler for opening external/local non-image file links (used when no SplitWorkbench is mounted). */
  onOpenLocalFile?: (path: string, title: string) => void;
  insertAdjacent?: boolean;
  /** Optional search keywords to highlight inline with `<mark>`. */
  highlightTerms?: string[];
  /** Emphasize highlights when this message is the currently focused search hit. */
  activeHighlight?: boolean;
  className?: string;
}

const BARE_THREAD_TOKEN_RE = /(^|[\s(（])#([1-9][0-9]*)(?=$|[\s).,;:!?，。；：！？）])/g;
const HTML_CONTAINER_TAG_RE = /^<\s*(details|table|div|figure|section|aside|blockquote)\b/i;
const EXTERNAL_BINARY_FILE_RE =
  /\.(?:pdf|docx?|xlsx?|pptx?|zip|tar|gz|tgz|7z|rar|dmg|pkg|exe|msi|mp4|mov|m4v|webm|mp3|wav|m4a|ogg|flac)$/i;

export function sanitizeRenderedHtml(rawHtml: string): string {
  return String(rawHtml ?? '')
    .replace(/<(script|iframe|object|embed|form|style|meta|link)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(script|iframe|object|embed|form|style|meta|link)\b[^>]*\/?>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(
      /(href|src)\s*=\s*(?:(["'])\s*(?:javascript|vbscript|data:text\/html)[^"']*\2|(?:javascript|vbscript|data:text\/html)[^\s>]*)/gi,
      '$1="#"',
    );
}

function countTagBalance(raw: string, tagName: string): number {
  const openRe = new RegExp(`<\\s*${tagName}\\b[^>]*>`, 'gi');
  const closeRe = new RegExp(`<\\/\\s*${tagName}\\s*>`, 'gi');
  const opens = (raw.match(openRe) || []).filter((tag) => !/\/\s*>$/.test(tag)).length;
  const closes = (raw.match(closeRe) || []).length;
  return opens - closes;
}

/**
 * Coalesces multi-token HTML containers (e.g. `<details><summary>...</summary>\n\n**md**\n\n</details>`)
 * into a single sanitized HTML block token when document HTML rendering is enabled.
 */
function coalesceHtmlBlocks(tokens: Token[], breaks: boolean): Token[] {
  const out: Token[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.type === 'html') {
      const raw = String((tok as Tokens.HTML).raw ?? '');
      const openMatch = HTML_CONTAINER_TAG_RE.exec(raw.trim());
      if (openMatch) {
        const tagName = openMatch[1].toLowerCase();
        let balance = countTagBalance(raw, tagName);
        if (balance > 0) {
          const group: Token[] = [tok];
          let j = i + 1;
          while (j < tokens.length && balance > 0) {
            const nextTok = tokens[j];
            group.push(nextTok);
            if (nextTok.type === 'html') {
              balance += countTagBalance(String((nextTok as Tokens.HTML).raw ?? ''), tagName);
            }
            j += 1;
          }
          const combinedHtml = marked.parser(group, { gfm: true, breaks });
          out.push({
            type: 'html',
            raw: combinedHtml,
            text: combinedHtml,
            block: true,
            pre: false,
          } as Tokens.HTML);
          i = j;
          continue;
        }
      }
    }
    out.push(tok);
    i += 1;
  }

  return out;
}

function SanitizedHtmlBlock({
  rawHtml,
  pm,
  machine,
  ledgerHome,
  baseRoot,
  baseDir,
  onOpenRefLink,
}: {
  rawHtml: string;
  pm?: PmRecord | null;
  machine?: string | null;
  ledgerHome?: string;
  baseRoot?: string;
  baseDir?: string;
  onOpenRefLink: (href: string, labelText: string, e: React.MouseEvent) => void;
}) {
  const { setLightboxImage } = useApp();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const safeHtml = useMemo(() => sanitizeRenderedHtml(rawHtml), [rawHtml]);
  const slug = resolvePmSlug(pm);
  const effectiveMachine = machine !== undefined ? machine : (pm?.machine ?? null);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let cancelled = false;
    const imgs = Array.from(el.querySelectorAll('img'));
    for (const img of imgs) {
      const rawSrc = img.dataset.rawSrc || img.getAttribute('src') || '';
      if (!img.dataset.rawSrc && rawSrc) {
        img.dataset.rawSrc = rawSrc;
      }
      const target = resolveImageSourceTarget(rawSrc, {
        repo: pm?.repo,
        folders: pm?.folders,
        ledgerHome,
        slug,
        baseRoot,
        baseDir,
      });
      if (!target || target.kind !== 'local') continue;
      img.classList.add(styles.image);
      img.dataset.diskPath = target.path;
      void loadCachedLocalImage(target.path, effectiveMachine).then((dataUrl) => {
        if (cancelled || !dataUrl) return;
        img.src = dataUrl;
      });
    }
    return () => {
      cancelled = true;
    };
  }, [safeHtml, pm?.repo, pm?.folders, effectiveMachine, ledgerHome, slug, baseRoot, baseDir]);

  const handleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;

      const img = target.closest('img');
      if (img) {
        const src = img.getAttribute('src') || '';
        const diskPath = img.dataset.diskPath;
        if (src) {
          e.preventDefault();
          e.stopPropagation();
          setLightboxImage({
            src,
            path: diskPath ?? src,
            machine: effectiveMachine,
            alt: img.getAttribute('alt') || fileName(diskPath || src),
          });
          return;
        }
      }

      const anchor = target.closest('a');
      if (anchor) {
        const href = (anchor.getAttribute('href') || '').trim();
        if (href) {
          onOpenRefLink(href, anchor.textContent || '', e);
        }
      }
    },
    [effectiveMachine, setLightboxImage, onOpenRefLink],
  );

  if (!safeHtml.trim()) return null;

  return (
    <div
      ref={hostRef}
      onClick={handleClick}
      dangerouslySetInnerHTML={{ __html: safeHtml }}
    />
  );
}

function decodeHtmlEntities(input: string): string {
  if (!input || !input.includes('&')) return input;
  return input
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function slugifyHeading(text: string): string {
  return String(text ?? '')
    .trim()
    .toLowerCase()
    .replace(/[`*_~[\]()]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function resolvePmSlug(pm?: PmRecord | null): string {
  if (!pm) return '';
  if (pm.slug) return pm.slug;
  if (pm.project) return pm.project;
  const raw = pm.sourceName || pm.name || '';
  const stripped = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return stripped.replace(/^pm-/, '');
}

function CodeBlock({
  code,
  language,
  lang,
}: {
  code: string;
  language?: string;
  lang: Lang;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(
    async (e: React.MouseEvent) => {
      e.stopPropagation();
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(code);
        } else {
          const area = document.createElement('textarea');
          area.value = code;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          document.execCommand('copy');
          document.body.removeChild(area);
        }
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1800);
      } catch {
        /* clipboard may be unavailable in test env */
      }
    },
    [code],
  );

  const cleanLang = (language || '').trim().split(/\s+/)[0];

  return (
    <div className={styles.codeBlock}>
      <div className={`${styles.codeHeader} no-drag`}>
        <span className={`${styles.codeLang} font-mono`}>{cleanLang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className={[styles.copyBtn, copied ? styles.copyBtnCopied : ''].filter(Boolean).join(' ')}
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? (lang === 'zh' ? '已复制 ✓' : 'Copied ✓') : lang === 'zh' ? '复制' : 'Copy'}</span>
        </button>
      </div>
      <pre className={styles.codePre}>
        <code className="font-mono">{code}</code>
      </pre>
    </div>
  );
}

function MarkdownImage({
  href,
  alt,
  title,
  pm,
  machine,
  ledgerHome,
  baseRoot,
  baseDir,
}: {
  href: string;
  alt: string;
  title?: string | null;
  pm?: PmRecord | null;
  machine?: string | null;
  ledgerHome?: string;
  baseRoot?: string;
  baseDir?: string;
}) {
  const { setLightboxImage } = useApp();
  const slug = resolvePmSlug(pm);
  const effectiveMachine = machine !== undefined ? machine : (pm?.machine ?? null);
  const { src, resolvedPath, loading, failed } = useLocalImageSrc(href, {
    repo: pm?.repo,
    folders: pm?.folders,
    ledgerHome,
    slug,
    machine: effectiveMachine,
    baseRoot,
    baseDir,
  });

  if (loading) {
    return <span className={styles.imageLoading}>{alt || fileName(href)}…</span>;
  }

  if (failed || !src) {
    return (
      <span className={styles.imageFailed}>
        <ImageOff size={13} />
        <span>{alt || fileName(href)}</span>
      </span>
    );
  }

  return (
    <span className={styles.imageWrap}>
      <img
        src={src}
        alt={alt || fileName(href)}
        title={title || alt || resolvedPath || href}
        className={styles.image}
        onClick={(e) => {
          e.stopPropagation();
          setLightboxImage({
            src,
            path: resolvedPath ?? href,
            machine: effectiveMachine,
            alt: alt || fileName(href),
          });
        }}
      />
    </span>
  );
}

export const MarkdownContent: React.FC<MarkdownContentProps> = ({
  markdown,
  pm: pmProp,
  tasks: tasksProp,
  lang: langProp,
  alreadyDecorated,
  breaks = true,
  enableBareThreads: enableBareThreadsProp,
  allowHtml,
  quoteContext = null,
  onJumpToEvent,
  baseRoot,
  baseDir,
  machine: machineProp,
  onOpenLocalFile,
  highlightTerms,
  activeHighlight = false,
  className = '',
}) => {
  const app = useApp();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const pm = pmProp !== undefined ? pmProp : app.activePm;
  const effectiveMachine = (machineProp !== undefined ? machineProp : pm?.machine) || null;
  const lang = langProp ?? app.lang;
  const tasks = tasksProp ?? (pmProp === null ? [] : app.mergedState.tasks);
  const enableBareThreads = enableBareThreadsProp ?? (pmProp === null ? false : true);
  const ledgerHome = app.mergedState.home || app.bootstrap?.ledgerHome || '~/.dudu';
  const isDocContext = Boolean(baseRoot || baseDir);
  const skipDecoration = alreadyDecorated ?? isDocContext;
  const effectiveAllowHtml = allowHtml ?? isDocContext;

  const projectTasks = useMemo(
    () => (pm?.name ? tasks.filter((tk) => tk.pm === pm.name) : pmProp === null ? tasks : tasks),
    [tasks, pm?.name, pmProp],
  );

  const refCtx = useMemo<RefLinkContext | null>(
    () =>
      pm
        ? {
            repo: pm.repo,
            folders: pm.folders,
            ledgerHome: pm.machine ? undefined : ledgerHome,
            slug: resolvePmSlug(pm),
            conversation: pm.conversation,
            worktrees: pm.worktrees,
            machine: pm.machine,
          }
        : null,
    [pm, ledgerHome],
  );

  const effectiveMarkdown = useMemo(() => {
    const raw = String(markdown ?? '');
    if (!raw) return '';
    return skipDecoration ? raw : decorateThreadLinks(raw, projectTasks);
  }, [markdown, skipDecoration, projectTasks]);

  // Bare terminal ids (`hc:t3b6`) in chat render as readable chips for the task thread,
  // PM, helper, quick session or named terminal behind them. Built only when the message
  // mentions one, since collecting helpers walks the project's tasks and terminals.
  const mentionsTerminal = enableBareThreads && effectiveMarkdown.includes('hc:');
  const terminals = app.terminals;
  const allTasks = app.mergedState.tasks;
  const allPms = app.mergedState.pms;
  const quickSessions = app.mergedState.quick_sessions;
  const resolveTerminalRef = useMemo(() => {
    if (!mentionsTerminal) return null;
    const helpers = pm
      ? collectProjectHelpers(pm, projectTasks, terminals ?? [], { lang }).all
      : [];
    return createTerminalRefResolver({
      machine: effectiveMachine,
      tasks: projectTasks,
      allTasks: tasksProp ? undefined : allTasks,
      pms: allPms,
      helpers,
      quickSessions,
      terminals,
      lang,
    });
  }, [
    mentionsTerminal,
    pm,
    projectTasks,
    terminals,
    lang,
    effectiveMachine,
    tasksProp,
    allTasks,
    allPms,
    quickSessions,
  ]);

  const tokens = useMemo(() => {
    if (!effectiveMarkdown.trim()) return [];
    try {
      const lexed = marked.lexer(effectiveMarkdown, { gfm: true, breaks });
      return effectiveAllowHtml ? coalesceHtmlBlocks(lexed, breaks) : lexed;
    } catch {
      return [];
    }
  }, [effectiveMarkdown, breaks, effectiveAllowHtml]);

  const openImageLinkInLightbox = useCallback(
    (rawHref: string, labelText?: string): boolean => {
      const target = resolveImageSourceTarget(rawHref, {
        repo: pm?.repo,
        folders: pm?.folders,
        ledgerHome,
        slug: resolvePmSlug(pm),
        baseRoot,
        baseDir,
      });
      if (!target) return false;
      const alt =
        (labelText || '').replace(/^@/, '').trim() ||
        fileName(target.kind === 'direct' ? target.url : target.path);
      if (target.kind === 'direct') {
        app.setLightboxImage({
          src: target.url,
          path: target.url,
          machine: effectiveMachine,
          alt,
        });
        return true;
      }
      const cached = getCachedLocalImage(target.path, effectiveMachine);
      app.setLightboxImage({
        src: cached ?? '',
        path: target.path,
        machine: effectiveMachine,
        alt,
      });
      return true;
    },
    [pm, effectiveMachine, ledgerHome, baseRoot, baseDir, app],
  );

  const openExternalLocalFile = useCallback(
    (diskPath: string, labelText: string) => {
      if (isImagePath(diskPath)) {
        openImageLinkInLightbox(diskPath, labelText);
        return;
      }
      const cleanLabel = labelText.replace(/^@/, '').trim() || fileName(diskPath);
      const canOpenLocalDesktop =
        !effectiveMachine &&
        !tauriBridge.isRemoteModeActive() &&
        !tauriBridge.isIosOrMobilePlatform() &&
        tauriBridge.isTauri();

      if (EXTERNAL_BINARY_FILE_RE.test(diskPath) && canOpenLocalDesktop) {
        void tauriBridge.openInSystem(diskPath);
        return;
      }
      if (onOpenLocalFile) {
        onOpenLocalFile(diskPath, cleanLabel);
        return;
      }
      if (pm && app.activePage !== 'quick') {
        app.openDocInPanel({
          kind: 'repo-file',
          id: `local/${diskPath}`,
          title: cleanLabel,
          payload: { root: 'local', path: diskPath, writable: false },
        });
        return;
      }
      if (canOpenLocalDesktop) {
        void tauriBridge.openInSystem(diskPath);
      }
    },
    [openImageLinkInLightbox, effectiveMachine, onOpenLocalFile, pm, app],
  );

  const handleOpenRefLink = useCallback(
    (href: string, labelText: string, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const cleanHref = String(href ?? '').trim();
      if (!cleanHref || /^hc:/i.test(cleanHref)) return;

      // 1. In-document heading anchor (`#section-id`)
      if (cleanHref.startsWith('#')) {
        let id = cleanHref.slice(1);
        try {
          id = decodeURIComponent(id);
        } catch {
          /* keep raw */
        }
        if (id && containerRef.current) {
          const safeId =
            typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
              ? CSS.escape(id)
              : id.replace(/["\\]/g, '\\$&');
          const heading = containerRef.current.querySelector(`[id="${safeId}"]`);
          if (heading && typeof heading.scrollIntoView === 'function') {
            heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }
        }
        return;
      }

      // 2. Thread link (`thread:...`)
      const thTarget = threadLink(cleanHref);
      if (thTarget) {
        const resolved = resolveThreadRef(projectTasks, thTarget) || thTarget;
        app.openThreadInPanel(resolved, { title: labelText || undefined });
        return;
      }

      // 3. Quote jump link (`quote:...`)
      if (/^quote:/i.test(cleanHref)) {
        const rawKey = cleanHref.slice('quote:'.length).split('#')[0];
        let decodedKey = rawKey;
        try {
          decodedKey = decodeURIComponent(rawKey);
        } catch {
          /* keep raw */
        }
        if (decodedKey && onJumpToEvent) {
          onJumpToEvent(decodedKey);
        }
        return;
      }

      // 4. Library / Memory / Repo file / Session link (`library:...`, `doc:...`, `file:...`, relative `.md`)
      if (isDangerousRefScheme(cleanHref)) {
        return;
      }

      const knownScheme = extractKnownRefScheme(cleanHref);
      const parsed = parseRefLink(cleanHref, refCtx);
      if (parsed?.kind === 'thread' || parsed?.kind === 'session') {
        const resolved = resolveThreadRef(projectTasks, parsed.target) || parsed.target;
        app.openThreadInPanel(resolved, { title: labelText || undefined });
        return;
      }
      if (parsed?.kind === 'library') {
        const isMemory = parsed.root === 'memory' || parsed.root === 'personal';
        const cleanLabel = labelText.replace(/^@/, '').trim() || fileName(parsed.path);
        app.openDocInPanel({
          kind: isMemory ? 'memory' : 'doc',
          id: `${parsed.root}/${parsed.path}`,
          title: cleanLabel,
          payload: { root: parsed.root, path: parsed.path },
        });
        return;
      }
      if (parsed?.kind === 'file') {
        const isExplicitAbsoluteOrScheme =
          Boolean(knownScheme) ||
          cleanHref.startsWith('/') ||
          cleanHref.startsWith('~/');
        if (!isExplicitAbsoluteOrScheme && baseRoot === 'local' && baseDir) {
          const resolvedLocal = resolveLocalRelativePath(baseDir, parsed.path);
          if (resolvedLocal) {
            openExternalLocalFile(resolvedLocal, labelText);
          }
          return;
        }
        const resolvedRel =
          !isExplicitAbsoluteOrScheme && baseDir
            ? resolveRelativeDocPath(baseDir, parsed.path)
            : parsed.path;
        if (isImagePath(resolvedRel) && openImageLinkInLightbox(cleanHref, labelText)) {
          return;
        }
        const normalizedBaseRoot = baseRoot ? normalizeDocRoot(baseRoot) : '';
        const targetRoot =
          !isExplicitAbsoluteOrScheme &&
          (normalizedBaseRoot === 'docs' || normalizedBaseRoot === 'research')
            ? normalizedBaseRoot
            : 'repo';
        const cleanLabel = labelText.replace(/^@/, '').trim() || fileName(resolvedRel);
        app.openDocInPanel({
          kind: targetRoot === 'repo' ? 'repo-file' : 'doc',
          id: `${targetRoot}/${resolvedRel}`,
          title: cleanLabel,
          payload: { root: targetRoot, path: resolvedRel },
        });
        return;
      }

      // 4b. External local/remote file link (`file://...`, `/abs/...`, `~/...`, `C:/...`) outside project roots
      const externalLocalPath = parseExternalLocalFilePath(cleanHref);
      if (externalLocalPath) {
        openExternalLocalFile(externalLocalPath, labelText);
        return;
      }

      // 5. Relative non-scheme file link (e.g. `./spec.md`, `Cargo.toml:10`, `src/App.tsx:42`, `./diagram.png`)
      if (
        !knownScheme &&
        !cleanHref.startsWith('/') &&
        !cleanHref.startsWith('~/') &&
        !cleanHref.startsWith('#') &&
        !cleanHref.startsWith('?')
      ) {
        const rawRel = stripPathLineSuffix(cleanHref.split(/[?#]/)[0]);
        let decodedRel = rawRel;
        try {
          decodedRel = decodeURIComponent(rawRel);
        } catch {
          /* keep rawRel on malformed percent-encoding */
        }
        if (baseRoot === 'local' && baseDir) {
          const resolvedLocal = resolveLocalRelativePath(baseDir, decodedRel);
          if (resolvedLocal) {
            openExternalLocalFile(resolvedLocal, labelText);
          }
          return;
        }
        const cleanRel = resolveRelativeDocPath(baseDir, decodedRel.replace(/^(?:\.\/)+/, ''));
        if (cleanRel && validRelParts(cleanRel)) {
          if (isImagePath(cleanRel) && openImageLinkInLightbox(cleanHref, labelText)) {
            return;
          }
          const normalizedBaseRoot = baseRoot ? normalizeDocRoot(baseRoot) : '';
          const targetRoot =
            normalizedBaseRoot &&
            normalizedBaseRoot !== 'repo' &&
            /\.(?:md|markdown)$/i.test(cleanRel)
              ? normalizedBaseRoot
              : 'repo';
          const cleanLabel = labelText.replace(/^@/, '').trim() || fileName(cleanRel);
          app.openDocInPanel({
            kind: targetRoot === 'repo' ? 'repo-file' : 'doc',
            id: `${targetRoot}/${cleanRel}`,
            title: cleanLabel,
            payload: { root: targetRoot, path: cleanRel },
          });
        }
        return;
      }

      // 6. External HTTP(S) / mailto link
      if (/^(?:https?:\/\/|mailto:)/i.test(cleanHref)) {
        void tauriBridge.openInSystem(cleanHref);
      }
    },
    [
      projectTasks,
      refCtx,
      app,
      onJumpToEvent,
      baseDir,
      baseRoot,
      openImageLinkInLightbox,
      openExternalLocalFile,
    ],
  );

  const renderHighlightedPlain = useCallback(
    (text: string, keyPrefix: string): React.ReactNode => {
      if (!text || !highlightTerms?.length) return text;
      const segs = highlightSegments(text, highlightTerms);
      if (segs.length === 1 && !segs[0].match) return text;
      const markClass = activeHighlight
        ? 'm-search-mark m-search-mark--active'
        : 'm-search-mark';
      const markAttr = activeHighlight ? 'active' : 'match';
      return segs.map((seg, i) =>
        seg.match ? (
          <mark
            key={`${keyPrefix}-hl-${i}`}
            data-search-mark={markAttr}
            className={markClass}
          >
            {seg.text}
          </mark>
        ) : (
          <React.Fragment key={`${keyPrefix}-hl-${i}`}>{seg.text}</React.Fragment>
        ),
      );
    },
    [highlightTerms, activeHighlight],
  );

  const handleOpenTerminalRef = useCallback(
    (target: TerminalRefTarget) => {
      if (target.kind === 'task') {
        const task = app.mergedState.tasks.find((tk) => tk.id === target.taskId);
        const ownerPm = task?.pm || '';
        const onOwnerProject =
          !ownerPm || (app.activePage === 'project' && app.activePm?.name === ownerPm);
        if (onOwnerProject) {
          app.openThreadInPanel(target.taskId, { title: target.taskTitle });
        } else {
          app.selectProject(ownerPm, { threadId: target.taskId });
        }
        return;
      }
      if (target.kind === 'helper') {
        const h = target.helper;
        app.openHelperInPanel(h.key, {
          title: h.name,
          pinned: true,
          payload: {
            helperKey: h.key,
            name: h.name,
            terminalAddress: h.terminalAddress,
            shortAddress: h.shortAddress,
            taskId: h.taskId,
            taskTitle: h.taskTitle,
            taskNumTag: h.taskNumTag,
            threadAgentKey: h.threadAgentKey,
            status: h.status,
            active: h.active,
            actionLabel: h.actionLabel,
            kind: h.kind,
            modelBadge: h.modelBadge,
            started: h.started,
            ended: h.ended,
            record: h.record,
          },
        });
        return;
      }
      if (target.kind === 'pm') {
        app.selectProject(target.pmKey);
        return;
      }
      if (target.kind === 'quick') {
        app.selectQuickSession(target.quickId);
      }
    },
    [app],
  );

  const renderTerminalRefChip = useCallback(
    (target: TerminalRefTarget, raw: string, key: string): React.ReactNode => {
      const common = {
        'data-terminal-ref': raw,
        'data-terminal-kind': target.kind,
        title: target.title,
      };
      const label = <span className="md-terminal-ref-label">{target.label}</span>;
      // A plain named terminal has no view to open: show its name, keep the id in the tooltip.
      if (target.kind === 'terminal') {
        return (
          <span key={key} className="md-terminal-ref md-terminal-ref--static" {...common}>
            {label}
          </span>
        );
      }
      return (
        <button
          key={key}
          type="button"
          className="md-bare-thread md-terminal-ref"
          aria-label={target.title}
          {...common}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            handleOpenTerminalRef(target);
          }}
        >
          {label}
        </button>
      );
    },
    [handleOpenTerminalRef],
  );

  const renderTextWithBareThreadNumbers = useCallback(
    (rawText: string, keyPrefix: string, alreadyDecoded = false): React.ReactNode => {
      const decoded = alreadyDecoded ? rawText : decodeHtmlEntities(rawText);
      if (!enableBareThreads || !decoded.includes('#')) {
        return renderHighlightedPlain(decoded, keyPrefix);
      }

      const nodes: React.ReactNode[] = [];
      let lastIdx = 0;
      BARE_THREAD_TOKEN_RE.lastIndex = 0;
      let match: RegExpExecArray | null;

      while ((match = BARE_THREAD_TOKEN_RE.exec(decoded)) !== null) {
        const leading = match[1] || '';
        const numStr = match[2];
        const hashStart = match.index + leading.length;
        const hashToken = `#${numStr}`;
        const resolvedId = resolveThreadRef(projectTasks, hashToken);
        const matchedTask = projectTasks.find((tk) => tk.id === resolvedId);

        if (!matchedTask) {
          continue;
        }

        if (hashStart > lastIdx) {
          nodes.push(
            <React.Fragment key={`${keyPrefix}-seg-${lastIdx}`}>
              {renderHighlightedPlain(decoded.slice(lastIdx, hashStart), `${keyPrefix}-seg-${lastIdx}`)}
            </React.Fragment>,
          );
        }

        nodes.push(
          <button
            key={`${keyPrefix}-th-${hashStart}`}
            type="button"
            className="md-bare-thread"
            onClick={(e) => {
              e.stopPropagation();
              app.openThreadInPanel(matchedTask.id, { title: matchedTask.title });
            }}
            title={matchedTask.title || hashToken}
          >
            {renderHighlightedPlain(hashToken, `${keyPrefix}-th-${hashStart}`)}
          </button>,
        );

        lastIdx = hashStart + hashToken.length;
      }

      if (!nodes.length) return renderHighlightedPlain(decoded, keyPrefix);
      if (lastIdx < decoded.length) {
        nodes.push(
          <React.Fragment key={`${keyPrefix}-tail`}>
            {renderHighlightedPlain(decoded.slice(lastIdx), `${keyPrefix}-tail`)}
          </React.Fragment>,
        );
      }
      return nodes;
    },
    [enableBareThreads, projectTasks, app, renderHighlightedPlain],
  );

  const renderTextWithBareThreads = useCallback(
    (rawText: string, keyPrefix: string): React.ReactNode => {
      if (!resolveTerminalRef || !rawText.includes('hc:')) {
        return renderTextWithBareThreadNumbers(rawText, keyPrefix);
      }
      const decoded = decodeHtmlEntities(rawText);
      const nodes: React.ReactNode[] = [];
      let lastIdx = 0;
      for (const ref of findTerminalRefs(decoded)) {
        const target = resolveTerminalRef(ref);
        if (!target) continue;
        if (ref.start > lastIdx) {
          nodes.push(
            <React.Fragment key={`${keyPrefix}-pre-${lastIdx}`}>
              {renderTextWithBareThreadNumbers(decoded.slice(lastIdx, ref.start), `${keyPrefix}-pre-${lastIdx}`, true)}
            </React.Fragment>,
          );
        }
        nodes.push(renderTerminalRefChip(target, ref.raw, `${keyPrefix}-term-${ref.start}`));
        lastIdx = ref.end;
      }
      if (!nodes.length) return renderTextWithBareThreadNumbers(rawText, keyPrefix);
      if (lastIdx < decoded.length) {
        nodes.push(
          <React.Fragment key={`${keyPrefix}-rest`}>
            {renderTextWithBareThreadNumbers(decoded.slice(lastIdx), `${keyPrefix}-rest`, true)}
          </React.Fragment>,
        );
      }
      return nodes;
    },
    [resolveTerminalRef, renderTextWithBareThreadNumbers, renderTerminalRefChip],
  );

  const renderInlineTokens = useCallback(
    (inlineTokens: Token[] | undefined, keyPrefix: string, insideLink = false): React.ReactNode => {
      if (!inlineTokens?.length) return null;
      return inlineTokens.map((tok, idx) => {
        const key = `${keyPrefix}-${idx}`;
        switch (tok.type) {
          case 'text': {
            const textTok = tok as Tokens.Text;
            if (textTok.tokens?.length) {
              return (
                <React.Fragment key={key}>
                  {renderInlineTokens(textTok.tokens, key, insideLink)}
                </React.Fragment>
              );
            }
            return (
              <React.Fragment key={key}>
                {insideLink
                  ? renderHighlightedPlain(decodeHtmlEntities(textTok.text), key)
                  : renderTextWithBareThreads(textTok.text, key)}
              </React.Fragment>
            );
          }
          case 'escape':
            return <React.Fragment key={key}>{(tok as Tokens.Escape).text}</React.Fragment>;
          case 'strong':
            return (
              <strong key={key}>
                {renderInlineTokens((tok as Tokens.Strong).tokens, key, insideLink)}
              </strong>
            );
          case 'em':
            return (
              <em key={key}>{renderInlineTokens((tok as Tokens.Em).tokens, key, insideLink)}</em>
            );
          case 'del':
            return (
              <del key={key}>{renderInlineTokens((tok as Tokens.Del).tokens, key, insideLink)}</del>
            );
          case 'codespan': {
            const codeText = decodeHtmlEntities((tok as Tokens.Codespan).text);
            // `hc:t3b6` on its own in backticks is a terminal mention, not code: render the chip.
            if (!insideLink && resolveTerminalRef) {
              const ref = parseStandaloneTerminalRef(codeText);
              const target = ref ? resolveTerminalRef(ref) : null;
              if (ref && target) return renderTerminalRefChip(target, ref.raw, key);
            }
            return <code key={key}>{renderHighlightedPlain(codeText, key)}</code>;
          }
          case 'br':
            return <br key={key} />;
          case 'image': {
            const imgTok = tok as Tokens.Image;
            return (
              <MarkdownImage
                key={key}
                href={imgTok.href}
                alt={imgTok.text}
                title={imgTok.title}
                pm={pm}
                machine={effectiveMachine}
                ledgerHome={ledgerHome}
                baseRoot={baseRoot}
                baseDir={baseDir}
              />
            );
          }
          case 'link': {
            const linkTok = tok as Tokens.Link;
            const href = String(linkTok.href ?? '').trim();
            if (/^hc:/i.test(href)) {
              return <span key={key} title={href}>{renderInlineTokens(linkTok.tokens, key, true) || linkTok.text}</span>;
            }
            const isHashAnchor = href.startsWith('#');
            const isThread = Boolean(threadLink(href));
            const refParsed = !isThread && !isHashAnchor ? parseRefLink(href, refCtx) : null;
            const isThreadRef =
              isThread || refParsed?.kind === 'thread' || refParsed?.kind === 'session';
            const externalLocalPath =
              !isHashAnchor && !isThread && !refParsed ? parseExternalLocalFilePath(href) : null;
            const isRelativeDocRef =
              !isHashAnchor &&
              !isThread &&
              !refParsed &&
              !externalLocalPath &&
              !isDangerousRefScheme(href) &&
              !extractKnownRefScheme(href) &&
              !href.startsWith('/');
            const isInternalRef =
              isThreadRef ||
              refParsed?.kind === 'library' ||
              refParsed?.kind === 'file' ||
              Boolean(externalLocalPath) ||
              isRelativeDocRef;
            const isExternal = /^(?:https?:\/\/|mailto:)/i.test(href);

            return (
              <a
                key={key}
                href={href}
                title={linkTok.title || href}
                className={
                  isInternalRef
                    ? `md-ref-link ${isThreadRef ? 'md-ref-link--thread' : 'md-ref-link--doc'}`
                    : 'md-ext-link'
                }
                onClick={(e) => handleOpenRefLink(href, linkTok.text, e)}
              >
                {isThreadRef && !String(linkTok.text ?? '').trim().startsWith('#') ? (
                  <Hash size={11.5} aria-hidden="true" className="md-ref-link-icon" />
                ) : (refParsed && refParsed.kind !== 'thread' && refParsed.kind !== 'session') ||
                  Boolean(externalLocalPath) ||
                  isRelativeDocRef ? (
                  <FileText size={11.5} aria-hidden="true" className="md-ref-link-icon" />
                ) : null}
                {renderInlineTokens(linkTok.tokens, key, true) || linkTok.text}
                {isExternal ? (
                  <ExternalLink size={11} aria-hidden="true" className="md-ext-link-icon" />
                ) : null}
              </a>
            );
          }
          case 'html': {
            const htmlTok = tok as Tokens.HTML;
            if (/^<br\s*\/?>$/i.test(htmlTok.raw.trim())) {
              return <br key={key} />;
            }
            if (effectiveAllowHtml) {
              const safeInline = sanitizeRenderedHtml(htmlTok.raw);
              if (!safeInline) return null;
              return <span key={key} dangerouslySetInnerHTML={{ __html: safeInline }} />;
            }
            return (
              <span key={key} className={styles.rawHtmlInline}>
                {htmlTok.raw}
              </span>
            );
          }
          default:
            return tok.raw ? (
              <React.Fragment key={key}>{decodeHtmlEntities(tok.raw)}</React.Fragment>
            ) : null;
        }
      });
    },
    [pm, effectiveMachine, ledgerHome, baseRoot, baseDir, refCtx, effectiveAllowHtml, handleOpenRefLink, renderHighlightedPlain, renderTextWithBareThreads, resolveTerminalRef, renderTerminalRefChip],
  );

  const [hoveredBlockIdx, setHoveredBlockIdx] = useState<number | null>(null);

  const quotableBlockCount = useMemo(
    () => tokens.filter((tk) => tk.type !== 'space' && tk.type !== 'hr' && tk.type !== 'def').length,
    [tokens],
  );

  const enableParagraphHoverQuote = Boolean(quoteContext && quotableBlockCount >= 2);

  const handleParagraphQuote = useCallback(
    (rawBlockText: string, paragraphIndex: number, e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (!quoteContext) return;
      const cleanExcerpt = rawBlockText.trim();
      if (!cleanExcerpt) return;
      const range = locateQuoteRange(quoteContext.rawMarkdown, cleanExcerpt) ?? {
        paragraph: paragraphIndex,
      };
      const built = normalizeQuote(
        {
          id: `${quoteContext.eventKey}#p${paragraphIndex}`,
          sourceEventKey: quoteContext.eventKey,
          author: quoteContext.author,
          time: quoteContext.time,
          fullText: cleanExcerpt,
          scope: 'paragraph',
          scopeLabel: formatQuoteScopeLabel('paragraph', range, lang),
          range,
        },
        lang,
      );
      if (built) {
        const rect = e.currentTarget.getBoundingClientRect();
        quoteContext.onAddQuote(built, {
          top: rect.top,
          bottom: rect.bottom,
          left: rect.left,
          right: rect.right,
          width: rect.width,
          height: rect.height,
        });
      }
    },
    [quoteContext, lang],
  );

  const seenHeadingIds = new Map<string, number>();

  const nextHeadingId = (text: string): string | undefined => {
    const base = slugifyHeading(text);
    if (!base) return undefined;
    const count = seenHeadingIds.get(base) ?? 0;
    seenHeadingIds.set(base, count + 1);
    return count === 0 ? base : `${base}-${count}`;
  };

  const renderBlockToken = (tok: Token, idx: number, paraOrder: number): React.ReactNode => {
    const key = `blk-${idx}`;
    let inner: React.ReactNode = null;
    let rawForQuote = '';

    switch (tok.type) {
      case 'space':
      case 'def':
        return null;

      case 'hr':
        return <hr key={key} />;

      case 'heading': {
        const hTok = tok as Tokens.Heading;
        rawForQuote = hTok.text;
        const headingId = nextHeadingId(hTok.text);
        const depth = Math.min(6, Math.max(1, hTok.depth));
        const Tag = `h${depth}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
        inner = <Tag id={headingId}>{renderInlineTokens(hTok.tokens, key)}</Tag>;
        break;
      }

      case 'paragraph': {
        const pTok = tok as Tokens.Paragraph;
        rawForQuote = pTok.text;
        const hasPairedInlineHtml =
          effectiveAllowHtml &&
          Array.isArray(pTok.tokens) &&
          pTok.tokens.some(
            (sub) => sub.type === 'html' && !/^<br\s*\/?>$/i.test(String(sub.raw ?? '').trim()),
          );
        if (hasPairedInlineHtml) {
          const parsedInline = marked.parser([pTok], { gfm: true, breaks });
          inner = (
            <SanitizedHtmlBlock
              rawHtml={parsedInline}
              pm={pm}
              machine={effectiveMachine}
              ledgerHome={ledgerHome}
              baseRoot={baseRoot}
              baseDir={baseDir}
              onOpenRefLink={handleOpenRefLink}
            />
          );
        } else {
          inner = <p>{renderInlineTokens(pTok.tokens, key)}</p>;
        }
        break;
      }

      case 'code': {
        const cTok = tok as Tokens.Code;
        rawForQuote = cTok.raw || cTok.text;
        inner = isMermaidLanguage(cTok.lang) ? (
          <MermaidBlock code={cTok.text} raw={cTok.raw} lang={lang} />
        ) : (
          <CodeBlock code={cTok.text} language={cTok.lang} lang={lang} />
        );
        break;
      }

      case 'blockquote': {
        const bTok = tok as Tokens.Blockquote;
        rawForQuote = bTok.text;
        inner = (
          <blockquote>
            {bTok.tokens.map((child, ci) => renderBlockToken(child, idx * 100 + ci, -1))}
          </blockquote>
        );
        break;
      }

      case 'list': {
        const lTok = tok as Tokens.List;
        rawForQuote = lTok.raw;
        const ListTag = lTok.ordered ? 'ol' : 'ul';
        inner = (
          <ListTag start={lTok.ordered && typeof lTok.start === 'number' ? lTok.start : undefined}>
            {lTok.items.map((item, li) => {
              const itemKey = `${key}-li-${li}`;
              return (
                <li key={itemKey} className={item.task ? styles.taskListItem : undefined}>
                  {item.task ? (
                    <input
                      type="checkbox"
                      checked={Boolean(item.checked)}
                      readOnly
                      className={styles.taskCheckbox}
                    />
                  ) : null}
                  {item.tokens.map((sub, si) => {
                    if (sub.type === 'text') {
                      const st = sub as Tokens.Text;
                      return (
                        <React.Fragment key={`${itemKey}-${si}`}>
                          {st.tokens?.length
                            ? renderInlineTokens(st.tokens, `${itemKey}-${si}`)
                            : renderTextWithBareThreads(st.text, `${itemKey}-${si}`)}
                        </React.Fragment>
                      );
                    }
                    if (sub.type === 'paragraph') {
                      return (
                        <React.Fragment key={`${itemKey}-${si}`}>
                          {renderInlineTokens((sub as Tokens.Paragraph).tokens, `${itemKey}-${si}`)}
                        </React.Fragment>
                      );
                    }
                    return renderBlockToken(sub, idx * 1000 + li * 20 + si, -1);
                  })}
                </li>
              );
            })}
          </ListTag>
        );
        break;
      }

      case 'table': {
        const tTok = tok as Tokens.Table;
        rawForQuote = tTok.raw;
        inner = (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  {tTok.header.map((cell, hi) => (
                    <th key={`${key}-th-${hi}`} style={{ textAlign: cell.align || 'left' }}>
                      {renderInlineTokens(cell.tokens, `${key}-th-${hi}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tTok.rows.map((row, ri) => (
                  <tr key={`${key}-tr-${ri}`}>
                    {row.map((cell, ci) => (
                      <td
                        key={`${key}-td-${ri}-${ci}`}
                        style={{ textAlign: cell.align || 'left' }}
                      >
                        {renderInlineTokens(cell.tokens, `${key}-td-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        break;
      }

      case 'html': {
        const htmlTok = tok as Tokens.HTML;
        if (effectiveAllowHtml) {
          inner = (
            <SanitizedHtmlBlock
              rawHtml={htmlTok.raw}
              pm={pm}
              machine={effectiveMachine}
              ledgerHome={ledgerHome}
              baseRoot={baseRoot}
              baseDir={baseDir}
              onOpenRefLink={handleOpenRefLink}
            />
          );
        } else {
          inner = (
            <pre className={styles.rawHtmlBlock}>
              <code>{htmlTok.raw}</code>
            </pre>
          );
        }
        break;
      }

      default:
        if ('tokens' in tok && Array.isArray(tok.tokens)) {
          inner = <p>{renderInlineTokens(tok.tokens, key)}</p>;
        } else if (tok.raw) {
          inner = <p>{decodeHtmlEntities(tok.raw)}</p>;
        }
        break;
    }

    if (!inner) return null;
    if (!enableParagraphHoverQuote || paraOrder < 0 || !rawForQuote.trim()) {
      return <React.Fragment key={key}>{inner}</React.Fragment>;
    }

    const isHovered = hoveredBlockIdx === paraOrder;
    const paraAnchorKey = quoteContext ? `${quoteContext.eventKey}#p${paraOrder}` : '';
    const isRemarkActive = Boolean(
      paraAnchorKey && quoteContext?.activeRemarkAnchorKey === paraAnchorKey,
    );
    const showQuoteBtn = isHovered || isRemarkActive;

    return (
      <div
        key={key}
        data-para-anchor={paraAnchorKey || undefined}
        onMouseEnter={() => setHoveredBlockIdx(paraOrder)}
        onMouseLeave={() => setHoveredBlockIdx((prev) => (prev === paraOrder ? null : prev))}
        className={[
          styles.quotableBlock,
          isRemarkActive ? styles.quotableBlockActive : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        {inner}
        <button
          type="button"
          className={[
            styles.quoteBtn,
            'no-drag',
            showQuoteBtn ? styles.quoteBtnVisible : '',
            isRemarkActive ? styles.quoteBtnActive : '',
          ]
            .filter(Boolean)
            .join(' ')}
          data-testid={`para-quote-btn-${paraOrder}`}
          title={t(lang, 'quoteParagraph')}
          aria-label={t(lang, 'quoteParagraph')}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => handleParagraphQuote(rawForQuote, paraOrder, e)}
        >
          <Quote size={11} />
        </button>
      </div>
    );
  };

  if (!tokens.length) return null;

  let paraCounter = 0;

  return (
    <div ref={containerRef} className={`markdown-prose selectable-text ${className}`.trim()}>
      {tokens.map((tok, idx) => {
        const isQuotable = tok.type !== 'space' && tok.type !== 'hr' && tok.type !== 'def';
        const order = isQuotable ? paraCounter++ : -1;
        return renderBlockToken(tok, idx, order);
      })}
    </div>
  );
};

export default MarkdownContent;
