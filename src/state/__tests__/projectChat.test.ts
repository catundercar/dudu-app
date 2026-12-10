import { afterEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../bridge/tauri';
import { ProjectChat, ProjectChatCache } from '../projectChat';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

function page(from: number, offsets: number[]) {
  return { events: offsets.map(offset => ({ type: 'pm', offset })), from,
    offset: offsets.at(-1) ?? from, earlier: from > 0 };
}

it('shares pending reads and collapses overlapping notifications to one follow-up at the new cursor', async () => {
  const first = deferred<ReturnType<typeof page>>();
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce({ ...page(500, []), turn2: { state: 'working' } });
  const chat = new ProjectChat('p', 'dev');
  const pending = chat.refresh(0, true);
  expect(chat.refresh(0, true)).toBe(pending);
  for (let i = 0; i < 5; ++i) expect(chat.refresh(i + 1)).toBe(pending);
  expect(query).toHaveBeenCalledTimes(1);
  first.resolve(page(300, [400, 500]));
  await pending;
  expect(query.mock.calls).toEqual([
    ['events', ['p', '--limit', '60'], 'dev'],
    ['events', ['p', '--after', '500', '--limit', '60'], 'dev'],
  ]);
  expect(chat.getSnapshot()).toMatchObject({ from: 300, turn2: { state: 'working' }, events: page(300, [400, 500]).events });
});

it('prepends older rows while draining multiple live pages without gaps or duplicate byte offsets', async () => {
  const older = deferred<ReturnType<typeof page>>();
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce(page(300, [400, 500]))
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce({ ...page(500, [500, 600]), more: true })
    .mockResolvedValueOnce(page(600, [700]));
  const chat = new ProjectChat('p', null);
  chat.subscribe(() => {});
  await chat.refresh();
  const back = chat.loadEarlier();
  await chat.loadEarlier();
  await chat.refresh(1);
  older.resolve(page(0, [100, 300]));
  await back;
  expect(query.mock.calls.map(([,args]) => args)).toEqual([
    ['p', '--limit', '60'], ['p', '--before', '300', '--limit', '200'],
    ['p', '--after', '500', '--limit', '60'], ['p', '--after', '600', '--limit', '60'],
  ]);
  expect(chat.getSnapshot()).toMatchObject({
    events: page(0, [100, 300, 400, 500, 600, 700]).events, from: 0, offset: 700, earlierCount: 2, hasEarlier: false,
  });
});

it('discards stale history on reset even when the replacement has the same first byte cursor', async () => {
  const older = deferred<ReturnType<typeof page>>();
  vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce(page(50, [500]))
    .mockReturnValueOnce(older.promise)
    .mockResolvedValueOnce({ ...page(50, [90]), reset: true });
  const chat = new ProjectChat('p', null);
  await chat.refresh();
  const back = chat.loadEarlier();
  await chat.refresh(1);
  older.resolve(page(0, [50]));
  await back;
  expect(chat.getSnapshot()).toMatchObject({ events: page(50, [90]).events, from: 50, offset: 90, earlierCount: 0 });
});

it('revisits a long-idle project in at most two reads and leaves the gap pageable', async () => {
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce(page(0, [100]))
    .mockResolvedValueOnce({ ...page(100, [200]), more: true })
    .mockResolvedValueOnce(page(900, [1000]));
  const chat = new ProjectChat('p', 'dev');
  chat.subscribe(() => {});
  await chat.refresh(0, true);
  await chat.refresh(5, true);
  expect(query.mock.calls.slice(1).map(([,args]) => args)).toEqual([
    ['p', '--after', '100', '--limit', '60'], ['p', '--limit', '60'],
  ]);
  expect(chat.getSnapshot()).toMatchObject({ events: page(900, [1000]).events, from: 900, hasEarlier: true });
});

it('retains cached messages on transport failure, retries and remembers an older peer without --after', async () => {
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce(page(10, [20]))
    .mockRejectedValueOnce(new Error('offline'))
    .mockRejectedValueOnce('unrecognized arguments: --after 20')
    .mockResolvedValue(page(10, [20, 30]));
  const chat = new ProjectChat('p', 'dev');
  await chat.refresh();
  await chat.refresh();
  expect(chat.getSnapshot()).toMatchObject({ readError: 'offline', offset: 20, events: page(10, [20]).events });
  await chat.refresh();
  await chat.refresh();
  expect(query.mock.calls.map(([, args]) => args?.includes('--after'))).toEqual([false, true, true, false, false]);
  expect(chat.getSnapshot()).toMatchObject({ readError: null, offset: 30, events: page(10, [20, 30]).events });
});

it('loads search and mention sources only on demand and shares them by host, project, and TTL', async () => {
  vi.useFakeTimers();
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ files: [{ path: 'notes.md' }] });
  const cache = new ProjectChatCache();
  const chat = cache.get('p', 'dev');
  expect(cache.get('p', 'dev')).toBe(chat);
  expect(cache.get('p', null)).not.toBe(chat);
  expect(new ProjectChatCache().get('p', 'dev')).not.toBe(chat);
  expect(query).not.toHaveBeenCalled();
  const loading = chat.ensureSources();
  expect(chat.ensureSources()).toBe(loading);
  await loading;
  await chat.ensureSources();
  expect(query.mock.calls).toEqual([['library', ['p'], 'dev'], ['memory', ['p'], 'dev']]);
  expect(chat.getSnapshot().memories).toEqual([{path: 'notes.md'}]);
  vi.advanceTimersByTime(60_001);
  await chat.ensureSources();
  expect(query).toHaveBeenCalledTimes(4);
});

