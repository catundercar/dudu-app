import type { Mermaid, MermaidConfig } from 'mermaid';
import type { ThemeName } from '../../domain';
import { FONT_STACKS, THEME_PALETTES } from '../../styles/themePalettes.js';

type PaletteEntry = {
  name: string;
  canvas: string;
  chrome: string;
  background: string;
  surface: string;
  raised: string;
  border: string;
  foreground: string;
  muted: string;
  dim: string;
  accent: string;
  accentFg: string;
  solid: string;
  solidFg: string;
  working: string;
  blocked: string;
  done: string;
  ansi1: string;
  ansi2: string;
  ansi3: string;
  ansi4: string;
  ansi5: string;
  ansi6: string;
};

const PALETTES = THEME_PALETTES as Record<string, PaletteEntry>;
const MAX_SVG_CACHE_ENTRIES = 64;

const svgCache = new Map<string, string>();
let mermaidModulePromise: Promise<Mermaid> | null = null;
let renderQueue: Promise<void> = Promise.resolve();
let renderSeq = 0;
let lastInitializedTheme: ThemeName | null = null;

/**
 * Returns true if the Markdown fenced code info string denotes a Mermaid block.
 */
export function isMermaidLanguage(language?: string | null): boolean {
  const token = String(language ?? '')
    .trim()
    .split(/\s+/)[0]
    .toLowerCase();
  return token === 'mermaid';
}

/**
 * Detects whether a fenced Markdown code block token has a matching closing fence.
 * During streaming output, `marked.lexer` emits a `code` token before the closing
 * ``` / ~~~ line arrives; returning `false` lets callers fall back smoothly to source.
 */
