import { useEffect, useId, useSyncExternalStore } from 'react';

const activeBlockers = new Set<string>();
const listeners = new Set<() => void>();
let domOverlayCount = 0;
let domObserver: MutationObserver | null = null;
let subscriberCount = 0;

const OVERLAY_SELECTOR =
  '[role="dialog"], [aria-modal="true"], [role="menu"], [data-workbench-overlay-blocker="true"]';

function notifyListeners(): void {
  for (const fn of Array.from(listeners)) {
    fn();
  }
}

function scanDomOverlays(): number {
  if (typeof document === 'undefined' || !document.body) return 0;
  try {
    return document.body.querySelectorAll(OVERLAY_SELECTOR).length;
  } catch {
    return 0;
  }
}

function ensureDomObserver(): void {
  if (domObserver || typeof MutationObserver === 'undefined' || typeof document === 'undefined' || !document.body) {
    return;
  }
  domOverlayCount = scanDomOverlays();
  domObserver = new MutationObserver(() => {
    const next = scanDomOverlays();
    if ((next > 0) !== (domOverlayCount > 0)) {
      domOverlayCount = next;
      notifyListeners();
    } else {
      domOverlayCount = next;
    }
  });
  domObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['role', 'aria-modal', 'data-workbench-overlay-blocker'],
  });
}

function teardownDomObserverIfIdle(): void {
  if (subscriberCount === 0 && domObserver) {
    domObserver.disconnect();
    domObserver = null;
    domOverlayCount = 0;
  }
}

export function registerOverlayBlocker(id: string): () => void {
  const hadAny = hasActiveOverlayBlocker();
  activeBlockers.add(id);
  if (!hadAny && hasActiveOverlayBlocker()) {
    notifyListeners();
  }
  return () => {
    if (!activeBlockers.delete(id)) return;
    if (hadAny !== hasActiveOverlayBlocker() || !hasActiveOverlayBlocker()) {
      notifyListeners();
    }
  };
}

export function hasActiveOverlayBlocker(): boolean {
  return activeBlockers.size > 0 || domOverlayCount > 0;
}

export function useOverlayBlocker(active: boolean, customId?: string): void {
  const autoId = useId();
  const id = customId ? `${customId}:${autoId}` : autoId;

  useEffect(() => {
    if (!active) return;
    return registerOverlayBlocker(id);
  }, [active, id]);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  subscriberCount += 1;
  ensureDomObserver();
  return () => {
    listeners.delete(listener);
    subscriberCount = Math.max(0, subscriberCount - 1);
    teardownDomObserverIfIdle();
  };
}

export function useHasOverlayBlocker(): boolean {
  return useSyncExternalStore(subscribe, hasActiveOverlayBlocker, () => false);
}

export function resetOverlayRegistryForTests(): void {
  activeBlockers.clear();
  domOverlayCount = 0;
  if (domObserver) {
    domObserver.disconnect();
    domObserver = null;
  }
  notifyListeners();
}
