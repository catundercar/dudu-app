import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import tauriBridge from '../../bridge/tauri';
import {
  isValidGatewayPort,
  normalizeGatewayStatusPayload,
  parseGatewayTimestampMs,
} from '../../bridge/gatewayStatus';
import type { GatewayStatusPayload, HcTerminal, PmRecord, QuickSessionRecord } from '../../bridge/types';
import {
  age,
  allPmRows,
  clampSidebarWidth,
  computeBoardSummary,
  contextShort,
  createRafCoalescer,
  eventTimeUtcMs,
  type FoldedTaskRecord,
  formatAttentionTooltip,
  formatMachineTag,
  formatTaskNumber,
  groupProjectRows,
  groupProjectRowsByMachine,
  hasRemoteProjectMachines,
  type LiveStatus,
  machineClockOffsetMs,
  normalizeSessionKind,
  pmContextLevel,
  pmContextTip,
  projectDisplayName,
  projectRowGroup,
  quickProjectSlugForPm,
  quickSessionForTerminal,
  quickSessionsForProject,
  resolveQuickLiveState,
  rowAttentionTotal,
  setupState,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  IPAD_SPLIT_GRIP_TOUCH_HIT_PX,
  type SidebarPmRow,
  splitArchived,
  splitArchivedQuickSessions,
  STATUS_RANK,
  t,
  terminalLiveStatus,
  terminalRawStatus,
  THEME_NAMES,
  THEME_PALETTES,
  type ThemeName,
} from '../../domain';
import { useApp } from '../../state/AppContext';
import { Archive, BarChart3, CircleDot, Copy, Folder, Laptop, LayoutDashboard, MessageCircle, Pencil, RotateCcw, Server, Settings, Trash2 } from 'lucide-react';
import { copyMenuText } from '../../domain/clipboard';
import { NoWorkspaceIcon } from '../quick/NoWorkspaceIcon';
import { DuduLogo, useContextMenu } from '../ui';

const INACTIVE_OPEN_KEY = 'dudu.sidebar.inactiveOpen';
const ARCHIVED_OPEN_KEY = 'dudu.sidebar.archivedOpen';
const AGENTS_OPEN_KEY = 'dudu.sidebar.agentsOpen';
const CHANGED_AT_KEY = 'dudu.sidebar.pmChangedAt';
export const SIDEBAR_STYLE_ID = 'dudu-sidebar-styles';

export const SIDEBAR_CSS = `
.dudu-sidebar {
  display: flex;
  flex-direction: column;
  height: 100%;
  flex-shrink: 0;
  background-color: var(--chrome);
  border-right: 1px solid var(--border);
  color: var(--foreground);
  overflow: hidden;
  position: relative;
  z-index: 20;
}

.dudu-sidebar-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  color: var(--muted);
  transition: background-color 140ms ease, color 140ms ease, opacity 140ms ease;
}

.dudu-sidebar-btn:focus-visible,
.dudu-nav-row:focus-visible,
.dudu-pm-row:focus-visible,
.dudu-agent-row:focus-visible,
.dudu-footer-pill:focus-visible {
  outline: 1.5px solid var(--accent);
  outline-offset: -1.5px;
}

.dudu-nav-row {
  display: flex;
  align-items: center;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.dudu-nav-row[data-selected="true"] {
  background-color: var(--selected);
}

.dudu-pm-row {
  display: flex;
  align-items: center;
  height: 30px;
  padding: 0 7px;
  gap: 6px;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
  position: relative;
}

.dudu-pm-group-header {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 8px;
  font-size: 10.5px;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--dim);
  user-select: none;
}

.dudu-pm-group-switch {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  padding: 1px;
  gap: 1px;
  border-radius: var(--radius-md);
  background-color: var(--surface);
  border: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.dudu-pm-group-switch-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 18px;
  border-radius: var(--radius-sm);
  color: var(--dim);
  transition: background-color 140ms ease, color 140ms ease;
}

.dudu-pm-group-switch-btn[aria-checked="true"] {
  background-color: var(--selected);
  color: var(--foreground);
}

.dudu-pm-group-switch-btn:focus-visible,
.dudu-pm-machine-header:focus-visible {
  outline: 1.5px solid var(--accent);
  outline-offset: -1.5px;
}

.dudu-pm-machine-header {
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  height: 24px;
  padding: 0 8px;
  border-radius: var(--radius-md);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--dim);
  text-align: left;
  user-select: none;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.dudu-pm-attention-pill {
  height: 18px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  background-color: color-mix(in srgb, var(--ansi1) 16%, transparent);
  color: var(--ansi1);
  font-size: 10.5px;
  font-weight: 600;
  line-height: 1;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 120ms ease;
}

.dudu-pm-row[data-selected="true"] {
  background-color: var(--selected);
}

.dudu-pm-row .dudu-pm-hover-action {
  display: none;
}

.dudu-archived-row {
  display: flex;
  align-items: center;
  height: 30px;
  padding: 0 8px;
  gap: 8px;
  border-radius: 8px;
  color: var(--muted);
  transition: background-color 140ms ease, color 140ms ease;
}

.dudu-archived-row .dudu-restore-btn {
  opacity: 0;
  pointer-events: none;
  transition: opacity 140ms ease, background-color 140ms ease;
}

.dudu-archived-row[data-restoring="true"] .dudu-restore-btn {
  opacity: 1;
  pointer-events: auto;
}

.dudu-archived-row[data-restoring="true"] .dudu-archived-day {
  display: none;
}

.dudu-agent-row {
  display: flex;
  align-items: center;
  height: 29px;
  padding: 0 8px;
  gap: 7px;
  border-radius: 8px;
  cursor: pointer;
  transition: background-color 140ms ease, color 140ms ease;
}

.dudu-agent-row:not([role="button"]) { cursor: default; }

.dudu-footer-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 5px;
  border-radius: 6px;
  font-size: 11px;
  line-height: 1;
  color: var(--muted);
  white-space: nowrap;
  flex-shrink: 0;
  transition: background-color 140ms ease, color 140ms ease;
}

.dudu-footer-pill--theme {
  flex-shrink: 1;
  min-width: 0;
  overflow: hidden;
}

.dudu-theme-popover {
  position: absolute;
  bottom: 42px;
  left: 8px;
  right: 8px;
  padding: 5px;
  border-radius: 10px;
  background-color: var(--surface);
  border: 1px solid var(--border);
  box-shadow: var(--shadow-float);
  display: flex;
  flex-direction: column;
  gap: 2px;
  z-index: 60;
}

.dudu-theme-option {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 28px;
  padding: 0 8px;
  border-radius: 6px;
  font-size: 12.5px;
  color: var(--muted);
  width: 100%;
  text-align: left;
  transition: background-color 120ms ease, color 120ms ease;
}

.dudu-theme-option[data-active="true"] {
  background-color: var(--selected);
  color: var(--foreground);
  font-weight: 500;
}

@media (hover: hover) and (pointer: fine) {
  .dudu-sidebar-btn:hover:not(:disabled) {
    background-color: var(--hover);
    color: var(--foreground);
  }

  .dudu-nav-row:hover {
    background-color: var(--hover);
  }

  .dudu-pm-group-switch-btn:hover:not([aria-checked="true"]) {
    color: var(--foreground);
  }

  .dudu-pm-machine-header:hover {
    background-color: var(--hover);
    color: var(--foreground);
  }

  .dudu-pm-attention-pill:hover {
    background-color: color-mix(in srgb, var(--ansi1) 24%, transparent);
  }

  .dudu-pm-row:hover {
    background-color: var(--hover);
  }

  .dudu-pm-row:hover .dudu-pm-hover-action,
  .dudu-pm-row:focus-visible .dudu-pm-hover-action,
  .dudu-pm-row:has(.dudu-pm-hover-action:focus-visible) .dudu-pm-hover-action {
    display: inline-flex;
  }

  .dudu-pm-row[data-archivable="true"]:hover .dudu-pm-hide-on-hover,
  .dudu-pm-row[data-archivable="true"]:focus-visible .dudu-pm-hide-on-hover,
  .dudu-pm-row[data-archivable="true"]:has(.dudu-pm-hover-action:focus-visible) .dudu-pm-hide-on-hover,
  .dudu-pm-row[data-has-actions="true"]:hover .dudu-pm-hide-on-hover,
  .dudu-pm-row[data-has-actions="true"]:focus-visible .dudu-pm-hide-on-hover,
  .dudu-pm-row[data-has-actions="true"]:has(.dudu-pm-hover-action:focus-visible) .dudu-pm-hide-on-hover {
    display: none;
  }

  .dudu-archived-row:hover {
    background-color: var(--hover);
    color: var(--foreground);
  }

  .dudu-archived-row:hover .dudu-restore-btn,
  .dudu-archived-row:focus-visible .dudu-restore-btn,
  .dudu-archived-row:has(.dudu-restore-btn:focus-visible) .dudu-restore-btn {
    opacity: 1;
    pointer-events: auto;
  }

  .dudu-archived-row:hover .dudu-archived-day,
  .dudu-archived-row:focus-visible .dudu-archived-day,
  .dudu-archived-row:has(.dudu-restore-btn:focus-visible) .dudu-archived-day {
    display: none;
  }

  .dudu-agent-row[role="button"]:hover {
    background-color: var(--hover);
  }

  .dudu-footer-pill:hover {
    background-color: var(--hover);
    color: var(--foreground);
  }

  .dudu-theme-option:hover {
    background-color: var(--hover);
    color: var(--foreground);
  }
}

@media (hover: none), (pointer: coarse) {
  .dudu-pm-row[data-selected="true"] .dudu-pm-hover-action {
    display: inline-flex;
  }

  .dudu-pm-row[data-selected="true"][data-archivable="true"] .dudu-pm-hide-on-hover,
  .dudu-pm-row[data-selected="true"][data-has-actions="true"] .dudu-pm-hide-on-hover {
    display: none;
  }

  .dudu-archived-row .dudu-restore-btn {
    opacity: 1;
    pointer-events: auto;
  }

  .dudu-archived-row .dudu-archived-day {
    display: none;
  }
}

.dudu-touch-adaptive .dudu-pm-row .dudu-pm-hover-action {
  display: none;
  min-width: 28px;
  min-height: 28px;
}

.dudu-touch-adaptive .dudu-pm-row[data-selected="true"] .dudu-pm-hover-action {
  display: inline-flex;
}

.dudu-touch-adaptive .dudu-pm-row[data-archivable="true"] .dudu-pm-hide-on-hover,
.dudu-touch-adaptive .dudu-pm-row[data-has-actions="true"] .dudu-pm-hide-on-hover,
.dudu-touch-adaptive .dudu-pm-row .dudu-pm-hide-on-hover {
  display: inline;
}

.dudu-touch-adaptive .dudu-pm-row[data-selected="true"][data-archivable="true"] .dudu-pm-hide-on-hover,
.dudu-touch-adaptive .dudu-pm-row[data-selected="true"][data-has-actions="true"] .dudu-pm-hide-on-hover {
  display: none;
}

.dudu-touch-adaptive .dudu-archived-row .dudu-restore-btn {
  opacity: 1;
  pointer-events: auto;
}

.dudu-touch-adaptive .dudu-archived-row .dudu-archived-day {
  display: none;
}

.dudu-touch-adaptive .dudu-sidebar-btn:active:not(:disabled),
.dudu-touch-adaptive .dudu-nav-row:active,
.dudu-touch-adaptive .dudu-pm-row:active,
.dudu-touch-adaptive .dudu-pm-machine-header:active,
.dudu-touch-adaptive .dudu-agent-row[role="button"]:active,
.dudu-touch-adaptive .dudu-footer-pill:active,
.dudu-touch-adaptive .dudu-theme-option:active {
  background-color: var(--hover);
}
`;

function ensureSidebarStyles(): void {
  if (typeof document === 'undefined') return;
  if (!document.getElementById(SIDEBAR_STYLE_ID)) {
    const el = document.createElement('style');
    el.id = SIDEBAR_STYLE_ID;
    el.textContent = SIDEBAR_CSS;
    document.head.appendChild(el);
  }
}

function readTriBoolStorage(key: string): boolean | null {
  try {
    const val = localStorage.getItem(key);
    if (val === 'true') return true;
    if (val === 'false') return false;
  } catch {
    /* ignore */
  }
  return null;
}

function readBoolStorage(key: string, fallback: boolean): boolean {
  const val = readTriBoolStorage(key);
  return val === null ? fallback : val;
}

interface TrackedRowSig {
  sig: string;
  at: number;
}

