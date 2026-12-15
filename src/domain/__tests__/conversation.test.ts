import { describe, expect, it } from 'vitest';
import type { LedgerEvent, PmRecord, TaskRecord } from '../../bridge/types';
import {
  answeredTasks,
  answerText,
  bellCount,
  bellNext,
  bellStops,
  buildConversationTurns,
  decorateThreadLinks,
  detectLiveProgressAfterIncident,
  incidentRowView,
  isInternalHcNotification,
  isPmReplyEvent,
  isSeatReloadNoticeEvent,
  isSeatReloadNoticeText,
  localizeIncidentReason,
  localizeIncidentStep,
  localizeSeatReloadNotice,
  makeClientMsgId,
  matchCoalescedBubbles,
  newestReply,
  parseConversation,
  parseInlineLinks,
  parseSeatReloadNoticeEvent,
  pmSendAck,
  type PendingMessage,
  reconcilePendingSends,
  resolvedTasksFromBlocks,
  SEND_CONFIRM_IDLE_MS,
  sameMessage,
  snapshotLegacyEchoes,
  splitQuestionPrompt,
  stripUserMessageEnvelope,
  threadQuestion,
  timeline,
} from '../index';

describe('conversation timeline, pending reconciliation & question bell', () => {
  it('parses conversation.jsonl skipping malformed lines and normalizing causal IDs', () => {
    const jsonl = [
      JSON.stringify({ kind: 'user', ts: '2026-11-28 09:00:00', text: 'Ship split view', client_msg_id: 'u-1' }),
      '{bad json line',
      JSON.stringify({ type: 'pm', at: '2026-11-28 09:01:00', by: 's1:0.0', text: 'On it.' }),
      '',
    ].join('\n');

    const events = parseConversation(jsonl);
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe('user');
    expect(events[0].at).toBe('2026-11-28 09:00:00');
    expect(events[0].msg_id).toBe('u-1');
    expect(events[0].client_msg_id).toBe('u-1');
    expect(events[1].type).toBe('pm');
  });

  it('groups PM turns with upward aboutThreads hooks, inline thread spawns, decisions, incidents, and smart reply folding', () => {
    const pm: PmRecord = {
      name: 'pm-dudu',
      project: 'dudu',
      repo: '/Users/user/project/repos/dudu',
      pane: 's1:0.0',
      slug: 'dudu',
    };
    const tasks: TaskRecord[] = [
      { id: 'auth-flow', number: 12, pm: 'pm-dudu', title: 'Auth token refresh', status: 'in_progress' },
      { id: 'db-mig', number: 13, pm: 'pm-dudu', title: 'Schema migration', status: 'blocked' },
    ];
    const events: LedgerEvent[] = [
      {
        type: 'thread',
        at: '2026-11-28 10:00:00',
        task: 'auth-flow',
        status: 'in_progress',
        by: 's1:0.0',
        text: 'status=in_progress; implementing OAuth refresh',
      },
      {
        type: 'pm',
        at: '2026-11-28 10:01:00',
        by: 's1:0.0',
        text: 'First paragraph summary of our plan.\n\nSecond paragraph with deeper implementation notes and [Auth flow](thread:auth-flow).',
      },
      {
        type: 'decision',
        at: '2026-11-28 10:01:30',
        text: 'Use SQLite WAL mode for local state',
        quote: 'WAL mode avoids reader locks',
      },
      {
        type: 'event',
        source: 'pm-incident',
        incident_id: 'inc-1',
        at: '2026-11-28 10:02:00',
        status: 'open',
        step: 'nudge',
        text: 'stall detected',
      },
      {
        type: 'event',
        source: 'pm-incident',
        incident_id: 'inc-1',
        at: '2026-11-28 10:02:20',
        status: 'resolved',
        folded: true,
        text: 'turn resumed',
      },
      {
        type: 'thread',
        at: '2026-11-28 10:05:00',
        task: 'auth-flow',
        status: 'in_progress',
        by: 's1:0.0',
        text: 'Added retry jitter',
      },
      {
        type: 'pm',
        at: '2026-11-28 10:05:10',
        by: 's1:0.0',
        text: 'Newest reply stays expanded.\n\nCheck [spec](library:docs/auth.md) and `src/main.ts` or [entry](file:src/main.ts) plus #12.',
      },
      {
        type: 'thread',
        at: '2026-11-28 10:06:00',
        task: 'db-mig',
        status: 'blocked',
        by: 's1:0.2',
        text: 'status=blocked; Which migration strategy should we run?',
        options: ['Zero-downtime dual write', 'Offline maintenance window'],
        option_notes: ['Safe for live sessions', 'Simpler SQL'],
        recommended: true,
      },
    ];

    const blocks = timeline(events, tasks, pm, { today: '2026-11-28', lang: 'en' });
    expect(blocks[0]).toMatchObject({ kind: 'day', label: 'Today', today: true });

    const turns = buildConversationTurns(blocks);
    expect(turns).toHaveLength(3);

    // First turn: spawned #12, older multi-paragraph reply is folded, mid-stream decision attached
    const firstTurn = turns[0];
    expect(firstTurn.reply?.long).toBe(true);
    expect(firstTurn.reply?.folded).toBe(true);
    expect(firstTurn.reply?.decoratedText).toContain('[#12 Auth flow](thread:auth-flow)');
    expect(firstTurn.activities.some((a) => a.kind === 'threads' && a.rows[0]?.numTag === '#12')).toBe(true);
    expect(firstTurn.activities.some((a) => a.kind === 'decision')).toBe(true);

    // Incident events with same incident_id collapse into a single folded incident block without inflating count
    const incidentBlocks = blocks.filter((b) => b.kind === 'incident');
    expect(incidentBlocks).toHaveLength(1);
    if (incidentBlocks[0]?.kind === 'incident') {
      expect(incidentBlocks[0].folded).toBe(true);
      expect(incidentBlocks[0].count).toBe(1);
    }

    // Second turn: upward `aboutThreads` hook for #12, newest reply stays unfolded
    const secondTurn = turns[1];
    expect(secondTurn.aboutThreads.map((a) => a.task)).toEqual(['auth-flow']);
    expect(secondTurn.reply?.long).toBe(true);
    expect(secondTurn.reply?.folded).toBe(false);
    expect(secondTurn.reply?.canFold).toBe(false);

    const linkKinds = secondTurn.reply?.links.map((l) => l.kind);
    expect(linkKinds).toEqual(['doc', 'file', 'thread']);

    // Third turn: trailing live worker Question Card (arriving after newest PM reply) renders as bare turn
    const thirdTurn = turns[2];
    expect(thirdTurn.bare).toBe(true);
    const qCard = thirdTurn.activities.find((a) => a.kind === 'question');
    expect(qCard).toBeDefined();
    if (qCard?.kind === 'question') {
      expect(qCard.open).toBe(true);
      expect(qCard.recommended).toBe(true);
      expect(qCard.recommendedIndex).toBe(0);
      expect(qCard.options).toEqual(['Zero-downtime dual write', 'Offline maintenance window']);
      expect(qCard.optionNotes).toEqual(['Safe for live sessions', 'Simpler SQL']);
    }

    // Unfolding an older reply via expandedKeys sets folded=false and canFold=true
    const firstReplyKey = firstTurn.reply!.key;
    const unfoldedBlocks = timeline(events, tasks, pm, {
      today: '2026-11-28',
      expandedKeys: new Set([firstReplyKey]),
    });
    const unfoldedFirst = buildConversationTurns(unfoldedBlocks)[0];
    expect(unfoldedFirst.reply?.folded).toBe(false);
    expect(unfoldedFirst.reply?.canFold).toBe(true);
  });

  it('decorates and parses inline links without touching fenced or inline code', () => {
    const tasks: TaskRecord[] = [
      { id: 'split-ui', pm: 'pm-dudu', number: 7, title: 'Split panel', status: 'in_progress' },
    ];
    const md = [
      'See [Split panel](thread:split-ui) and `[raw](thread:split-ui)`.',
      '```md',
      '[Ignored](thread:split-ui)',
      '```',
      'Also [Memory note](library:memory/ui-prefs.md) and #7!',
    ].join('\n');

    const decorated = decorateThreadLinks(md, tasks);
    expect(decorated).toContain('[#7 Split panel](thread:split-ui)');
    expect(decorated).toContain('`[raw](thread:split-ui)`');
    expect(decorated).toContain('\n[Ignored](thread:split-ui)\n');

    const links = parseInlineLinks(decorated, tasks);
    expect(links.map((l) => ({ kind: l.kind, target: l.target }))).toEqual([
      { kind: 'thread', target: 'split-ui' },
      { kind: 'memory', target: 'memory/ui-prefs.md' },
      { kind: 'thread', target: 'split-ui' },
    ]);
  });

  it.each([{ seq: 8 }, { offset: 80 }, { seq: 8, offset: 80 }])(
    'binds a positioned ACK to the correct untagged echo without advancing the event window', position => {
      const p: PendingMessage = { id: 'u-a', clientMsgId: 'u-a', text: 'repeat', status: 'sending', sentAt: 1,
        ...pmSendAck('u-a', undefined, JSON.stringify({ msg_id: 'u-a', status: 'accepted', ...position })) };
      const unrelated = [
        { type: 'user', text: 'repeat', seq: 7, offset: 70 },
        { type: 'user', text: 'repeat', msg_id: 'u-b', ...position },
      ];
      expect(reconcilePendingSends([p], unrelated).pending).toEqual([p]);
      const echo = { type: 'user', text: 'normalized text', ...position };
      expect(reconcilePendingSends([p], [...unrelated, echo]).echoes.get('u-a')).toBe(echo);
      expect(pmSendAck('u-a', undefined, '{"msg_id":"u-b","state":"consumed","seq":8}'))
        .toMatchObject({ status: 'delivered', seq: undefined });
    },
  );

  it('requires consumption evidence before confirming an optimistic message', () => {
    const p: PendingMessage = { id: 'u-a', clientMsgId: 'u-a', text: 'question', status: 'delivered', sentAt: 1 };
    for (const state of ['accepted', 'typed', 'answered']) {
      expect(reconcilePendingSends([p], [], { inbox: [{ id: 'u-a', state, typed_ms: 2, consumed_ms: 0 }] })
        .confirmed).toHaveLength(0);
    }
    expect(reconcilePendingSends([p], [], { inbox: [{ id: 'u-a', state: 'answered', consumed_ms: 3 }] })
      .confirmed[0]).toMatchObject({ status: 'received', receiptAt: 3 });
  });

  it('renders the acknowledged thread and image once even before the pending state effect runs', () => {
    const link = '[@#2 测试线程](thread:issue-two)';
    const file = '/home/dev/files/1796116228128-image.png';
    const event = { type: 'user', msg_id: 'u-1', text: `${link} 测试\n\n${file}` };
    const pending: PendingMessage = {
      id: 1, clientMsgId: 'u-1', text: `打${link} 测试`, files: ['/tmp/local-image.png'],
      sentAt: 1000, status: 'sending',
    };
    const second = { ...pending, id: 2, clientMsgId: 'u-2' };
    const bubbles = timeline([event], [], { pending: [pending, second] }).filter(b => b.kind === 'user');
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0]).toMatchObject({ msgId: 'u-1', pending: false, text: `${link} 测试`, files: [file] });
    expect(bubbles[1]).toMatchObject({ msgId: 'u-2', pending: true });
    expect(reconcilePendingSends([pending, second], [event]).settled).toEqual([pending]);
  });

  it('keeps distinct images with the same thread and caption when a legacy echo has no ID', () => {
    const caption = '[@#2 测试线程](thread:issue-two) 测试';
    const pending: PendingMessage = {
      id: 1, clientMsgId: 'u-1', text: `${caption}\n\n/tmp/first.png`, sentAt: 1000, status: 'sending',
    };
    const event = { type: 'user', text: `${caption}\n\n/tmp/second.png`, at_ms: 2000 };
    expect(reconcilePendingSends([pending], [event]).settled).toEqual([]);
    expect(reconcilePendingSends([pending], [{ ...event, text: pending.text }]).settled).toEqual([pending]);
    // Older agents can replace the file trailer with an inline image placeholder.
    expect(reconcilePendingSends([pending], [{ ...event, text: '[Image #1] ' + caption }]).settled).toEqual([pending]);
  });

  it.each([true, false])('uses each legacy echo just once across renders and polls (seq=%s)', (withSeq) => {
    const text = '[@#2 线程](thread:two) 测试\n\n/tmp/image.png';
    const first: PendingMessage = { id: 1, clientMsgId: 'u-1', text, status: 'sending', sentAt: 1000 };
    const second = { ...first, id: 2, clientMsgId: 'u-2' };
    const echo = { type: 'user', text, at_ms: 2000, ...(withSeq ? { seq: 10 } : {}) };
    const acknowledged = reconcilePendingSends([first, second], [echo], [], 2050);
    expect(acknowledged.settled).toEqual([first]);

    // A refresh returns fresh objects and can prepend unrelated history.
    const refreshed = [{ type: 'pm', text: 'previous turn' }, { ...echo }];
    const visible = timeline(refreshed, [], { pending: acknowledged.pending }).filter(b => b.kind === 'user');
    expect(visible.map(b => b.pending)).toEqual([false, true]);
    expect(visible[1].msgId).toBe('u-2');
    const poll = reconcilePendingSends(acknowledged.pending, refreshed, [], 2100);
    expect(poll.settled).toEqual([]);
    const later = [...refreshed, { ...echo, ...(withSeq ? { seq: 11 } : {}) }];
    const complete = reconcilePendingSends(poll.pending, later);
    expect(complete.settled.map(p => p.id)).toEqual([2]);
    expect(complete.pending).toEqual([]);

    // Sending the same content again after the queue emptied starts from the current log.
    const third = { ...first, id: 3, clientMsgId: 'u-3', excludedEchoes: snapshotLegacyEchoes(later) };
    expect(reconcilePendingSends([third], later).settled).toEqual([]);
    const retry = { ...third, excludedEchoes: snapshotLegacyEchoes([], third.excludedEchoes) };
    expect(reconcilePendingSends([retry], later).settled).toEqual([]);
  });

  it('reconciles a CRLF echo with two Windows attachments against LF in the same order', () => {
    const caption = '[@#2 线程](thread:two) 测试';
    const files = [String.raw`C:\照片\第一 张.png`, String.raw`C:\照片\第二张.png`];
    const sent = [caption, '', ...files].join('\n');
    const logged = [caption, '', ...files].join('\r\n');
    expect(sameMessage(logged, sent)).toBe(true);
    expect(sameMessage('[Image #1] ' + logged, sent)).toBe(true);
    const description = String.raw`C:\project\log.txt 请看第 3 行`;
    expect(sameMessage(description, description + '\n\n' + files[0])).toBe(true);
    expect(sameMessage(description + '。', description + '\n\n' + files[0])).toBe(false);
    expect(sameMessage([caption, '', ...files.reverse()].join('\r\n'), sent)).toBe(false);
    const p: PendingMessage = { id: 1, clientMsgId: 'u-1', text: sent, sentAt: 1000, status: 'sending' };
    expect(reconcilePendingSends([p], [{ type: 'user', text: logged, at_ms: 2000 }]).pending).toEqual([]);
  });

  it('reconciles pending sends via causal msg_id, turn2 receipts, coalesced multi-bubbles, and idle timeout', () => {
    const id1 = makeClientMsgId(1_700_000_000_000, 1);
    const id2 = makeClientMsgId(1_700_000_001_000, 2);
    expect(id1).toMatch(/^u-[a-z0-9]+-1-[a-z0-9]+$/);

    const p1: PendingMessage = {
      id: 1,
      clientMsgId: id1,
      text: 'Deploy staging',
      status: 'sending',
      sentAt: 1_700_000_000_000,
      deliveredAt: 1_700_000_000_100,
    };
    const p2: PendingMessage = {
      id: 2,
      clientMsgId: id2,
      text: 'Run smoke suite',
      status: 'sending',
      sentAt: 1_700_000_001_000,
      deliveredAt: 1_700_000_001_100,
    };

    // 1) Turn2 inbox receipt confirms p2 before it lands in conversation.jsonl, while p1 settles via msg_id
    const eventsWithP1: LedgerEvent[] = [
      { type: 'user', at: '2026-11-28 08:00:00', text: 'Deploy staging', msg_id: id1 },
    ];
    const step1 = reconcilePendingSends(
      [p1, p2],
      eventsWithP1,
      {
        turn2: {
          inbox: [{ id: id2, kind: 'user', state: 'consumed', consumed_ms: 1_700_000_001_500 }],
        },
      },
      1_700_000_002_000,
    );
    expect(step1.settled.map((m) => m.clientMsgId)).toEqual([id1]);
    expect(step1.confirmed.map((m) => m.clientMsgId)).toEqual([id2]);
    expect(step1.pending).toHaveLength(1);
    expect(step1.pending[0].status).toBe('received');

    // 2) Coalesced N-to-1 user event settles multiple pending bubbles sent during a busy turn
    const cA: PendingMessage = {
      id: 10,
      clientMsgId: 'u-ca',
      text: 'First line',
      status: 'sending',
      sentAt: 10_000,
    };
    const cB: PendingMessage = {
      id: 11,
      clientMsgId: 'u-cb',
      text: 'Second line',
      status: 'sending',
      sentAt: 11_000,
    };
    expect(matchCoalescedBubbles('First line\nSecond line', [cA, cB])).toEqual([cA, cB]);

    const coalescedRes = reconcilePendingSends(
      [cA, cB],
      [{ type: 'user', at_ms: 12_000, text: 'First line\nSecond line' }],
      [],
      13_000,
    );
    expect(coalescedRes.pending).toHaveLength(0);
    expect(coalescedRes.settled).toHaveLength(2);

    // 3) Unconfirmed send stays `sending` while PM is actively working, then fails once idle past SEND_CONFIRM_IDLE_MS
    const unconfirmed: PendingMessage = {
      id: 20,
      clientMsgId: 'u-unconf',
      text: 'Are you there?',
      status: 'sending',
      sentAt: 50_000,
      deliveredAt: 50_000,
    };
    const whileBusy = reconcilePendingSends([unconfirmed], [], [], 50_000 + SEND_CONFIRM_IDLE_MS + 5_000, {
      pmWorking: true,
    });
    expect(whileBusy.pending[0].status).toBe('sending');

    const idleStart = reconcilePendingSends([unconfirmed], [], [], 60_000, { pmWorking: false });
    const idleExpired = reconcilePendingSends(
      idleStart.pending,
      [],
      [],
      60_000 + SEND_CONFIRM_IDLE_MS + 100,
      { pmWorking: false },
    );
    expect(idleExpired.pending[0].status).toBe('failed');
    expect(idleExpired.failed).toHaveLength(1);
  });

  it('optimistically marks Question Cards answered and cycles unanswered waiting items via bellNext', () => {
    const tasks: TaskRecord[] = [
      { id: 't-1', number: 1, pm: 'pm-a', title: 'API schema', status: 'blocked' },
      { id: 't-2', number: 2, pm: 'pm-a', title: 'Cache TTL', status: 'blocked' },
      { id: 't-3', number: 3, pm: 'pm-a', title: 'Worker pool', status: 'blocked' },
    ];
    const events: LedgerEvent[] = [
      {
        type: 'thread',
        at: '2026-11-28 11:00:00',
        task: 't-1',
        status: 'blocked',
        text: 'status=blocked; REST or GraphQL?',
        options: ['REST', 'GraphQL'],
      },
      {
        type: 'thread',
        at: '2026-11-28 11:02:00',
        task: 't-2',
        status: 'blocked',
        text: 'status=blocked; 5m or 1h TTL?',
        options: ['5m', '1h'],
      },
    ];

    // Before answering: 3 waiting items (2 question cards newest-first + 1 cardless blocked thread)
    const initialStops = bellStops(events, tasks, 'pm-a');
    expect(initialStops.map((s) => s.task)).toEqual(['t-2', 't-1', 't-3']);
    expect(bellCount('pm-a', tasks, events)).toBe(3);

    // Cycle through stops with bellNext
    const c1 = bellNext(initialStops, null);
    expect(c1.stop?.task).toBe('t-2');
    const c2 = bellNext(initialStops, c1.cursor);
    expect(c2.stop?.task).toBe('t-1');
    const c3 = bellNext(initialStops, c2.cursor);
    expect(c3.stop?.task).toBe('t-3');
    const cWrap = bellNext(initialStops, c3.cursor);
    expect(cWrap.stop?.task).toBe('t-2');

    // User clicks option on t-2 (optimistic pending message)
    const pendingClick: PendingMessage[] = [
      {
        id: 'p-ans',
        clientMsgId: 'u-ans-1',
        text: answerText('Cache TTL', '5m'),
        status: 'sending',
        sentAt: Date.now(),
      },
    ];

    const answered = answeredTasks(events, pendingClick, tasks);
    expect(answered.has('t-2')).toBe(true);
    expect(answered.has('t-1')).toBe(false);
    expect(bellCount('pm-a', tasks, events, pendingClick)).toBe(2);

    const remainingStops = bellStops(events, tasks, 'pm-a', pendingClick);
    expect(remainingStops.map((s) => s.task)).toEqual(['t-1', 't-3']);

    // threadQuestion extracts open question details for t-1, and returns null for optimistically answered t-2
    const blocks = timeline(events, tasks, 'pm-a', { pending: pendingClick });
    expect(threadQuestion(tasks[0], blocks)?.options).toEqual(['REST', 'GraphQL']);
    expect(threadQuestion(tasks[1], blocks)).toBeNull();
  });

  it('reconciles a network-failed optimistic send once the real server user event lands, while retaining truly unsent failures', () => {
    const sentAt = 1_700_100_000_000;
    const oldEcho: LedgerEvent = {
      type: 'user',
      text: 'Skip liquid glass for now',
      at_ms: sentAt - 30_000,
    };
    const excluded = snapshotLegacyEchoes([oldEcho]);

    const failedByNetwork: PendingMessage = {
      id: 'u-net-1',
      clientMsgId: 'u-net-1',
      msgId: 'u-net-1',
      text: 'Skip liquid glass for now',
      status: 'failed',
      inFlight: false,
      inFlightAt: sentAt,
      sentAt,
      failedAt: sentAt + 3_000,
      failed: 'network request failed (http://198.51.100.10:7341/api/v1/pm/exec)',
      error: 'network request failed (http://198.51.100.10:7341/api/v1/pm/exec)',
      excludedEchoes: excluded,
    };

    // 1) Truly unsent: only pre-send history exists -> failed bubble is retained
    const stillFailed = reconcilePendingSends([failedByNetwork], [oldEcho], [], sentAt + 5_000);
    expect(stillFailed.settled).toEqual([]);
    expect(stillFailed.pending).toHaveLength(1);
    expect(stillFailed.pending[0].status).toBe('failed');
    const blocksWhileFailed = timeline([oldEcho], [], 'pm-a', { pending: stillFailed.pending })
      .filter((b) => b.kind === 'user');
    expect(blocksWhileFailed).toHaveLength(2);
    expect(blocksWhileFailed[1].failed).toContain('network request failed');

    // 2) Different causal ID on server does NOT falsely clear failed bubble
    const differentIdEvent: LedgerEvent = {
      type: 'user',
      msg_id: 'u-other-99',
      text: 'Skip liquid glass for now',
      at_ms: sentAt + 4_000,
    };
    expect(reconcilePendingSends([failedByNetwork], [oldEcho, differentIdEvent], [], sentAt + 5_000).pending)
      .toHaveLength(1);

    // 3) Server returns matching causal msg_id -> failed bubble is automatically settled & deduplicated
    const causalMatch: LedgerEvent = {
      type: 'user',
      msg_id: 'u-net-1',
      text: 'Skip liquid glass for now',
      at_ms: sentAt + 1_200,
    };
    const byId = reconcilePendingSends([failedByNetwork], [oldEcho, causalMatch], [], sentAt + 5_000);
    expect(byId.settled).toEqual([failedByNetwork]);
    expect(byId.pending).toEqual([]);
    expect(byId.echoes.get('u-net-1')).toBe(causalMatch);
    expect(timeline([oldEcho, causalMatch], [], 'pm-a', { pending: [failedByNetwork] })
      .filter((b) => b.kind === 'user')).toHaveLength(2);

    // 4) Server returns untagged real user event (no msg_id) with matching normalized text in time window
    const legacyMatch: LedgerEvent = {
      type: 'user',
      text: 'Skip  liquid glass   for now\r\n',
      at_ms: sentAt + 1_500,
    };
    const byText = reconcilePendingSends([failedByNetwork], [oldEcho, legacyMatch], [], sentAt + 5_000);
    expect(byText.settled).toEqual([failedByNetwork]);
    expect(byText.pending).toEqual([]);
    expect(byText.echoes.get('u-net-1')).toBe(legacyMatch);

    // 5) Server returns turn2 inbox acceptance/consumption receipt before events catch up -> recovers from failed
    const recoveredAccepted = reconcilePendingSends(
      [failedByNetwork],
      [oldEcho],
      { turn2: { inbox: [{ id: 'u-net-1', kind: 'user', state: 'accepted' }] } },
      sentAt + 4_000,
    );
    expect(recoveredAccepted.pending).toHaveLength(1);
    expect(recoveredAccepted.pending[0].status).toBe('queued');
    expect(recoveredAccepted.pending[0].failed).toBe('');

    const recoveredConsumed = reconcilePendingSends(
      [failedByNetwork],
      [oldEcho],
      { turn2: { inbox: [{ id: 'u-net-1', kind: 'user', state: 'consumed', consumed_ms: sentAt + 2_000 }] } },
      sentAt + 4_000,
    );
    expect(recoveredConsumed.confirmed).toHaveLength(1);
    expect(recoveredConsumed.pending[0].status).toBe('received');
    expect(recoveredConsumed.pending[0].failed).toBe('');
  });

  it('collapses single-incident state transitions without inflating count, while counting distinct incident_ids', () => {
    const key = 'hc:local:term-1:100:10:W5';
    const baseMs = 1_760_000_000_000;
    const singleIncidentEvents: LedgerEvent[] = [
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'open',
        stage: 0,
        step: 'classify_screen',
        reason: 'pty_frozen',
        at_ms: baseMs,
        text: 'Recovering (terminal screen stopped updating): checking terminal screen…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'open',
        stage: 1,
        step: 'interrupt_turn',
        reason: 'pty_frozen',
        at_ms: baseMs + 1_000,
        text: 'Recovering (terminal screen stopped updating): interrupting stuck turn…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'open',
        stage: 2,
        step: 'continue_turn',
        reason: 'pty_frozen',
        at_ms: baseMs + 2_000,
        text: 'Recovering (terminal screen stopped updating): resuming interrupted turn…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'recovering',
        stage: 2,
        step: 'continue_turn',
        reason: 'pty_frozen',
        at_ms: baseMs + 3_000,
        text: 'Recovering (terminal screen stopped updating): resuming interrupted turn…',
      },
      {
        type: 'event',
        source: 'pm-incident',
        key,
        incident_id: 'inc:10:W5:1760000000000',
        incident_class: 'W5',
        status: 'resolved',
        stage: 3,
        step: 'restart_seat',
        reason: 'pty_frozen',
        folded: false,
        at_ms: baseMs + 115_000,
        text: 'Recovered from terminal screen stopped updating.',
      },
    ];

    const blocks = timeline(singleIncidentEvents, [], null, { lang: 'zh' });
    const incidents = blocks.filter((b) => b.kind === 'incident');
    expect(incidents).toHaveLength(1);
    if (incidents[0]?.kind === 'incident') {
      expect(incidents[0].count).toBe(1);
      expect(incidents[0].status).toBe('resolved');
      expect(incidents[0].stage).toBe(3);
      expect(incidents[0].tone).toBe('resolved');
      expect(incidents[0].label).toBe('已自动恢复 · 终端屏幕长时间无变化');
    }

    // Same key without incident_id still does not inflate count across status transitions
    const keylessIdEvents: LedgerEvent[] = [
      { type: 'event', source: 'pm-incident', key: 'sess-1:W2', status: 'open', step: 'continue_turn', reason: 'silent', at_ms: baseMs },
      { type: 'event', source: 'pm-incident', key: 'sess-1:W2', status: 'recovering', step: 'continue_turn', reason: 'silent', at_ms: baseMs + 1_000 },
      { type: 'event', source: 'pm-incident', key: 'sess-1:W2', status: 'resolved', reason: 'silent', at_ms: baseMs + 10_000 },
    ];
    const keylessInc = timeline(keylessIdEvents, [], null, { lang: 'zh' }).filter((b) => b.kind === 'incident');
    expect(keylessInc).toHaveLength(1);
    if (keylessInc[0]?.kind === 'incident') {
      expect(keylessInc[0].count).toBe(1);
    }

    // Two genuinely distinct incident_ids collapsed under the same key count as 2
    const repeatedIncEvents: LedgerEvent[] = [
      { type: 'event', source: 'pm-incident', key, incident_id: 'inc:10:W5:1000', status: 'open', step: 'classify_screen', reason: 'pty_frozen', at_ms: baseMs },
      { type: 'event', source: 'pm-incident', key, incident_id: 'inc:10:W5:1000', status: 'recovering', step: 'continue_turn', reason: 'pty_frozen', at_ms: baseMs + 1_000 },
      { type: 'event', source: 'pm-incident', key, incident_id: 'inc:11:W2:5000', status: 'open', step: 'continue_turn', reason: 'silent', at_ms: baseMs + 5_000 },
      { type: 'event', source: 'pm-incident', key, incident_id: 'inc:11:W2:5000', status: 'resolved', reason: 'silent', at_ms: baseMs + 12_000 },
    ];
    const repeatedBlocks = timeline(repeatedIncEvents, [], null, { lang: 'zh' }).filter((b) => b.kind === 'incident');
    expect(repeatedBlocks).toHaveLength(1);
    if (repeatedBlocks[0]?.kind === 'incident') {
      expect(repeatedBlocks[0].count).toBe(2);
    }
  });

  it('localizes incident steps and reasons for zh/en without leaking raw enum names or remote English boilerplate', () => {
    const steps = [
      'continue_turn',
      'interrupt_turn',
      'classify_screen',
      'restart_seat',
      'nudge_enter',
      'interrupt_tool',
      'retype_submitted',
      'switch_profile',
      'waiting_draft',
      'unblock_safe_dialog',
    ];
    for (const step of steps) {
      const zhStep = localizeIncidentStep('zh', step);
      const enStep = localizeIncidentStep('en', step);
      expect(zhStep).toBeTruthy();
      expect(enStep).toBeTruthy();
      expect(zhStep).not.toContain('_');
      expect(enStep).not.toContain('_');

      const zhRow = incidentRowView('zh', {
        status: 'recovering',
        step,
        reason: 'pty_frozen',
        text: 'Recovering (terminal screen stopped updating): resuming interrupted turn…',
      });
      expect(zhRow.label).not.toContain(step);
      expect(zhRow.label).not.toContain('terminal screen stopped updating');
      expect(zhRow.label).toContain(zhStep);
      expect(zhRow.label).toContain('终端屏幕长时间无变化');

      const enRow = incidentRowView('en', {
        status: 'recovering',
        step,
        reason: 'pty_frozen',
        text: '正在自动恢复（终端屏幕持续无变化）：正在续上未完成的轮次…',
      });
      expect(enRow.label).not.toContain(step);
      expect(enRow.label).toContain(enStep);
      expect(enRow.label).toContain('terminal screen stopped updating');
    }

    // Unknown snake_case step enum must not leak verbatim into Chinese label
    const unknownZh = incidentRowView('zh', {
      status: 'recovering',
      step: 'future_internal_action',
      reason: 'submitted_timeout',
    });
    expect(unknownZh.label).not.toContain('future_internal_action');
    expect(unknownZh.label).toContain('消息发出后未开始执行');

    // Resolved row with remote English text but no reason field still localizes to Chinese
    const resolvedFromEnglishText = incidentRowView('zh', {
      status: 'resolved',
      folded: false,
      text: 'Recovered from terminal screen stopped updating.',
    });
    expect(resolvedFromEnglishText.label).toBe('已自动恢复 · 终端屏幕长时间无变化');
    expect(resolvedFromEnglishText.tone).toBe('resolved');

    // Resolved row with Chinese remote text localizes cleanly to English when UI lang is en
    const resolvedFromChineseText = incidentRowView('en', {
      status: 'resolved',
      folded: false,
      text: '已从「终端屏幕持续无变化」中恢复。',
    });
    expect(resolvedFromChineseText.label).toBe('Recovered · terminal screen stopped updating');

    // Notified row with suggested profile localizes hint
    const notifiedZh = incidentRowView('zh', {
      status: 'notified',
      reason: 'upstream_timeout',
      suggestedProfile: 'backup-fast',
    });
    expect(notifiedZh.tone).toBe('alert');
    expect(notifiedZh.label).toContain('模型服务重试超时');
    expect(notifiedZh.label).toContain('建议切档：backup-fast');

    // Class fallback when reason & text are absent
    expect(localizeIncidentReason('zh', { incidentClass: 'W5' })).toBe('终端屏幕长时间无变化');
    expect(localizeIncidentReason('en', { incidentClass: 'W5' })).toBe('terminal screen stopped updating');
  });

  it('downgrades recovering incident banner once post-incident tool/thinking/assistant progress appears', () => {
    const incAtMs = 1_760_000_020_000;
    const baseIncident: LedgerEvent = {
      type: 'event',
      source: 'pm-incident',
      key: 'hc:local:t1:1:10:W5',
      incident_id: 'inc:10:W5:1760000020000',
      incident_class: 'W5',
      status: 'recovering',
      stage: 2,
      step: 'continue_turn',
      reason: 'pty_frozen',
      at_ms: incAtMs,
      text: 'Recovering (terminal screen stopped updating): resuming interrupted turn…',
    };

    // 1. No progress yet (turn still submitted / zero steps) -> stays recovering
    const stillSubmitted = timeline([baseIncident], [], {
      name: 'pm-demo',
      project: 'demo',
      repo: '/tmp/demo',
      turn2: {
        turn: { phase: 'submitted', health: 'ok', started_ms: incAtMs + 500, evidence: { step: { count: 0 } } },
        incident: { status: 'recovering', awaiting_verify: 'continue_turn' },
      },
    }, { lang: 'zh' }).filter((b) => b.kind === 'incident');
    expect(stillSubmitted).toHaveLength(1);
    if (stillSubmitted[0]?.kind === 'incident') {
      expect(stillSubmitted[0].tone).toBe('recovering');
      expect(stillSubmitted[0].resumed).toBeFalsy();
      expect(stillSubmitted[0].label).toContain('正在自动恢复');
    }

    // 2. Stale turn timestamps BEFORE incident -> does NOT falsely downgrade
    expect(
      detectLiveProgressAfterIncident(
        { phase: 'working', started_ms: incAtMs - 60_000, last_activity_ms: incAtMs - 5_000, activity: { kind: 'tool', tool: 'Bash', steps: 2 } },
        null,
        incAtMs,
      ),
    ).toBe('none');

    // 3. Recovery turn running a tool call after incident -> downgrades to non-spinning resumed state
    const liveToolBlocks = timeline([baseIncident], [], {
      name: 'pm-demo',
      project: 'demo',
      repo: '/tmp/demo',
      turn2: {
        turn: {
          phase: 'tool',
          health: 'ok',
          started_ms: incAtMs + 1_000,
          last_progress_ms: incAtMs + 3_000,
          activity: { kind: 'tool', tool: 'Bash', summary: 'git status', since_ms: incAtMs + 2_500 },
          evidence: { step: { count: 2, last_ms: incAtMs + 3_000 } },
        },
        incident: { status: 'recovering', awaiting_verify: 'turn_outcome' },
      },
    }, { lang: 'zh' }).filter((b) => b.kind === 'incident');
    expect(liveToolBlocks).toHaveLength(1);
    if (liveToolBlocks[0]?.kind === 'incident') {
      expect(liveToolBlocks[0].tone).toBe('resumed');
      expect(liveToolBlocks[0].resumed).toBe(true);
      expect(liveToolBlocks[0].label).toBe('已重新拉起，正在处理 · 终端屏幕长时间无变化');
    }

    // 4. Recovery turn thinking after incident (en locale) -> downgrades to en resumed label
    const liveThinkingBlocks = timeline([baseIncident], [], {
      name: 'pm-demo',
      project: 'demo',
      repo: '/tmp/demo',
      turn2: {
        turn: {
          phase: 'generating',
          health: 'ok',
          started_ms: incAtMs + 1_000,
          last_progress_ms: incAtMs + 25_000,
          activity: { kind: 'generate' },
          evidence: { step: { count: 5, last_ms: incAtMs + 15_000 } },
        },
        incident: { status: 'recovering', awaiting_verify: 'turn_outcome' },
      },
    }, { lang: 'en' }).filter((b) => b.kind === 'incident');
    expect(liveThinkingBlocks).toHaveLength(1);
    if (liveThinkingBlocks[0]?.kind === 'incident') {
      expect(liveThinkingBlocks[0].tone).toBe('resumed');
      expect(liveThinkingBlocks[0].label).toBe('Resumed, working now · terminal screen stopped updating');
    }

    // 5. Subsequent stream progress (thread/tool/thinking event after incident) downgrades even without live turn2
    const streamProgressBlocks = timeline(
      [
        baseIncident,
        { type: 'thread', task: 'task-1', status: 'in_progress', at_ms: incAtMs + 4_000, text: 'checking status' },
      ],
      [{ id: 'task-1', pm: 'pm-demo', title: 'Check status', status: 'in_progress' }],
      null,
      { lang: 'zh' },
    ).filter((b) => b.kind === 'incident');
    expect(streamProgressBlocks).toHaveLength(1);
    if (streamProgressBlocks[0]?.kind === 'incident') {
      expect(streamProgressBlocks[0].tone).toBe('resumed');
      expect(streamProgressBlocks[0].resumed).toBe(true);
    }

    // 6. Subsequent PM reply after recovering incident collapses calmly to muted folded state
    const repliedBlocks = timeline(
      [
        baseIncident,
        { type: 'pm', at_ms: incAtMs + 20_000, text: 'Here is the updated deployment plan.' },
      ],
      [],
      null,
      { lang: 'zh' },
    ).filter((b) => b.kind === 'incident');
    expect(repliedBlocks).toHaveLength(1);
    if (repliedBlocks[0]?.kind === 'incident') {
      expect(repliedBlocks[0].tone).toBe('muted');
      expect(repliedBlocks[0].folded).toBe(true);
      expect(repliedBlocks[0].label).toBe('已自动恢复 · 终端屏幕长时间无变化');
    }

    // 7. A user message alone after recovering incident does NOT falsely downgrade
    const userOnlyBlocks = timeline(
      [
        baseIncident,
        { type: 'user', at_ms: incAtMs + 5_000, text: 'Any update?' },
      ],
      [],
      null,
      { lang: 'zh' },
    ).filter((b) => b.kind === 'incident');
    expect(userOnlyBlocks).toHaveLength(1);
    if (userOnlyBlocks[0]?.kind === 'incident') {
      expect(userOnlyBlocks[0].tone).toBe('recovering');
    }
  });

  it('strips leaked leading #env_ lines and inline/trailing internal protocol tails without harming normal brackets', () => {
    const leakedSupervisor =
      '#env_01a255fb9596_5fcdf347\n' +
      '拉取远端更新并一起部署最新版本[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] ' +
      'The previous turn was interrupted before replying (reason: terminal screen stopped updating). ' +
      'The user\'s message has not been answered yet: "拉取远端更新并一起部署最新版本". ' +
      'First run `pm.py status` to check what actions are already done, then continue replying without repeating completed actions.';
    expect(stripUserMessageEnvelope(leakedSupervisor)).toBe('拉取远端更新并一起部署最新版本');

    const paddedEnvAndDeliver =
      '  #env_01a255fb9596_5fcdf347  \n\n' +
      'Deploy latest build[from pm.py deliver #env_01a2208260c6_55e4abef] 1 event(s) (0-50)\n1. task done';
    expect(stripUserMessageEnvelope(paddedEnvAndDeliver)).toBe('Deploy latest build');

    const piggybackDeliver =
      'Check status\n\n[from pm.py deliver] 2 event(s) (10-120) #env_01a2208260c6_55e4abef\n1. worker review';
    expect(stripUserMessageEnvelope(piggybackDeliver)).toBe('Check status');

    // Normal user messages containing ordinary square brackets, non-anchor #env_ tokens,
    // or prose discussing literal `[from pm.py supervisor]` / `[from pm.py deliver]` remain untouched.
    const normalBrackets = '请保留 [方括号] 和 [TODO] 标记，以及 [1] 第一项 [from alice] 说明';
    expect(stripUserMessageEnvelope(normalBrackets)).toBe(normalBrackets);
    expect(stripUserMessageEnvelope('请检查 #env_dev 和 #env_123 配置')).toBe(
      '请检查 #env_dev 和 #env_123 配置',
    );
    const literalSupervisorProse = '为什么我看到 [from pm.py supervisor] 这种提示？另外请顺便看下日志';
    expect(stripUserMessageEnvelope(literalSupervisorProse)).toBe(literalSupervisorProse);
    const literalDeliverProse = '不要截断 [from pm.py deliver] 这段说明，后面还有正文';
    expect(stripUserMessageEnvelope(literalDeliverProse)).toBe(literalDeliverProse);

    // Glued multi-message double `#env_` cases (leading + inline/trailing, with or without newlines).
    const doubleEnvGlued =
      '#env_01a256009cb1_fc677be5\n' +
      '第一句内容#env_01a25600f4a5_d9f3c022\n' +
      '第二句内容';
    expect(stripUserMessageEnvelope(doubleEnvGlued)).toBe('第一句内容\n第二句内容');
    expect(
      stripUserMessageEnvelope('第一句内容#env_01a25600f4a5_d9f3c022第二句内容'),
    ).toBe('第一句内容\n第二句内容');
    expect(
      stripUserMessageEnvelope('第一句内容\n\n#env_01a25600f4a5_d9f3c022\n\n第二句内容'),
    ).toBe('第一句内容\n第二句内容');
    expect(
      stripUserMessageEnvelope('#env_01a256009cb1_fc677be5\n#env_01a25600f4a5_d9f3c022\n第一句内容#env_01a25601aabb_11223344'),
    ).toBe('第一句内容');
    expect(
      stripUserMessageEnvelope(
        `${doubleEnvGlued}[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] The previous turn was interrupted.`,
      ),
    ).toBe('第一句内容\n第二句内容');

    // Pure supervisor / deliver / bare #env_ injections strip to empty.
    expect(
      stripUserMessageEnvelope(
        '[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] The previous turn was interrupted before replying.',
      ),
    ).toBe('');
    expect(
      stripUserMessageEnvelope(
        '#env_01a255fb9596_5fcdf347\n[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] 上一轮在答复之前中断了。',
      ),
    ).toBe('');
    expect(
      stripUserMessageEnvelope('[from pm.py deliver] 1 event(s) (0-50) #env_01a2208260c6_55e4abef\n1. done'),
    ).toBe('');
    expect(stripUserMessageEnvelope('  #env_01a255fb9596_5fcdf347  \n#env_01a25600f4a5_d9f3c022')).toBe('');

    // Timeline renders sanitized user text/rawText and filters pure supervisor/deliver user events (including orphan day dividers).
    const events: LedgerEvent[] = [
      {
        type: 'user',
        at: '2026-11-27 23:50:00',
        text: '[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] The previous turn was interrupted before replying.',
      },
      {
        type: 'user',
        at: '2026-11-28 10:00:00',
        text: leakedSupervisor,
      },
      {
        type: 'user',
        at: '2026-11-28 10:01:00',
        text: '[from pm.py deliver] 1 event(s) (0-50) #env_01a2208260c6_55e4abef\n1. worker done',
      },
      {
        type: 'user',
        at: '2026-11-28 10:02:00',
        text: normalBrackets,
      },
      {
        type: 'user',
        at: '2026-11-28 10:03:00',
        text: doubleEnvGlued,
      },
    ];
    const blocks = timeline(events, [], null, { today: '2026-11-28', lang: 'zh' });
    const dayBlocks = blocks.filter((b) => b.kind === 'day');
    expect(dayBlocks.map((d) => d.date)).toEqual(['2026-11-28']);

    const userBlocks = blocks.filter((b) => b.kind === 'user');
    expect(userBlocks).toHaveLength(3);
    expect(userBlocks[0].text).toBe('拉取远端更新并一起部署最新版本');
    expect(userBlocks[0].rawText).toBe('拉取远端更新并一起部署最新版本');
    expect(userBlocks[1].text).toBe(normalBrackets);
    expect(userBlocks[2].text).toBe('第一句内容\n第二句内容');
    expect(userBlocks[2].rawText).toBe('第一句内容\n第二句内容');

    // Pending send reconciliation still matches a leaked echo, settles coalesced double-#env_ echoes, and rejects pure protocol echoes.
    expect(sameMessage(leakedSupervisor, '拉取远端更新并一起部署最新版本')).toBe(true);
    expect(
      sameMessage('[from pm.py supervisor #env_01a255fdb2ef_b85bcce9] The previous turn was interrupted.', ''),
    ).toBe(false);
    const pending: PendingMessage = {
      id: 'p-leaked',
      clientMsgId: 'u-leaked-1',
      text: '拉取远端更新并一起部署最新版本',
      status: 'sending',
      sentAt: 1_700_200_000_000,
    };
    const reconciled = reconcilePendingSends(
      [pending],
      [{ type: 'user', text: leakedSupervisor, at_ms: 1_700_200_001_000 }],
      [],
      1_700_200_002_000,
    );
    expect(reconciled.settled).toEqual([pending]);
    expect(reconciled.pending).toEqual([]);

    const gluedP1: PendingMessage = {
      id: 'p-g1',
      clientMsgId: 'u-g1',
      text: '第一句内容',
      status: 'sending',
      sentAt: 1_700_200_010_000,
    };
    const gluedP2: PendingMessage = {
      id: 'p-g2',
      clientMsgId: 'u-g2',
      text: '第二句内容',
      status: 'sending',
      sentAt: 1_700_200_011_000,
    };
    const gluedReconciled = reconcilePendingSends(
      [gluedP1, gluedP2],
      [{ type: 'user', text: doubleEnvGlued, at_ms: 1_700_200_012_000 }],
      [],
      1_700_200_013_000,
    );
    expect(gluedReconciled.settled).toEqual([gluedP1, gluedP2]);
    expect(gluedReconciled.pending).toEqual([]);
  });

  it('filters standalone <hc>...</hc> internal notifications without misfiltering user prose or leaving orphan day dividers', () => {
    const internalSamples = [
      '<hc>t17m exited (exit 0). Read: hc read t17m</hc>',
      '  \n<hc>t17m exited (exit 0).\nRead: hc read t17m</hc>\n  ',
      '<hc from="t17m">worker finished</hc>',
      '<hc type="exit" pane="t17m">exited cleanly</hc>',
      '<HC>t17m exited (exit 0)</HC>',
      '<hc>t17m exited (exit 0)</hc>\n<hc>t18a exited (exit 0)</hc>',
    ];

    for (const sample of internalSamples) {
      expect(isInternalHcNotification(sample), sample).toBe(true);
      expect(stripUserMessageEnvelope(sample), sample).toBe('');
    }
    expect(
      stripUserMessageEnvelope('#env_01a256009cb1_fc677be5\n<hc>t17m exited (exit 0). Read: hc read t17m</hc>'),
    ).toBe('');

    const preservedUserSamples = [
      '为什么 <hc>t17m exited (exit 0). Read: hc read t17m</hc> 会出现在对话气泡里？',
      '<hc>t17m exited</hc> 为什么会被当成用户消息？',
      '<hc>a</hc> 和 <hc>b</hc> 为什么都漏出来了？',
      '请检查 <hc> 标签过滤逻辑',
      '<hc>未闭合的标签示例',
      '<hcard>normal xml-like tag</hcard>',
      '普通用户消息',
    ];

    for (const sample of preservedUserSamples) {
      expect(isInternalHcNotification(sample), sample).toBe(false);
      expect(stripUserMessageEnvelope(sample), sample).toBe(sample);
    }

    const events: LedgerEvent[] = [
      {
        type: 'user',
        at: '2026-11-26 23:55:00',
        text: '<hc>t17m exited (exit 0). Read: hc read t17m</hc>',
      },
      {
        type: 'user',
        at: '2026-11-27 08:10:00',
        text: '  <hc from="t18b">worker finished</hc>  ',
      },
      {
        type: 'user',
        at: '2026-11-28 10:00:00',
        text: '为什么 <hc>t17m exited (exit 0). Read: hc read t17m</hc> 会出现在对话里？',
      },
      {
        type: 'user',
        at: '2026-11-28 10:01:00',
        text: '<hc>t19c exited (exit 0). Read: hc read t19c</hc>',
      },
      {
        type: 'pm',
        at: '2026-11-28 10:02:00',
        text: '已定位到裸标签过滤遗漏。',
      },
    ];

    const blocks = timeline(events, [], null, { today: '2026-11-28', lang: 'zh' });
    const days = blocks.filter((b) => b.kind === 'day');
    expect(days.map((d) => d.date)).toEqual(['2026-11-28']);

    const userBlocks = blocks.filter((b) => b.kind === 'user');
    expect(userBlocks).toHaveLength(1);
    expect(userBlocks[0].text).toBe('为什么 <hc>t17m exited (exit 0). Read: hc read t17m</hc> 会出现在对话里？');

    // Internal <hc> echo must never settle a pending send.
    expect(sameMessage('<hc>t17m exited (exit 0). Read: hc read t17m</hc>', '')).toBe(false);
  });

  it('classifies historical and structured seat-reload upgrade notices into localized system_notice blocks', () => {
    const historicalEn = 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.';
    const historicalZh = 'PM 座位已平滑重载（code_upgrade），并无损续接原会话。';
    const legacyUpgrade =
      'PM seat upgraded from legacy hc:t1 to hc:t2 with updated pmlib/env; resumed session sess-42.';
    const normalProseMentioningReload =
      '刚才对话里出现了 PM seat reloaded smoothly (code_upgrade) and resumed the active session.，我们改成灰色系统条。';
    const swapNotice = 'PM session swapped; taken over from the ledger.';

    expect(isSeatReloadNoticeText(historicalEn)).toBe(true);
    expect(isSeatReloadNoticeText(historicalZh)).toBe(true);
    expect(isSeatReloadNoticeText(legacyUpgrade)).toBe(true);
    expect(isSeatReloadNoticeText(normalProseMentioningReload)).toBe(false);
    expect(isSeatReloadNoticeText(swapNotice)).toBe(false);

    const structuredEvents: LedgerEvent[] = [
      {
        type: 'event',
        source: 'seat-reload',
        event: 'seat_reloaded',
        reason: 'code_upgrade',
        session_id: 'sess-1',
        by: 'hc:t1',
        wake: false,
        notice: true,
        text: historicalEn,
      },
      {
        type: 'event',
        source: 'pm-seat',
        event: 'seat_reloaded',
        reason: 'code_upgrade',
        text: historicalEn,
      },
      {
        type: 'event',
        source: 'pm-seat',
        kind: 'seat_reload',
        reason: 'code_upgrade',
      },
      {
        type: 'system',
        subtype: 'seat_reloaded',
        reason: 'code_upgrade',
      },
      {
        type: 'notice',
        source: 'seat',
        reason: 'code_upgrade',
      },
      {
        type: 'event',
        source: 'pm-seat-reload',
      },
      {
        type: 'pm',
        notice: true,
        text: historicalEn,
      },
      {
        type: 'pm',
        text: historicalEn,
      },
    ];

    for (const ev of structuredEvents) {
      expect(isSeatReloadNoticeEvent(ev), JSON.stringify(ev)).toBe(true);
      expect(isPmReplyEvent(ev), JSON.stringify(ev)).toBe(false);
    }

    expect(parseSeatReloadNoticeEvent({ type: 'pm', text: historicalEn })).toEqual({
      matched: true,
      reason: 'code_upgrade',
    });

    // Non-seat-reload events must never be misclassified.
    const nonReloadEvents: LedgerEvent[] = [
      { type: 'pm', text: normalProseMentioningReload },
      { type: 'pm', notice: true, text: swapNotice },
      { type: 'event', source: 'pm-incident', incident_id: 'inc-1', status: 'resolved', text: 'recovered' },
      { type: 'event', source: 'external:scheduler', reason: 'code_upgrade', text: 'tick' },
      { type: 'user', text: historicalEn },
    ];
    for (const ev of nonReloadEvents) {
      expect(isSeatReloadNoticeEvent(ev), JSON.stringify(ev)).toBe(false);
    }
    expect(isPmReplyEvent({ type: 'pm', text: normalProseMentioningReload })).toBe(true);

    expect(localizeSeatReloadNotice('zh')).toBe('席位已平滑升级并恢复会话');
    expect(localizeSeatReloadNotice('en')).toBe('Seat upgraded smoothly and resumed session');

    const longReply = `${'这是一段很长的历史回复正文。'.repeat(25)}\n\n第二段详细说明。`;
    const events: LedgerEvent[] = [
      { type: 'user', at: '2026-12-09 10:00:00', text: '帮我检查状态' },
      { type: 'pm', at: '2026-12-09 10:01:00', text: longReply },
      { type: 'pm', at: '2026-12-09 10:02:00', by: 'hc:t1', notice: true, text: historicalEn },
      {
        type: 'event',
        at: '2026-12-09 10:03:00',
        source: 'pm-seat',
        kind: 'seat_reload',
        reason: 'code_upgrade',
      },
      { type: 'pm', at: '2026-12-09 10:04:00', text: normalProseMentioningReload },
    ];

    const zhBlocks = timeline(events, [], null, { today: '2026-12-09', lang: 'zh' });
    const zhNotices = zhBlocks.filter((b) => b.kind === 'system_notice');
    expect(zhNotices).toHaveLength(2);
    expect(zhNotices.every((n) => n.kind === 'system_notice' && n.noticeKind === 'seat_reloaded')).toBe(true);
    expect(zhNotices.map((n) => (n.kind === 'system_notice' ? n.label : ''))).toEqual([
      '席位已平滑升级并恢复会话',
      '席位已平滑升级并恢复会话',
    ]);

    const zhTurns = buildConversationTurns(zhBlocks);
    expect(zhTurns).toHaveLength(2);
    expect(zhTurns[0].reply?.text).toBe(longReply);
    expect(zhTurns[1].reply?.text).toBe(normalProseMentioningReload);

    // When a seat reload notice is the final event after a long PM reply, that PM reply remains newestReply (unfolded).
    const trailingReloadBlocks = timeline(events.slice(0, 3), [], null, { today: '2026-12-09', lang: 'en' });
    const enNotices = trailingReloadBlocks.filter((b) => b.kind === 'system_notice');
    expect(enNotices).toHaveLength(1);
    expect(enNotices[0].kind === 'system_notice' && enNotices[0].label).toBe(
      'Seat upgraded smoothly and resumed session',
    );
    const trailingTurns = buildConversationTurns(trailingReloadBlocks);
    expect(trailingTurns).toHaveLength(1);
    expect(trailingTurns[0].reply?.folded).toBe(false);
    expect(newestReply(trailingReloadBlocks)).toBe(trailingTurns[0].reply?.key);
  });

  it('threadQuestion recovers options, notes, and recommended_index from raw events when task.options is omitted', () => {
    const taskWithoutOptions: TaskRecord = {
      id: 'vps/cache-choice',
      sourceId: 'cache-choice',
      title: 'Cache backend selection',
      status: 'blocked',
      pm: 'vps/pm-demo',
      latest: 'status=blocked; Local daemon uses SQLite while remote workers expect Redis. Which backend should we default to?',
    };
    const events: LedgerEvent[] = [
      {
        type: 'thread',
        at: '2026-12-12 22:50:00',
        task: 'cache-choice',
        status: 'blocked',
        options: ['Old option 1', 'Old option 2'],
        recommended: true,
        text: 'status=blocked; Earlier question before work resumed',
      },
      {
        type: 'thread',
        at: '2026-12-12 22:55:00',
        task: 'cache-choice',
        status: 'in_progress',
        text: 'resumed work',
      },
      {
        type: 'thread',
        at: '2026-12-12 23:00:00',
        task: 'cache-choice',
        status: 'blocked',
        text: 'status=blocked; Worker hit a config conflict.',
      },
      {
        type: 'thread',
        at: '2026-12-12 23:01:00',
        task: 'cache-choice',
        status: 'blocked',
        text: 'status=blocked; Local daemon uses SQLite while remote workers expect Redis. Which backend should we default to?',
        options: ['Keep SQLite only', 'Default to Redis cluster', 'Hybrid local + remote'],
        option_notes: ['Zero extra infra', 'Shared across all nodes', 'Adds sync complexity'],
        recommended: true,
        recommended_index: 1,
      },
    ];

    const recovered = threadQuestion(taskWithoutOptions, [], events);
    expect(recovered).toBeTruthy();
    expect(recovered?.options).toEqual(['Keep SQLite only', 'Default to Redis cluster', 'Hybrid local + remote']);
    expect(recovered?.optionNotes).toEqual(['Zero extra infra', 'Shared across all nodes', 'Adds sync complexity']);
    expect(recovered?.recommended).toBe(true);
    expect(recovered?.recommendedIndex).toBe(1);

    // Must not leak stale options from an earlier blocked round once a newer non-blocked transition occurred
    const eventsAfterResume: LedgerEvent[] = [
      events[0],
      events[1],
      {
        type: 'thread',
        at: '2026-12-12 23:10:00',
        task: 'cache-choice',
        status: 'blocked',
        text: 'status=blocked; Please reply with the target region:',
      },
    ];
    const openEnded = threadQuestion(taskWithoutOptions, [], eventsAfterResume);
    expect(openEnded?.options).toEqual([]);
    expect(openEnded?.text).toBe('Please reply with the target region:');

    // Must also stop at the newest blocked event within the SAME blocked window when it
    // carries neither options nor a `status=blocked` prefix (never falling back to older options)
    const sameBlockedWindowEvents: LedgerEvent[] = [
      {
        type: 'thread',
        at: '2026-12-12 23:01:00',
        task: 'cache-choice',
        status: 'blocked',
        text: 'status=blocked; Choose A or B?',
        options: ['Stale Option A', 'Stale Option B'],
        option_notes: ['Old note A', 'Old note B'],
        recommended: true,
      },
      {
        type: 'thread',
        at: '2026-12-12 23:05:00',
        task: 'cache-choice',
        status: 'blocked',
        text: 'Follow-up note: requirements changed, please reply directly with the target endpoint.',
      },
    ];
    const followUpTask: TaskRecord = {
      ...taskWithoutOptions,
      latest: 'Follow-up note: requirements changed, please reply directly with the target endpoint.',
    };
    const sameWindowResult = threadQuestion(followUpTask, [], sameBlockedWindowEvents);
    expect(sameWindowResult).toBeTruthy();
    expect(sameWindowResult?.options).toEqual([]);
    expect(sameWindowResult?.optionNotes).toEqual([]);
    expect(sameWindowResult?.recommended).toBe(false);
    expect(sameWindowResult?.recommendedIndex).toBe(-1);
    expect(sameWindowResult?.text).toBe(
      'Follow-up note: requirements changed, please reply directly with the target endpoint.',
    );

    // Direct `type: "question"` events also preserve non-zero `recommended_index`
    const qBlocks = timeline(
      [
        {
          type: 'question',
          at: '2026-12-12 23:15:00',
          task: 'q-rec-idx',
          title: 'Deploy target',
          text: 'Pick target',
          options: ['Staging', 'Production'],
          option_notes: ['Fast preview', 'Live traffic'],
          recommended: true,
          recommended_index: 1,
        },
      ],
      [],
      null,
    );
    const qTurn = buildConversationTurns(qBlocks)[0];
    const qAct = qTurn?.activities.find((a) => a.kind === 'question');
    expect(qAct?.kind === 'question' && qAct.recommendedIndex).toBe(1);
  });

  it('splitQuestionPrompt cleanly separates background context from the trailing core question in zh and en', () => {
    const zhSample =
      '核对发现 #102 规格文档要求仅保留本机存储，但当前 app.config 与默认构建指向远端网关。请确认 #102 的默认范围：';
    expect(splitQuestionPrompt(zhSample)).toEqual({
      context: '核对发现 #102 规格文档要求仅保留本机存储，但当前 app.config 与默认构建指向远端网关。',
      prompt: '请确认 #102 的默认范围：',
    });

    const enSample =
      'The local daemon defaults to SQLite (e.g. demo.db) while remote workers expect Redis. Which backend should we default to?';
    expect(splitQuestionPrompt(enSample)).toEqual({
      context: 'The local daemon defaults to SQLite (e.g. demo.db) while remote workers expect Redis.',
      prompt: 'Which backend should we default to?',
    });

    const multiPara =
      'Step 1 passed unit checks.\nStep 2 failed due to missing signing key.\n\nShould we skip signing for local preview builds?';
    expect(splitQuestionPrompt(multiPara)).toEqual({
      context: 'Step 1 passed unit checks.\nStep 2 failed due to missing signing key.',
      prompt: 'Should we skip signing for local preview builds?',
    });

    expect(splitQuestionPrompt('Postgres or SQLite for the cache?')).toEqual({
      context: '',
      prompt: 'Postgres or SQLite for the cache?',
    });

    const withCodeFence = '```ts\nconst ok = true;\n```\n\nContinue?';
    expect(splitQuestionPrompt(withCodeFence)).toEqual({
      context: '```ts\nconst ok = true;\n```',
      prompt: 'Continue?',
    });
  });

  it('clears bell count and stops immediately when a blocked task transitions to paused in conversation events before pmState catches up, ignoring stale counts and 24h reminders', () => {
    const pm: PmRecord = {
      name: 'pm-orbit',
      slug: 'orbit',
      project: 'orbit',
      repo: '/workspace/orbit',
      pane: 'hc:t1',
      status: 'done',
      counts: { working: 1, waiting: 2, review: 3, proposed: 0, merged_today: 0 },
    };

    const staleTasks: TaskRecord[] = [
      {
        id: 't-keep-blocked',
        number: 101,
        pm: 'pm-orbit',
        title: 'Choose branch strategy',
        status: 'blocked',
        updated: '2026-12-12 10:00',
        asked_at: '2026-12-12 10:00',
        latest: 'status=blocked; Which branch should we target?',
      },
      {
        id: 't-paused-now',
        number: 102,
        pm: 'pm-orbit',
        title: 'Build signing package',
        status: 'blocked',
        updated: '2026-12-14 11:38',
        asked_at: '2026-12-14 11:38',
        latest: 'status=blocked; Signing profile expired',
      },
      {
        id: 't-cleanup-only',
        number: 103,
        pm: 'pm-orbit',
        title: 'Cleanup worktree',
        status: 'blocked',
        cleanup: true,
        updated: '2026-12-14 10:00',
      },
      {
        id: 't-in-review',
        number: 104,
        pm: 'pm-orbit',
        title: 'Audit theme tokens',
        status: 'review',
        updated: '2026-12-14 11:00',
      },
    ];

    const events: LedgerEvent[] = [
      {
        type: 'thread',
        at: '2026-12-12 10:00:10',
        by: 'hc:t1',
        task: 't-keep-blocked',
        status: 'blocked',
        title: 'Choose branch strategy',
        text: 'status=blocked; Which branch should we target?',
        options: ['Local branch', 'Feature branch'],
      },
      {
        type: 'reminder',
        source: 'outbox',
        topic: 'stale',
        card: 'oc-stale-001',
        event_key: 'outbox:orbit:oc-stale-001',
        at: '2026-12-14 09:00:00',
        title: '2 items waiting on you for 24h+',
        items: [
          { item: 'task:t-keep-blocked', kind: 'pending_confirmation', title: 'Choose branch strategy', idle_h: 33 },
        ],
      },
      {
        type: 'thread',
        at: '2026-12-14 11:38:12',
        by: 'hc:t1',
        task: 't-paused-now',
        status: 'blocked',
        title: 'Build signing package',
        text: 'status=blocked; Signing profile expired',
        options: ['Renew locally', 'Skip device build'],
      },
      {
        type: 'thread',
        at: '2026-12-14 11:55:22',
        by: 'hc:t1',
        task: 't-paused-now',
        status: 'paused',
        title: 'Build signing package',
        text: 'status=paused; Paused until signing profile is renewed',
      },
    ];

    const blocks = timeline(events, staleTasks, pm, { today: '2026-12-14', lang: 'en' });
    const qCards = buildConversationTurns(blocks).flatMap((turn) =>
      turn.activities.filter((a) => a.kind === 'question'),
    );
    const keepCard = qCards.find((q) => q.task === 't-keep-blocked');
    const pausedCard = qCards.find((q) => q.task === 't-paused-now');
    expect(keepCard?.open).toBe(true);
    expect(pausedCard?.open).toBe(false);

    const resolved = resolvedTasksFromBlocks(blocks);
    expect(resolved.has('t-paused-now')).toBe(true);
    expect(resolved.has('t-keep-blocked')).toBe(false);

    // Even while `pm.counts.waiting` is stale (2) and `staleTasks` still lists `t-paused-now` as blocked,
    // bell count and bell stops drop immediately to 1 (`t-keep-blocked`) and exclude reminders/cleanup/review.
    expect(bellCount(pm, staleTasks, blocks)).toBe(1);
    expect(bellCount(pm, staleTasks, events)).toBe(1);
    expect(bellStops(blocks, staleTasks, pm).map((s) => s.task)).toEqual(['t-keep-blocked']);

    // Once `tasks` refreshes `t-paused-now` to `paused`, stale `pm.counts.waiting = 2` still cannot inflate the bell.
    const refreshedTasks: TaskRecord[] = staleTasks.map((tk) =>
      tk.id === 't-paused-now' ? { ...tk, status: 'paused', updated: '2026-12-14 11:55' } : tk,
    );
    expect(bellCount(pm, refreshedTasks, blocks)).toBe(1);
    expect(bellCount(pm, refreshedTasks, new Set())).toBe(1);

    // Same-minute re-block not yet mirrored in `events` is NOT falsely cleared.
    const sameMinReblocked: TaskRecord[] = staleTasks.map((tk) =>
      tk.id === 't-paused-now'
        ? {
            ...tk,
            status: 'blocked',
            updated: '2026-12-14 11:55',
            asked_at: '2026-12-14 11:55',
            latest: 'status=blocked; New unseen follow-up question',
          }
        : tk,
    );
    const reblockedBlocks = timeline(events, sameMinReblocked, pm, { today: '2026-12-14', lang: 'en' });
    expect(bellCount(pm, sameMinReblocked, reblockedBlocks)).toBe(2);
  });

  it('keeps answered question state intact when answeredTasks and bellCount receive pre-built TimelineBlock[] alongside non-empty pending messages', () => {
    const pm: PmRecord = {
      name: 'pm-orbit',
      slug: 'orbit',
      project: 'orbit',
      repo: '/workspace/orbit',
      pane: 'hc:t1',
      status: 'idle',
      counts: { working: 0, waiting: 2, review: 0, proposed: 0, merged_today: 0 },
    };
    const tasks: TaskRecord[] = [
      {
        id: 't-one',
        number: 201,
        pm: 'pm-orbit',
        title: 'Pick storage format',
        status: 'blocked',
        updated: '2026-12-14 10:00',
      },
      {
        id: 't-two',
        number: 202,
        pm: 'pm-orbit',
        title: 'Pick retry policy',
        status: 'blocked',
        updated: '2026-12-14 10:05',
      },
    ];
    const events: LedgerEvent[] = [
      {
        type: 'question',
        at: '2026-12-14 09:50:00',
        task: 't-one',
        title: 'Pick storage format',
        text: 'Old superseded question',
        options: ['JSON', 'SQLite'],
      },
      {
        type: 'thread',
        at: '2026-12-14 10:00:00',
        by: 'hc:t1',
        task: 't-one',
        status: 'blocked',
        title: 'Pick storage format',
        text: 'status=blocked; Choose storage format',
        options: ['JSON', 'SQLite'],
      },
      {
        type: 'thread',
        at: '2026-12-14 10:05:00',
        by: 'hc:t1',
        task: 't-two',
        status: 'blocked',
        title: 'Pick retry policy',
        text: 'status=blocked; Choose retry policy',
        options: ['Exponential', 'Fixed'],
      },
    ];

    const initialBlocks = timeline(events, tasks, pm, { today: '2026-12-14' });
    const qOneCards = buildConversationTurns(initialBlocks)
      .flatMap((turn) =>
        turn.activities.filter((a) => a.kind === 'question' && a.task === 't-one'),
      )
      .filter((a) => a.kind === 'question');
    // Older `type: 'question'` card must stay closed; only newest card per task is open.
    expect(qOneCards).toHaveLength(2);
    expect(qOneCards[0].open).toBe(false);
    expect(qOneCards[1].open).toBe(true);

    // User answered t-one via questionKey AND another unrelated message is currently pending.
    const pending: PendingMessage[] = [
      {
        id: 'p-1',
        clientMsgId: 'u-p-1',
        text: 'Use SQLite',
        questionKey: qOneCards[1].key,
        status: 'received',
        sentAt: Date.now() - 1000,
      },
      {
        id: 'p-2',
        clientMsgId: 'u-p-2',
        text: 'Why is the bell showing a count?',
        status: 'sending',
        sentAt: Date.now(),
      },
    ];

    const blocksWithPending = timeline(events, tasks, pm, { today: '2026-12-14', pending });
    expect(answeredTasks(blocksWithPending, pending, tasks).has('t-one')).toBe(true);
    expect(bellCount(pm, tasks, blocksWithPending, pending)).toBe(1);
    expect(bellStops(blocksWithPending, tasks, pm, pending).map((s) => s.task)).toEqual(['t-two']);
    // Also works when caller passes pre-built blocks (without pending) + pending separately
    expect(answeredTasks(initialBlocks, pending, tasks).has('t-one')).toBe(true);
    expect(bellCount(pm, tasks, initialBlocks, pending)).toBe(1);
    expect(bellStops(initialBlocks, tasks, pm, pending).map((s) => s.task)).toEqual(['t-two']);
  });

  it('strips outermost <pasted_content> wrappers safely while preserving code blocks and prose', () => {
    const body = 'Please review these items:\n1. First item\n   - nested detail\n2. Second item';

    expect(stripUserMessageEnvelope(`<pasted_content id="a1b2">\n${body}\n</pasted_content>`)).toBe(body);
    expect(stripUserMessageEnvelope(`<pasted_content id="a1b2">\n${body}\n</pasted_content id="a1b2">`)).toBe(body);
    expect(stripUserMessageEnvelope(`<pasted_content>\n${body}\n</pasted_content>`)).toBe(body);
    expect(
      stripUserMessageEnvelope(`[Pasted text #1 +12 lines]\n<pasted_content id="c3d4">\n${body}\n</pasted_content id="c3d4">`),
    ).toBe(body);
    expect(
      stripUserMessageEnvelope(`[Image #1] <pasted_content id="e5f6">\n${body}\n</pasted_content>`),
    ).toBe(`[Image #1] ${body}`);
    expect(
      stripUserMessageEnvelope(`<pasted_content id="e5f6">\n${body}\n</pasted_content>\n\n/tmp/sample/screenshot.png`),
    ).toBe(`${body}\n\n/tmp/sample/screenshot.png`);
    expect(
      stripUserMessageEnvelope(`<pasted_content id="e5f6">\n${body}\n</pasted_content>\n/tmp/sample/screenshot.png`),
    ).toBe(`${body}\n/tmp/sample/screenshot.png`);
    expect(
      stripUserMessageEnvelope(`#env_01a256009cb1_fc677be5\n<pasted_content id="e5f6">\n${body}\n</pasted_content>`),
    ).toBe(body);
    expect(
      stripUserMessageEnvelope(`<pasted_content id="e5f6">\n#env_01a256009cb1_fc677be5\n${body}\n</pasted_content>`),
    ).toBe(body);
    expect(
      stripUserMessageEnvelope('<pasted_content id="e5f6">\n<hc>t17m exited (exit 0)</hc>\n</pasted_content>'),
    ).toBe('');
    expect(
      stripUserMessageEnvelope(
        '<pasted_content id="outer">\nCheck why <pasted_content>inner</pasted_content> appeared\n</pasted_content>',
      ),
    ).toBe('Check why <pasted_content>inner</pasted_content> appeared');
    expect(
      stripUserMessageEnvelope('<pasted_content id="p1">part one</pasted_content>\n<pasted_content id="p2">part two</pasted_content>'),
    ).toBe('part one\npart two');

    const preservedSamples = [
      '```xml\n<pasted_content id="1">sample</pasted_content>\n```',
      'Inline `<pasted_content id="1">sample</pasted_content>` mention',
      'Why did <pasted_content id="1">sample</pasted_content> show up in chat?',
      '<pasted_content>first</pasted_content> and <pasted_content>second</pasted_content>',
      '<pasted_content id="1">unclosed literal example',
      '<pasted_content_extra>keep me</pasted_content_extra>',
    ];
    for (const sample of preservedSamples) {
      expect(stripUserMessageEnvelope(sample), sample).toBe(sample);
    }
  });

  it('deduplicates <pasted_content> backflow against UI-sent user messages and pending sends while preserving attachments and delivery stage', () => {
    const attachment = '/tmp/sample/capture.png';
    const sentBody = 'Check these two points:\n1. First point\n   - detail A\n2. Second point';
    const sentWire = `${sentBody}\n\n${attachment}`;
    const pastedEchoDifferentIndent =
      '<pasted_content id="89ab">\nCheck these two points:\n1. First point\n  - detail A\n2. Second point\n</pasted_content>';

    // Pending send reconciliation matches <pasted_content> echo (with whitespace/indentation differences and stripped path).
    expect(sameMessage(pastedEchoDifferentIndent, sentWire)).toBe(true);
    expect(
      sameMessage(`${pastedEchoDifferentIndent}\n\n/tmp/sample/other.png`, sentWire),
    ).toBe(false);

    const pending: PendingMessage = {
      id: 'p-paste-1',
      clientMsgId: 'u-paste-1',
      text: sentWire,
      files: [attachment],
      status: 'delivered',
      deliveryStage: 'pmWaitingPickup',
      sentAt: 1_700_300_000_000,
    };
    const reconciled = reconcilePendingSends(
      [pending],
      [{ type: 'user', text: pastedEchoDifferentIndent, at_ms: 1_700_300_002_000 }],
      [],
      1_700_300_003_000,
    );
    expect(reconciled.settled).toEqual([pending]);
    expect(reconciled.pending).toEqual([]);

    // Timeline deduplicates consecutive backflow echo in conversation.jsonl while keeping attachments and deliveryStage.
    const events: LedgerEvent[] = [
      {
        type: 'user',
        msg_id: 'u-paste-1',
        at: '2026-12-14 23:59:58',
        text: sentWire,
      },
      {
        type: 'user',
        at: '2026-12-15 00:00:02',
        text: pastedEchoDifferentIndent,
      },
      // Standalone pasted terminal message still renders cleanly without exposed tags.
      {
        type: 'user',
        at: '2026-12-15 00:01:00',
        text: '<pasted_content id="cd34">\nStandalone terminal paste\n</pasted_content id="cd34">',
      },
      // Distinct UI sends with identical text must both be preserved.
      {
        type: 'user',
        msg_id: 'u-repeat-1',
        at: '2026-12-15 00:02:00',
        text: 'continue',
      },
      {
        type: 'user',
        msg_id: 'u-repeat-2',
        at: '2026-12-15 00:02:05',
        text: 'continue',
      },
    ];

    const blocks = timeline(events, [], null, {
      today: '2026-12-15',
      lang: 'en',
      deliveryById: new Map([['u-paste-1', 'pmWaitingPickup']]),
    });
    const userBlocks = blocks.filter((b) => b.kind === 'user');
    expect(userBlocks).toHaveLength(4);
    expect(userBlocks[0].text).toBe(sentBody);
    expect(userBlocks[0].files).toEqual([attachment]);
    expect(userBlocks[0].deliveryStage).toBe('pmWaitingPickup');
    expect(userBlocks[0].msgId).toBe('u-paste-1');
    expect(userBlocks[1].text).toBe('Standalone terminal paste');
    expect(userBlocks[1].rawText).not.toContain('<pasted_content');
    expect(userBlocks[2].text).toBe('continue');
    expect(userBlocks[3].text).toBe('continue');

    // Midnight backflow echo alone must not leave an orphan day divider when no later next-day event exists.
    const midnightOnly = timeline(events.slice(0, 2), [], null, {
      today: '2026-12-15',
      lang: 'en',
      deliveryById: new Map([['u-paste-1', 'pmWaitingPickup']]),
    });
    expect(midnightOnly.filter((b) => b.kind === 'day').map((d) => d.date)).toEqual(['2026-12-14']);
    expect(midnightOnly.filter((b) => b.kind === 'user')).toHaveLength(1);

    // Attachment-stripped untagged echo without <pasted_content> (e.g. short caption + [Image #1]) is also deduplicated,
    // while a pasted message with the same text 30 minutes later (outside the dedup window) is preserved.
    const edgeEvents: LedgerEvent[] = [
      {
        type: 'user',
        msg_id: 'u-img-1',
        at: '2026-12-15 10:00:00',
        text: `Look at this screenshot\n\n${attachment}`,
      },
      {
        type: 'user',
        at: '2026-12-15 10:00:03',
        text: '[Image #1] Look at this screenshot',
      },
      {
        type: 'user',
        at: '2026-12-15 10:30:00',
        text: '<pasted_content id="later1">\nLook at this screenshot\n</pasted_content>',
      },
    ];
    const edgeUsers = timeline(edgeEvents, [], null, {
      today: '2026-12-15',
      lang: 'en',
      deliveryById: new Map([['u-img-1', 'pmDelivered']]),
    }).filter((b) => b.kind === 'user');
    expect(edgeUsers).toHaveLength(2);
    expect(edgeUsers[0].text).toBe('Look at this screenshot');
    expect(edgeUsers[0].files).toEqual([attachment]);
    expect(edgeUsers[0].deliveryStage).toBe('pmDelivered');
    expect(edgeUsers[1].text).toBe('Look at this screenshot');
    expect(edgeUsers[1].files).toEqual([]);
  });
});
