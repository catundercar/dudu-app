import { useMemo, useRef, useState } from 'react';
import { GatewayHttpError } from '../../bridge/remote';
import tauriBridge from '../../bridge/tauri';
import type { HcTerminal, PmRecord } from '../../bridge/types';
import { pmTurnWorking, terminalRawStatus, t, type Lang } from '../../domain';

const activeStates = [
  'working', 'busy', 'running', 'running_tool', 'running tool', 'tool',
  'submitted', 'generating', 'waiting_upstream', 'stalled',
];

export function usePmStop(
  host: string, project: string, pm: PmRecord | null, term: HcTerminal | undefined,
  lang: Lang, refresh: () => Promise<void>,
) {
  const raw = terminalRawStatus(term).state;
  const turn2 = (pm?.turn2 as { turn?: { seq?: number; phase?: string } } | undefined)?.turn;
  const legacy = pm?.turn as { turn_seq?: number; phase?: string } | undefined;
  const online = term ? term.state === 'live' : !!pm && pm.status !== 'offline';
  const working = online && (
    raw === 'working' ? pmTurnWorking(term, pm)
      : activeStates.includes(raw || turn2?.phase || legacy?.phase || pm?.status || '')
  );
  const slug = pm?.slug || pm?.project || project;
  const machine = pm?.machine;
  const address = term?.address;
  const turn = term?.turn;
  const createdMs = term?.created_ms;
  const seq = turn2?.seq || legacy?.turn_seq;
  // Idle, host/project changes and new turns each retire callbacks from the old request.
  const scope = useMemo(() => ({ id: '' }), [host, slug, machine, address, createdMs, turn, seq, pm?.session, working]);
  const current = useRef(scope);
  current.current = scope;
  const locked = useRef<object | null>(null);
  const [feedback, setFeedback] = useState<{ scope: object; error?: string } | null>(null);

  async function stop() {
    if (!working || current.current !== scope || locked.current === scope) return;
    locked.current = scope;
    setFeedback({ scope });
    try {
      if (tauriBridge.getActiveHostId() !== host) throw new Error(t(lang, 'pmStopHostChanged'));
      if (!scope.id) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        scope.id = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      }
      await tauriBridge.pmStopTurn({
        project: slug, machine, terminal: address, createdMs, turn, turnSeq: seq, requestId: scope.id,
      });
    } catch (e) {
      if (current.current !== scope) return;
      locked.current = null;
      const unsupported = e instanceof GatewayHttpError && [404, 405, 501].includes(e.status);
      const error = unsupported
        ? t(lang, 'pmStopGatewayUpgrade')
        : t(lang, 'pmStopFailed', e instanceof Error ? e.message : String(e));
      setFeedback({ scope, error });
      return;
    }
    if (current.current === scope) void refresh();
  }

  const visible = feedback?.scope === scope ? feedback : null;
  return {
    isWorking: working,
    onInterrupt: stop,
    interrupting: !!visible && !visible.error,
    interruptError: visible?.error,
    dismissInterruptError: () => setFeedback(null),
  };
}