function readTrackedChanges(): Record<string, TrackedRowSig> {
  try {
    const raw = localStorage.getItem(CHANGED_AT_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function archivedDayLabel(archived: string | boolean | null | undefined): string {
  if (typeof archived !== 'string') return '';
  const m = /^(\d{4}-)?(\d{2}-\d{2})/.exec(archived.trim());
  return m ? m[2] : '';
}

async function execRestoreProject(pm: PmRecord): Promise<{ ok: boolean; error?: string }> {
  const target = pm.repo || pm.sourceName || pm.name;
  const machine = pm.machine || null;
  const cwd = pm.repo || null;

  let res = await tauriBridge.pmExec(['restore', '--repo', target], machine, cwd);
  if (res.code === 2 && /unrecognized arguments:\s*--repo/i.test(res.stderr || '')) {
    res = await tauriBridge.pmExec(['restore', target], machine, cwd);
  }
  if (res.code !== 0) {
    const errLine =
      (res.stderr || res.stdout || '').trim().split('\n').pop() || `exit ${res.code}`;
    return { ok: false, error: errLine };
  }
  return { ok: true };
}

// ---- Crisp Inline SVGs (Exact Herdr / dudu.svg Geometry) --------------------

function DuduMark({ size = 18 }: { size?: number }) {
  return <DuduLogo size={size} />;
}

function GridIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="3.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="2" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="2" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="2" />
    </svg>
  );
}

function PlusIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function PencilIcon({ size = 12.5 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
  );
}

function ArchiveIcon({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="3.5" y="4.5" width="17" height="4" rx="1.2" />
      <path d="M5.5 8.5v10a1.5 1.5 0 0 0 1.5 1.5h10a1.5 1.5 0 0 0 1.5-1.5v-10M10 12.5h4" />
    </svg>
  );
}

function RestoreIcon({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M4.5 12a7.5 7.5 0 1 0 2.2-5.3M4.5 4.5v4h4" />
    </svg>
  );
}

function SidebarToggleIcon({ size = 15, collapsed = false }: { size?: number; collapsed?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <rect x="3" y="4.5" width="18" height="15" rx="3" />
      <path d="M9.5 4.5v15" />
      {collapsed ? <path d="M13.5 10l2 2-2 2" /> : <path d="M15.5 10l-2 2 2 2" />}
    </svg>
  );
}

function ChevronIcon({ open, size = 12 }: { open: boolean; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2.1}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{
        flexShrink: 0,
        transform: open ? 'rotate(90deg)' : 'rotate(0deg)',
        transition: 'transform 150ms cubic-bezier(0.16, 1, 0.3, 1)',
      }}
    >
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function SpinnerArc({ size = 12, color = 'var(--working)' }: { size?: number; color?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      className="spinner"
      aria-hidden="true"
      style={{ flexShrink: 0, color }}
    >
      <circle
        cx="12"
        cy="12"
        r="8.5"
        stroke="currentColor"
        strokeOpacity={0.22}
        strokeWidth={2.6}
      />
      <path
        d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5"
        stroke="currentColor"
        strokeWidth={2.6}
        strokeLinecap="round"
      />
    </svg>
  );
}

/**
 * Renders the unified status lead mark:
 * - `working`: spinning arc (`var(--working)`)
 * - `blocked`: solid attention dot (`var(--ansi1)`)
 * - `unread`: softly breathing amber/yellow dot (`var(--ansi3)`) when online idle/done with an unread PM reply
 * - `done`: solid green dot (`var(--done)`)
 * - `idle`: hollow green ring (`var(--done)`) — clearly online
 * - `unknown`: subtle dim hollow ring (`var(--dim)`)
 * - `offline`: subtle dashed dim ring (`var(--dim)`)
 */
function StatusLeadMark({
  status,
  unread = false,
  unreadLabel,
  testId,
}: {
  status: LiveStatus;
  unread?: boolean;
  unreadLabel?: string;
  testId?: string;
}) {
  if (status === 'working') {
    return (
      <span
        data-testid={testId}
        data-status="working"
        style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}
      >
        <SpinnerArc size={12} color="var(--working)" />
      </span>
    );
  }
  if (status === 'blocked') {
    return (
      <span
        data-testid={testId}
        data-status="blocked"
        style={{
          width: 7,
          height: 7,
          borderRadius: 'var(--radius-pill)',
          backgroundColor: 'var(--ansi1)',
          flexShrink: 0,
        }}
      />
    );
  }
  if (unread && (status === 'done' || status === 'idle')) {
    return (
      <span
        data-testid={testId}
        data-status="unread"
        role="img"
        title={unreadLabel}
        aria-label={unreadLabel}
        className="pm-unread-dot-breathe"
        style={{
          width: 7,
          height: 7,
          borderRadius: 'var(--radius-pill)',
          backgroundColor: 'var(--ansi3)',
          flexShrink: 0,
        }}
      />
    );
  }
  if (status === 'done') {
    return (
      <span
        data-testid={testId}
        data-status="done"
        style={{
          width: 7,
          height: 7,
          borderRadius: 'var(--radius-pill)',
          backgroundColor: 'var(--done)',
          flexShrink: 0,
        }}
      />
    );
  }
  if (status === 'idle') {
    return (
      <span
        data-testid={testId}
        data-status="idle"
        style={{
          width: 7,
          height: 7,
          borderRadius: 'var(--radius-pill)',
          border: '1.5px solid var(--done)',
          flexShrink: 0,
        }}
      />
    );
  }
  if (status === 'offline') {
    return (
      <span
        data-testid={testId}
        data-status="offline"
        style={{
          width: 7,
          height: 7,
          borderRadius: 'var(--radius-pill)',
          border: '1.5px dashed var(--dim)',
          opacity: 0.65,
          flexShrink: 0,
        }}
      />
    );
  }
  return (
    <span
      data-testid={testId}
      data-status="unknown"
      style={{
        width: 7,
        height: 7,
        borderRadius: 'var(--radius-pill)',
        border: '1.5px solid var(--dim)',
        opacity: 0.72,
        flexShrink: 0,
      }}
    />
  );
}

// ---- Live Agent Resolution Helpers ------------------------------------------

interface ResolvedAgentItem {
  terminal: HcTerminal;
  address: string;
  shortAddress: string;
  machine: string;
  kind: string;
  role: 'pm' | 'task' | 'helper' | 'terminal';
  label: string;
  sublabel: string;
  status: LiveStatus;
  statusMsg: string;
  pmKey: string | null;
  threadId: string | null;
  threadTitle: string | null;
  helperKey?: string | null;
  helperName?: string | null;
}

function detectAgentKind(term: HcTerminal, fallbackKind?: string): string {
  const candidates = [
    term.status?.app,
    term.foreground?.name,
    term.argv?.[0],
    fallbackKind,
  ]
    .map((s) => normalizeSessionKind(s))
    .filter(Boolean);

  for (const c of candidates) {
    if (c === 'claude' || c === 'codex' || c === 'gemini' || c === 'pi' || c === 'opencode' || c === 'agy') {
      return c;
    }
    if (c.includes('claude')) return 'claude';
    if (c.includes('codex')) return 'codex';
    if (c.includes('gemini')) return 'gemini';
    if (c.startsWith('pi-')) return 'pi';
    if (c.includes('opencode')) return 'opencode';
    if (c.includes('agy') || c.includes('antigravity')) return 'agy';
  }
  const fallbackNorm = normalizeSessionKind(fallbackKind);
  return fallbackNorm || 'term';
}

function AgentKindBadge({ kind }: { kind: string }) {
  const glyphMap: Record<string, { char: string; color: string }> = {
    claude: { char: 'C', color: 'var(--ansi3)' },
    codex: { char: 'X', color: 'var(--ansi4)' },
    gemini: { char: 'G', color: 'var(--ansi5)' },
    pi: { char: 'π', color: 'var(--ansi6)' },
    opencode: { char: 'O', color: 'var(--ansi2)' },
    agy: { char: 'A', color: 'var(--accent)' },
    term: { char: '›_', color: 'var(--dim)' },
  };
  const spec = glyphMap[kind] ?? glyphMap.term;
  return (
    <span
      className="font-mono"
      style={{
        width: 16,
        height: 16,
        borderRadius: 'var(--radius-xs)',
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border-subtle)',
        color: spec.color,
        fontSize: kind === 'term' ? 9 : 10,
        fontWeight: 600,
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        lineHeight: 1,
      }}
    >
      {spec.char}
    </span>
  );
}

function normalizePaneAddr(pane?: string | null): string {
  const s = String(pane ?? '').trim();
  return s.startsWith('hc:') ? s.slice(3) : s;
}

function resolveLiveAgents(
  terminals: HcTerminal[],
  pms: PmRecord[],
  tasks: FoldedTaskRecord[],
): ResolvedAgentItem[] {
  const liveTerms = (Array.isArray(terminals) ? terminals : []).filter(
    (term) =>
      term &&
      term.state === 'live' &&
      Boolean(term.address) &&
      term.labels?.dudu_workbench_shell !== '1',
  );
  if (!liveTerms.length) return [];

  const pmLabelByKey = new Map<string, string>();
  for (const p of pms) {
    pmLabelByKey.set(p.name, projectDisplayName(p) || p.name);
  }

  const items: ResolvedAgentItem[] = liveTerms.map((term) => {
    const addr = term.address;
    const slash = addr.lastIndexOf('/');
    const machine = slash >= 0 ? addr.slice(0, slash) : '';
    const shortAddress = slash >= 0 ? addr.slice(slash + 1) : addr;
    const status = terminalLiveStatus(term);
    const { msg: statusMsg } = terminalRawStatus(term);

    const taskLabel = term.labels?.task ? String(term.labels.task).trim() : '';
    const pmLabel = term.labels?.pm ? String(term.labels.pm).trim() : '';

    // 1. Match against a project task (or its review child)
    let matchedTask: FoldedTaskRecord | undefined;
    if (taskLabel) {
      matchedTask = tasks.find(
        (tk) =>
          (tk.machine || '') === machine &&
          (tk.sourceId === taskLabel ||
            tk.id === taskLabel ||
            tk.review?.id === taskLabel),
      );
    }
    if (!matchedTask) {
      matchedTask = tasks.find((tk) => {
        if ((tk.machine || '') !== machine) return false;
        const paneAddr = normalizePaneAddr(tk.terminal || tk.pane);
        const revAddr = normalizePaneAddr(tk.review?.terminal || tk.review?.pane);
        const qualTask = machine && paneAddr && !paneAddr.startsWith(`${machine}/`) ? `${machine}/${paneAddr}` : paneAddr;
        const qualRev = machine && revAddr && !revAddr.startsWith(`${machine}/`) ? `${machine}/${revAddr}` : revAddr;
        return (!pmLabel && qualTask === addr) || qualRev === addr;
      });
    }

    if (matchedTask) {
      const projLabel = pmLabelByKey.get(matchedTask.pm) || matchedTask.pm;
      const numTag = formatTaskNumber(matchedTask);
      const isReviewer =
        Boolean(matchedTask.review) &&
        (matchedTask.review?.id === taskLabel ||
          normalizePaneAddr(matchedTask.review?.terminal || matchedTask.review?.pane) === shortAddress);
      const kind = detectAgentKind(term, matchedTask.worker?.kind);
      const prefix = numTag || `#${matchedTask.sourceId || matchedTask.id}`;
      return {
        terminal: term,
        address: addr,
        shortAddress,
        machine,
        kind,
        role: 'task',
        label: `${prefix} ${matchedTask.title || ''}`.trim(),
        sublabel: isReviewer ? `${projLabel} · review` : projLabel,
        status,
        statusMsg,
        pmKey: matchedTask.pm || null,
        threadId: matchedTask.id,
        threadTitle: matchedTask.title || matchedTask.id,
      };
    }

    // 2. Match against a PM coordinator
    let matchedPm: PmRecord | undefined;
    if (pmLabel) {
      matchedPm = pms.find(
        (p) =>
          (p.machine || '') === machine &&
          (projectDisplayName(p) === pmLabel || p.sourceName === pmLabel || p.name === pmLabel),
      );
    }
    if (!matchedPm) {
      matchedPm = pms.find((p) => {
        if ((p.machine || '') !== machine) return false;
        const pAddr = normalizePaneAddr(p.terminal || p.pane);
        const qual = machine && pAddr && !pAddr.startsWith(`${machine}/`) ? `${machine}/${pAddr}` : pAddr;
        return qual === addr;
      });
    }

    if (matchedPm) {
      const projLabel = projectDisplayName(matchedPm) || matchedPm.name;
      const kind = detectAgentKind(term, matchedPm.kind);
      return {
        terminal: term,
        address: addr,
        shortAddress,
        machine,
        kind,
        role: 'pm',
        label: `${projLabel} · PM`,
        sublabel: machine || 'PM',
        status,
        statusMsg,
        pmKey: matchedPm.name,
        threadId: null,
        threadTitle: null,
      };
    }

    // 3. Match against a PM or Task helper (recorded in pm.helpers / task.helpers or labeled on terminal)
    for (const p of pms) {
      if ((p.machine || '') !== machine) continue;
      const helper = (p.helpers || []).find((h) => {
        const hAddr = normalizePaneAddr(h.terminal || h.pane);
        const qual = machine && hAddr && !hAddr.startsWith(`${machine}/`) ? `${machine}/${hAddr}` : hAddr;
        return qual === addr;
      });
      if (helper) {
        const projLabel = projectDisplayName(p) || p.name;
        const hName = helper.name || 'helper';
        const linkedTask = helper.for_task
          ? tasks.find(
              (tk) =>
                (tk.machine || '') === machine &&
                (tk.id === helper.for_task || tk.sourceId === helper.for_task),
            )
          : undefined;
        const resolvedTaskId = linkedTask?.id || helper.for_task || null;
        const scope = resolvedTaskId || 'pm';
        return {
          terminal: term,
          address: addr,
          shortAddress,
          machine,
          kind: detectAgentKind(term, helper.kind),
          role: 'helper',
          label: `${hName} · ${projLabel}`,
          sublabel: helper.for_task ? `#${helper.for_task}` : 'helper',
          status,
          statusMsg,
          pmKey: p.name,
          threadId: resolvedTaskId,
          threadTitle: linkedTask?.title || null,
          helperKey: `helper:${scope}:${addr}`,
          helperName: hName,
        };
      }
    }

    for (const tk of tasks) {
      if ((tk.machine || '') !== machine) continue;
      const helper = (tk.helpers || []).find((h) => {
        const hAddr = normalizePaneAddr(h.terminal || h.pane);
        const qual = machine && hAddr && !hAddr.startsWith(`${machine}/`) ? `${machine}/${hAddr}` : hAddr;
        return qual === addr;
      });
      if (helper) {
        const projLabel = pmLabelByKey.get(tk.pm) || tk.pm;
        const hName = helper.name || 'helper';
        return {
          terminal: term,
          address: addr,
          shortAddress,
          machine,
          kind: detectAgentKind(term, helper.kind),
          role: 'helper',
          label: `${hName} · ${projLabel}`,
          sublabel: `#${tk.sourceId || tk.id}`,
          status,
          statusMsg,
          pmKey: tk.pm || null,
          threadId: tk.id,
          threadTitle: tk.title || tk.id,
          helperKey: `helper:${tk.id}:${addr}`,
          helperName: hName,
        };
      }
    }

    const helperLabel = term.labels?.helper ? String(term.labels.helper).trim() : '';
    const helperOfLabel = term.labels?.['helper.of'] ? String(term.labels['helper.of']).trim() : '';
    const helperTaskLabel = term.labels?.['helper.task']
      ? String(term.labels['helper.task']).trim()
      : '';
    if (helperLabel || helperOfLabel || helperTaskLabel) {
      const hTask = tasks.find(
        (tk) =>
          (tk.machine || '') === machine &&
          ((helperTaskLabel && (tk.sourceId === helperTaskLabel || tk.id === helperTaskLabel)) ||
            (helperOfLabel && (tk.sourceId === helperOfLabel || tk.id === helperOfLabel))),
      );
      const hPm =
        (hTask ? pms.find((p) => p.name === hTask.pm) : undefined) ??
        pms.find(
          (p) =>
            (p.machine || '') === machine &&
            helperOfLabel &&
            (p.name === helperOfLabel ||
              p.sourceName === helperOfLabel ||
              `pm-${p.slug || p.project || ''}` === helperOfLabel),
        );
      if (hPm) {
        const projLabel = projectDisplayName(hPm) || hPm.name;
        const hName = helperLabel || shortAddress || 'helper';
        const scope = hTask?.id || 'pm';
        return {
          terminal: term,
          address: addr,
          shortAddress,
          machine,
          kind: detectAgentKind(term),
          role: 'helper',
          label: `${hName} · ${projLabel}`,
          sublabel: hTask ? `#${hTask.sourceId || hTask.id}` : 'helper',
          status,
          statusMsg,
          pmKey: hPm.name,
          threadId: hTask?.id || null,
          threadTitle: hTask?.title || null,
          helperKey: `helper:${scope}:${addr}`,
          helperName: hName,
        };
      }
    }

    // 4. Fallback: standalone live hc terminal
    const fallbackLabel =
      (pmLabel ? `${pmLabel} · PM` : '') ||
      (taskLabel ? `#${taskLabel}` : '') ||
      term.name ||
      term.title ||
      term.foreground?.name ||
      shortAddress;

    return {
      terminal: term,
      address: addr,
      shortAddress,
      machine,
      kind: detectAgentKind(term),
      role: 'terminal',
      label: fallbackLabel,
      sublabel: machine || '',
      status,
      statusMsg,
      pmKey: null,
      threadId: null,
      threadTitle: null,
    };
  });

  items.sort(
    (a, b) =>
      STATUS_RANK[b.status] - STATUS_RANK[a.status] ||
      (a.role === 'pm' ? -1 : b.role === 'pm' ? 1 : 0) ||
      a.address.localeCompare(b.address),
  );

  return items;
}