it('bounds a live tail and uses the last evicted byte as the backward pagination anchor', async () => {
  const offsets = Array.from({ length: 205 }, (_, i) => (i + 1) * 100);
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery');
  const chat = new ProjectChat('p', null);
  for (let i = 0; i < offsets.length; i += 60) {
    query.mockResolvedValueOnce(page(offsets[i - 1] ?? 0, offsets.slice(i, i + 60)));
    await chat.refresh(i);
  }
  expect(chat.getSnapshot().events).toHaveLength(200);
  expect(chat.getSnapshot()).toMatchObject({ from: 500, hasEarlier: true });
  query.mockResolvedValueOnce(page(0, offsets.slice(0, 5)));
  await chat.loadEarlier();
  expect(query.mock.calls.at(-1)?.[1]).toEqual(['p', '--before', '500', '--limit', '200']);
  expect(chat.getSnapshot().events?.map(e => e.offset)).toEqual(offsets);
});

it('preserves paged history across overlapping legacy tails without byte offsets on individual rows', async () => {
  const events = (...seqs: number[]) => seqs.map(seq => ({ type: 'pm', seq }));
  vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce({ events: events(3, 4), from: 15, earlier: true })
    .mockResolvedValueOnce({ events: events(1, 2), from: 0 })
    .mockResolvedValueOnce({ events: events(4, 5), from: 20, earlier: true });
  const chat = new ProjectChat('p', null);
  await chat.refresh();
  await chat.loadEarlier();
  await chat.refresh();
  expect(chat.getSnapshot()).toMatchObject({ events: events(1, 2, 3, 4, 5), from: 0, hasEarlier: false });
});

it.each([true, false])('bounds a 6,000-row backlog after history was loaded (reopening=%s)', async reopening => {
  let end = 260;
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (_sub, args = []) => {
    const limit = Number(args.at(-1));
    const forward = args.includes('--after');
    const before = args.includes('--before') ? Number(args[2]) : end;
    const from = forward ? Number(args[2]) : Math.max(0, before - limit);
    const last = forward ? Math.min(from + limit, end) : before;
    return { ...page(from, Array.from({ length: last - from }, (_, i) => from + i + 1)), more: forward && last < end };
  });
  const chat = new ProjectChat('p', 'dev');
  const unsubscribe = chat.subscribe(() => {});
  await chat.refresh();
  await chat.loadEarlier();
  expect(chat.getSnapshot().events).toHaveLength(260);
  unsubscribe();
  end += 6000;
  chat.subscribe(() => {});
  query.mockClear();
  await chat.refresh(1, reopening);
  expect([query.mock.calls.length, chat.getSnapshot().events?.length]).toEqual([reopening ? 2 : 3, 60]);
  expect(chat.getSnapshot()).toMatchObject({ offset: end, from: end - 60, earlierCount: 0, hasEarlier: true });
  await chat.loadEarlier();
  expect(chat.getSnapshot().events).toHaveLength(260);
  expect(chat.getSnapshot().events?.[0].offset).toBe(end - 259);
});