export function isMermaidCodeBlockClosed(raw?: string | null): boolean {
  const text = String(raw ?? '');
  if (!text) return true;
  const openMatch = /^ {0,3}(`{3,}|~{3,})[^\n]*\r?\n/.exec(text);
  if (!openMatch) {
    // Indented or non-fenced code block
    return true;
  }
  const fence = openMatch[1];
  const fenceChar = fence[0];
  const minLen = fence.length;
  const body = text.slice(openMatch[0].length);
  const lines = body.split(/\r?\n/);
  // Trim trailing empty lines after a closed fence
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.length === 0) return false;
  const lastLine = lines[lines.length - 1];
  const closeRe = new RegExp(`^ {0,3}${fenceChar}{${minLen},}[ \\t]*$`);
  return closeRe.test(lastLine);
}

function parseHexRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function toHexChannel(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value)))
    .toString(16)
    .padStart(2, '0');
}

/**
 * Linearly blends two palette hex colors without introducing hardcoded color literals.
 */
function mixHex(baseHex: string, mixWithHex: string, ratio: number): string {
  const a = parseHexRgb(baseHex);
  const b = parseHexRgb(mixWithHex);
  if (!a || !b) return baseHex;
  const t = Math.max(0, Math.min(1, ratio));
  const r = a[0] * (1 - t) + b[0] * t;
  const g = a[1] * (1 - t) + b[1] * t;
  const bl = a[2] * (1 - t) + b[2] * t;
  return `#${toHexChannel(r)}${toHexChannel(g)}${toHexChannel(bl)}`;
}

export function resolveEffectiveMermaidTheme(themeName: ThemeName): ThemeName {
  if (themeName && themeName in PALETTES) return themeName;
  return 'graphite';
}

function getPalette(themeName: ThemeName): PaletteEntry {
  return PALETTES[resolveEffectiveMermaidTheme(themeName)] ?? PALETTES.graphite;
}

export function getMermaidCanvasBackground(themeName: ThemeName): string {
  const pal = getPalette(themeName);
  return pal.name === 'paper' ? pal.background : pal.surface;
}

/**
 * Builds a restrained, high-contrast Mermaid config derived strictly from dudu-app's
 * active theme palette (`paper`, `graphite`, `ink`, `moss`) with `securityLevel: 'strict'`.
 */
export function buildMermaidConfig(themeName: ThemeName): MermaidConfig {
  const pal = getPalette(themeName);
  const isLight = pal.name === 'paper';

  const canvasBg = getMermaidCanvasBackground(themeName);
  const nodeBg = isLight ? pal.surface : pal.raised;
  const nodeBorder = isLight
    ? mixHex(pal.border, pal.muted, 0.42)
    : mixHex(pal.border, pal.muted, 0.46);
  const clusterBg = isLight
    ? mixHex(pal.background, pal.accent, 0.045)
    : mixHex(pal.surface, pal.accent, 0.08);
  const clusterBorder = isLight
    ? mixHex(pal.border, pal.accent, 0.25)
    : mixHex(pal.border, pal.muted, 0.32);
  const noteBg = isLight
    ? mixHex(pal.background, pal.blocked, 0.09)
    : mixHex(pal.raised, pal.blocked, 0.14);
  const noteBorder = isLight
    ? mixHex(pal.border, pal.blocked, 0.36)
    : mixHex(pal.border, pal.blocked, 0.42);
  const altBg = isLight
    ? mixHex(pal.background, pal.surface, 0.72)
    : mixHex(pal.surface, pal.raised, 0.55);
  const activationBg = isLight
    ? mixHex(pal.background, pal.accent, 0.14)
    : mixHex(pal.raised, pal.accent, 0.22);
  const activationBorder = isLight
    ? mixHex(pal.border, pal.accent, 0.48)
    : mixHex(pal.border, pal.accent, 0.58);
  const lineCol = pal.muted;
  const accentSoft = isLight
    ? mixHex(pal.background, pal.accent, 0.1)
    : mixHex(pal.raised, pal.accent, 0.16);
  const workingSoft = isLight
    ? mixHex(pal.background, pal.working, 0.1)
    : mixHex(pal.raised, pal.working, 0.16);

  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    theme: 'base',
    fontFamily: FONT_STACKS.sans,
    flowchart: {
      useMaxWidth: true,
      htmlLabels: false,
      curve: 'basis',
      padding: 14,
      nodeSpacing: 42,
      rankSpacing: 46,
    },
    sequence: {
      useMaxWidth: true,
      diagramMarginX: 16,
      diagramMarginY: 14,
      actorMargin: 48,
      boxMargin: 10,
      noteMargin: 10,
      messageMargin: 34,
      mirrorActors: false,
    },
    state: {
      useMaxWidth: true,
    },
    class: {
      useMaxWidth: true,
    },
    er: {
      useMaxWidth: true,
    },
    themeVariables: {
      darkMode: !isLight,
      background: canvasBg,
      fontFamily: FONT_STACKS.sans,
      fontSize: '13px',

      primaryColor: nodeBg,
      primaryTextColor: pal.foreground,
      primaryBorderColor: nodeBorder,

      secondaryColor: clusterBg,
      secondaryTextColor: pal.foreground,
      secondaryBorderColor: clusterBorder,

      tertiaryColor: noteBg,
      tertiaryTextColor: pal.foreground,
      tertiaryBorderColor: noteBorder,

      mainBkg: nodeBg,
      nodeBkg: nodeBg,
      nodeBorder,
      nodeTextColor: pal.foreground,
      clusterBkg: clusterBg,
      clusterBorder,
      titleColor: pal.foreground,
      textColor: pal.foreground,
      lineColor: lineCol,
      defaultLinkColor: lineCol,
      edgeLabelBackground: canvasBg,
      labelColor: pal.foreground,

      // Sequence diagram
      actorBkg: nodeBg,
      actorBorder: nodeBorder,
      actorTextColor: pal.foreground,
      actorLineColor: lineCol,
      signalColor: lineCol,
      signalTextColor: pal.foreground,
      labelBoxBkgColor: canvasBg,
      labelBoxBorderColor: nodeBorder,
      labelTextColor: pal.foreground,
      loopTextColor: pal.muted,
      noteBkgColor: noteBg,
      noteTextColor: pal.foreground,
      noteBorderColor: noteBorder,
      activationBkgColor: activationBg,
      activationBorderColor: activationBorder,
      sequenceNumberColor: pal.foreground,

      // State / Class / ER diagrams
      altBackground: altBg,
      compositeBackground: canvasBg,
      compositeTitleBackground: nodeBg,
      classText: pal.foreground,
      attributeBackgroundColorOdd: canvasBg,
      attributeBackgroundColorEven: altBg,

      // Subtle categorical fills for pie / git / gantt
      cScale0: accentSoft,
      cScale1: workingSoft,
      cScale2: noteBg,
      cScaleLabel0: pal.foreground,
      cScaleLabel1: pal.foreground,
      cScaleLabel2: pal.foreground,
      pie1: mixHex(canvasBg, pal.accent, isLight ? 0.55 : 0.65),
      pie2: mixHex(canvasBg, pal.working, isLight ? 0.52 : 0.62),
      pie3: mixHex(canvasBg, pal.blocked, isLight ? 0.52 : 0.62),
      pie4: mixHex(canvasBg, pal.ansi5, isLight ? 0.48 : 0.58),
      pie5: mixHex(canvasBg, pal.ansi6, isLight ? 0.48 : 0.58),
      pie6: mixHex(canvasBg, pal.ansi1, isLight ? 0.48 : 0.58),
      pieStrokeColor: canvasBg,
      pieTitleTextColor: pal.foreground,
      pieSectionTextColor: pal.foreground,
      pieLegendTextColor: pal.foreground,
    },
    themeCSS: [
      `svg { font-family: ${FONT_STACKS.sans}; }`,
      `text.actor, text.actor > tspan, .messageText, .noteText, .loopText, .label text, .label tspan, .nodeLabel, .edgeLabel text, .edgeLabel tspan, .classTitle text, .stateLabel text { fill: ${pal.foreground}; color: ${pal.foreground}; }`,
      `rect.actor { fill: ${nodeBg}; stroke: ${nodeBorder}; stroke-width: 1.25px; rx: 6px; ry: 6px; }`,
      `.actor-man circle, .actor-man line { stroke: ${lineCol}; }`,
      `.edgeLabel rect { fill: ${canvasBg}; opacity: 0.94; }`,
      `.cluster-label text, .cluster-label span { fill: ${pal.muted}; color: ${pal.muted}; font-weight: 500; }`,
      `.node rect, .node polygon { rx: 6px; ry: 6px; }`,
      `.messageLine0, .messageLine1 { stroke-width: 1.4px; }`,
      `.flowchart-link { stroke-width: 1.5px; }`,
    ].join('\n'),
  };
}

