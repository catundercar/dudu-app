// The gateway echoes the numeric ts from application-level pings.
const KEEPALIVE_MS = 20_000;
const PONG_TIMEOUT_MS = 12_000;
const SUSPENSION_SLACK_MS = 3_000;
const HANDSHAKE_TIMEOUT_MS = 20_000;

export function watchGatewaySocket(socket: WebSocket, onFailure: (retryImmediately: boolean) => void) {
  let authenticated = false;
  let pending: number | null = null;
  let wakeProbe = false;
  let suspended = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  let lastTs = 0;
  let receivedTraffic = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

  function startHandshakeDeadline() {
    clearTimeout(handshakeTimer);
    if (!suspended && !authenticated) {
      handshakeTimer = setTimeout(() => onFailure(false), HANDSHAKE_TIMEOUT_MS);
    }
  }

  function cancel() {
    clearTimeout(timer);
    pending = null;
    wakeProbe = false;
  }

  function awaitPong(allowGrace: boolean) {
    const deadline = Date.now() + PONG_TIMEOUT_MS;
    timer = setTimeout(() => {
      // A late timer may have spent the whole reply window suspended.
      if (Date.now() > deadline + SUSPENSION_SLACK_MS) probe(true);
      // Replay can delay a pong. Give the same probe one more reply window,
      // while still detecting a broken uplink on a busy incoming stream.
      else if (allowGrace && receivedTraffic) awaitPong(false);
      else onFailure(true);
    }, PONG_TIMEOUT_MS);
  }

  function probe(waking: boolean) {
    cancel();
    // A delayed pong from before suspension cannot acknowledge a fresh probe.
    lastTs = Math.max(Date.now(), lastTs + 1);
    pending = lastTs;
    wakeProbe = waking;
    receivedTraffic = false;
    awaitPong(true);
    try {
      socket.send(JSON.stringify({ type: 'ping', ts: lastTs }));
    } catch {
      onFailure(true);
    }
  }

  function schedulePing() {
    cancel();
    if (!suspended) {
      timer = setTimeout(() => probe(false), KEEPALIVE_MS);
    }
  }

  startHandshakeDeadline();
  return {
    // Connection establishment and the subsequent auth exchange have separate deadlines.
    opened: startHandshakeDeadline,
    ready() {
      if (authenticated) return;
      clearTimeout(handshakeTimer);
      authenticated = true;
      // A queued ready frame can predate the wake probe.
      if (pending === null) schedulePing();
    },
    traffic() {
      if (pending !== null) receivedTraffic = true;
    },
    pong(ts: unknown) {
      if (pending === null || ts !== pending) return;
      if (authenticated) schedulePing();
      else cancel();
    },
    wake() {
      if (suspended) {
        suspended = false;
        startHandshakeDeadline();
      }
      if (socket.readyState === WebSocket.CONNECTING) return true;
      if (wakeProbe) return false;
      probe(true);
      return true;
    },
    suspend() {
      suspended = true;
      clearTimeout(handshakeTimer);
      cancel();
    },
    stop() {
      clearTimeout(handshakeTimer);
      cancel();
    },
  };
}
