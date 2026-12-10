import React, { useMemo, useState } from 'react';
import {
  BookOpen,
  Brain,
  Folder,
  Globe,
  MessageCircle,
  SlidersHorizontal,
  Terminal,
} from 'lucide-react';
import {
  formatWorkbenchShortcut,
  t,
  type WorkbenchToolKind,
} from '../../domain';
import { useApp } from '../../state/AppContext';

function detectIsMac(): boolean {
  if (typeof navigator === 'undefined') return true;
  return /mac|iphone|ipad/i.test(navigator.platform || navigator.userAgent || '');
}

export interface WorkbenchLauncherViewProps {
  paneId?: string;
}

export function WorkbenchLauncherView({ paneId }: WorkbenchLauncherViewProps = {}) {
  const {
    lang,
    activeWorkbenchScope,
    showLibraryMemoryTabs,
    openWorkbenchTool,
    openSettingsModal,
  } = useApp();
  const isQuickScope = activeWorkbenchScope?.kind === 'quick';

  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const isMac = useMemo(() => detectIsMac(), []);

  const primaryItems: Array<{
    kind: WorkbenchToolKind;
    label: string;
    icon: React.ReactNode;
    shortcut: string;
  }> = useMemo(() => {
    const items: Array<{
      kind: WorkbenchToolKind;
      label: string;
      icon: React.ReactNode;
      shortcut: string;
    }> = [
      {
        kind: 'files',
        label: t(lang, 'workbenchFiles'),
        icon: <Folder size={16} strokeWidth={1.75} />,
        shortcut: formatWorkbenchShortcut('files', isMac),
      },
      {
        kind: 'browser',
        label: t(lang, 'workbenchBrowser'),
        icon: <Globe size={16} strokeWidth={1.75} />,
        shortcut: formatWorkbenchShortcut('browser', isMac),
      },
    ];
    if (!isQuickScope) {
      items.push({
        kind: 'side-chat',
        label: t(lang, 'workbenchSideChat'),
        icon: <MessageCircle size={16} strokeWidth={1.75} />,
        shortcut: formatWorkbenchShortcut('side-chat', isMac),
      });
    }
    items.push({
      kind: 'terminal',
      label: t(lang, 'workbenchTerminal'),
      icon: <Terminal size={16} strokeWidth={1.75} />,
      shortcut: formatWorkbenchShortcut('terminal', isMac),
    });
    return items;
  }, [lang, isMac, isQuickScope]);

  return (
    <div
      data-testid="workbench-launcher-view"
      style={{
        flex: 1,
        minHeight: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '28px 20px',
        backgroundColor: 'var(--background)',
        overflowY: 'auto',
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 276,
          display: 'flex',
          flexDirection: 'column',
          gap: 3,
        }}
      >
        {primaryItems.map((item) => {
          const hovered = hoveredId === item.kind;
          return (
            <button
              key={item.kind}
              type="button"
              data-testid={`launcher-item-${item.kind}`}
              onClick={() => openWorkbenchTool(item.kind, { paneId })}
              onMouseEnter={() => setHoveredId(item.kind)}
              onMouseLeave={() => setHoveredId((cur) => (cur === item.kind ? null : cur))}
              className="transition-craft"
              style={{
                width: '100%',
                height: 40,
                padding: '0 12px',
                borderRadius: 'var(--radius-lg)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 14,
                backgroundColor: hovered ? 'var(--hover)' : 'transparent',
                color: 'var(--foreground)',
                textAlign: 'left',
              }}
            >
              <span
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 11,
                  minWidth: 0,
                }}
              >
                <span
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: hovered ? 'var(--foreground)' : 'var(--muted)',
                    flexShrink: 0,
                  }}
                >
                  {item.icon}
                </span>
                <span
                  style={{
                    fontSize: 14,
                    fontWeight: 450,
                    letterSpacing: '-0.01em',
                    color: 'var(--foreground)',
                  }}
                >
                  {item.label}
                </span>
              </span>

              <span
                className="font-mono"
                style={{
                  fontSize: 12,
                  color: 'var(--dim)',
                  letterSpacing: '0.04em',
                  flexShrink: 0,
                }}
              >
                {item.shortcut}
              </span>
            </button>
          );
        })}

        {/* Restrained secondary reachability when Library / Memory are hidden from header */}
        {!isQuickScope && !showLibraryMemoryTabs && (
          <div
            data-testid="launcher-secondary-section"
            style={{
              marginTop: 12,
              paddingTop: 12,
              borderTop: '1px solid var(--border-subtle)',
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            {(
              [
                {
                  kind: 'library-index' as const,
                  testId: 'launcher-secondary-library',
                  label: t(lang, 'libraryTab'),
                  icon: <BookOpen size={14} strokeWidth={1.75} />,
                },
                {
                  kind: 'memory-index' as const,
                  testId: 'launcher-secondary-memory',
                  label: t(lang, 'memoryTab'),
                  icon: <Brain size={14} strokeWidth={1.75} />,
                },
              ] as const
            ).map((entry) => {
              const hovered = hoveredId === entry.kind;
              return (
                <button
                  key={entry.kind}
                  type="button"
                  data-testid={entry.testId}
                  onClick={() => openWorkbenchTool(entry.kind, { title: entry.label, paneId })}
                  onMouseEnter={() => setHoveredId(entry.kind)}
                  onMouseLeave={() => setHoveredId((cur) => (cur === entry.kind ? null : cur))}
                  className="transition-craft"
                  style={{
                    width: '100%',
                    height: 32,
                    padding: '0 12px',
                    borderRadius: 'var(--radius-md)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    backgroundColor: hovered ? 'var(--hover)' : 'transparent',
                    color: hovered ? 'var(--foreground)' : 'var(--muted)',
                    fontSize: 12.5,
                    fontWeight: 450,
                    textAlign: 'left',
                  }}
                >
                  <span style={{ display: 'inline-flex', color: 'var(--dim)', flexShrink: 0 }}>
                    {entry.icon}
                  </span>
                  <span>{entry.label}</span>
                </button>
              );
            })}

            <button
              type="button"
              data-testid="launcher-open-preferences-btn"
              onClick={() => openSettingsModal('preferences')}
              onMouseEnter={() => setHoveredId('prefs')}
              onMouseLeave={() => setHoveredId((cur) => (cur === 'prefs' ? null : cur))}
              className="transition-craft"
              style={{
                marginTop: 4,
                height: 28,
                padding: '0 12px',
                borderRadius: 'var(--radius-md)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 7,
                backgroundColor: hoveredId === 'prefs' ? 'var(--hover)' : 'transparent',
                color: hoveredId === 'prefs' ? 'var(--muted)' : 'var(--dim)',
                fontSize: 11.5,
                textAlign: 'left',
              }}
            >
              <SlidersHorizontal size={12} />
              <span>{t(lang, 'workbenchPinInSettings')}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export default WorkbenchLauncherView;