it.each([false, true])('keeps an old-peer backward page across an overlapping tail refresh (older first=%s)', async olderFirst => {
  const older = deferred<ReturnType<typeof page>>();
  const tail = deferred<ReturnType<typeof page>>();
  vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce(page(200, [300, 400]))
    .mockReturnValueOnce(older.promise)
    .mockRejectedValueOnce('unrecognized arguments: --after 400')
    .mockReturnValueOnce(tail.promise);
  const chat = new ProjectChat('p', 'dev');
  await chat.refresh();
  const back = chat.loadEarlier();
  const live = chat.refresh();
  if (olderFirst) {
    older.resolve(page(0, [100, 200]));
    await back;
  }
  tail.resolve(page(300, [400, 500]));
  await live;
  if (!olderFirst) {
    older.resolve(page(0, [100, 200]));
    await back;
  }
  expect(chat.getSnapshot()).toMatchObject({
    events: page(0, [100, 200, 300, 400, 500]).events, from: 0, hasEarlier: false, offset: 500,
  });
});

it('verifies overlapping rows on a scheduled tail check and drops history from a rewritten log', async () => {
  vi.useFakeTimers();
  const original = { ...page(200, [300, 400, 500]), events: [
    { offset: 300, seq: 3, type: 'user', text: 'one' },
    { offset: 400, seq: 4, type: 'user', text: 'two' },
    { offset: 500, seq: 5, type: 'user', text: 'end' },
  ] };
  // Same file length, line endings, sequence numbers and final message.
  const replaced = { ...original, events: original.events.map(e => e.seq === 4 ? { ...e, text: 'new' } : e) };
  const slowHistory = deferred<ReturnType<typeof page>>();
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce(original)
    .mockResolvedValueOnce(page(50, [100, 200]))
    .mockResolvedValueOnce(original)
    .mockReturnValueOnce(slowHistory.promise)
    .mockResolvedValueOnce(replaced);
  const chat = new ProjectChat('p', 'dev');
  await chat.refresh();
  await chat.loadEarlier();
  const held = chat.getSnapshot().events;
  vi.advanceTimersByTime(120_000);
  await chat.refresh();
  expect(chat.getSnapshot().events).toBe(held);

  const back = chat.loadEarlier();
  vi.advanceTimersByTime(120_000);
  await chat.refresh();
  expect(query.mock.calls.at(-1)?.[1]).toEqual(['p', '--limit', '60']);
  slowHistory.resolve(page(0, [50]));
  await back;
  expect(chat.getSnapshot()).toMatchObject({ from: 200, earlierCount: 0, hasEarlier: true, events: replaced.events });
});

it('retries an unavailable window without stacking reads, then leaves a valid empty chat idle', async () => {
  const slow = deferred<ReturnType<typeof page>>();
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery')
    .mockResolvedValueOnce({})
    .mockReturnValueOnce(slow.promise);
  const chat = new ProjectChat('p', 'dev');
  await chat.refresh();
  const retry = chat.revalidateIfNeeded();
  chat.revalidateIfNeeded();
  expect(query).toHaveBeenCalledTimes(2);
  slow.resolve(page(0, []));
  await retry;
  await chat.revalidateIfNeeded();
  expect(query).toHaveBeenCalledTimes(2);
  expect(chat.getSnapshot()).toMatchObject({ events: [], offset: 0, readError: null });
});

it('retains a retryable send across project cache eviction and isolates host sessions', () => {
  const cache = new ProjectChatCache();
  const chat = cache.get('project-a', 'remote-a');
  chat.updateSends(sends => ({ ...sends, pending: [{
    id: 'message-a', clientMsgId: 'message-a', text: 'message-a', status: 'failed', sentAt: 1,
  }] }));
  for (let i = 0; i < 30; i++) cache.get(`project-${i}`, null);
  expect(cache.get('project-a', 'remote-a')).toBe(chat);
  expect(cache.get('project-a', null).getSnapshot().sends.pending).toEqual([]);
  expect(new ProjectChatCache().get('project-a', 'remote-a').getSnapshot().sends.pending).toEqual([]);
});