// ---- Main Sidebar Component -------------------------------------------------

export interface SidebarProps {
  variant?: 'inline' | 'drawer';
}

export function Sidebar({ variant = 'inline' }: SidebarProps = {}) {
  ensureSidebarStyles();
  const openMenu = useContextMenu();

  const {
    bootstrap,
    mergedState,
    terminals,
    machines,
    setupStatus,
    projectsLoaded,
    error,
    lang,
    setLang,
    theme,
    setTheme,
    adaptiveLayout,
    sidebarCollapsed,
    toggleSidebar,
    dismissSidebarDrawer,
    sidebarWidth,
    setSidebarWidth,
    resetSidebarWidth,
    activePage,
    projectGroupMode,
    setProjectGroupMode,
    collapsedMachineGroups,
    toggleMachineGroupCollapsed,
    boardScopePm,
    activePm,
    unreadPmProjects,
    unreadQuickSessions,
    workbenchBadgesByProject,
    selectProject,
    openQuickWorkspace,
    closeQuickTab,
    toggleGlobalBoard,
    openThreadInPanel,
    openHelperInPanel,
    setNewProjectOpen,
    setArchiveTargetPm,
    setRenameTargetPm,
    gatewaySettingsOpen,
    setGatewaySettingsOpen,
    setMachinesModalOpen,
    openTokenUsage,
    refreshAll,
    refreshRemote,
    refreshSetup,
  } = useApp();

  const isDrawer = variant === 'drawer';
  const isTouchAdaptive = adaptiveLayout.isTouchAdaptive;
  const [sidebarDragging, setSidebarDragging] = useState(false);
  const [sidebarGripHovered, setSidebarGripHovered] = useState(false);
  const sidebarGripCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      sidebarGripCleanupRef.current?.();
      sidebarGripCleanupRef.current = null;
    };
  }, []);

  const handleToggleCollapseClick = useCallback(() => {
    if (isDrawer) {
      dismissSidebarDrawer();
      return;
    }
    toggleSidebar();
  }, [isDrawer, dismissSidebarDrawer, toggleSidebar]);

  const handleSidebarGripPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if ((e.pointerType === 'mouse' && e.button !== 0) || isDrawer || !adaptiveLayout.sidebarResizable) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.detail >= 2) {
        resetSidebarWidth();
        return;
      }

      sidebarGripCleanupRef.current?.();
      const gripEl = e.currentTarget;
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startWidth = sidebarWidth;

      try {
        if (typeof pointerId === 'number' && typeof gripEl.setPointerCapture === 'function') {
          gripEl.setPointerCapture(pointerId);
        }
      } catch {
        /* ignore in jsdom */
      }

      setSidebarDragging(true);
      const bodyStyle = document.body.style as CSSStyleDeclaration & { webkitUserSelect?: string };
      const prevCursor = bodyStyle.cursor;
      const prevUserSelect = bodyStyle.userSelect;
      const prevWebkitUserSelect = bodyStyle.webkitUserSelect ?? '';
      bodyStyle.cursor = 'col-resize';
      bodyStyle.userSelect = 'none';
      bodyStyle.webkitUserSelect = 'none';

      const widthCoalescer = createRafCoalescer<number>((nextWidth) => {
        setSidebarWidth(nextWidth);
      });

      let cleaned = false;
      const cleanup = (flushPending = false) => {
        if (cleaned) return;
        cleaned = true;
        sidebarGripCleanupRef.current = null;
        if (flushPending) {
          widthCoalescer.flush();
        } else {
          widthCoalescer.cancel();
        }
        try {
          if (
            typeof pointerId === 'number' &&
            typeof gripEl.releasePointerCapture === 'function' &&
            gripEl.hasPointerCapture?.(pointerId)
          ) {
            gripEl.releasePointerCapture(pointerId);
          }
        } catch {
          /* ignore */
        }
        setSidebarDragging(false);
        bodyStyle.cursor = prevCursor;
        bodyStyle.userSelect = prevUserSelect;
        bodyStyle.webkitUserSelect = prevWebkitUserSelect;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onCancel);
      };

      const onMove = (moveEv: PointerEvent) => {
        if (
          typeof pointerId === 'number' &&
          typeof moveEv.pointerId === 'number' &&
          moveEv.pointerId !== pointerId
        ) {
          return;
        }
        const dx = moveEv.clientX - startX;
        const clamped = clampSidebarWidth(startWidth + dx, adaptiveLayout.mode);
        widthCoalescer.schedule(clamped);
      };

      const onUp = (upEv?: PointerEvent) => {
        if (
          upEv &&
          typeof pointerId === 'number' &&
          typeof upEv.pointerId === 'number' &&
          upEv.pointerId !== pointerId
        ) {
          return;
        }
        cleanup(true);
      };

      const onCancel = (ev?: PointerEvent | FocusEvent) => {
        if (
          ev &&
          'pointerId' in ev &&
          typeof pointerId === 'number' &&
          typeof ev.pointerId === 'number' &&
          ev.pointerId !== pointerId
        ) {
          return;
        }
        cleanup(false);
      };

      sidebarGripCleanupRef.current = () => cleanup(false);
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onCancel);
    },
    [isDrawer, adaptiveLayout.sidebarResizable, adaptiveLayout.mode, sidebarWidth, setSidebarWidth, resetSidebarWidth],
  );

  const [inactiveOpenPref, setInactiveOpenPref] = useState<boolean | null>(() =>
    readTriBoolStorage(INACTIVE_OPEN_KEY),
  );
  const [archivedOpen, setArchivedOpen] = useState<boolean>(() =>
    readBoolStorage(ARCHIVED_OPEN_KEY, false),
  );
  const [agentsOpen, setAgentsOpen] = useState<boolean>(() =>
    readBoolStorage(AGENTS_OPEN_KEY, true),
  );
  const [restoringKey, setRestoringKey] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [themeMenuOpen, setThemeMenuOpen] = useState<boolean>(false);
  const [gatewayStatus, setGatewayStatus] = useState<GatewayStatusPayload | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const themeMenuRef = useRef<HTMLDivElement | null>(null);
  const trackedRef = useRef<Record<string, TrackedRowSig> | null>(null);

  useEffect(() => {
    ensureSidebarStyles();
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const fn = tauriBridge.gatewayStatus;
    if (typeof fn !== 'function') return;
    Promise.resolve(fn())
      .then((res) => {
        if (!cancelled && res) {
          setGatewayStatus(normalizeGatewayStatusPayload(res));
        }
      })
      .catch(() => {
        /* ignore in offline/mocked harness */
      });
    return () => {
      cancelled = true;
    };
  }, [gatewaySettingsOpen]);

  const gatewayDevices = gatewayStatus?.devices ?? [];
  const onlineClientsCount = useMemo(
    () =>
      gatewayDevices.filter((dev) => {
        const ts = parseGatewayTimestampMs(dev.lastSeenAt) ?? parseGatewayTimestampMs(dev.pairedAt);
        return ts !== null && nowMs - ts <= 5 * 60 * 1000;
      }).length,
    [gatewayDevices, nowMs],
  );

  useEffect(() => {
    if (!themeMenuOpen) return;
    const onOutsideDown = (e: Event) => {
      if (themeMenuRef.current && !themeMenuRef.current.contains(e.target as Node)) {
        setThemeMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setThemeMenuOpen(false);
    };
    window.addEventListener('pointerdown', onOutsideDown);
    window.addEventListener('mousedown', onOutsideDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointerdown', onOutsideDown);
      window.removeEventListener('mousedown', onOutsideDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [themeMenuOpen]);

  const isMac = useMemo(() => {
    if (isTouchAdaptive || tauriBridge.isIosOrMobilePlatform()) return false;
    const plat = String(bootstrap?.platform ?? '').toLowerCase();
    if (plat === 'macos' || plat === 'darwin') return true;
    if (plat && plat !== 'browser') return false;
    if (typeof navigator !== 'undefined') {
      return /mac/i.test(navigator.platform || navigator.userAgent || '');
    }
    return true;
  }, [bootstrap?.platform, isTouchAdaptive]);

  // Setup & Board Summary (`pm-nav` parity)
  const currentSetupState = useMemo(() => setupState(setupStatus), [setupStatus]);
  const boardSummary = useMemo(
    () => computeBoardSummary(mergedState, terminals),
    [mergedState, terminals],
  );

  const isGlobalBoardActive = activePage === 'board' && !boardScopePm;

  const projectsSummaryText = useMemo(() => {
    if (setupStatus !== null && currentSetupState === 'missing' && boardSummary.projects === 0) {
      return lang === 'zh' ? '未设置' : 'Set up';
    }
    const p = boardSummary.projects;
    const w = boardSummary.working;
    return lang === 'zh'
      ? `${p} 项目 · ${w} 进行中`
      : `${p} ${p === 1 ? 'project' : 'projects'} · ${w} in progress`;
  }, [setupStatus, currentSetupState, boardSummary.projects, boardSummary.working, lang]);

  // PM Rows, Semantic Groups & Archived Split
  const pmRows = useMemo(() => allPmRows(mergedState, terminals), [mergedState, terminals]);
  const { active: activeRows, archived: archivedRows } = useMemo(
    () => splitArchived(pmRows),
    [pmRows],
  );
  const projectGroups = useMemo(() => groupProjectRows(activeRows), [activeRows]);
  const allRowMachines = useMemo(
    () => Array.from(new Set(activeRows.map((r) => r.machine).filter(Boolean))),
    [activeRows],
  );
  const showGroupModeToggle = useMemo(
    () => hasRemoteProjectMachines(activeRows, machines),
    [activeRows, machines],
  );
  const effectiveProjectGroupMode = showGroupModeToggle ? projectGroupMode : 'status';
  const projectMachineGroups = useMemo(
    () =>
      effectiveProjectGroupMode === 'machine'
        ? groupProjectRowsByMachine(activeRows, { machines, lang })
        : [],
    [effectiveProjectGroupMode, activeRows, machines, lang],
  );
  const collapsedMachineSet = useMemo(
    () => new Set(collapsedMachineGroups),
    [collapsedMachineGroups],
  );
  const onlyInactiveProjects =
    projectGroups.attention.length === 0 && projectGroups.online.length === 0;
  const showInactiveGroup =
    inactiveOpenPref !== null ? inactiveOpenPref : onlyInactiveProjects;
  const railRows = useMemo(
    () =>
      effectiveProjectGroupMode === 'machine'
        ? projectMachineGroups.flatMap((g) => g.rows)
        : [
            ...projectGroups.attention,
            ...projectGroups.online,
            ...projectGroups.inactive,
          ],
    [effectiveProjectGroupMode, projectMachineGroups, projectGroups],
  );

  // Track status transitions for accurate relative `age` timestamps
  const changedAtByKey = useMemo(() => {
    const now = Date.now();
    const prev = trackedRef.current ??= readTrackedChanges();
    let dirty = false;
    const next: Record<string, TrackedRowSig> = { ...prev };

    for (const row of pmRows) {
      const sig = `${row.status}|${row.waiting}|${row.working}|${row.lastEventAtMs}`;
      const fallbackAt =
        row.lastEventAtMs ||
        (row.pm?.updated
          ? eventTimeUtcMs({ at: row.pm.updated }, machineClockOffsetMs(mergedState, row.machine))
          : 0) ||
        row.terminal?.status_ms ||
        row.terminal?.created_ms ||
        now;

      if (!next[row.key]) {
        next[row.key] = { sig, at: fallbackAt };
        dirty = true;
      } else if (next[row.key].sig !== sig) {
        next[row.key] = {
          sig,
          at: row.lastEventAtMs > next[row.key].at ? row.lastEventAtMs : now,
        };
        dirty = true;
      }
    }

    if (dirty) {
      trackedRef.current = next;
      try {
        localStorage.setItem(CHANGED_AT_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
    }
    return next;
  }, [pmRows]);

  // Live `hc` terminals & remote machines
  const hcLive = Boolean(bootstrap?.hcAvailable) || terminals.length > 0 || machines.length > 0;
  const connectedMachines = useMemo(
    () => machines.filter((m) => m && m.state === 'connected'),
    [machines],
  );
  const otherMachines = useMemo(
    () => machines.filter((m) => m && m.state !== 'connected'),
    [machines],
  );

  const hcTooltip = useMemo(() => {
    const lines: string[] = [];
    if (hcLive) {
      lines.push(
        `herdr-core ${bootstrap?.hcVersion ? `v${bootstrap.hcVersion}` : lang === 'zh' ? '已连接' : 'live'}`,
      );
    } else {
      lines.push(lang === 'zh' ? 'herdr-core 未运行' : 'herdr-core not running');
    }
    if (connectedMachines.length > 0) {
      const names = connectedMachines.map((m) => `${m.name} (${m.host || m.target})`).join(', ');
      lines.push(
        lang === 'zh'
          ? `已连接 ${connectedMachines.length} 台远程机器：${names}`
          : `${connectedMachines.length} remote ${connectedMachines.length === 1 ? 'machine' : 'machines'} connected: ${names}`,
      );
    } else {
      lines.push(lang === 'zh' ? '无远程 hc 机器连接' : 'No remote hc machines connected');
    }
    for (const m of otherMachines) {
      lines.push(`${m.name}: ${m.state}${m.why ? ` (${m.why})` : ''}`);
    }
    return lines.join('\n');
  }, [hcLive, bootstrap?.hcVersion, connectedMachines, otherMachines, lang]);

  const liveAgents = useMemo(
    () => resolveLiveAgents(terminals, mergedState.pms, mergedState.tasks),
    [terminals, mergedState.pms, mergedState.tasks],
  );

  const workingAgentsCount = useMemo(
    () => liveAgents.filter((a) => a.status === 'working').length,
    [liveAgents],
  );

  const handleToggleInactive = useCallback(() => {
    setInactiveOpenPref((prev) => {
      const current = prev !== null ? prev : onlyInactiveProjects;
      const next = !current;
      try {
        localStorage.setItem(INACTIVE_OPEN_KEY, String(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, [onlyInactiveProjects]);

  const handleToggleArchived = useCallback(() => {
    setArchivedOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(ARCHIVED_OPEN_KEY, String(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const handleToggleAgents = useCallback(() => {
    setAgentsOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(AGENTS_OPEN_KEY, String(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const handleSelectPmRow = useCallback(
    (row: SidebarPmRow) => {
      if (row.unregistered && row.terminal) {
        const matched = mergedState.pms.find(
          (p) => projectDisplayName(p) === row.project || p.name === row.name,
        );
        if (matched) {
          selectProject(matched.name);
        }
        return;
      }
      selectProject(row.key);
    },
    [mergedState.pms, selectProject],
  );

  const handleAttentionClick = useCallback(
    (row: SidebarPmRow) => {
      if (row.unregistered && row.terminal) {
        handleSelectPmRow(row);
        return;
      }
      const firstThread = row.attention?.firstThreadId;
      if (!row.attention?.pmBlocked && firstThread) {
        selectProject(row.key, { threadId: firstThread });
        return;
      }
      selectProject(row.key);
    },
    [handleSelectPmRow, selectProject],
  );

  const handleRestoreArchived = useCallback(
    async (row: SidebarPmRow) => {
      if (!row.pm || restoringKey) return;
      setRestoringKey(row.key);
      setRestoreError(null);
      try {
        const res = await execRestoreProject(row.pm);
        if (!res.ok) {
          setRestoreError(res.error || 'Restore failed');
        } else {
          await (row.machine ? refreshRemote() : refreshAll());
          selectProject(row.pm.name);
        }
      } catch (err) {
        setRestoreError(err instanceof Error ? err.message : String(err));
      } finally {
        setRestoringKey(null);
      }
    },
    [restoringKey, refreshAll, refreshRemote, selectProject],
  );

  function projectMenu(event: React.MouseEvent<HTMLElement>, row: SidebarPmRow) {
    const pm = row.pm;
    if (!pm || row.unregistered) return;
    const zh = lang === 'zh';
    const projSlug = quickProjectSlugForPm(pm);
    openMenu(event, [
      row.archived ? [] : [
        {
          label: t(lang, 'quickNewForProject'),
          icon: MessageCircle,
          run: () =>
            openQuickWorkspace({
              quickId: null,
              focusNew: true,
              projectSlug: projSlug,
              machine: pm.machine || '',
            }),
        },
        { label: zh ? '重命名项目' : 'Rename project', icon: Pencil, run: () => setRenameTargetPm(pm) },
        { label: zh ? '管理工作区目录' : 'Manage workspace folders', icon: Folder, run: () => selectProject(row.key, { view: 'folders' }) },
        { label: zh ? '打开项目看板' : 'Open project board', icon: LayoutDashboard, run: () => selectProject(row.key, { view: 'board' }) },
        { label: zh ? '配置 Advisor' : 'Configure Advisor', icon: Settings, run: () => selectProject(row.key, { view: 'advisor' }) },
      ],
      [{ label: zh ? '复制项目路径' : 'Copy project path', icon: Copy, disabled: !row.repo, run: () => copyMenuText(row.repo || '', lang) }],
      [row.archived
        ? { label: t(lang, 'restore'), icon: RotateCcw, disabled: !!restoringKey, run: () => handleRestoreArchived(row) }
        : { label: zh ? '归档项目' : 'Archive project', icon: Archive, danger: true, run: () => setArchiveTargetPm(pm) }],
    ]);
  }

  const handleAgentClick = useCallback(
    (agent: ResolvedAgentItem) => {
      if (agent.pmKey && agent.role === 'helper' && !agent.threadId && agent.helperKey) {
        const alreadyOnProject =
          activePage === 'project' && !boardScopePm && activePm?.name === agent.pmKey;
        const helperTitle = agent.helperName || agent.label;
        const helperPayload = {
          helperKey: agent.helperKey,
          name: helperTitle,
          terminalAddress: agent.address,
          shortAddress: agent.shortAddress ? `hc:${agent.shortAddress}` : '',
          active: true,
          status: agent.status,
        };
        selectProject(agent.pmKey, {
          helperKey: agent.helperKey,
          helperTitle,
          helperPayload,
        });
        if (alreadyOnProject) {
          openHelperInPanel(agent.helperKey, {
            title: helperTitle,
            pinned: true,
            payload: helperPayload,
          });
        }
        return;
      }
      if (agent.pmKey && agent.threadId) {
        const alreadyOnProject =
          activePage === 'project' && !boardScopePm && activePm?.name === agent.pmKey;
        const agentKey = agent.role === 'helper' && agent.helperKey ? agent.helperKey : undefined;
        selectProject(agent.pmKey, {
          threadId: agent.threadId,
          ...(agentKey ? { agentKey } : {}),
        });
        if (alreadyOnProject) {
          openThreadInPanel(agent.threadId, {
            title: agent.threadTitle || agent.threadId,
            pinned: true,
            ...(agentKey ? { agentKey } : {}),
          });
        }
        return;
      }
      if (agent.pmKey) {
        selectProject(agent.pmKey);
      }
    },
    [activePage, boardScopePm, activePm?.name, selectProject, openThreadInPanel, openHelperInPanel],
  );

  const handleCycleTheme = useCallback(() => {
    const idx = THEME_NAMES.indexOf(theme);
    const next = THEME_NAMES[(idx + 1) % THEME_NAMES.length];
    setTheme(next);
  }, [theme, setTheme]);

  const handleSetupClick = useCallback(() => {
    void refreshSetup();
    if (!isGlobalBoardActive) {
      toggleGlobalBoard();
    }
  }, [refreshSetup, isGlobalBoardActive, toggleGlobalBoard]);

  const isRowSelected = useCallback(
    (row: SidebarPmRow): boolean => {
      if (isGlobalBoardActive || activePage === 'quick') return false;
      if (activePage === 'board' && boardScopePm) {
        return boardScopePm === row.key;
      }
      return activePm?.name === row.key;
    },
    [isGlobalBoardActive, activePage, boardScopePm, activePm?.name],
  );

  const { active: activeQuickRows } = useMemo(
    () => splitArchivedQuickSessions(mergedState.quick_sessions ?? []),
    [mergedState.quick_sessions],
  );
  const quickLiveById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof resolveQuickLiveState>>();
    for (const q of mergedState.quick_sessions ?? []) {
      map.set(q.id, resolveQuickLiveState(q, terminals));
    }
    return map;
  }, [mergedState.quick_sessions, terminals]);
  const quickWorkingCount = useMemo(
    () =>
      activeQuickRows.filter((q) => {
        const st = quickLiveById.get(q.id)?.status ?? q.status;
        return st === 'working';
      }).length,
    [activeQuickRows, quickLiveById],
  );
  const quickBlockedCount = useMemo(
    () =>
      activeQuickRows.filter((q) => {
        const st = quickLiveById.get(q.id)?.status ?? q.status;
        return st === 'blocked';
      }).length,
    [activeQuickRows, quickLiveById],
  );
  const quickUnreadCount = useMemo(
    () => activeQuickRows.filter((q) => Boolean(unreadQuickSessions[q.id])).length,
    [activeQuickRows, unreadQuickSessions],
  );

  const runQuickSidebarAction = useCallback(
    async (q: QuickSessionRecord, verb: 'archive' | 'restore' | 'delete') => {
      const sourceId = q.sourceId || q.id;
      const res = await tauriBridge.pmExec(['quick', verb, sourceId, '--json'], q.machine || null);
      if (res.code === 0) {
        if (verb === 'delete') closeQuickTab(q.id);
        await (q.machine ? refreshRemote() : refreshAll());
      }
    },
    [closeQuickTab, refreshAll, refreshRemote],
  );

  const openQuickRowMenu = useCallback(
    (e: React.MouseEvent<HTMLElement>, q: QuickSessionRecord) => {
      const zh = lang === 'zh';
      openMenu(e, [
        [
          {
            label: zh ? '打开会话' : 'Open session',
            icon: MessageCircle,
            run: () => openQuickWorkspace({ quickId: q.id }),
          },
        ],
        [
          q.status === 'archived'
            ? {
                label: zh ? '恢复会话' : 'Restore session',
                icon: RotateCcw,
                run: () => void runQuickSidebarAction(q, 'restore'),
              }
            : {
                label: zh ? '归档会话' : 'Archive session',
                icon: Archive,
                run: () => void runQuickSidebarAction(q, 'archive'),
              },
          {
            label: zh ? '删除会话' : 'Delete session',
            icon: Trash2,
            danger: true,
            run: () => void runQuickSidebarAction(q, 'delete'),
          },
        ],
      ]);
    },
    [lang, openMenu, openQuickWorkspace, runQuickSidebarAction],
  );

  const isRowUnread = useCallback(
    (row: SidebarPmRow): boolean =>
      Boolean(unreadPmProjects[row.key]) &&
      rowAttentionTotal(row) === 0 &&
      (row.status === 'done' || row.status === 'idle'),
    [unreadPmProjects],
  );

  const buildRowTooltip = useCallback(
    (row: SidebarPmRow): string => {
      const hostTag = formatMachineTag(row.machine, machines, allRowMachines);
      const head = hostTag.full ? `${row.label} · ${hostTag.full}` : row.label;
      const statusText = t(lang, row.status);
      const unreadText = isRowUnread(row) ? t(lang, 'pmUnreadReply') : '';
      const ctxTip = pmContextTip(row.contextTokens, lang, row.compactTokens);
      const attentionText = formatAttentionTooltip(row.attention, lang);
      const waitText =
        attentionText || (row.waiting > 0 ? t(lang, 'waitingCount', row.waiting) : '');
      return [head, statusText, unreadText, waitText, ctxTip, row.repo].filter(Boolean).join('\n');
    },
    [lang, machines, allRowMachines, isRowUnread],
  );

  // ==========================================================================
  // Collapsed Compact Rail Mode (Desktop only: 82px on macOS; 52px elsewhere).
  // On iPad touch-adaptive inline mode, the sidebar glides cleanly to 0px width below.
  // ==========================================================================
  if (sidebarCollapsed && !isDrawer && !isTouchAdaptive) {
    const collapsedWidth = isMac ? 82 : 52;
    return (
      <aside
        data-testid="sidebar-collapsed-rail"
        data-collapsed-width={collapsedWidth}
        className="dudu-sidebar transition-craft"
        style={{ width: collapsedWidth, minWidth: collapsedWidth, maxWidth: collapsedWidth }}
        aria-label="dudu sidebar"
      >
        {/* Top 46px macOS Traffic Light Drag Region */}
        <div
          data-tauri-drag-region=""
          className="titlebar-drag"
          style={{
            height: 46,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          {!isMac && (
            <button
              type="button"
              className="dudu-sidebar-btn no-drag"
              data-tauri-drag-region="false"
              onClick={toggleSidebar}
              title={lang === 'zh' ? '展开侧栏 (⌘B)' : 'Expand sidebar (⌘B)'}
              aria-label={lang === 'zh' ? '展开侧栏' : 'Expand sidebar'}
              style={{ width: 34, height: 34, position: 'relative', color: 'var(--foreground)' }}
            >
              <DuduMark size={18} />
              <span
                style={{
                  position: 'absolute',
                  bottom: 5,
                  right: 5,
                  width: 6,
                  height: 6,
                  borderRadius: '999px',
                  backgroundColor: hcLive ? 'var(--working)' : 'var(--dim)',
                }}
              />
            </button>
          )}
        </div>

        {/* On macOS, render brand + expand button safely below native traffic lights */}
        {isMac && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              paddingBottom: 6,
              gap: 4,
              borderBottom: '1px solid var(--border-subtle)',
            }}
          >
            <button
              type="button"
              className="dudu-sidebar-btn no-drag"
              onClick={toggleSidebar}
              title={`${lang === 'zh' ? '展开侧栏 (⌘B)' : 'Expand sidebar (⌘B)'}\n${hcTooltip}`}
              aria-label={lang === 'zh' ? '展开侧栏' : 'Expand sidebar'}
              style={{ width: 34, height: 32, position: 'relative', color: 'var(--foreground)' }}
            >
              <DuduMark size={18} />
              <span
                style={{
                  position: 'absolute',
                  top: 5,
                  right: 4,
                  width: 6,
                  height: 6,
                  borderRadius: '999px',
                  backgroundColor: hcLive ? 'var(--working)' : 'var(--dim)',
                }}
              />
            </button>
          </div>
        )}

        {/* Compact Projects & + Buttons */}
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            padding: '6px 0 4px',
            gap: 4,
            borderBottom: '1px solid var(--border-subtle)',
          }}
        >
          <button
            type="button"
            className="dudu-nav-row"
            data-selected={isGlobalBoardActive}
            onClick={toggleGlobalBoard}
            title={`Projects · ${projectsSummaryText}${
              boardSummary.waiting > 0 ? ` · ${t(lang, 'waitingCount', boardSummary.waiting)}` : ''
            }`}
            aria-label="Projects"
            style={{
              width: 34,
              height: 34,
              justifyContent: 'center',
              position: 'relative',
              color: 'var(--foreground)',
            }}
          >
            <GridIcon size={17} />
            {boardSummary.waiting > 0 && (
              <span
                style={{
                  position: 'absolute',
                  top: 4,
                  right: 4,
                  width: 7,
                  height: 7,
                  borderRadius: '999px',
                  backgroundColor: 'var(--ansi1)',
                }}
              />
            )}
          </button>

          <button
            type="button"
            data-testid="sidebar-quick-rail-btn"
            className="dudu-nav-row"
            data-selected={activePage === 'quick'}
            onClick={() => openQuickWorkspace()}
            title={`${t(lang, 'quickAgents')} (⌘⇧N)`}
            aria-label={t(lang, 'quickAgents')}
            style={{
              width: 34,
              height: 32,
              justifyContent: 'center',
              position: 'relative',
              color: 'var(--foreground)',
            }}
          >
            <NoWorkspaceIcon size={16} />
            {(quickBlockedCount > 0 || quickWorkingCount > 0 || quickUnreadCount > 0) && (
              <span
                style={{
                  position: 'absolute',
                  top: 4,
                  right: 4,
                  width: 6,
                  height: 6,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor:
                    quickBlockedCount > 0
                      ? 'var(--blocked)'
                      : quickWorkingCount > 0
                        ? 'var(--working)'
                        : 'var(--accent)',
                }}
              />
            )}
          </button>

          <button
            type="button"
            className="dudu-sidebar-btn"
            onClick={() => setNewProjectOpen(true)}
            title={t(lang, 'newProject')}
            aria-label={t(lang, 'newProject')}
            style={{ width: 30, height: 26 }}
          >
            <PlusIcon size={14} />
          </button>
        </div>

        {/* Compact Active Project Rail */}
        <div
          className="scrollbar-hidden"
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: 'auto',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            padding: '6px 0',
            gap: 4,
          }}
        >
          {railRows.map((row) => {
            const selected = isRowSelected(row);
            const initial = (row.label || '?').slice(0, 1).toUpperCase();
            const attentionTotal = rowAttentionTotal(row);
            const unread = isRowUnread(row);
            const unreadLabel = t(lang, 'pmUnreadReply');
            return (
              <button
                key={row.key}
                type="button"
                className="dudu-nav-row"
                data-selected={selected}
                data-unread={unread ? 'true' : 'false'}
                onContextMenu={e => projectMenu(e, row)}
                onClick={() => handleSelectPmRow(row)}
                title={buildRowTooltip(row)}
                aria-label={unread ? `${row.label} · ${unreadLabel}` : row.label}
                style={{
                  width: 36,
                  height: 32,
                  justifyContent: 'center',
                  position: 'relative',
                  gap: 3,
                }}
              >
                <span
                  style={{
                    fontSize: 12,
                    fontWeight: 600,
                    color: selected ? 'var(--foreground)' : 'var(--muted)',
                  }}
                >
                  {initial}
                </span>
                <StatusLeadMark
                  status={row.status}
                  unread={unread}
                  unreadLabel={unreadLabel}
                  testId={`sidebar-rail-pm-dot-${row.key}`}
                />
                {attentionTotal > 0 && (
                  <span
                    style={{
                      position: 'absolute',
                      top: 3,
                      right: 3,
                      width: 6,
                      height: 6,
                      borderRadius: 'var(--radius-pill)',
                      backgroundColor: 'var(--ansi1)',
                    }}
                  />
                )}
              </button>
            );
          })}

          {liveAgents.length > 0 && (
            <div
              title={`Agents · ${liveAgents.length} live${
                workingAgentsCount > 0 ? ` (${workingAgentsCount} working)` : ''
              }`}
              style={{
                marginTop: 6,
                paddingTop: 6,
                borderTop: '1px solid var(--border-subtle)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 3,
                width: 32,
              }}
            >
              {workingAgentsCount > 0 ? (
                <SpinnerArc size={12} color="var(--working)" />
              ) : (
                <span
                  style={{
                    width: 6,
                    height: 6,
                    borderRadius: '999px',
                    backgroundColor: 'var(--done)',
                  }}
                />
              )}
              <span className="tabular-nums" style={{ fontSize: 10, color: 'var(--dim)' }}>
                {liveAgents.length}
              </span>
            </div>
          )}
        </div>

        {/* Compact Rail Footer */}
        <div
          style={{
            borderTop: '1px solid var(--border-subtle)',
            padding: '6px 0 8px',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 4,
          }}
        >
          <button
            type="button"
            className="dudu-sidebar-btn"
            onClick={handleCycleTheme}
            title={`${t(lang, 'theme')}: ${t(lang, `theme_${theme}`)}`}
            aria-label={t(lang, 'theme')}
            style={{ width: 32, height: 26 }}
          >
            <span
              style={{
                width: 11,
                height: 11,
                borderRadius: '999px',
                backgroundColor: THEME_PALETTES[theme].accent,
                border: '1.5px solid var(--border)',
              }}
            />
          </button>

          <button
            type="button"
            className="dudu-sidebar-btn"
            onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
            title={`${t(lang, 'language')}: ${lang === 'zh' ? '中文' : 'English'}`}
            style={{ width: 32, height: 24, fontSize: 10.5, fontWeight: 600 }}
          >
            {lang === 'zh' ? '中' : 'EN'}
          </button>

          <button
            type="button"
            className="dudu-sidebar-btn"
            onClick={handleSetupClick}
            title={
              currentSetupState === 'ready'
                ? 'PM Skill: Ready'
                : currentSetupState === 'outdated'
                  ? t(lang, 'setupOutdated')
                  : t(lang, 'setupTitle')
            }
            style={{ width: 32, height: 22 }}
          >
            <span
              style={{
                width: 7,
                height: 7,
                borderRadius: '999px',
                backgroundColor:
                  currentSetupState === 'ready'
                    ? 'var(--done)'
                    : currentSetupState === 'outdated'
                      ? 'var(--ansi3)'
                      : 'var(--blocked)',
              }}
            />
          </button>
        </div>
      </aside>
    );
  }

  // ==========================================================================
  // Expanded Full Sidebar (adaptive width + smooth 0px collapse on iPad)
  // ==========================================================================
  const isTouchInlineCollapsed = isTouchAdaptive && !isDrawer && sidebarCollapsed;
  const resolvedWidth = isDrawer ? adaptiveLayout.drawerSidebarWidth : sidebarWidth;
  const outerWidth = isTouchInlineCollapsed ? 0 : resolvedWidth;
  const canDragResize = !isDrawer && !isTouchInlineCollapsed && adaptiveLayout.sidebarResizable;
  const showSidebarGripVisual = sidebarGripHovered || sidebarDragging;

  return (
    <aside
      data-testid={isDrawer ? 'sidebar-drawer-aside' : 'sidebar-inline-aside'}
      data-sidebar-variant={variant}
      data-sidebar-collapsed={isTouchInlineCollapsed ? 'true' : 'false'}
      data-sidebar-width={outerWidth}
      aria-hidden={isTouchInlineCollapsed || undefined}
      className={`dudu-sidebar dudu-sidebar-transition ${sidebarDragging ? 'split-panel-dragging' : ''}`.trim()}
      style={{
        width: outerWidth,
        minWidth: outerWidth,
        maxWidth: outerWidth,
        opacity: isTouchInlineCollapsed ? 0 : 1,
        borderRightWidth: isTouchInlineCollapsed ? 0 : 1,
        pointerEvents: isTouchInlineCollapsed ? 'none' : 'auto',
        overflow: canDragResize && isTouchAdaptive ? 'visible' : 'hidden',
      }}
      aria-label="dudu sidebar"
    >
      <div
        style={{
          width: resolvedWidth,
          minWidth: resolvedWidth,
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          position: 'relative',
        }}
      >
      {/* 1. Top Traffic-Light Drag Strip + Breathable Brand Row */}
      {isMac ? (
        <>
          <div
            data-tauri-drag-region=""
            className="titlebar-drag"
            style={{
              height: 34,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              paddingLeft: 76,
              paddingRight: 10,
            }}
          >
            <button
              type="button"
              className="dudu-sidebar-btn no-drag"
              data-tauri-drag-region="false"
              onClick={handleToggleCollapseClick}
              title={lang === 'zh' ? '收起侧栏 (⌘B)' : 'Collapse sidebar (⌘B)'}
              aria-label={lang === 'zh' ? '收起侧栏' : 'Collapse sidebar'}
              style={{ width: 26, height: 26, flexShrink: 0 }}
            >
              <SidebarToggleIcon size={15} collapsed={false} />
            </button>
          </div>
          <div
            style={{
              height: 34,
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '0 12px 6px 14px',
              gap: 8,
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 7,
                color: 'var(--foreground)',
                minWidth: 0,
              }}
            >
              <DuduMark size={18} />
              <span
                style={{
                  fontSize: 14.5,
                  fontWeight: 650,
                  letterSpacing: '-0.02em',
                  lineHeight: 1,
                }}
              >
                dudu
              </span>
            </div>

            <div
              className="no-drag"
              title={hcTooltip}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                height: 20,
                padding: '0 7px',
                borderRadius: 'var(--radius-pill)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 10.5,
                color: 'var(--muted)',
                cursor: 'default',
                flexShrink: 0,
              }}
            >
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: hcLive ? 'var(--working)' : 'var(--dim)',
                  flexShrink: 0,
                }}
              />
              <span className="font-mono tabular-nums" style={{ fontSize: 10 }}>
                {connectedMachines.length > 0 ? `hc+${connectedMachines.length}` : 'hc'}
              </span>
            </div>
          </div>
        </>
      ) : (
        <div
          data-tauri-drag-region=""
          className="titlebar-drag"
          style={{
            height: 44,
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            padding: '0 10px 0 14px',
            gap: 8,
          }}
        >
          <div
            data-tauri-drag-region=""
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 7,
              color: 'var(--foreground)',
              minWidth: 0,
            }}
          >
            <DuduMark size={18} />
            <span
              data-tauri-drag-region=""
              style={{
                fontSize: 14.5,
                fontWeight: 650,
                letterSpacing: '-0.02em',
                lineHeight: 1,
              }}
            >
              dudu
            </span>
          </div>

          <div
            className="no-drag"
            data-tauri-drag-region="false"
            title={hcTooltip}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
              height: 20,
              padding: '0 7px',
              borderRadius: 'var(--radius-pill)',
              backgroundColor: 'var(--surface)',
              border: '1px solid var(--border-subtle)',
              fontSize: 10.5,
              color: 'var(--muted)',
              cursor: 'default',
            }}
          >
            <span
              style={{
                width: 6,
                height: 6,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: hcLive ? 'var(--working)' : 'var(--dim)',
                flexShrink: 0,
              }}
            />
            <span className="font-mono tabular-nums" style={{ fontSize: 10 }}>
              {connectedMachines.length > 0 ? `hc+${connectedMachines.length}` : 'hc'}
            </span>
          </div>

          <div data-tauri-drag-region="" style={{ flex: 1 }} />

          <button
            type="button"
            className="dudu-sidebar-btn no-drag"
            data-tauri-drag-region="false"
            onClick={handleToggleCollapseClick}
            title={lang === 'zh' ? '收起侧栏 (⌘B)' : 'Collapse sidebar (⌘B)'}
            aria-label={lang === 'zh' ? '收起侧栏' : 'Collapse sidebar'}
            style={{ width: 26, height: 26, flexShrink: 0 }}
          >
            <SidebarToggleIcon size={15} collapsed={false} />
          </button>
        </div>
      )}

      {/* 2. Projects Entry Row (`pm-nav` parity) */}
      <div style={{ padding: '2px 10px 4px', flexShrink: 0 }}>
        <div
          role="button"
          tabIndex={0}
          className="dudu-nav-row"
          data-selected={isGlobalBoardActive}
          onClick={toggleGlobalBoard}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              toggleGlobalBoard();
            }
          }}
          title={`Projects · ${projectsSummaryText}${
            boardSummary.waiting > 0 ? ` · ${t(lang, 'waitingCount', boardSummary.waiting)}` : ''
          }`}
          style={{
            height: 34,
            paddingLeft: 10,
            paddingRight: 5,
            gap: 8,
          }}
        >
          <GridIcon size={15} />
          <span
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: 'var(--foreground)',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            Projects
          </span>

          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 5,
            }}
          >
            <span
              className="tabular-nums"
              style={{
                fontSize: 11.5,
                color:
                  setupStatus !== null && currentSetupState === 'missing' && boardSummary.projects === 0
                    ? 'var(--ansi3)'
                    : 'var(--dim)',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {projectsSummaryText}
            </span>

            {boardSummary.waiting > 0 && (
              <span
                className="tabular-nums"
                style={{
                  minWidth: 18,
                  height: 18,
                  padding: '0 5px',
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor: 'color-mix(in srgb, var(--ansi1) 20%, transparent)',
                  color: 'var(--ansi1)',
                  fontSize: 11,
                  fontWeight: 600,
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  flexShrink: 0,
                }}
              >
                {boardSummary.waiting}
              </span>
            )}
          </div>

          <button
            type="button"
            className="dudu-sidebar-btn"
            onClick={(e) => {
              e.stopPropagation();
              if (isDrawer) dismissSidebarDrawer();
              setNewProjectOpen(true);
            }}
            title={t(lang, 'newProject')}
            aria-label={t(lang, 'newProject')}
            style={{ width: 24, height: 24, flexShrink: 0 }}
          >
            <PlusIcon size={15} />
          </button>
        </div>
      </div>

      {/* 2b. Compact Single-Line Quick Agents / No Workspace Entry (D3) */}
      <div style={{ padding: '0 10px 4px', flexShrink: 0 }}>
        <div
          role="button"
          tabIndex={0}
          data-testid="sidebar-quick-agents-row"
          className="dudu-nav-row"
          data-selected={activePage === 'quick'}
          onClick={() => openQuickWorkspace()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openQuickWorkspace();
            }
          }}
          title={`${t(lang, 'quickAgents')} (⌘⇧N)`}
          style={{
            height: 32,
            paddingLeft: 10,
            paddingRight: 5,
            gap: 8,
          }}
        >
          <NoWorkspaceIcon size={14} color={activePage === 'quick' ? 'var(--accent)' : 'var(--muted)'} />
          <span
            style={{
              fontSize: 13,
              fontWeight: 550,
              color: 'var(--foreground)',
              whiteSpace: 'nowrap',
              flexShrink: 0,
            }}
          >
            {t(lang, 'quickAgents')}
          </span>

          <div
            style={{
              flex: 1,
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'flex-end',
              gap: 5,
            }}
          >
            {(quickWorkingCount > 0 || quickBlockedCount > 0 || quickUnreadCount > 0) && (
              <span
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 'var(--radius-pill)',
                  backgroundColor:
                    quickBlockedCount > 0
                      ? 'var(--blocked)'
                      : quickWorkingCount > 0
                        ? 'var(--working)'
                        : 'var(--accent)',
                  flexShrink: 0,
                }}
              />
            )}
            {activeQuickRows.length > 0 && (
              <span className="tabular-nums" style={{ fontSize: 11.5, color: 'var(--dim)' }}>
                {activeQuickRows.length}
              </span>
            )}
          </div>

          <button
            type="button"
            data-testid="sidebar-quick-new-btn"
            className="dudu-sidebar-btn"
            onClick={(e) => {
              e.stopPropagation();
              openQuickWorkspace({ quickId: null, focusNew: true });
            }}
            title={`${t(lang, 'quickNewSession')} (⌘⇧N)`}
            aria-label={t(lang, 'quickNewSession')}
            style={{ width: 24, height: 24, flexShrink: 0 }}
          >
            <PlusIcon size={14} />
          </button>
        </div>
      </div>

      {/* Scrollable Body: PM Project List + Archived Fold + Live Agents */}
      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: 'auto',
          display: 'flex',
          flexDirection: 'column',
          paddingBottom: 8,
        }}
      >
        {/* 3. PM Project List (Deterministic Stable Order + Status / Machine Groups) */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            height: 26,
            padding: '4px 12px 0 18px',
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: '0.02em',
            color: 'var(--dim)',
            flexShrink: 0,
          }}
        >
          <span>PM</span>
          {(projectsLoaded || activeRows.length > 0) && (
            <span className="tabular-nums">{activeRows.length}</span>
          )}
          {error && (
            <span
              title={error}
              style={{ color: 'var(--ansi1)', fontWeight: 700, cursor: 'help' }}
            >
              !
            </span>
          )}
          {showGroupModeToggle && (
            <div
              role="radiogroup"
              aria-label={t(lang, 'projectGroupModeLabel')}
              data-testid="sidebar-project-group-mode-toggle"
              className="dudu-pm-group-switch"
            >
              <button
                type="button"
                role="radio"
                aria-checked={effectiveProjectGroupMode === 'status'}
                data-testid="sidebar-group-mode-status"
                className="dudu-pm-group-switch-btn"
                title={t(lang, 'projectGroupByStatusTip')}
                aria-label={t(lang, 'projectGroupByStatusTip')}
                onClick={() => setProjectGroupMode('status')}
              >
                <CircleDot size={11.5} />
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={effectiveProjectGroupMode === 'machine'}
                data-testid="sidebar-group-mode-machine"
                className="dudu-pm-group-switch-btn"
                title={t(lang, 'projectGroupByMachineTip')}
                aria-label={t(lang, 'projectGroupByMachineTip')}
                onClick={() => setProjectGroupMode('machine')}
              >
                <Server size={11.5} />
              </button>
            </div>
          )}
        </div>

        <div style={{ padding: '2px 10px 0', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {activeRows.length === 0 && archivedRows.length === 0 && !projectsLoaded && (
            <div
              role="status"
              data-testid="sidebar-projects-loading"
              className="sidebar-project-skeleton"
            >
              {[64, 82, 52].map((widthPct) => (
                <div key={widthPct} className="sidebar-project-skeleton-row" aria-hidden="true">
                  <i />
                  <i style={{ width: `${widthPct}%` }} />
                </div>
              ))}
              <span className="sr-only">{t(lang, 'loadingProjects')}</span>
            </div>
          )}
          {activeRows.length === 0 && archivedRows.length === 0 && projectsLoaded && (
            <div
              data-testid="sidebar-projects-empty"
              style={{
                padding: '8px 10px',
                fontSize: 12,
                color: 'var(--dim)',
                lineHeight: 1.45,
              }}
            >
              {t(lang, 'noProjects')}
            </div>
          )}

          {(() => {
            const renderPmRow = (
              row: SidebarPmRow,
              mutedRow = false,
              opts?: { hideMachineTag?: boolean },
            ) => {
              const selected = isRowSelected(row);
              const archivable = Boolean(!row.machine && !row.unregistered && row.pm);
              const renameable = Boolean(!row.unregistered && row.pm);
              const hasActions = renameable || archivable;
              const attentionTotal = rowAttentionTotal(row);
              const unread = isRowUnread(row);
              const unreadLabel = t(lang, 'pmUnreadReply');
              const attentionTip = formatAttentionTooltip(row.attention, lang);
              const hostTag = formatMachineTag(row.machine, machines, allRowMachines);
              const ctxLevel = pmContextLevel(row.contextTokens, row.compactTokens);
              const ctxWarnText =
                (ctxLevel === 'near' || ctxLevel === 'over') ? contextShort(row.contextTokens) : '';
              const ctxTip = pmContextTip(row.contextTokens, lang, row.compactTokens);
              const changedAt = changedAtByKey[row.key]?.at || row.lastEventAtMs;
              const ageText = changedAt > 0 ? age(Math.max(0, nowMs - changedAt), lang) : '';
              const linkedTemps =
                row.pm && !row.archived
                  ? quickSessionsForProject(mergedState.quick_sessions, row.pm)
                  : [];
              const projSlug = row.pm ? quickProjectSlugForPm(row.pm) : '';

              return (
                <React.Fragment key={row.key}>
                <div
                  role="button"
                  tabIndex={0}
                  className="dudu-pm-row"
                  data-testid={`sidebar-pm-row-${row.key}`}
                  data-selected={selected}
                  data-unread={unread ? 'true' : 'false'}
                  data-archivable={archivable}
                  data-has-actions={hasActions}
                  onContextMenu={e => projectMenu(e, row)}
                  onClick={() => handleSelectPmRow(row)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      handleSelectPmRow(row);
                    }
                  }}
                  title={buildRowTooltip(row)}
                  style={mutedRow && !selected ? { opacity: 0.8 } : undefined}
                >
                  <span
                    style={{
                      width: 14,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <StatusLeadMark
                      status={row.status}
                      unread={unread}
                      unreadLabel={unreadLabel}
                      testId={`sidebar-pm-dot-${row.key}`}
                    />
                  </span>

                  <span
                    style={{
                      flex: 1,
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontSize: 13,
                      fontWeight: selected ? 550 : attentionTotal > 0 ? 500 : 400,
                      color:
                        selected || attentionTotal > 0 || !mutedRow
                          ? 'var(--foreground)'
                          : 'var(--muted)',
                    }}
                  >
                    {row.label}
                  </span>

                  {!opts?.hideMachineTag && hostTag.label && (
                    <span
                      className="font-mono"
                      data-testid={`sidebar-machine-tag-${row.key}`}
                      title={hostTag.full}
                      style={{
                        fontSize: 10,
                        lineHeight: 1.35,
                        padding: '1px 4px',
                        borderRadius: 'var(--radius-xs)',
                        backgroundColor: 'var(--tonal-pill-muted)',
                        color: 'var(--dim)',
                        maxWidth: 66,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flexShrink: 0,
                      }}
                    >
                      {hostTag.label}
                    </span>
                  )}

                  {(workbenchBadgesByProject[row.key] ?? 0) > 0 && (
                    <span
                      className="font-mono tabular-nums"
                      data-testid={`sidebar-pm-workbench-badge-${row.key}`}
                      title={
                        lang === 'zh'
                          ? `工作台有 ${workbenchBadgesByProject[row.key]} 项新页面更新`
                          : `${workbenchBadgesByProject[row.key]} workbench update(s)`
                      }
                      style={{
                        fontSize: 10,
                        lineHeight: 1.3,
                        fontWeight: 600,
                        padding: '1px 5px',
                        borderRadius: 'var(--radius-pill)',
                        backgroundColor: 'var(--tonal-chip-open)',
                        border: '1px solid var(--tonal-chip-open-border)',
                        color: 'var(--accent)',
                        flexShrink: 0,
                      }}
                    >
                      +{workbenchBadgesByProject[row.key]}
                    </span>
                  )}

                  {attentionTotal > 0 ? (
                    <button
                      type="button"
                      className="dudu-pm-attention-pill tabular-nums"
                      data-testid={`sidebar-pm-attention-${row.key}`}
                      title={attentionTip || t(lang, 'projectAttentionPill', attentionTotal)}
                      aria-label={attentionTip || t(lang, 'projectAttentionPill', attentionTotal)}
                      onClick={(e) => {
                        e.stopPropagation();
                        handleAttentionClick(row);
                      }}
                    >
                      {t(lang, 'projectAttentionPill', attentionTotal)}
                    </button>
                  ) : ctxWarnText ? (
                    <span
                      className="dudu-pm-hide-on-hover tabular-nums"
                      title={ctxTip}
                      style={{
                        fontSize: 11,
                        color: 'var(--ansi3)',
                        fontWeight: 500,
                        flexShrink: 0,
                      }}
                    >
                      {ctxWarnText}
                    </span>
                  ) : ageText ? (
                    <span
                      className="dudu-pm-hide-on-hover tabular-nums"
                      style={{
                        fontSize: 11,
                        color: 'var(--dim)',
                        flexShrink: 0,
                      }}
                    >
                      {ageText}
                    </span>
                  ) : null}

                  {renameable && row.pm && (
                    <button
                      type="button"
                      className="dudu-pm-hover-action dudu-sidebar-btn"
                      data-testid={`sidebar-rename-btn-${row.key}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isDrawer) dismissSidebarDrawer();
                        setRenameTargetPm(row.pm);
                      }}
                      title={t(lang, 'renameProject')}
                      aria-label={t(lang, 'renameProject')}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--raised)',
                        flexShrink: 0,
                      }}
                    >
                      <PencilIcon size={12} />
                    </button>
                  )}

                  {archivable && row.pm && (
                    <button
                      type="button"
                      className="dudu-pm-hover-action dudu-sidebar-btn"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isDrawer) dismissSidebarDrawer();
                        setArchiveTargetPm(row.pm);
                      }}
                      title={t(lang, 'archiveProject')}
                      aria-label={t(lang, 'archiveProject')}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 'var(--radius-md)',
                        backgroundColor: 'var(--raised)',
                        flexShrink: 0,
                      }}
                    >
                      <ArchiveIcon size={12.5} />
                    </button>
                  )}
                </div>
                {selected && row.pm && !row.archived && linkedTemps.length > 0 && (
                  <div
                    data-testid={`sidebar-project-temp-sessions-${row.key}`}
                    style={{
                      marginLeft: 16,
                      paddingLeft: 8,
                      marginTop: 1,
                      marginBottom: 4,
                      borderLeft: '1px solid var(--border-subtle)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 1,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        height: 22,
                        padding: '0 4px',
                        fontSize: 10.5,
                        color: 'var(--dim)',
                      }}
                    >
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <NoWorkspaceIcon size={10} color="var(--dim)" />
                        <span>{t(lang, 'quickProjectSectionTitle')}</span>
                        <span className="tabular-nums">{linkedTemps.length}</span>
                      </span>
                      <button
                        type="button"
                        data-testid={`sidebar-project-new-temp-${row.key}`}
                        className="dudu-sidebar-btn"
                        title={t(lang, 'quickNewForProject')}
                        aria-label={t(lang, 'quickNewForProject')}
                        onClick={() =>
                          openQuickWorkspace({
                            quickId: null,
                            focusNew: true,
                            projectSlug: projSlug,
                            machine: row.pm?.machine || '',
                          })
                        }
                        style={{ width: 18, height: 18 }}
                      >
                        <PlusIcon size={11} />
                      </button>
                    </div>
                    {linkedTemps.slice(0, 5).map((q) => {
                      const liveStatus = quickLiveById.get(q.id)?.status ?? q.status;
                      const isUnread = Boolean(unreadQuickSessions[q.id]);
                      const qDotCol =
                        liveStatus === 'blocked'
                          ? 'var(--blocked)'
                          : liveStatus === 'working'
                            ? 'var(--working)'
                            : isUnread
                              ? 'var(--accent)'
                              : 'var(--dim)';
                      return (
                        <button
                          key={q.id}
                          type="button"
                          data-testid={`sidebar-project-temp-row-${q.id}`}
                          className="dudu-nav-row"
                          onClick={() => openQuickWorkspace({ quickId: q.id })}
                          onContextMenu={(e) => openQuickRowMenu(e, q)}
                          style={{
                            height: 25,
                            padding: '0 6px',
                            gap: 6,
                            width: '100%',
                            textAlign: 'left',
                          }}
                        >
                          <span
                            style={{
                              width: 5,
                              height: 5,
                              borderRadius: 'var(--radius-pill)',
                              backgroundColor: qDotCol,
                              flexShrink: 0,
                            }}
                          />
                          <span
                            style={{
                              flex: 1,
                              minWidth: 0,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              fontSize: 12,
                              fontWeight: isUnread ? 600 : 400,
                              color: isUnread ? 'var(--foreground)' : 'var(--muted)',
                            }}
                          >
                            {q.title}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
                </React.Fragment>
              );
            };

            if (effectiveProjectGroupMode === 'machine') {
              return (
                <>
                  {projectMachineGroups.map((group) => {
                    const groupSlug = group.isLocal ? 'local' : group.key;
                    const isCollapsed = collapsedMachineSet.has(group.key);
                    return (
                      <div
                        key={group.key}
                        data-testid={`sidebar-project-machine-group-${groupSlug}`}
                        data-machine-group={group.key}
                        style={{ display: 'flex', flexDirection: 'column', gap: 1, marginBottom: 4 }}
                      >
                        <button
                          type="button"
                          className="dudu-pm-machine-header"
                          data-testid={`sidebar-machine-group-toggle-${groupSlug}`}
                          aria-expanded={!isCollapsed}
                          title={group.fullLabel}
                          onClick={() => toggleMachineGroupCollapsed(group.key)}
                        >
                          <ChevronIcon open={!isCollapsed} size={11} />
                          {group.isLocal ? (
                            <Laptop size={11} style={{ flexShrink: 0, opacity: 0.85 }} />
                          ) : (
                            <Server size={11} style={{ flexShrink: 0, opacity: 0.85 }} />
                          )}
                          <span
                            className={group.isLocal ? undefined : 'font-mono'}
                            style={{
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              minWidth: 0,
                            }}
                          >
                            {group.label}
                          </span>
                          <span className="tabular-nums" style={{ flexShrink: 0, opacity: 0.85 }}>
                            {group.rows.length}
                          </span>
                          {isCollapsed && group.attentionCount > 0 && (
                            <span
                              className="tabular-nums"
                              data-testid={`sidebar-machine-group-attention-${groupSlug}`}
                              style={{
                                marginLeft: 'auto',
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 3,
                                color: 'var(--ansi1)',
                                fontSize: 10.5,
                                fontWeight: 600,
                                flexShrink: 0,
                              }}
                            >
                              <span
                                style={{
                                  width: 5,
                                  height: 5,
                                  borderRadius: 'var(--radius-pill)',
                                  backgroundColor: 'var(--ansi1)',
                                  flexShrink: 0,
                                }}
                              />
                              {group.attentionCount}
                            </span>
                          )}
                        </button>
                        {!isCollapsed &&
                          group.rows.map((row) =>
                            renderPmRow(row, projectRowGroup(row) === 'inactive', {
                              hideMachineTag: true,
                            }),
                          )}
                      </div>
                    );
                  })}
                </>
              );
            }

            return (
              <>
                {projectGroups.attention.length > 0 && (
                  <div
                    data-testid="sidebar-project-group-attention"
                    style={{ display: 'flex', flexDirection: 'column', gap: 1, marginBottom: 4 }}
                  >
                    <div className="dudu-pm-group-header">
                      <span
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--ansi1)',
                          flexShrink: 0,
                        }}
                      />
                      <span style={{ color: 'var(--ansi1)' }}>{t(lang, 'projectGroupAttention')}</span>
                      <span className="tabular-nums">{projectGroups.attention.length}</span>
                    </div>
                    {projectGroups.attention.map((row) => renderPmRow(row, false))}
                  </div>
                )}

                {projectGroups.online.length > 0 && (
                  <div
                    data-testid="sidebar-project-group-online"
                    style={{ display: 'flex', flexDirection: 'column', gap: 1, marginBottom: 2 }}
                  >
                    <div className="dudu-pm-group-header">
                      <span
                        style={{
                          width: 5,
                          height: 5,
                          borderRadius: 'var(--radius-pill)',
                          backgroundColor: 'var(--working)',
                          flexShrink: 0,
                        }}
                      />
                      <span>{t(lang, 'projectGroupOnline')}</span>
                      <span className="tabular-nums">{projectGroups.online.length}</span>
                    </div>
                    {projectGroups.online.map((row) => renderPmRow(row, false))}
                  </div>
                )}

                {projectGroups.inactive.length > 0 && (
                  <div
                    data-testid="sidebar-project-group-inactive"
                    style={{ display: 'flex', flexDirection: 'column', gap: 1, marginTop: 2 }}
                  >
                    <button
                      type="button"
                      className="dudu-nav-row"
                      data-testid="sidebar-inactive-toggle"
                      aria-expanded={showInactiveGroup}
                      onClick={handleToggleInactive}
                      style={{
                        width: '100%',
                        height: 26,
                        padding: '0 8px',
                        gap: 6,
                        fontSize: 11.5,
                        color: 'var(--dim)',
                      }}
                    >
                      <ChevronIcon open={showInactiveGroup} size={11.5} />
                      <span>{t(lang, 'projectGroupInactiveN', projectGroups.inactive.length)}</span>
                    </button>
                    {showInactiveGroup && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                        {projectGroups.inactive.map((row) => renderPmRow(row, true))}
                      </div>
                    )}
                  </div>
                )}
              </>
            );
          })()}

          {/* Collapsible Archived Fold (`已归档 N`) */}
          {archivedRows.length > 0 && (
            <div style={{ marginTop: 2 }}>
              <button
                type="button"
                className="dudu-nav-row"
                onClick={handleToggleArchived}
                style={{
                  width: '100%',
                  height: 28,
                  padding: '0 8px',
                  gap: 6,
                  fontSize: 12,
                  color: 'var(--dim)',
                }}
              >
                <ChevronIcon open={archivedOpen} size={12} />
                <span>{t(lang, 'archivedN', archivedRows.length)}</span>
              </button>

              {restoreError && archivedOpen && (
                <div
                  style={{
                    margin: '2px 8px 4px',
                    padding: '4px 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
                    color: 'var(--ansi1)',
                    fontSize: 11.5,
                  }}
                >
                  {restoreError}
                </div>
              )}

              {archivedOpen && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  {archivedRows.map((row) => {
                    const isRestoring = restoringKey === row.key;
                    const dayStr = archivedDayLabel(row.archived);
                    return (
                      <div
                        key={row.key}
                        className="dudu-archived-row"
                        onContextMenu={e => projectMenu(e, row)}
                        data-restoring={isRestoring}
                        title={`${row.label}${row.repo ? `\n${row.repo}` : ''}`}
                      >
                        <span
                          style={{
                            width: 14,
                            display: 'inline-flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            color: 'var(--dim)',
                            flexShrink: 0,
                          }}
                        >
                          <ArchiveIcon size={12.5} />
                        </span>

                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            fontSize: 12.5,
                          }}
                        >
                          {row.label}
                        </span>

                        {dayStr && (
                          <span
                            className="dudu-archived-day tabular-nums"
                            style={{ fontSize: 11, color: 'var(--dim)', flexShrink: 0 }}
                          >
                            {dayStr}
                          </span>
                        )}

                        {row.pm && (
                          <button
                            type="button"
                            className="dudu-restore-btn"
                            disabled={Boolean(restoringKey)}
                            onClick={() => void handleRestoreArchived(row)}
                            title={t(lang, 'restore')}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: 4,
                              height: 22,
                              padding: '0 7px',
                              borderRadius: 'var(--radius-md)',
                              backgroundColor: 'var(--raised)',
                              color: 'var(--foreground)',
                              fontSize: 11.5,
                              fontWeight: 500,
                              flexShrink: 0,
                            }}
                          >
                            {isRestoring ? (
                              <SpinnerArc size={11} color="var(--foreground)" />
                            ) : (
                              <RestoreIcon size={11.5} />
                            )}
                            <span>{t(lang, 'restore')}</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4. Live `Agents` Section (`herdr-core` OSC 7501 status + in-app conversation navigation) */}
        <div
          style={{
            marginTop: 10,
            paddingTop: 8,
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <button
            type="button"
            onClick={handleToggleAgents}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              height: 26,
              padding: '0 18px',
              fontSize: 11,
              fontWeight: 600,
              letterSpacing: '0.02em',
              color: 'var(--dim)',
              width: '100%',
              textAlign: 'left',
            }}
          >
            <ChevronIcon open={agentsOpen} size={11} />
            <span>Agents</span>
            <span className="tabular-nums">{liveAgents.length}</span>
            {workingAgentsCount > 0 && (
              <span
                style={{
                  marginLeft: 'auto',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 4,
                  color: 'var(--working)',
                  fontSize: 10.5,
                  fontWeight: 500,
                }}
              >
                <SpinnerArc size={10} color="var(--working)" />
                <span className="tabular-nums">{workingAgentsCount}</span>
              </span>
            )}
          </button>

          {agentsOpen && (
            <div
              style={{
                padding: '2px 10px 0',
                display: 'flex',
                flexDirection: 'column',
                gap: 1,
              }}
            >
              {liveAgents.length === 0 ? (
                <div
                  style={{
                    padding: '4px 8px',
                    fontSize: 11.5,
                    color: 'var(--dim)',
                  }}
                >
                  {lang === 'zh' ? '暂无运行中的 agent 终端' : 'No live agent terminals'}
                </div>
              ) : (
                liveAgents.map((agent) => {
                  const quick = !agent.pmKey && quickSessionForTerminal(mergedState.quick_sessions, agent.address);
                  const displayLabel = quick && quick.title ? quick.title : agent.label;
                  const activate = agent.pmKey ? () => handleAgentClick(agent)
                    : quick ? () => openQuickWorkspace({ quickId: quick.id }) : undefined;
                  const tipLines = [
                    `${displayLabel}${agent.sublabel ? ` (${agent.sublabel})` : ''}`,
                    `${t(lang, agent.status)}${agent.statusMsg ? ` · ${agent.statusMsg}` : ''}`,
                    `hc: ${agent.address}${agent.terminal.cwd ? ` · ${agent.terminal.cwd}` : ''}`,
                    agent.threadId
                      ? lang === 'zh'
                        ? '点击打开所属项目与右侧线程面板'
                        : 'Click to open project & thread panel'
                      : agent.pmKey
                        ? lang === 'zh'
                          ? '点击切换到该项目对话'
                          : 'Click to open project conversation'
                        : quick ? (lang === 'zh' ? '打开对话' : 'Open conversation') : '',
                  ];
                  return (
                    <div
                      key={agent.address}
                      role={activate ? 'button' : undefined}
                      tabIndex={activate ? 0 : undefined}
                      className="dudu-agent-row"
                      onClick={activate}
                      onKeyDown={activate ? (e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          activate();
                        }
                      } : undefined}
                      title={tipLines.filter(Boolean).join('\n')}
                    >
                      <AgentKindBadge kind={agent.kind} />

                      <span
                        style={{
                          flex: 1,
                          minWidth: 0,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          fontSize: 12.5,
                          color:
                            agent.status === 'idle' || agent.status === 'unknown'
                              ? 'var(--muted)'
                              : 'var(--foreground)',
                        }}
                      >
                        {displayLabel}
                      </span>

                      {agent.status === 'blocked' ? (
                        <span
                          style={{
                            height: 16,
                            padding: '0 5px',
                            borderRadius: 'var(--radius-xs)',
                            backgroundColor: 'color-mix(in srgb, var(--ansi1) 18%, transparent)',
                            color: 'var(--ansi1)',
                            fontSize: 10,
                            fontWeight: 600,
                            display: 'inline-flex',
                            alignItems: 'center',
                            flexShrink: 0,
                          }}
                        >
                          {lang === 'zh' ? '等你' : 'blocked'}
                        </span>
                      ) : (
                        <StatusLeadMark status={agent.status} />
                      )}

                      <span
                        className="dudu-agent-addr font-mono tabular-nums"
                        style={{
                          fontSize: 10.5,
                          color: 'var(--dim)',
                          flexShrink: 0,
                        }}
                      >
                        {agent.shortAddress}
                      </span>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      </div>

      {/* 4b. System Status Rows: Token Usage, Machines & Daemon */}
      <div
        style={{
          borderTop: '1px solid var(--border-subtle)',
          padding: '6px 10px',
          display: 'flex',
          flexDirection: 'column',
          gap: 2,
          flexShrink: 0,
        }}
      >
        <button
          type="button"
          data-testid="sidebar-token-usage-btn"
          className="dudu-nav-row"
          onClick={() => {
            if (isDrawer) dismissSidebarDrawer();
            openTokenUsage('__all__');
          }}
          title={lang === 'zh' ? '费用与 Token 用量' : 'Cost & Token Usage'}
          style={{
            height: 28,
            padding: '0 8px',
            justifyContent: 'space-between',
            width: '100%',
            fontSize: 12,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <BarChart3 size={13} style={{ color: 'var(--muted)', flexShrink: 0 }} />
            <span
              style={{
                color: 'var(--foreground)',
                fontWeight: 500,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {lang === 'zh' ? '费用与 Token 用量' : 'Cost & Token Usage'}
            </span>
          </span>
          <span className="font-mono" style={{ fontSize: 10.5, color: 'var(--dim)', flexShrink: 0 }}>
            {lang === 'zh' ? '统计' : 'Usage'}
          </span>
        </button>

        <button
          type="button"
          data-testid="sidebar-machines-btn"
          className="dudu-nav-row"
          onClick={() => {
            if (isDrawer) dismissSidebarDrawer();
            setMachinesModalOpen(true);
          }}
          style={{
            height: 28,
            padding: '0 8px',
            justifyContent: 'space-between',
            width: '100%',
            fontSize: 12,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <span
              style={{
                width: 6.5,
                height: 6.5,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: hcLive ? 'var(--working)' : 'var(--dim)',
                flexShrink: 0,
              }}
            />
            <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>Machines</span>
          </span>
          <span className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
            {machines.length > 0
              ? `${1 + connectedMachines.length}/${1 + machines.length}`
              : lang === 'zh'
                ? '本机'
                : 'Local'}
          </span>
        </button>

        <button
          type="button"
          data-testid="sidebar-daemon-btn"
          className="dudu-nav-row"
          onClick={() => {
            if (isDrawer) dismissSidebarDrawer();
            setGatewaySettingsOpen(true);
          }}
          style={{
            height: 28,
            padding: '0 8px',
            justifyContent: 'space-between',
            width: '100%',
            fontSize: 12,
          }}
        >
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
            <span
              style={{
                width: 6.5,
                height: 6.5,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: gatewayStatus?.running ? 'var(--working)' : 'var(--dim)',
                flexShrink: 0,
              }}
            />
            <span style={{ color: 'var(--foreground)', fontWeight: 500 }}>Daemon</span>
          </span>
          <span className="font-mono tabular-nums" style={{ fontSize: 11, color: 'var(--dim)' }}>
            {gatewayStatus?.running
              ? (() => {
                  const portText = isValidGatewayPort(gatewayStatus.port)
                    ? `:${gatewayStatus.port}`
                    : lang === 'zh'
                      ? '运行中'
                      : 'On';
                  return gatewayDevices.length > 0
                    ? `${portText} · ${onlineClientsCount}/${gatewayDevices.length}`
                    : portText;
                })()
              : lang === 'zh'
                ? '未开启'
                : 'Off'}
          </span>
        </button>
      </div>

      {/* 5. Sidebar Footer: Theme Selector + Language Toggle + Skill Setup Status */}
      <div
        ref={themeMenuRef}
        data-testid="sidebar-footer"
        style={{
          borderTop: '1px solid var(--border-subtle)',
          padding: '7px 8px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'nowrap',
          gap: 3,
          minWidth: 0,
          flexShrink: 0,
          position: 'relative',
        }}
      >
        {themeMenuOpen && (
          <div className="dudu-theme-popover animate-fade-in" role="menu">
            {THEME_NAMES.map((th: ThemeName) => {
              const palette = THEME_PALETTES[th];
              const active = th === theme;
              return (
                <button
                  key={th}
                  type="button"
                  role="menuitemradio"
                  aria-checked={active}
                  className="dudu-theme-option"
                  data-active={active}
                  onClick={() => {
                    setTheme(th);
                    setThemeMenuOpen(false);
                  }}
                >
                  <span
                    style={{
                      width: 12,
                      height: 12,
                      borderRadius: '999px',
                      backgroundColor: palette.canvas,
                      border: `2px solid ${palette.accent}`,
                      flexShrink: 0,
                    }}
                  />
                  <span style={{ flex: 1 }}>{t(lang, `theme_${th}`)}</span>
                  {active && (
                    <span style={{ fontSize: 11, color: 'var(--accent)', fontWeight: 600 }}>
                      ✓
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        {/* Theme Selector Pill */}
        <button
          type="button"
          className="dudu-footer-pill dudu-footer-pill--theme"
          onClick={() => setThemeMenuOpen((prev) => !prev)}
          title={`${t(lang, 'theme')}: ${t(lang, `theme_${theme}`)}`}
          aria-expanded={themeMenuOpen}
        >
          <span
            style={{
              width: 8,
              height: 8,
              borderRadius: 'var(--radius-pill)',
              backgroundColor: THEME_PALETTES[theme].accent,
              flexShrink: 0,
            }}
          />
          <span
            style={{
              textTransform: 'capitalize',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {theme}
          </span>
        </button>

        {/* Language Toggle (`中文` / `EN`) */}
        <div
          role="group"
          data-testid="sidebar-lang-toggle"
          aria-label={t(lang, 'language')}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            height: 24,
            padding: 2,
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'var(--surface)',
            border: '1px solid var(--border-subtle)',
            gap: 1,
            flexShrink: 0,
            whiteSpace: 'nowrap',
          }}
        >
          {(['zh', 'en'] as const).map((code) => {
            const active = lang === code;
            return (
              <button
                key={code}
                type="button"
                data-testid={`sidebar-lang-${code}`}
                onClick={() => setLang(code)}
                style={{
                  height: 18,
                  padding: '0 5px',
                  borderRadius: 'var(--radius-xs)',
                  fontSize: 11,
                  lineHeight: 1,
                  fontWeight: active ? 600 : 400,
                  backgroundColor: active ? 'var(--raised)' : 'transparent',
                  color: active ? 'var(--foreground)' : 'var(--dim)',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                  transition: 'background-color 120ms ease, color 120ms ease',
                }}
              >
                {code === 'zh' ? '中文' : 'EN'}
              </button>
            );
          })}
        </div>

        {/* Mobile Pairing & Remote Gateway Trigger */}
        <button
          type="button"
          className="dudu-footer-pill"
          onClick={() => {
            if (isDrawer) dismissSidebarDrawer();
            setGatewaySettingsOpen(true);
          }}
          title={lang === 'zh' ? '手机配对与远程网关设置' : 'Mobile pairing & remote gateway'}
          style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
        >
          <svg
            width="11"
            height="11"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            style={{ flexShrink: 0 }}
          >
            <rect x="6" y="2" width="12" height="20" rx="2.5" />
            <line x1="11" y1="18" x2="13" y2="18" />
          </svg>
          <span>{lang === 'zh' ? '手机' : 'iOS'}</span>
        </button>

        {/* Skill Setup Status Indicator */}
        <button
          type="button"
          className="dudu-footer-pill"
          onClick={handleSetupClick}
          title={
            currentSetupState === 'ready'
              ? lang === 'zh'
                ? 'PM 技能与 hooks 已就绪'
                : 'PM skill & hooks ready'
              : currentSetupState === 'outdated'
                ? t(lang, 'setupOutdated')
                : t(lang, 'setupDescription')
          }
          style={{
            whiteSpace: 'nowrap',
            flexShrink: 0,
            color:
              currentSetupState === 'ready'
                ? 'var(--muted)'
                : currentSetupState === 'outdated'
                  ? 'var(--ansi3)'
                  : 'var(--blocked)',
          }}
        >
          <span
            style={{
              width: 6.5,
              height: 6.5,
              borderRadius: '999px',
              backgroundColor:
                currentSetupState === 'ready'
                  ? 'var(--done)'
                  : currentSetupState === 'outdated'
                    ? 'var(--ansi3)'
                    : 'var(--blocked)',
              flexShrink: 0,
            }}
          />
          <span>
            {currentSetupState === 'ready'
              ? lang === 'zh'
                ? '就绪'
                : 'Ready'
              : currentSetupState === 'outdated'
                ? t(lang, 'update')
                : t(lang, 'setup')}
          </span>
        </button>
      </div>

      </div>

      {canDragResize && (
        <div
          data-testid="sidebar-resize-grip"
          role="separator"
          aria-orientation="vertical"
          aria-label={lang === 'zh' ? '调整左侧栏宽度' : 'Resize left sidebar'}
          aria-valuenow={sidebarWidth}
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={SIDEBAR_MAX_WIDTH}
          className="panel-grip"
          onPointerDown={handleSidebarGripPointerDown}
          onDragStart={(e) => e.preventDefault()}
          onDoubleClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            resetSidebarWidth();
          }}
          onMouseEnter={() => {
            if (!isTouchAdaptive) setSidebarGripHovered(true);
          }}
          onMouseLeave={() => {
            if (!isTouchAdaptive) setSidebarGripHovered(false);
          }}
          title={
            lang === 'zh'
              ? '拖拽调整侧栏宽度，双击恢复默认'
              : 'Drag to resize sidebar, double-click to reset'
          }
          style={{
            position: 'absolute',
            right: isTouchAdaptive ? -(IPAD_SPLIT_GRIP_TOUCH_HIT_PX / 2) : 0,
            top: 0,
            bottom: 0,
            width: isTouchAdaptive ? IPAD_SPLIT_GRIP_TOUCH_HIT_PX : 7,
            cursor: 'col-resize',
            touchAction: 'none',
            zIndex: 25,
            display: 'flex',
            alignItems: 'center',
            justifyContent: isTouchAdaptive ? 'center' : 'flex-end',
            paddingRight: isTouchAdaptive ? 0 : 2,
          }}
        >
          {isTouchAdaptive ? (
            <div
              data-testid="sidebar-resize-hairline"
              style={{
                width: 1,
                height: '100%',
                backgroundColor: sidebarDragging ? 'var(--accent)' : 'var(--border)',
                opacity: sidebarDragging ? 0.95 : showSidebarGripVisual ? 0.72 : 0.42,
                transition: 'opacity 140ms ease-out, background-color 140ms ease-out',
                pointerEvents: 'none',
              }}
            />
          ) : (
            <div
              style={{
                width: 2,
                height: 28,
                borderRadius: 'var(--radius-pill)',
                backgroundColor: sidebarDragging ? 'var(--accent)' : 'var(--muted)',
                opacity: sidebarDragging ? 0.92 : showSidebarGripVisual ? 0.65 : 0,
                transition: 'opacity 140ms ease-out, background-color 140ms ease-out',
                pointerEvents: 'none',
              }}
            />
          )}
        </div>
      )}
    </aside>
  );
}

export default Sidebar;
