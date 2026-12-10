import React, { useEffect, useState } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmRecord, ProfileSummary } from '../../bridge/types';
import {
  COORDINATOR_AGENT_OPTIONS, pmRecoveryState, pmTurnWorking, pmSessionModel, terminalLiveStatus, resolveProjectSlug, type Lang,
} from '../../domain';
import { Button, Input } from '../ui';
import styles from './PmModelSwitch.module.css';

interface Props {
  pm: PmRecord;
  pmTerm?: HcTerminal;
  profiles?: ProfileSummary[];
  lang: Lang;
  onRefresh: () => Promise<unknown> | void;
  banner?: boolean;
  mobile?: boolean;
}

export function PmModelSwitch(props: Props) {
  const { pm } = props;
  const recovery = pmRecoveryState(pm, props.pmTerm);
  if (props.banner && recovery !== 'offline') return null;
  return <SwitchPanel key={JSON.stringify([pm.machine, resolveProjectSlug(pm)])} {...props} recovery={recovery} />;
}

function SwitchPanel({ pm, pmTerm, lang, profiles = [], banner, mobile, onRefresh, recovery }: Props & { recovery: ReturnType<typeof pmRecoveryState> }) {
  const zh = lang === 'zh';
  const slug = resolveProjectSlug(pm);
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState('');
  const [model, setModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const starting = Boolean(mobile && recovery === 'starting');
  const [allowRecovery, setAllowRecovery] = useState(false);
  useEffect(() => {
    setAllowRecovery(false);
    if (!starting) return;
    const timer = window.setTimeout(() => setAllowRecovery(true), 20_000);
    return () => window.clearTimeout(timer);
  }, [starting]);
  const working = pmTurnWorking(pmTerm, pm) ||
    ((!pmTerm || terminalLiveStatus(pmTerm) === 'unknown') && pm.status === 'working');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const agent = COORDINATOR_AGENT_OPTIONS.find(option => option.kind === kind);
  if (pm.archived || !slug) return null;

  const toggle = () => {
    if (!open) {
      const current = pmSessionModel(pm, pmTerm);
      setKind(current.kind);
      setModel(current.model);
      setError('');
      setNotice('');
    }
    setConfirming(false);
    setOpen(!open);
  };

  const chooseModel = (value: string) => {
    setConfirming(false);
    setModel(value);
    setNotice('');
    setError('');
  };

  const apply = async () => {
    if (busy || !agent) return;
    if (mobile && (working || starting) && !confirming) {
      setConfirming(true);
      return;
    }
    setConfirming(false);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await tauriBridge.pmExec(
        ['switch-session', slug, kind, model.trim(), recovery === 'blocked' || recovery === 'starting' ? 'recover' : 'handover'],
        pm.machine || null,
      );
      if (res.code !== 0) throw new Error((res.stderr || res.stdout).trim() || `PM switch (${res.code})`);
      const result = JSON.parse(res.stdout);
      const messages: Record<string, string> = {
        rotate: zh ? '已请求切换 PM 会话' : 'PM handover requested',
        start: zh ? '已请求启动 PM' : 'PM start requested',
        attach: zh ? '项目 Space 已绑定' : 'Project Space attached',
      };
      const message = messages[result.action];
      setNotice([message, ...(result.messages ?? [])].join('\n'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      try {
        await onRefresh();
      } catch (err) {
        setError(prev => prev || String(err));
      } finally {
        setBusy(false);
      }
    }
  };

  const hostModels = profiles.filter(p => p.kind === kind).map(p => p.model).filter(Boolean);
  const modelOptions = [...new Set([...(agent?.models.map(m => m.value) ?? []), ...hostModels])];
  const title = zh ? '切换 PM 模型 / Agent' : 'Switch PM model / agent';
  if (starting && !allowRecovery) {
    return (
      <div
        role="status"
        data-mobile={mobile || undefined}
        className={styles.startingStatus}
      >
        <Loader2 size={13} className="spin-icon" aria-hidden="true" />
        <span>{zh ? 'PM 正在启动…' : 'PM is starting…'}</span>
      </div>
    );
  }
  return (
    <section data-mobile={mobile || undefined} className={styles.panel} data-banner={banner || undefined} aria-label={title}>
      <div className={styles.row}>
        {banner && <span className={styles.bannerLabel}>{zh ? 'PM 离线' : 'PM offline'}</span>}
        <Button
          className={mobile ? styles.triggerBtn : undefined}
          aria-expanded={open}
          onClick={toggle}
          disabled={busy}
          rightIcon={
            <ChevronDown
              size={13}
              className={open ? styles.chevronOpen : styles.chevron}
            />
          }
        >
          {title}
        </Button>
      </div>
      {open && <>
        <div role="group" aria-label="Agent" className={styles.chipRow}>
          {COORDINATOR_AGENT_OPTIONS.map(option => (
            <Button
              key={option.kind}
              className={styles.chip}
              active={kind === option.kind}
              aria-pressed={kind === option.kind}
              disabled={busy}
              onClick={() => { setKind(option.kind); chooseModel(''); }}
            >
              {option.label}
            </Button>
          ))}
        </div>
        <Input containerClassName={mobile ? styles.mobileInput : undefined} aria-label={zh ? '模型' : 'Model'} placeholder={zh ? '默认模型或输入模型名' : 'Default model or enter a model ID'}
          value={model} disabled={busy} onChange={e => chooseModel(e.target.value)} />
        <div className={styles.chipRow}>
          {modelOptions.map(value => (
            <Button
              key={value}
              size="xs"
              className={styles.chip}
              active={value === model}
              aria-pressed={value === model}
              disabled={busy}
              onClick={() => chooseModel(value)}
            >
              {value || (zh ? '机器默认' : 'Host default')}
            </Button>
          ))}
        </div>
        {confirming && <span role="status" className={styles.statusNote}>{starting
          ? (zh ? 'PM 仍在启动。确认重新启动？' : 'The PM is still starting. Restart it?')
          : (zh ? '切换将中断当前工作。继续切换？' : 'Switching interrupts the current turn. Continue?')}</span>}
        <div className={styles.actions}>
          <Button
            variant="primary"
            className={styles.primaryAction}
            onClick={() => void apply()}
            loading={busy}
            disabled={!agent}
          >
            {confirming ? (zh ? '确认切换' : 'Confirm switch') : recovery ? (zh ? '按所选模型重启' : 'Restart with selection') : (zh ? '交接并切换' : 'Hand over and switch')}
          </Button>
          {confirming && (
            <Button className={styles.secondaryAction} onClick={() => setConfirming(false)}>
              {zh ? '取消' : 'Cancel'}
            </Button>
          )}
        </div>
        {error && <span role="alert" className={styles.error}>{error}</span>}
        {notice && <span role="status" className={styles.statusNote}>{notice}</span>}
      </>}
    </section>
  );
}