async function loadMermaid(): Promise<Mermaid> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid')
      .then((mod) => mod.default)
      .catch((err) => {
        mermaidModulePromise = null;
        throw err;
      });
  }
  return mermaidModulePromise;
}

function makeCacheKey(themeName: ThemeName, code: string): string {
  return `${resolveEffectiveMermaidTheme(themeName)}\0${code}`;
}

export function getCachedMermaidSvg(code: string, themeName: ThemeName): string | null {
  const trimmed = code.trim();
  if (!trimmed) return null;
  const key = makeCacheKey(themeName, trimmed);
  const hit = svgCache.get(key);
  if (hit === undefined) return null;
  // Refresh LRU recency
  svgCache.delete(key);
  svgCache.set(key, hit);
  return hit;
}

function setCachedMermaidSvg(code: string, themeName: ThemeName, svg: string): void {
  const key = makeCacheKey(themeName, code.trim());
  if (svgCache.has(key)) {
    svgCache.delete(key);
  }
  svgCache.set(key, svg);
  if (svgCache.size > MAX_SVG_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value;
    if (oldest !== undefined) {
      svgCache.delete(oldest);
    }
  }
}

function looksLikeMermaidErrorSvg(svg: string): boolean {
  const s = String(svg ?? '');
  if (!s.includes('<svg')) return true;
  return (
    /aria-roledescription\s*=\s*["']error["']/i.test(s) ||
    /class\s*=\s*["'][^"']*error-icon/i.test(s) ||
    />Syntax error in text</i.test(s)
  );
}

function cleanupStrayMermaidDom(renderId: string): void {
  if (typeof document === 'undefined') return;
  for (const id of [renderId, `d${renderId}`]) {
    const el = document.getElementById(id);
    if (el) el.remove();
  }
}

/**
 * Lazily loads `mermaid` offline, initializes with the active dudu-app theme & strict security,
 * and serializes render calls so concurrent diagrams never race over Mermaid's global config.
 */
export function renderMermaidSvg(code: string, themeName: ThemeName): Promise<string> {
  const trimmed = code.trim();
  if (!trimmed) {
    return Promise.reject(new Error('Empty Mermaid diagram'));
  }

  const effectiveTheme = resolveEffectiveMermaidTheme(themeName);
  const cached = getCachedMermaidSvg(trimmed, effectiveTheme);
  if (cached) {
    return Promise.resolve(cached);
  }

  const task = renderQueue.then(async () => {
    const rechecked = getCachedMermaidSvg(trimmed, effectiveTheme);
    if (rechecked) return rechecked;

    const mermaid = await loadMermaid();
    const config = buildMermaidConfig(effectiveTheme);
    if (lastInitializedTheme !== effectiveTheme) {
      mermaid.initialize(config);
      lastInitializedTheme = effectiveTheme;
    }

    // Validate syntax first so malformed input never triggers Mermaid's error SVG DOM injection.
    const parsed = await mermaid.parse(trimmed, { suppressErrors: true });
    if (parsed === false) {
      throw new Error('Invalid Mermaid syntax');
    }

    const renderId = `dudu-mermaid-${++renderSeq}`;
    let sandbox: HTMLDivElement | null = null;
    try {
      if (typeof document !== 'undefined' && document.body) {
        sandbox = document.createElement('div');
        sandbox.setAttribute('aria-hidden', 'true');
        sandbox.style.position = 'fixed';
        sandbox.style.left = '-99999px';
        sandbox.style.top = '-99999px';
        sandbox.style.visibility = 'hidden';
        sandbox.style.pointerEvents = 'none';
        sandbox.style.width = '1200px';
        document.body.appendChild(sandbox);
      }

      const result = sandbox
        ? await mermaid.render(renderId, trimmed, sandbox)
        : await mermaid.render(renderId, trimmed);
      const svg = String(result?.svg ?? '').trim();
      if (!svg || looksLikeMermaidErrorSvg(svg)) {
        throw new Error('Mermaid returned an error diagram');
      }
      setCachedMermaidSvg(trimmed, effectiveTheme, svg);
      return svg;
    } finally {
      sandbox?.remove();
      cleanupStrayMermaidDom(renderId);
    }
  });

  // Keep queue alive regardless of individual diagram syntax failures
  renderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function parseNumericAttr(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.endsWith('%')) return null;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/**
 * Converts a rendered Mermaid SVG into a self-contained, padded, theme-backed `data:image/svg+xml`
 * URL with explicit numeric dimensions so `ImageLightboxModal` can compute exact Fit/1:1/zoom layout
 * and preserve legibility over the dark cinema lightbox backdrop in both paper and dark themes.
 */
export function buildMermaidLightboxSrc(svgMarkup: string, themeName: ThemeName): string {
  const canvasBg = getMermaidCanvasBackground(themeName);
  const raw = String(svgMarkup ?? '').trim();
  if (!raw) return '';

  if (typeof DOMParser !== 'undefined' && typeof XMLSerializer !== 'undefined') {
    try {
      const normalized = raw.replace(/<br(\s[^>]*)?>/gi, '<br$1/>');
      const doc = new DOMParser().parseFromString(normalized, 'image/svg+xml');
      const parserErr = doc.querySelector('parsererror');
      const svgEl = !parserErr ? doc.querySelector('svg') : null;
      if (svgEl) {
        if (!svgEl.getAttribute('xmlns')) {
          svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
        }

        let vbX = 0;
        let vbY = 0;
        let vbW = 0;
        let vbH = 0;
        const vbAttr = svgEl.getAttribute('viewBox');
        if (vbAttr) {
          const parts = vbAttr
            .trim()
            .split(/[\s,]+/)
            .map((p) => Number.parseFloat(p));
          if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
            [vbX, vbY, vbW, vbH] = parts;
          }
        }
        if (vbW <= 0 || vbH <= 0) {
          vbW = parseNumericAttr(svgEl.getAttribute('width')) ?? 800;
          vbH = parseNumericAttr(svgEl.getAttribute('height')) ?? 480;
        }

        const pad = 28;
        const paddedW = Math.ceil(vbW + pad * 2);
        const paddedH = Math.ceil(vbH + pad * 2);
        // Upscale compact diagrams slightly so opening them in the lightbox immediately feels spacious
        const upscale =
          paddedW < 640 && paddedH < 440
            ? Math.min(1.6, 720 / Math.max(1, paddedW), 500 / Math.max(1, paddedH))
            : 1;

        svgEl.setAttribute('viewBox', `${vbX - pad} ${vbY - pad} ${paddedW} ${paddedH}`);
        svgEl.setAttribute('width', String(Math.round(paddedW * upscale)));
        svgEl.setAttribute('height', String(Math.round(paddedH * upscale)));
        svgEl.removeAttribute('style');

        const bgRect = doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
        bgRect.setAttribute('x', String(vbX - pad));
        bgRect.setAttribute('y', String(vbY - pad));
        bgRect.setAttribute('width', String(paddedW));
        bgRect.setAttribute('height', String(paddedH));
        bgRect.setAttribute('rx', '12');
        bgRect.setAttribute('fill', canvasBg);

        // Place background rect before visual layers (after <defs>/<style> if present)
        let insertTarget: ChildNode | null = svgEl.firstChild;
        while (
          insertTarget &&
          insertTarget.nodeType === 1 &&
          ((insertTarget as Element).tagName.toLowerCase() === 'defs' ||
            (insertTarget as Element).tagName.toLowerCase() === 'style')
        ) {
          insertTarget = insertTarget.nextSibling;
        }
        svgEl.insertBefore(bgRect, insertTarget);

        const serialized = new XMLSerializer().serializeToString(svgEl);
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(serialized)}`;
      }
    } catch {
      /* fall through to raw encoding */
    }
  }

  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(raw)}`;
}

/**
 * Test-only helper to clear the SVG cache and theme initialization memo.
 */
export function resetMermaidRendererForTest(): void {
  svgCache.clear();
  lastInitializedTheme = null;
  mermaidModulePromise = null;
}
