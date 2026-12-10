import { useCallback, useState } from 'react';
import type { HcMachine } from '../../bridge/types';
import { readQuickPrefs, saveQuickPrefs } from '../../domain/quick';

export function useQuickMachine(hostId: string, machines: readonly HcMachine[]) {
  const [choice, setChoice] = useState(() => ({ hostId, name: readQuickPrefs(hostId).machine }));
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
