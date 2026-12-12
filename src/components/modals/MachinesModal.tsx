import React, { useCallback, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Globe,
  KeyRound,
  Laptop,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Server,
  Terminal,
  Trash2,
  Wrench,
  Zap,
} from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcMachine, HcMachineError, HcMachineTestResult } from '../../bridge/types';
import {
  cleanMachineRename,
  EMPTY_MACHINE_ADD_FORM,
  machineAddInput,
  machineErrorText,
  machineNeedsLogin,
  machineStateLabel,
  machineTestSummary,
  mt,
  type MachineAddForm,
} from '../../domain/machines';
import { useApp } from '../../state/AppContext';
import { ModalShell, StatusDot } from '../ui';

function machineStatusMeta(state: string): {
  dotStatus: 'working' | 'blocked' | 'error' | 'idle';
  color: string;
  bg: string;
} {
  switch (state) {
    case 'connected':
      return {
        dotStatus: 'working',
        color: 'var(--working)',
        bg: 'color-mix(in srgb, var(--working) 14%, transparent)',
      };
    case 'connecting':
    case 'needs_login':
      return {
        dotStatus: 'blocked',
        color: 'var(--blocked)',
        bg: 'color-mix(in srgb, var(--blocked) 15%, transparent)',
      };
    default:
      return {
        dotStatus: 'error',
        color: 'var(--ansi1)',
        bg: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
      };
  }
}

const cardStyle: React.CSSProperties = {
  padding: '11px 14px',
  borderRadius: 'var(--radius-xl)',
  backgroundColor: 'var(--background)',
  border: '1px solid var(--border-subtle)',
  display: 'flex',
  flexDirection: 'column',
  gap: 6,
};

const inputStyle: React.CSSProperties = {
  height: 30,
  width: '100%',
  padding: '0 10px',
  borderRadius: 'var(--radius-md)',
  backgroundColor: 'var(--surface)',
  border: '1px solid var(--border)',
  color: 'var(--foreground)',
  fontSize: 12.5,
  outline: 'none',
};

const labelStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  fontSize: 12,
  color: 'var(--muted)',
};

const helpStyle: React.CSSProperties = { fontSize: 11.5, color: 'var(--dim)', lineHeight: 1.45 };

function SmallButton({
  tone = 'plain',
  busy,
  children,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'plain' | 'solid' | 'danger'; busy?: boolean }) {
  const toneStyle: React.CSSProperties =
    tone === 'solid'
      ? { backgroundColor: 'var(--solid)', color: 'var(--solid-fg)', border: '1px solid var(--solid)' }
      : tone === 'danger'
        ? {
            backgroundColor: 'color-mix(in srgb, var(--ansi1) 14%, transparent)',
            color: 'var(--ansi1)',
            border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
          }
        : { backgroundColor: 'var(--raised)', color: 'var(--foreground)', border: '1px solid var(--border)' };
  return (
    <button
      type="button"
      {...rest}
      className="transition-craft"
      style={{
        height: 26,
        padding: '0 9px',
        borderRadius: 'var(--radius-md)',
        fontSize: 12,
        fontWeight: 500,
        display: 'inline-flex',
        alignItems: 'center',
        gap: 5,
        flexShrink: 0,
        opacity: rest.disabled ? 0.6 : 1,
        cursor: rest.disabled ? 'default' : 'pointer',
        ...toneStyle,
        ...rest.style,
      }}
    >
      {busy ? <Loader2 size={12} className="animate-spin" /> : null}
      {children}
    </button>
  );
}

function Checkbox({
  checked,
  onChange,
  label,
  help,
  testId,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  help: string;
  testId: string;
}) {
  return (
    <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', cursor: 'pointer' }}>
      <input
        type="checkbox"
        data-testid={testId}
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ marginTop: 2, accentColor: 'var(--accent)' }}
      />
      <span>
        <span style={{ fontSize: 12.5, color: 'var(--foreground)' }}>{label}</span>
        <span style={{ ...helpStyle, display: 'block' }}>{help}</span>
      </span>
    </label>
  );
}

