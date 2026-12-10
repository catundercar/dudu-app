import React, { useCallback, useEffect, useState } from 'react';
import { Check, Copy, Maximize2 } from 'lucide-react';
import { type Lang, t, type ThemeName } from '../../domain';
import { useApp } from '../../state/AppContext';
import { THEME_PALETTES } from '../../styles/themePalettes.js';
import styles from './MarkdownContent.module.css';
import {
  buildMermaidLightboxSrc,
  getCachedMermaidSvg,
  isMermaidCodeBlockClosed,
  renderMermaidSvg,
  resolveEffectiveMermaidTheme,
} from './mermaidSupport';

export interface MermaidBlockProps {
  code: string;
  raw?: string;
  lang: Lang;
}

function isValidThemeName(value: string | undefined): value is ThemeName {
  return Boolean(value && value in (THEME_PALETTES as Record<string, unknown>));
}

function readNearestDomTheme(el: HTMLElement | null): ThemeName | null {
  if (el) {
    const scoped = el.closest<HTMLElement>('[data-theme]')?.dataset.theme;
    if (isValidThemeName(scoped)) return scoped;
  }
  if (typeof document !== 'undefined') {
    const rootTheme = document.documentElement.dataset.theme;
    if (isValidThemeName(rootTheme)) return rootTheme;
  }
  return null;
}

