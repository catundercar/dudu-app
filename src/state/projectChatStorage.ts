import type { LedgerEvent } from '../bridge/types';
import { INITIAL_EVENT_LIMIT, isSeatReloadNoticeEvent, splitMessageAttachments } from '../domain';

const MAX_PROJECTS = 12;
const MAX_MESSAGES = 30;
const MAX_TEXT = 2048;
const STORE = 'tails';
const timelineTypes = new Set(['user', 'pm', 'thread', 'question', 'decision', 'event', 'system', 'notice', 'system_notice']);
const timelineFields = new Set([
  'type', 'kind', 'at', 'at_ms', 'ts', 'tz', 'seq', 'offset', 'msg_id', 'client_msg_id',
  'task', 'number', 'title', 'status', 'quote', 'question', 'by', 'source', 'recommended',
  'recommended_index', 'key', 'incident_id', 'incident_class', 'step', 'stage', 'folded',
  'reason', 'error', 'suggested_profile',
  'notice', 'event', 'event_kind', 'subtype', 'notice_kind', 'notice_type', 'category', 'code',
  'reload_reason', 'action', 'session_id', 'wake',
]);

interface WindowData {
  events: LedgerEvent[];
  from: number;
  hasEarlier: boolean;
  offset: number | null;
  clockOffsetMs: number;
}

interface StoredTail extends WindowData {
  // Only lossless suffixes can resume a previously verified byte cursor.
  verifiedUntil: number;
}

export function compactTail(window: WindowData, verifiedUntil: number): StoredTail {
  let start = window.events.length;
  const earliest = Math.max(0, start - INITIAL_EVENT_LIMIT);
  let lossless = true;
  const events: LedgerEvent[] = [];
  while (start > earliest && events.length < MAX_MESSAGES) {
    const row = window.events[--start];
    const type = row.type ?? row.kind;
    const isSeatReloadNotice = isSeatReloadNoticeEvent(row);
    if (!type || !timelineTypes.has(type) ||
        (type === 'event' && row.source !== 'pm-incident' && !row.incident_id && !isSeatReloadNotice) ||
        ((type === 'system' || type === 'notice' || type === 'system_notice') && !isSeatReloadNotice) ||
        (type === 'thread' && !row.task)) {
      lossless = false;
      continue;
    }
    const preview: LedgerEvent = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === 'text' && typeof value === 'string') {
        const { text, files } = splitMessageAttachments(value);
        const body = files.length ? text : value;
        preview.text = body.length > MAX_TEXT ? body.slice(0, MAX_TEXT - 1) + '…' : body;
        if (preview.text !== value) lossless = false;
        continue;
      }
      if ((key === 'options' || key === 'option_notes') && Array.isArray(value) &&
          value.length <= 8 && value.every(item => typeof item === 'string' && item.length <= 256)) {
        preview[key] = value;
      } else if (timelineFields.has(key) && (typeof value === 'number' || typeof value === 'boolean' ||
          (typeof value === 'string' && value.length <= 128))) {
        preview[key] = value;
      } else {
        lossless = false;
      }
    }
    // Never offer a partial set of choices or an attachment-only empty bubble.
    if (row.options !== preview.options || row.option_notes !== preview.option_notes ||
        ((type === 'pm' || type === 'user' || type === 'decision') && !preview.text?.trim())) {
      lossless = false;
      continue;
    }
    events.push(preview);
  }
  const boundary = start ? window.events[start - 1].offset : window.from;
  return {
    events: events.reverse(), offset: window.offset, clockOffsetMs: window.clockOffsetMs,
    from: typeof boundary === 'number' ? boundary : 0, hasEarlier: start > 0 || window.hasEarlier,
    verifiedUntil: lossless && typeof boundary === 'number' ? verifiedUntil : 0,
  };
}

function isStoredTail(tail: StoredTail | undefined): tail is StoredTail {
  return !!tail && Number.isSafeInteger(tail.from) && tail.from >= 0 &&
    (tail.offset === null || Number.isSafeInteger(tail.offset)) && Number.isFinite(tail.clockOffsetMs) &&
    Number.isFinite(tail.verifiedUntil) && typeof tail.hasEarlier === 'boolean' &&
    Array.isArray(tail.events) && tail.events.length > 0 && tail.events.length <= MAX_MESSAGES &&
    tail.events.every(row => row && timelineTypes.has(row.type ?? row.kind ?? '') &&
      (row.text === undefined || (typeof row.text === 'string' && row.text.length <= MAX_TEXT)));
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  if (!database) {
    database = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('conversation-previews', 2);
      request.onupgradeneeded = () => {
        // Rebuild old previews from their source. Clipped attachment trailers
        // cannot be identified reliably in the old records.
        if (request.result.objectStoreNames.contains(STORE)) request.result.deleteObjectStore(STORE);
        request.result.createObjectStore(STORE).createIndex('used', 'used');
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); database = undefined; };
        resolve(db);
      };
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
}

export async function readChatTail(key: string): Promise<StoredTail | undefined> {
  try {
    const db = await openDatabase();
    return await new Promise<StoredTail | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      const store = tx.objectStore(STORE);
      const request = store.get(key);
      let tail: StoredTail | undefined;
      request.onsuccess = () => {
        const record = request.result;
        if (isStoredTail(record?.tail)) {
          tail = record.tail;
          store.put({ used: Date.now(), tail }, key);
        } else if (record) {
          store.delete(key);
        }
      };
      tx.oncomplete = () => resolve(tail);
      tx.onabort = () => reject(tx.error);
    });
  } catch {
    return undefined;
  }
}

export async function writeChatTail(key: string, window: WindowData, verifiedUntil: number) {
  try {
    const db = await openDatabase();
    const tail = compactTail(window, verifiedUntil);
    const store = db.transaction(STORE, 'readwrite').objectStore(STORE);
    if (!tail.events.length) {
      store.delete(key);
      return;
    }
    store.put({ used: Date.now(), tail }, key);
    // The insert and LRU eviction share a transaction across all open windows.
    const oldestFirst = store.index('used').getAllKeys();
    oldestFirst.onsuccess = () => {
      const keys = oldestFirst.result;
      for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PROJECTS))) store.delete(old);
    };
  } catch {
    // An unavailable database only disables previews for this read or write.
  }
}