function Feedback({ tone, children, testId }: { tone: 'ok' | 'bad' | 'info'; children: React.ReactNode; testId?: string }) {
  const color = tone === 'ok' ? 'var(--working)' : tone === 'bad' ? 'var(--ansi1)' : 'var(--muted)';
  return (
    <div
      data-testid={testId}
      role={tone === 'bad' ? 'alert' : 'status'}
      style={{
        fontSize: 11.5,
        lineHeight: 1.45,
        color,
        padding: '5px 8px',
        borderRadius: 'var(--radius-md)',
        backgroundColor: `color-mix(in srgb, ${color} 10%, transparent)`,
        overflowWrap: 'anywhere',
      }}
    >
      {children}
    </div>
  );
}

function AddMachineForm({
  lang,
  onAdded,
  onCancel,
}: {
  lang: string;
  onAdded: (name: string) => Promise<void>;
  onCancel: () => void;
}) {
  const [form, setForm] = useState<MachineAddForm>(EMPTY_MACHINE_ADD_FORM);
  const [advanced, setAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof MachineAddForm>(key: K, value: MachineAddForm[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const submit = async () => {
    const checked = machineAddInput(form, lang);
    if (!checked.input) {
      setError(checked.error);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const out = await tauriBridge.hcMachineAdd(checked.input);
      if (!out.ok) {
        setError(machineErrorText(out.error, lang));
        return;
      }
      const added = (out.result as { name?: string } | undefined)?.name ?? checked.input.name ?? checked.input.target;
      await onAdded(added);
    } catch (err) {
      setError(machineErrorText({ kind: 'failed', message: err instanceof Error ? err.message : String(err) }, lang));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      data-testid="machines-add-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      style={{ ...cardStyle, gap: 10, padding: '12px 14px' }}
    >
      <div style={{ fontSize: 13.5, fontWeight: 600 }}>{mt(lang, 'addTitle')}</div>
      <label style={labelStyle}>
        {mt(lang, 'target')}
        <input
          data-testid="machines-add-target"
          className="font-mono"
          style={inputStyle}
          value={form.target}
          placeholder={mt(lang, 'targetPlaceholder')}
          autoFocus
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => set('target', e.target.value)}
        />
        <span style={helpStyle}>{mt(lang, 'targetHelp')}</span>
      </label>
      <label style={labelStyle}>
        {mt(lang, 'name')}
        <input
          data-testid="machines-add-name"
          style={inputStyle}
          value={form.name}
          placeholder={mt(lang, 'namePlaceholder')}
          spellCheck={false}
          autoCapitalize="off"
          onChange={(e) => set('name', e.target.value)}
        />
      </label>
      <Checkbox
        testId="machines-add-install"
        checked={form.install}
        onChange={(v) => set('install', v)}
        label={mt(lang, 'install')}
        help={mt(lang, 'installHelp')}
      />
      <Checkbox
        testId="machines-add-temp"
        checked={form.temporary}
        onChange={(v) => set('temporary', v)}
        label={mt(lang, 'temporary')}
        help={mt(lang, 'temporaryHelp')}
      />
      <button
        type="button"
        data-testid="machines-add-advanced"
        aria-expanded={advanced}
        onClick={() => setAdvanced((v) => !v)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          fontSize: 12,
          color: 'var(--muted)',
          alignSelf: 'flex-start',
          background: 'transparent',
          border: 'none',
          padding: 0,
        }}
      >
        {advanced ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {mt(lang, 'advanced')}
      </button>
      {advanced ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 16 }}>
          <label style={labelStyle}>
            {mt(lang, 'via')}
            <input
              data-testid="machines-add-via"
              className="font-mono"
              style={inputStyle}
              value={form.via}
              placeholder={mt(lang, 'viaPlaceholder')}
              spellCheck={false}
              autoCapitalize="off"
              onChange={(e) => set('via', e.target.value)}
            />
            <span style={helpStyle}>{mt(lang, 'viaHelp')}</span>
          </label>
          <label style={labelStyle}>
            {mt(lang, 'session')}
            <input
              data-testid="machines-add-session"
              className="font-mono"
              style={inputStyle}
              value={form.session}
              placeholder={mt(lang, 'sessionPlaceholder')}
              spellCheck={false}
              autoCapitalize="off"
              onChange={(e) => set('session', e.target.value)}
            />
          </label>
        </div>
      ) : null}
      {error ? (
        <Feedback tone="bad" testId="machines-add-error">
          {error}
        </Feedback>
      ) : null}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <SmallButton onClick={onCancel} disabled={busy}>
          {mt(lang, 'cancel')}
        </SmallButton>
        <SmallButton type="submit" tone="solid" busy={busy} disabled={busy} data-testid="machines-add-submit">
          {busy ? mt(lang, 'adding') : mt(lang, 'add')}
        </SmallButton>
      </div>
    </form>
  );
}