export function MermaidBlock({ code, raw, lang }: MermaidBlockProps) {
  const { theme, setLightboxImage } = useApp();
  const blockRef = React.useRef<HTMLDivElement | null>(null);
  const [effectiveTheme, setEffectiveTheme] = useState<ThemeName>(() =>
    resolveEffectiveMermaidTheme(theme),
  );
  const [viewMode, setViewMode] = useState<'diagram' | 'source'>('diagram');
  const [copied, setCopied] = useState(false);

  const isClosed = isMermaidCodeBlockClosed(raw);
  const trimmedCode = code.trim();

  // Sync directly whenever AppContext theme changes.
  useEffect(() => {
    const next = resolveEffectiveMermaidTheme(theme);
    setEffectiveTheme((prev) => (prev === next ? prev : next));
  }, [theme]);

  // Also respect scoped `[data-theme]` containers and external `html[data-theme]` mutations.
  useEffect(() => {
    const scopedHost = blockRef.current?.closest<HTMLElement>('[data-theme]');
    if (scopedHost && scopedHost !== document.documentElement) {
      const scoped = scopedHost.dataset.theme;
      if (isValidThemeName(scoped)) {
        setEffectiveTheme((prev) => (prev === scoped ? prev : scoped));
      }
    }
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const target = scopedHost && scopedHost !== document.documentElement ? scopedHost : document.documentElement;
    const observer = new MutationObserver(() => {
      const domTheme = readNearestDomTheme(blockRef.current);
      if (domTheme) {
        setEffectiveTheme((prev) => (prev === domTheme ? prev : domTheme));
      }
    });
    observer.observe(target, {
      attributes: true,
      attributeFilter: ['data-theme'],
    });
    return () => observer.disconnect();
  }, []);

  const [renderState, setRenderState] = useState<{
    svg: string;
    failed: boolean;
    loading: boolean;
    renderedTheme: ThemeName | null;
  }>(() => {
    if (!isClosed || !trimmedCode) {
      return { svg: '', failed: false, loading: false, renderedTheme: null };
    }
    const cached = getCachedMermaidSvg(trimmedCode, effectiveTheme);
    if (cached) {
      return { svg: cached, failed: false, loading: false, renderedTheme: effectiveTheme };
    }
    return { svg: '', failed: false, loading: true, renderedTheme: null };
  });

  useEffect(() => {
    if (!isClosed || !trimmedCode) {
      setRenderState({ svg: '', failed: false, loading: false, renderedTheme: null });
      return;
    }

    const cached = getCachedMermaidSvg(trimmedCode, effectiveTheme);
    if (cached) {
      setRenderState({
        svg: cached,
        failed: false,
        loading: false,
        renderedTheme: effectiveTheme,
      });
      return;
    }

    let cancelled = false;
    setRenderState((prev) => ({
      svg: prev.svg,
      failed: false,
      loading: true,
      renderedTheme: prev.renderedTheme,
    }));

    void renderMermaidSvg(trimmedCode, effectiveTheme).then(
      (svg) => {
        if (cancelled) return;
        setRenderState({
          svg,
          failed: false,
          loading: false,
          renderedTheme: effectiveTheme,
        });
      },
      () => {
        if (cancelled) return;
        setRenderState({
          svg: '',
          failed: true,
          loading: false,
          renderedTheme: null,
        });
      },
    );

    return () => {
      cancelled = true;
    };
  }, [trimmedCode, isClosed, effectiveTheme]);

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

  const handleZoom = useCallback(
    (e: React.MouseEvent | React.KeyboardEvent) => {
      e.stopPropagation();
      if (!renderState.svg) return;
      const src = buildMermaidLightboxSrc(
        renderState.svg,
        renderState.renderedTheme ?? effectiveTheme,
      );
      if (!src) return;
      setLightboxImage({
        src,
        alt: t(lang, 'mermaidDiagramAlt'),
      });
    },
    [renderState.svg, renderState.renderedTheme, effectiveTheme, setLightboxImage, lang],
  );

  const handleCanvasClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const sel = typeof window !== 'undefined' ? window.getSelection() : null;
      if (sel && sel.toString().trim().length > 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('a')) return;
      handleZoom(e);
    },
    [handleZoom],
  );

  const hasDiagram = Boolean(isClosed && renderState.svg && !renderState.failed);
  const showDiagram = hasDiagram && viewMode === 'diagram';

  let blockStatus: 'diagram' | 'source' | 'streaming' | 'fallback' | 'loading' = 'source';
  let statusHint = '';
  if (!isClosed) {
    blockStatus = 'streaming';
    statusHint = t(lang, 'mermaidStreamingHint');
  } else if (renderState.failed) {
    blockStatus = 'fallback';
    statusHint = t(lang, 'mermaidFallbackHint');
  } else if (hasDiagram) {
    blockStatus = showDiagram ? 'diagram' : 'source';
  } else if (renderState.loading) {
    blockStatus = 'loading';
    statusHint = t(lang, 'mermaidRenderingHint');
  }

  return (
    <div
      ref={blockRef}
      className={styles.mermaidBlock}
      data-testid="mermaid-block"
      data-mermaid-state={blockStatus}
      data-mermaid-theme={effectiveTheme}
    >
      <div className={`${styles.codeHeader} ${styles.mermaidHeader} no-drag`}>
        <div className={styles.mermaidHeaderLeft}>
          <span className={`${styles.codeLang} font-mono`}>mermaid</span>
          {statusHint ? (
            <span className={styles.mermaidHint} data-testid="mermaid-hint">
              {statusHint}
            </span>
          ) : null}
        </div>
        <div className={styles.mermaidActions}>
          {hasDiagram ? (
            <div className={styles.mermaidToggle} role="group" aria-label="Mermaid view">
              <button
                type="button"
                aria-pressed={viewMode === 'diagram'}
                data-testid="mermaid-view-diagram"
                onClick={(e) => {
                  e.stopPropagation();
                  setViewMode('diagram');
                }}
                className={[
                  styles.mermaidToggleBtn,
                  viewMode === 'diagram' ? styles.mermaidToggleBtnActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                {t(lang, 'mermaidViewDiagram')}
              </button>
              <button
                type="button"
                aria-pressed={viewMode === 'source'}
                data-testid="mermaid-view-source"
                onClick={(e) => {
                  e.stopPropagation();
                  setViewMode('source');
                }}
                className={[
                  styles.mermaidToggleBtn,
                  viewMode === 'source' ? styles.mermaidToggleBtnActive : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                {t(lang, 'mermaidViewSource')}
              </button>
            </div>
          ) : null}

          {showDiagram ? (
            <button
              type="button"
              onClick={handleZoom}
              title={t(lang, 'mermaidZoom')}
              aria-label={t(lang, 'mermaidZoom')}
              data-testid="mermaid-zoom-btn"
              className={styles.copyBtn}
            >
              <Maximize2 size={12} />
            </button>
          ) : null}

          <button
            type="button"
            onClick={handleCopy}
            data-testid="mermaid-copy-btn"
            className={[styles.copyBtn, copied ? styles.copyBtnCopied : ''].filter(Boolean).join(' ')}
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>
              {copied ? (lang === 'zh' ? '已复制 ✓' : 'Copied ✓') : lang === 'zh' ? '复制' : 'Copy'}
            </span>
          </button>
        </div>
      </div>

      {showDiagram ? (
        <div
          className={styles.mermaidCanvas}
          data-testid="mermaid-diagram"
          role="button"
          tabIndex={0}
          aria-label={t(lang, 'mermaidZoom')}
          title={t(lang, 'mermaidZoom')}
          onClick={handleCanvasClick}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleZoom(e);
            }
          }}
          dangerouslySetInnerHTML={{ __html: renderState.svg }}
        />
      ) : (
        <pre className={styles.codePre} data-testid="mermaid-source">
          <code className="font-mono">{code}</code>
        </pre>
      )}
    </div>
  );
}

export default MermaidBlock;
