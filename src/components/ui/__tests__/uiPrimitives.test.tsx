// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STATUS_KEYS, STATUS_META } from '../../../shared/tokens/status.js';
import {
  Badge,
  Button,
  Card,
  Divider,
  EmptyState,
  IconButton,
  Input,
  ModalShell,
  SearchInput,
  SegmentedControl,
  StatusDot,
  StatusPill,
  Surface,
  Textarea,
} from '../index';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

describe('src/components/ui primitives', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root?.unmount();
      });
      root = null;
    }
    container.remove();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('StatusPill renders every STATUS_KEYS entry directly from STATUS_META with --status-* CSS vars', () => {
    act(() => {
      root = createRoot(container);
      root.render(
        <div>
          {STATUS_KEYS.map((key) => (
            <StatusPill key={key} status={key} lang="en" data-testid={`pill-${key}`} />
          ))}
        </div>,
      );
    });

    for (const key of STATUS_KEYS) {
      const meta = STATUS_META[key];
      const el = container.querySelector(`[data-testid="pill-${key}"]`) as HTMLElement;
      expect(el).toBeTruthy();
      expect(el.dataset.status).toBe(meta.key);
      expect(el.dataset.colorRole).toBe(meta.colorRole);
      expect(el.dataset.dot).toBe(meta.dot);
      expect(el.dataset.pulse).toBe(String(meta.pulse));
      expect(el.dataset.icon).toBe(meta.icon);
      expect(el.dataset.labelKey).toBe(meta.labelKey);
      expect(el.textContent).toBe(meta.labels.en);
      expect(el.style.getPropertyValue('--status-pill-fg')).toBe(
        `var(--status-${meta.key}-fg, var(--${meta.colorRole}))`,
      );
      expect(el.style.getPropertyValue('--status-pill-bg')).toBe(`var(--status-${meta.key}-bg)`);
      expect(el.style.getPropertyValue('--status-pill-border')).toBe(
        `var(--status-${meta.key}-border)`,
      );
    }
  });

  it('StatusPill normalizes ledger aliases and switches bilingual labels via STATUS_META', () => {
    act(() => {
      root = createRoot(container);
      root.render(
        <div>
          <StatusPill status="in_progress" lang="zh" data-testid="alias-working" />
          <StatusPill status="merged" lang="zh" data-testid="alias-done" />
          <StatusPill status="waiting" lang="en" data-testid="alias-blocked" />
          <StatusPill status="abandoned" lang="en" data-testid="alias-archived" />
        </div>,
      );
    });

    const working = container.querySelector('[data-testid="alias-working"]') as HTMLElement;
    expect(working.dataset.status).toBe('working');
    expect(working.dataset.pulse).toBe('true');
    expect(working.textContent).toBe(STATUS_META.working.labels.zh);

    const done = container.querySelector('[data-testid="alias-done"]') as HTMLElement;
    expect(done.dataset.status).toBe('done');
    expect(done.dataset.dot).toBe('check');
    expect(done.textContent).toBe(STATUS_META.done.labels.zh);

    const blocked = container.querySelector('[data-testid="alias-blocked"]') as HTMLElement;
    expect(blocked.dataset.status).toBe('blocked');
    expect(blocked.textContent).toBe(STATUS_META.blocked.labels.en);

    const archived = container.querySelector('[data-testid="alias-archived"]') as HTMLElement;
    expect(archived.dataset.status).toBe('archived');
    expect(archived.textContent).toBe(STATUS_META.archived.labels.en);
  });

  it('StatusPill automatically reflects modifications to STATUS_META configuration', async () => {
    vi.resetModules();
    vi.doMock('../../../shared/tokens/status.js', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../../../shared/tokens/status.js')>();
      const patchedBlocked = Object.freeze({
        ...actual.STATUS_META.blocked,
        colorRole: 'accent' as const,
        dot: 'ring' as const,
        pulse: true,
        labels: Object.freeze({ en: 'Action Required', zh: '急需处理' }),
      });
      const patchedMeta = Object.freeze({
        ...actual.STATUS_META,
        blocked: patchedBlocked,
      });
      return {
        ...actual,
        STATUS_META: patchedMeta,
        getStatusMeta: (status?: string | null) => {
          const base = actual.getStatusMeta(status);
          return base.key === 'blocked' ? patchedBlocked : base;
        },
      };
    });

    const { StatusPill: FreshStatusPill } = await import('../StatusPill');
    act(() => {
      root = createRoot(container);
      root.render(<FreshStatusPill status="blocked" lang="zh" data-testid="mutated-blocked" />);
    });

    const el = container.querySelector('[data-testid="mutated-blocked"]') as HTMLElement;
    expect(el.textContent).toBe('急需处理');
    expect(el.dataset.colorRole).toBe('accent');
    expect(el.dataset.dot).toBe('ring');
    expect(el.dataset.pulse).toBe('true');
    expect(el.style.getPropertyValue('--status-pill-fg')).toBe(
      'var(--status-blocked-fg, var(--accent))',
    );
    vi.doUnmock('../../../shared/tokens/status.js');
  });

  it('renders Button, IconButton, Surface/Card, Badge, SearchInput, ModalShell, EmptyState, Divider, and SegmentedControl', () => {
    const onClick = vi.fn();
    const onClear = vi.fn();
    const onClose = vi.fn();
    const onTabChange = vi.fn();

    act(() => {
      root = createRoot(container);
      root.render(
        <div>
          <Button variant="primary" size="md" onClick={onClick} data-testid="primary-btn">
            Save
          </Button>
          <Button variant="danger" loading data-testid="loading-btn">
            Deleting
          </Button>
          <IconButton icon={<span>×</span>} label="Dismiss" onClick={onClick} data-testid="icon-btn" />
          <StatusDot status="working" data-testid="dot-working" />
          <Card accent="blocked" data-testid="card">
            <Badge variant="accent" mono pill>
              #433
            </Badge>
          </Card>
          <Surface variant="tonal" data-testid="surface">
            <Input placeholder="Title" />
            <SearchInput value="abc" onChange={() => {}} onClear={onClear} clearLabel="Clear query" />
            <Textarea placeholder="Notes" />
          </Surface>
          <Divider label="or" />
          <EmptyState title="Nothing here" description="Try another filter" />
          <SegmentedControl
            value="a"
            onChange={onTabChange}
            options={[
              { id: 'a', label: 'Tab A', testId: 'seg-a' },
              { id: 'b', label: 'Tab B', testId: 'seg-b' },
            ]}
          />
          <ModalShell open title="Confirm" subtitle="Are you sure?" onClose={onClose} testId="modal">
            <p>Modal body</p>
          </ModalShell>
        </div>,
      );
    });

    const primaryBtn = container.querySelector('[data-testid="primary-btn"]') as HTMLButtonElement;
    primaryBtn.click();
    expect(onClick).toHaveBeenCalledTimes(1);

    const loadingBtn = container.querySelector('[data-testid="loading-btn"]') as HTMLButtonElement;
    expect(loadingBtn.disabled).toBe(true);

    const clearBtn = container.querySelector('button[aria-label="Clear query"]') as HTMLButtonElement;
    clearBtn.click();
    expect(onClear).toHaveBeenCalledTimes(1);

    const segB = container.querySelector('[data-testid="seg-b"]') as HTMLButtonElement;
    segB.click();
    expect(onTabChange).toHaveBeenCalledWith('b');

    const modal = container.querySelector('[data-testid="modal"]') as HTMLElement;
    expect(modal.getAttribute('role')).toBe('dialog');
    expect(modal.textContent).toContain('Modal body');

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
