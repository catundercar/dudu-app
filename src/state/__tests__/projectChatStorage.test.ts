import { afterEach, expect, it, vi } from 'vitest';
import tauriBridge from '../../bridge/tauri';
import { ProjectChat } from '../projectChat';
import * as storage from '../projectChatStorage';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const initial = {
  events: [{ type: 'user', offset: 10, text: 'previous message' }],
  from: 0, hasEarlier: false, offset: 10, clockOffsetMs: 0,
};

it('bounds a resumable suffix and uses the last omitted byte for backfill', () => {
  const events = Array.from({ length: 60 }, (_, i) => ({ type: 'pm', offset: i + 1, text: 'message' }));
  const tail = storage.compactTail({ ...initial, events, offset: 60 }, 1000);
  expect(tail).toEqual({ ...initial, from: 30, offset: 60, hasEarlier: true, events: events.slice(30), verifiedUntil: 1000 });
});

it('omits attachment metadata and paths, bounds long text and keeps small question cards intact', () => {
  const question = { type: 'question', text: 'Continue?', options: ['yes', 'later'] };
  const tail = storage.compactTail({ ...initial, events: [
    { type: 'user', text: 'see note\n\n/work/attachment.png', files: [{ payload: 'private' }] },
    { type: 'pm', text: 'x'.repeat(8000) }, question,
  ] }, 1000);
  expect(tail.events[0]).toEqual({ type: 'user', text: 'see note' });
  expect(tail.events[1].text).toHaveLength(2048);
  expect(tail.events[2]).toEqual(question);
  expect(tail.verifiedUntil).toBe(0);
});

it('retains visible conversation before a burst of external events and revalidates the full tail', () => {
  const external = Array.from({ length: 30 }, (_, i) => ({
    type: 'event', source: 'external:scheduler', text: 'tick', offset: i + 11,
  }));
  const tail = storage.compactTail({ ...initial, events: [...initial.events, ...external], offset: 40 }, 1000);
  expect(tail.events).toEqual(initial.events);
  expect(tail).toMatchObject({ from: 0, hasEarlier: false, verifiedUntil: 0 });
  expect(storage.compactTail({ ...initial, events: external }, 1000).events).toEqual([]);
});

it('preserves structured seat-reload system notice events and notice flags losslessly', () => {
  const reloadEvent = {
    type: 'event',
    source: 'seat-reload',
    event: 'seat_reloaded',
    reason: 'code_upgrade',
    session_id: 'sess-1',
    by: 'hc:t1',
    wake: false,
    notice: true,
    text: 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.',
    offset: 20,
  };
  const historicalNotice = {
    type: 'pm',
    notice: true,
    text: 'PM seat reloaded smoothly (code_upgrade) and resumed the active session.',
    offset: 30,
  };
  const tail = storage.compactTail(
    { ...initial, events: [...initial.events, reloadEvent, historicalNotice], offset: 30 },
    1000,
  );
  expect(tail.events).toEqual([...initial.events, reloadEvent, historicalNotice]);
  expect(tail.verifiedUntil).toBe(1000);
});

it('strips the complete attachment trailer before clipping a preview across a path boundary', () => {
  const first = '/work/attachment-a.pdf';
  const second = '/work/attachment-b.pdf';
  const body = 'x'.repeat(2046 - first.length - 3);
  const text = body + '\n\n' + first + '\n' + second;
  const tail = storage.compactTail({ ...initial, events: [{ type: 'user', text }] }, 1000);
  expect(tail.events).toEqual([{ type: 'user', text: body }]);
  expect(tail.verifiedUntil).toBe(0);
});

it.each([true, false])('shows a preview before a live reply and chooses a safe cursor (lossless=%s)', async lossless => {
  vi.stubGlobal('indexedDB', {});
  const tail = storage.compactTail(initial, lossless ? Date.now() + 10000 : 0);
  const read = vi.spyOn(storage, 'readChatTail').mockResolvedValue(tail);
  vi.spyOn(storage, 'writeChatTail').mockResolvedValue();
  let finish!: (result: unknown) => void;
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(() => new Promise(done => { finish = done; }));
  const chat = new ProjectChat('project-a', 'remote-a');
  const fetching = chat.refresh(0, true);
  await vi.waitFor(() => expect(query).toHaveBeenCalledTimes(1));
  expect(read.mock.calls[0][0]).toContain('project-a');
  expect(query.mock.calls[0][1]?.includes('--after')).toBe(lossless);
  expect(chat.getSnapshot()).toMatchObject({ events: initial.events, latestEventsReady: false });
  finish({ from: lossless ? 10 : 0, offset: 20, events: [{ type: 'pm', text: 'fresh', offset: 20 }] });
  await fetching;
  expect(chat.getSnapshot().events?.map(e => e.text)).toEqual(lossless ? ['previous message', 'fresh'] : ['fresh']);
  expect(chat.getSnapshot().latestEventsReady).toBe(true);
});

it('starts a network read with stalled storage and ignores a preview arriving after a confirmed empty response', async () => {
  vi.stubGlobal('indexedDB', {});
  vi.useFakeTimers();
  let restore!: (tail: ReturnType<typeof storage.compactTail>) => void;
  vi.spyOn(storage, 'readChatTail').mockImplementation(() => new Promise(done => { restore = done; }));
  vi.spyOn(storage, 'writeChatTail').mockResolvedValue();
  const query = vi.spyOn(tauriBridge, 'pmProjectQuery').mockResolvedValue({ events: [], offset: 0 });
  const chat = new ProjectChat('project-a', null);
  const reading = chat.refresh(0, true);
  await vi.advanceTimersByTimeAsync(35);
  await reading;
  expect(query).toHaveBeenCalledTimes(1);
  restore(storage.compactTail(initial, Date.now()));
  await Promise.resolve();
  expect(chat.getSnapshot()).toMatchObject({ events: [], latestEventsReady: true });
});
