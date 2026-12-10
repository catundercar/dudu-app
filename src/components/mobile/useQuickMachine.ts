import { useCallback, useState } from 'react';
import type { HcMachine } from '../../bridge/types';
import { readQuickPrefs, saveQuickPrefs } from '../../domain/quick';

/**
 * `initialName` (when not null/undefined) seeds the first render instead of the stored
 * preference, so a prefilled target machine is in effect before any effect runs.
 */
export function useQuickMachine(
  hostId: string,
  machines: readonly HcMachine[],
  initialName?: string | null,
) {
  const [choice, setChoice] = useState(() => ({
    hostId,
    name:
      initialName !== null && initialName !== undefined
        ? String(initialName).trim()
        : readQuickPrefs(hostId).machine,
  }));
  const saved = choice.hostId === hostId ? choice.name : readQuickPrefs(hostId).machine;
  const machine = machines.some(m => m.name === saved && m.state === 'connected') ? saved : '';
  const chooseMachine = useCallback(
    (name: string) => {
      setChoice((prev) => (prev.hostId === hostId && prev.name === name ? prev : { hostId, name }));
      saveQuickPrefs({ machine: name }, hostId);
    },
    [hostId],
  );
  return { machine, chooseMachine };
}