type RowAction = 'test' | 'update' | 'rename' | 'remove';

interface RowFeedback {
  tone: 'ok' | 'bad' | 'info';
  text: string;
  /** The last error, to offer logging in when it asks for one. */
  error?: HcMachineError | null;
}

function MachineRow({
  machine,
  lang,
  canManage,
  projects,
  liveTerminals,
  onSelectProject,
  onChanged,
}: {
  machine: HcMachine;
  lang: string;
  canManage: boolean;
  projects: Array<{ name: string; project?: string; slug?: string }>;
  liveTerminals: number;
  onSelectProject: (name: string) => void;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<RowAction | null>(null);
  const [feedback, setFeedback] = useState<RowFeedback | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(machine.name);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const meta = machineStatusMeta(machine.state);
  const needsLogin = machineNeedsLogin(machine.state, feedback?.error);
  const id = machine.name;

  const fail = (error: HcMachineError | null | undefined) =>
    setFeedback({ tone: 'bad', text: machineErrorText(error, lang), error: error ?? null });
  const thrown = (err: unknown) => fail({ kind: 'failed', message: err instanceof Error ? err.message : String(err) });

  const test = async () => {
    setBusy('test');
    setFeedback(null);
    try {
      const res: HcMachineTestResult = await tauriBridge.hcMachineTest(id);
      setFeedback(
        res.reachable
          ? { tone: res.git && res.pmlib ? 'ok' : 'info', text: machineTestSummary(res, lang) }
          : { tone: 'bad', text: machineTestSummary(res, lang), error: res.error },
      );
      await onChanged();
    } catch (err) {
      thrown(err);
    } finally {
      setBusy(null);
    }
  };

  const update = async () => {
    setBusy('update');
    setFeedback(null);
    try {
      const out = await tauriBridge.hcMachineUpdate(id);
      if (out.ok) {
        const version = (out.result as { version?: string } | undefined)?.version ?? '';
        setFeedback({ tone: 'ok', text: mt(lang, 'updated', version.replace(/^hc\s*/, 'v')) });
        await onChanged();
      } else fail(out.error);
    } catch (err) {
      thrown(err);
    } finally {
      setBusy(null);
    }
  };

  const saveRename = async () => {
    const next = cleanMachineRename(id, draft);
    if (!next) {
      setRenaming(false);
      setDraft(id);
      return;
    }
    setBusy('rename');
    setFeedback(null);
    try {
      const out = await tauriBridge.hcMachineRename(id, next);
      if (out.ok) {
        setRenaming(false);
        await onChanged();
      } else fail(out.error);
    } catch (err) {
      thrown(err);
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    setBusy('remove');
    setFeedback(null);
    try {
      const out = await tauriBridge.hcMachineRemove(id);
      if (out.ok) {
        setConfirmRemove(false);
        await onChanged();
      } else fail(out.error);
    } catch (err) {
      thrown(err);
    } finally {
      setBusy(null);
    }
  };

  const login = async () => {
    try {
      await tauriBridge.openExternalTerminal({ machineLogin: id });
      setFeedback({ tone: 'info', text: mt(lang, 'loginOpened', id) });
    } catch (err) {
      thrown(err);
    }
  };

  const disabled = busy !== null;

  return (
    <section data-testid={`machine-row-${machine.name}`} style={cardStyle} aria-busy={disabled}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1 }}>
          <Globe size={14} style={{ color: 'var(--muted)', flexShrink: 0 }} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              {renaming ? (
                <input
                  data-testid={`machine-rename-input-${id}`}
                  aria-label={mt(lang, 'rename')}
                  autoFocus
                  value={draft}
                  disabled={busy === 'rename'}
                  spellCheck={false}
                  autoCapitalize="off"
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void saveRename();
                    } else if (e.key === 'Escape') {
                      // Cancel the rename, not the whole dialog.
                      e.preventDefault();
                      e.stopPropagation();
                      setRenaming(false);
                      setDraft(id);
                    }
                  }}
                  style={{ ...inputStyle, height: 26, width: 180, fontWeight: 600 }}
                />
              ) : (
                <span style={{ fontSize: 13.5, fontWeight: 600 }}>{machine.name}</span>
              )}
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 500,
                  padding: '1px 7px',
                  borderRadius: 'var(--radius-pill)',
                  color: meta.color,
                  backgroundColor: meta.bg,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
              >
                <StatusDot status={meta.dotStatus} />
                <span>{machineStateLabel(machine.state, lang)}</span>
              </span>
              {machine.temporary && (
                <span
                  style={{
                    fontSize: 10.5,
                    padding: '1px 6px',
                    borderRadius: 'var(--radius-sm)',
                    backgroundColor: 'var(--surface)',
                    color: 'var(--dim)',
                  }}
                >
                  {mt(lang, 'temp')}
                </span>
              )}
            </div>
            <div
              className="font-mono"
              style={{
                fontSize: 11.5,
                color: 'var(--dim)',
                marginTop: 2,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {machine.host || machine.target}
              {machine.version ? ` · v${machine.version}` : ''}
              {machine.session ? ` · ${machine.session}` : ''}
            </div>
          </div>
        </div>

        <div
          className="tabular-nums"
          style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}
        >
          <span>
            {projects.length} {mt(lang, 'proj')}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <Terminal size={12} />
            {liveTerminals}
          </span>
        </div>
      </div>

      {machine.why && machine.state !== 'connected' && (
        <div
          className="font-mono"
          style={{
            fontSize: 11,
            color: 'var(--ansi1)',
            padding: '4px 8px',
            borderRadius: 'var(--radius-md)',
            backgroundColor: 'color-mix(in srgb, var(--ansi1) 10%, transparent)',
          }}
        >
          {machine.why}
        </div>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }} data-testid={`machine-actions-${id}`}>
        {renaming ? (
          <>
            <SmallButton
              tone="solid"
              busy={busy === 'rename'}
              disabled={disabled}
              onClick={() => void saveRename()}
              data-testid={`machine-rename-save-${id}`}
            >
              {busy === 'rename' ? mt(lang, 'renaming') : mt(lang, 'renameSave')}
            </SmallButton>
            <SmallButton
              disabled={disabled}
              onClick={() => {
                setRenaming(false);
                setDraft(id);
              }}
            >
              {mt(lang, 'cancel')}
            </SmallButton>
          </>
        ) : (
          <>
            <SmallButton busy={busy === 'test'} disabled={disabled} onClick={() => void test()} data-testid={`machine-test-${id}`}>
              {busy === 'test' ? null : <Zap size={12} />}
              {busy === 'test'
                ? mt(lang, 'testing')
                : machine.state === 'connected'
                  ? mt(lang, 'test')
                  : mt(lang, 'reconnect')}
            </SmallButton>
            {canManage && needsLogin ? (
              <SmallButton disabled={disabled} onClick={() => void login()} data-testid={`machine-login-${id}`}>
                <KeyRound size={12} />
                {mt(lang, 'login')}
              </SmallButton>
            ) : null}
            {canManage ? (
              <>
                <SmallButton
                  busy={busy === 'update'}
                  disabled={disabled}
                  onClick={() => void update()}
                  data-testid={`machine-update-${id}`}
                >
                  {busy === 'update' ? null : <RefreshCw size={12} />}
                  {busy === 'update' ? mt(lang, 'updating') : mt(lang, 'update')}
                </SmallButton>
                <SmallButton
                  disabled={disabled}
                  onClick={() => {
                    setDraft(id);
                    setConfirmRemove(false);
                    setRenaming(true);
                  }}
                  data-testid={`machine-rename-${id}`}
                >
                  <Pencil size={12} />
                  {mt(lang, 'rename')}
                </SmallButton>
                <SmallButton
                  tone="danger"
                  disabled={disabled}
                  onClick={() => setConfirmRemove(true)}
                  data-testid={`machine-remove-${id}`}
                >
                  <Trash2 size={12} />
                  {mt(lang, 'remove')}
                </SmallButton>
              </>
            ) : null}
          </>
        )}
      </div>

      {confirmRemove ? (
        <div
          data-testid={`machine-remove-confirm-${id}`}
          role="alertdialog"
          aria-label={mt(lang, 'remove')}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '7px 9px',
            borderRadius: 'var(--radius-md)',
            border: '1px solid color-mix(in srgb, var(--ansi1) 35%, transparent)',
            backgroundColor: 'color-mix(in srgb, var(--ansi1) 8%, transparent)',
          }}
        >
          <span style={{ flex: 1, minWidth: 200, fontSize: 12, color: 'var(--foreground)', lineHeight: 1.45 }}>
            {mt(lang, 'removeConfirm', id)}
          </span>
          <SmallButton disabled={busy === 'remove'} onClick={() => setConfirmRemove(false)}>
            {mt(lang, 'cancel')}
          </SmallButton>
          <SmallButton
            tone="danger"
            busy={busy === 'remove'}
            disabled={busy === 'remove'}
            onClick={() => void remove()}
            data-testid={`machine-remove-yes-${id}`}
          >
            {busy === 'remove' ? mt(lang, 'removing') : mt(lang, 'removeYes')}
          </SmallButton>
        </div>
      ) : null}

      {feedback ? (
        <Feedback tone={feedback.tone} testId={`machine-feedback-${id}`}>
          {feedback.text}
        </Feedback>
      ) : null}

      {projects.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
          {projects.slice(0, 6).map((pm) => (
            <button
              key={pm.name}
              type="button"
              onClick={() => onSelectProject(pm.name)}
              style={{
                height: 22,
                padding: '0 8px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--surface)',
                border: '1px solid var(--border-subtle)',
                fontSize: 11.5,
                color: 'var(--muted)',
              }}
            >
              {pm.project || pm.slug || pm.name}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

export function MachinesModal() {
  const {
    lang,
    machines,
    terminals,
    mergedState,
    refreshMachines,
    machinesModalOpen,
    setMachinesModalOpen,
    setEnvSetupModalOpen,
    selectProject,
  } = useApp();

  const [syncing, setSyncing] = useState(false);
  const [syncDone, setSyncDone] = useState(false);
  const [adding, setAdding] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Adding, renaming, updating and removing change this computer's hc: only on the desktop
  // that runs them (a paired client may test, the host's gateway refuses the rest).
  const canManage = tauriBridge.isTauri() && !tauriBridge.isRemoteModeActive();

  const localProjects = useMemo(
    () => mergedState.pms.filter((pm) => !pm.archived && !pm.machine),
    [mergedState.pms],
  );

  const localLiveTerminals = useMemo(
    () => terminals.filter((term) => term.state === 'live' && !term.address.includes('@')),
    [terminals],
  );

  const remoteCountsByMachine = useMemo(() => {
    const map = new Map<string, { projects: typeof mergedState.pms; liveTerminals: number }>();
    for (const machine of machines) {
      map.set(machine.name, { projects: [], liveTerminals: 0 });
    }
    for (const pm of mergedState.pms) {
      if (pm.archived || !pm.machine) continue;
      const bucket = map.get(pm.machine) ?? { projects: [], liveTerminals: 0 };
      bucket.projects.push(pm);
      map.set(pm.machine, bucket);
    }
    for (const term of terminals) {
      if (term.state !== 'live') continue;
      const atIdx = term.address.lastIndexOf('@');
      if (atIdx < 0) continue;
      const machineName = term.address.slice(atIdx + 1);
      const bucket = map.get(machineName);
      if (bucket) {
        bucket.liveTerminals += 1;
      }
    }
    return map;
  }, [machines, mergedState.pms, terminals]);

  const connectedCount = useMemo(() => machines.filter((m) => m.state === 'connected').length, [machines]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    setSyncDone(false);
    try {
      await refreshMachines();
      setSyncDone(true);
      window.setTimeout(() => setSyncDone(false), 1800);
    } finally {
      setSyncing(false);
    }
  }, [refreshMachines]);

  const openProject = (name: string) => {
    selectProject(name);
    setMachinesModalOpen(false);
  };

  return (
    <ModalShell
      open={machinesModalOpen}
      onClose={() => setMachinesModalOpen(false)}
      testId="machines-modal"
      maxWidth={600}
      closeLabel={mt(lang, 'close')}
      title={
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Server size={16} style={{ color: 'var(--foreground)' }} />
          <span>{mt(lang, 'title')}</span>
        </span>
      }
      subtitle={mt(lang, 'subtitle', connectedCount, machines.length)}
      footer={
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 10 }}>
          <span style={{ fontSize: 12, color: 'var(--dim)' }}>
            {syncDone ? mt(lang, 'synced') : mt(lang, 'syncHint')}
          </span>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
            <button
              type="button"
              data-testid="machines-open-env-btn"
              onClick={() => {
                setMachinesModalOpen(false);
                setEnvSetupModalOpen(true);
              }}
              className="transition-craft"
              style={{
                height: 30,
                padding: '0 10px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--raised)',
                border: '1px solid var(--border)',
                color: 'var(--foreground)',
                fontSize: 12,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
            >
              <Wrench size={12.5} />
              <span>{mt(lang, 'env')}</span>
            </button>
            <button
              type="button"
              data-testid="machines-sync-btn"
              disabled={syncing}
              onClick={() => void handleSync()}
              className="transition-craft"
              style={{
                height: 30,
                padding: '0 12px',
                borderRadius: 'var(--radius-md)',
                backgroundColor: 'var(--solid)',
                color: 'var(--solid-fg)',
                fontSize: 12.5,
                fontWeight: 500,
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                opacity: syncing ? 0.7 : 1,
              }}
            >
              {syncDone ? <CheckCircle2 size={13.5} /> : <RefreshCw size={13.5} className={syncing ? 'animate-spin' : undefined} />}
              <span>{syncing ? mt(lang, 'syncing') : mt(lang, 'sync')}</span>
            </button>
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {/* Local Host Card */}
        <section data-testid="machines-local-card" style={{ ...cardStyle, padding: '12px 14px', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
              <Laptop size={15} style={{ color: 'var(--foreground)', flexShrink: 0 }} />
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 13.5, fontWeight: 600 }}>{mt(lang, 'localHost')}</span>
                  <span
                    style={{
                      fontSize: 11,
                      fontWeight: 500,
                      padding: '1px 7px',
                      borderRadius: 'var(--radius-pill)',
                      color: 'var(--working)',
                      backgroundColor: 'color-mix(in srgb, var(--working) 14%, transparent)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                    }}
                  >
                    <StatusDot status="working" />
                    <span>{mt(lang, 'online')}</span>
                  </span>
                </div>
                <div className="font-mono" style={{ fontSize: 11.5, color: 'var(--dim)', marginTop: 2 }}>
                  localhost
                </div>
              </div>
            </div>
            <div
              className="tabular-nums"
              style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 12, color: 'var(--muted)', flexShrink: 0 }}
            >
              <span>
                {localProjects.length} {mt(lang, 'proj')}
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Terminal size={12} />
                {localLiveTerminals.length}
              </span>
            </div>
          </div>
          {localProjects.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
              {localProjects.slice(0, 6).map((pm) => (
                <button
                  key={pm.name}
                  type="button"
                  onClick={() => openProject(pm.name)}
                  style={{
                    height: 22,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-md)',
                    backgroundColor: 'var(--surface)',
                    border: '1px solid var(--border-subtle)',
                    fontSize: 11.5,
                    color: 'var(--muted)',
                  }}
                >
                  {pm.project || pm.slug || pm.name}
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Remote Machines */}
        {machines.length === 0 && !adding ? (
          <div data-testid="machines-empty" style={{ ...cardStyle, padding: '14px 16px', fontSize: 12.5, color: 'var(--dim)', lineHeight: 1.5 }}>
            {mt(lang, 'emptyHint')}
          </div>
        ) : null}
        {machines.map((machine) => {
          const stats = remoteCountsByMachine.get(machine.name) ?? { projects: [], liveTerminals: 0 };
          return (
            <MachineRow
              key={machine.id || machine.name}
              machine={machine}
              lang={lang}
              canManage={canManage}
              projects={stats.projects}
              liveTerminals={stats.liveTerminals}
              onSelectProject={openProject}
              onChanged={refreshMachines}
            />
          );
        })}

        {notice ? (
          <Feedback tone="ok" testId="machines-notice">
            {notice}
          </Feedback>
        ) : null}

        {canManage ? (
          adding ? (
            <AddMachineForm
              lang={lang}
              onCancel={() => setAdding(false)}
              onAdded={async (name) => {
                setAdding(false);
                setNotice(mt(lang, 'added', name));
                await refreshMachines();
              }}
            />
          ) : (
            <SmallButton
              data-testid="machines-add-open"
              onClick={() => {
                setNotice(null);
                setAdding(true);
              }}
              style={{ alignSelf: 'flex-start', height: 30, padding: '0 12px', fontSize: 12.5 }}
            >
              <Plus size={13} />
              {mt(lang, 'addMachine')}
            </SmallButton>
          )
        ) : machines.length > 0 ? (
          <span style={helpStyle}>{mt(lang, 'ownerOnly')}</span>
        ) : null}
      </div>
    </ModalShell>
  );
}
