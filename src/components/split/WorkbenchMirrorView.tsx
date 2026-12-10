import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Loader2,
  Monitor,
  Pencil,
  RefreshCw,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type {
  HcTerminal,
  PmRecord,
  WorkbenchFramePayload,
  WorkbenchMirrorSession,
} from '../../bridge/types';
import type { Lang, SendWorkbenchAnnotationResult } from '../../domain';
import { WorkbenchAnnotator } from './WorkbenchAnnotator';

export interface WorkbenchMirrorViewProps {
  pm: PmRecord | null;
  pmTerm?: HcTerminal | null;
  projectSlug?: string | null;
  initialSessionId?: string | null;
  compact?: boolean;
  lang: Lang;
  onSent?: (res: SendWorkbenchAnnotationResult) => void;
  onInserted?: () => void;
}

function formatCapturedClock(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    const d = new Date(ms);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  } catch {
    return '';
  }
}

export const WorkbenchMirrorView: React.FC<WorkbenchMirrorViewProps> = ({
  pm,
  pmTerm = null,
  projectSlug = null,
  initialSessionId = null,
  compact = false,
  lang,
  onSent,
  onInserted,
}) => {
  const zh = lang === 'zh';
  const [sessions, setSessions] = useState<WorkbenchMirrorSession[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(initialSessionId?.trim() || '');
  const [frame, setFrame] = useState<WorkbenchFramePayload | null>(null);
  const [loadingSessions, setLoadingSessions] = useState<boolean>(true);
  const [loadingFrame, setLoadingFrame] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [annotating, setAnnotating] = useState<boolean>(false);

  const mountedRef = useRef<boolean>(true);
  const frameReqSeqRef = useRef<number>(0);
  const sessionLoadSeqRef = useRef<number>(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      frameReqSeqRef.current += 1;
      sessionLoadSeqRef.current += 1;
    };
  }, []);

  const fetchFrameFor = useCallback(
    async (sid: string, refresh = true, clearExisting = false) => {
      const seq = ++frameReqSeqRef.current;
      const cleanSid = sid.trim();
      if (clearExisting || !cleanSid) {
        setFrame(null);
      }
      if (!cleanSid) {
        setLoadingFrame(false);
        return;
      }
      setLoadingFrame(true);
      setErrorMsg('');
      try {
        const next = await tauriBridge.workbenchCaptureFrame(cleanSid, {
          refresh,
          includeSnapshot: true,
        });
        if (!mountedRef.current || seq !== frameReqSeqRef.current) return;
        setFrame(next);
      } catch (err) {
        if (!mountedRef.current || seq !== frameReqSeqRef.current) return;
        // Clear any mismatched frame so failed fetches never leave a previous session's image visible.
        setFrame((prev) => (prev && prev.sessionId === cleanSid ? prev : null));
        setErrorMsg(
          err instanceof Error
            ? err.message
            : zh
              ? '获取桌面工作台截图失败'
              : 'Failed to capture desktop workbench frame',
        );
      } finally {
        if (mountedRef.current && seq === frameReqSeqRef.current) {
          setLoadingFrame(false);
        }
      }
    },
    [zh],
  );

  const loadSessionsAndFrame = useCallback(
    async (preferredSid?: string | null) => {
      const loadSeq = ++sessionLoadSeqRef.current;
      setLoadingSessions(true);
      setErrorMsg('');
      try {
        // Strictly scope to the active project so pages from another project are never leaked
        // into this project's mirror view or sent to the wrong PM.
        const list = await tauriBridge.workbenchListSessions(projectSlug ?? null);
        if (!mountedRef.current || loadSeq !== sessionLoadSeqRef.current) return;
        setSessions(list);

        const targetSid =
          (preferredSid && list.some((s) => s.sessionId === preferredSid) ? preferredSid : '') ||
          (selectedSessionId && list.some((s) => s.sessionId === selectedSessionId)
            ? selectedSessionId
            : '') ||
          list[0]?.sessionId ||
          '';

        const sessionChanged = targetSid !== selectedSessionId;
        setSelectedSessionId(targetSid);
        if (sessionChanged) {
          setAnnotating(false);
          setFrame(null);
        }
        if (targetSid) {
          await fetchFrameFor(targetSid, true, sessionChanged);
        } else {
          frameReqSeqRef.current += 1;
          setFrame(null);
          setLoadingFrame(false);
        }
      } catch (err) {
        if (!mountedRef.current || loadSeq !== sessionLoadSeqRef.current) return;
        setErrorMsg(
          err instanceof Error
            ? err.message
            : zh
              ? '无法连接桌面工作台镜像'
              : 'Unable to load desktop workbench mirror',
        );
      } finally {
        if (mountedRef.current && loadSeq === sessionLoadSeqRef.current) {
          setLoadingSessions(false);
        }
      }
    },
    [fetchFrameFor, projectSlug, selectedSessionId, zh],
  );

  useEffect(() => {
    void loadSessionsAndFrame(initialSessionId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectSlug, initialSessionId]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.sessionId === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const handleRefresh = useCallback(() => {
    if (selectedSessionId) {
      void fetchFrameFor(selectedSessionId, true);
    } else {
      void loadSessionsAndFrame(null);
    }
  }, [fetchFrameFor, loadSessionsAndFrame, selectedSessionId]);

  // Strictly bind rendered/annotatable frame to the currently selected session so a
  // stale or foreign session frame can never be displayed or annotated.
  const boundFrame =
    frame && selectedSessionId && frame.sessionId === selectedSessionId ? frame : null;

  if (annotating && boundFrame) {
    return (
      <WorkbenchAnnotator
        frame={boundFrame}
        pm={pm}
        pmTerm={pmTerm}
        source="mirror"
        compact={compact}
        lang={lang}
        onExit={() => setAnnotating(false)}
        onSent={(res) => {
          onSent?.(res);
        }}
        onInserted={() => {
          onInserted?.();
        }}
      />
    );
  }

  const capturedClock = boundFrame ? formatCapturedClock(boundFrame.capturedAtMs) : '';

  return (
    <div
      data-testid="workbench-mirror-view"
      data-session-id={selectedSessionId || undefined}
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        backgroundColor: 'var(--background)',
        overflow: 'hidden',
      }}
    >
      {/* Compact Read-Only Mirror Bar */}
      <div
        style={{
          padding: compact ? '7px 12px' : '7px 10px',
          borderBottom: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--surface)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            flex: 1,
          }}
        >
          <span
            style={{
              height: 20,
              padding: '0 6px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'color-mix(in srgb, var(--accent) 14%, var(--background))',
              color: 'var(--accent)',
              fontSize: 10.5,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              flexShrink: 0,
            }}
          >
            {zh ? '只读镜像' : 'Mirror'}
          </span>

          {sessions.length > 1 ? (
            <select
              data-testid="mirror-session-select"
              value={selectedSessionId}
              onChange={(e) => {
                const nextSid = e.target.value;
                setSelectedSessionId(nextSid);
                setAnnotating(false);
                setFrame(null);
                setErrorMsg('');
                void fetchFrameFor(nextSid, true, true);
              }}
              className="font-mono"
              style={{
                flex: 1,
                minWidth: 0,
                height: 24,
                padding: '0 6px',
                borderRadius: 'var(--radius-sm)',
                backgroundColor: 'var(--background)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11.5,
                color: 'var(--foreground)',
              }}
            >
              {sessions.map((s) => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title ? `${s.title} — ${s.url}` : s.url}
                </option>
              ))}
            </select>
          ) : (
            <span
              className="font-mono"
              title={activeSession?.url || boundFrame?.url || ''}
              style={{
                flex: 1,
                minWidth: 0,
                fontSize: 11.5,
                color: 'var(--muted)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {activeSession?.title || boundFrame?.title || activeSession?.url || boundFrame?.url || (zh ? '桌面工作台' : 'Desktop Workbench')}
            </span>
          )}
        </div>

        <div style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
          {capturedClock && (
            <span
              data-testid="mirror-captured-time"
              className="font-mono tabular-nums"
              style={{ fontSize: 10.5, color: 'var(--dim)' }}
            >
              {capturedClock}
              {boundFrame?.stale ? (zh ? ' · 缓存' : ' · cached') : ''}
            </span>
          )}

          <button
            type="button"
            data-testid="mirror-refresh-btn"
            disabled={loadingFrame || loadingSessions}
            onClick={handleRefresh}
            title={zh ? '刷新桌面帧' : 'Refresh desktop frame'}
            aria-label={zh ? '刷新桌面帧' : 'Refresh desktop frame'}
            style={{
              width: 26,
              height: 26,
              borderRadius: 'var(--radius-md)',
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--foreground)',
              backgroundColor: 'var(--background)',
              border: '1px solid var(--border-subtle)',
            }}
          >
            {loadingFrame || loadingSessions ? (
              <Loader2 size={12.5} className="spinner" />
            ) : (
              <RefreshCw size={12.5} />
            )}
          </button>

          <button
            type="button"
            data-testid="mirror-annotate-btn"
            disabled={!boundFrame || loadingFrame}
            onClick={() => {
              if (boundFrame) setAnnotating(true);
            }}
            style={{
              height: 26,
              padding: '0 9px',
              borderRadius: 'var(--radius-md)',
              backgroundColor: boundFrame ? 'var(--accent)' : 'var(--raised)',
              color: boundFrame ? 'var(--accent-fg)' : 'var(--dim)',
              opacity: boundFrame ? 1 : 0.5,
              fontSize: 11.5,
              fontWeight: 600,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
          >
            <Pencil size={11.5} />
            <span>{zh ? '批注' : 'Annotate'}</span>
          </button>
        </div>
      </div>

      {/* Mirror Stage */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: compact ? 10 : 14,
          backgroundColor: 'var(--canvas)',
          overflow: 'hidden',
        }}
      >
        {(loadingSessions || loadingFrame) && !boundFrame ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              gap: 8,
              color: 'var(--muted)',
              fontSize: 12.5,
            }}
          >
            <Loader2 size={18} className="spinner" />
            <span>{zh ? '正在获取桌面工作台最新帧...' : 'Loading desktop workbench frame...'}</span>
          </div>
        ) : boundFrame ? (
          <img
            src={boundFrame.imageDataUrl}
            alt={boundFrame.title || boundFrame.url}
            data-testid="mirror-frame-img"
            style={{
              maxWidth: '100%',
              maxHeight: '100%',
              width: 'auto',
              height: 'auto',
              objectFit: 'contain',
              borderRadius: 'var(--radius-md)',
              border: '1px solid var(--border-subtle)',
              backgroundColor: 'var(--background)',
            }}
          />
        ) : (
          <div
            data-testid="mirror-empty-state"
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 10,
              textAlign: 'center',
              maxWidth: 290,
              padding: 16,
            }}
          >
            {errorMsg ? (
              <AlertCircle size={22} style={{ color: 'var(--ansi1)' }} />
            ) : (
              <Monitor size={24} style={{ color: 'var(--dim)', opacity: 0.85 }} />
            )}
            <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--foreground)' }}>
              {errorMsg
                ? zh
                  ? '暂未获取到桌面画面'
                  : 'Desktop frame unavailable'
                : projectSlug
                  ? zh
                    ? '当前项目暂无可围观的桌面工作台页面'
                    : 'No active desktop workbench page for this project'
                  : zh
                    ? '桌面端尚未打开工作台页面'
                    : 'No active desktop workbench page'}
            </div>
            <div style={{ fontSize: 12, color: 'var(--muted)', lineHeight: 1.45 }}>
              {errorMsg ||
                (zh
                  ? '请先在桌面端打开或让 Agent 打开预览页，随后点击刷新即可在此只读查看并画框批注。'
                  : 'Open a workbench page on desktop (or ask an Agent to open one), then refresh here to view and annotate.')}
            </div>
            <button
              type="button"
              data-testid="mirror-empty-refresh-btn"
              onClick={() => void loadSessionsAndFrame(null)}
              style={{
                height: 28,
                padding: '0 12px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border)',
                color: 'var(--foreground)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
            >
              <RefreshCw size={12} />
              <span>{zh ? '刷新' : 'Refresh'}</span>
            </button>
          </div>
        )}
      </div>

      {/* Subtle D2 Takeover Hint Footer */}
      <div
        data-testid="mirror-desktop-takeover-hint"
        style={{
          padding: compact ? '7px 12px' : '6px 12px',
          borderTop: '1px solid var(--border-subtle)',
          backgroundColor: 'var(--surface)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          fontSize: 11.5,
          color: 'var(--muted)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Monitor size={12.5} style={{ color: 'var(--dim)', flexShrink: 0 }} />
          <span
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {zh
              ? '只读围观 · 如需直接点击或接管页面，请到桌面端操作'
              : 'Read-only mirror · Take over on desktop for live interaction'}
          </span>
        </div>
        {boundFrame && (
          <button
            type="button"
            onClick={() => setAnnotating(true)}
            style={{
              height: 22,
              padding: '0 8px',
              borderRadius: 'var(--radius-sm)',
              backgroundColor: 'var(--raised)',
              border: '1px solid var(--border)',
              color: 'var(--foreground)',
              fontSize: 11,
              fontWeight: 500,
              flexShrink: 0,
            }}
          >
            {zh ? '帧上批注' : 'Annotate frame'}
          </button>
        )}
      </div>
    </div>
  );
};

export default WorkbenchMirrorView;
