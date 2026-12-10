// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const RUNTIME_DIR = path.resolve(__dirname, '..');
const PAGE_CONSOLE_HOOK_SRC = fs.readFileSync(
  path.join(RUNTIME_DIR, 'page-console-hook.js'),
  'utf8',
);
const PAGE_RUNTIME_SRC = fs.readFileSync(
  path.join(RUNTIME_DIR, 'dudu-page-runtime.js'),
  'utf8',
);

interface RuntimeApi {
  version: number;
  dispatch: (op: string, args?: Record<string, unknown>) => unknown;
  snapshot: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  click: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  type: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  press: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  select: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  hover: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  scroll: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  wait: (args?: Record<string, unknown>) => Promise<{ ok: boolean; result?: any; error?: any }>;
  console: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  maskSecrets: (enabled: boolean) => { ok: boolean; result?: any };
  getElementRect: (args?: Record<string, unknown>) => { ok: boolean; result?: any; error?: any };
  redactText: (raw: string) => string;
}

function installRuntimeInWindow(channel = 'dudu_wb_c_test_channel'): RuntimeApi {
  // Run page-console-hook.js and verify ZERO globals are added to window
  const beforeKeys = new Set(Object.getOwnPropertyNames(window));
  const hookCode = PAGE_CONSOLE_HOOK_SRC.replaceAll('__DUDU_CONSOLE_CHANNEL__', channel);
  new Function(hookCode)();
  const afterKeys = Object.getOwnPropertyNames(window);
  const leakedGlobals = afterKeys.filter((k) => !beforeKeys.has(k));
  expect(leakedGlobals).toEqual([]);
  expect((window as unknown as Record<string, unknown>).__TAURI_INTERNALS__).toBeUndefined();
  expect((window as unknown as Record<string, unknown>).ipc).toBeUndefined();

  // Execute isolated dudu-page-runtime.js into a fresh global scope object (simulating WKContentWorld)
  const isolatedGlobal: Record<string, unknown> = {};
  const runtimeCode = PAGE_RUNTIME_SRC.replaceAll('__DUDU_CONSOLE_CHANNEL__', channel);
  new Function('globalThis', runtimeCode)(isolatedGlobal);

  // Page window MUST NOT have __duduPageRuntime!
  expect((window as unknown as Record<string, unknown>).__duduPageRuntime).toBeUndefined();
  const api = isolatedGlobal.__duduPageRuntime as RuntimeApi;
  expect(api).toBeDefined();
  expect(api.version).toBe(1);
  return api;
}

describe('dudu-page-runtime.js & page-console-hook.js (isolated WKContentWorld contract)', () => {
  const origConsole = {
    log: console.log,
    info: console.info,
    warn: console.warn,
    error: console.error,
    debug: console.debug,
  };

  beforeEach(() => {
    console.log = origConsole.log;
    console.info = origConsole.info;
    console.warn = origConsole.warn;
    console.error = origConsole.error;
    console.debug = origConsole.debug;
    document.body.innerHTML = '';
    document.title = 'Workbench Fixture';
  });

  it('produces semantic @e1/@e2 snapshot without mutating DOM attributes and masks secrets', () => {
    const rt = installRuntimeInWindow('dudu_wb_c_snap');
    document.body.innerHTML = `
      <main>
        <h1>Sign in</h1>
        <label for="email">Email</label>
        <input id="email" type="text" value="alice@example.com" />
        <label for="pwd">Password</label>
        <input id="pwd" type="password" value="super-secret-123" />
        <input aria-label="Card" autocomplete="cc-number" value="4111-1111" />
        <input aria-label="Secret note" data-dudu-secret value="top-secret" />
        <button id="submit-btn">Continue</button>
        <button id="disabled-btn" disabled>Disabled Action</button>
        <button id="hidden-btn" style="display:none">Hidden Action</button>
      </main>
    `;

    const res = rt.snapshot();
    expect(res.ok).toBe(true);
    const { elements, tree } = res.result;

    const emailEl = elements.find((e: any) => e.name === 'Email');
    const pwdEl = elements.find((e: any) => e.name === 'Password');
    const cardEl = elements.find((e: any) => e.name === 'Card');
    const secretEl = elements.find((e: any) => e.name === 'Secret note');
    const submitEl = elements.find((e: any) => e.name === 'Continue');
    const disabledEl = elements.find((e: any) => e.name === 'Disabled Action');
    const hiddenEl = elements.find((e: any) => e.name === 'Hidden Action');

    expect(emailEl.ref).toMatch(/^@e\d+$/);
    expect(emailEl.role).toBe('textbox');
    expect(emailEl.value).toBe('alice@example.com');
    expect(pwdEl.value).toBe('[masked]');
    expect(pwdEl.masked).toBe(true);
    expect(cardEl.value).toBe('[masked]');
    expect(secretEl.value).toBe('[masked]');
    expect(submitEl.role).toBe('button');
    expect(submitEl.enabled).toBe(true);
    expect(disabledEl.enabled).toBe(false);
    expect(hiddenEl).toBeUndefined();

    // Tree never leaks password or secret text
    expect(tree).not.toContain('super-secret-123');
    expect(tree).not.toContain('4111-1111');
    expect(tree).not.toContain('top-secret');
    expect(tree).toContain('[ref=' + submitEl.ref + ']');

    // DOM elements must NOT be polluted with any ref attribute
    const btnDom = document.getElementById('submit-btn')!;
    expect(Array.from(btnDom.attributes).map((a) => a.name)).toEqual(['id']);

    // Second snapshot keeps previously issued refs stable (no renumbering)
    const res2 = rt.snapshot();
    const submitEl2 = res2.result.elements.find((e: any) => e.name === 'Continue');
    expect(submitEl2.ref).toBe(submitEl.ref);
  });

  it('traverses open Shadow DOM elements and supports click/type/select/scroll/press', () => {
    const rt = installRuntimeInWindow('dudu_wb_c_actions');
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<button id="shadow-btn">Shadow Go</button>`;
    document.body.appendChild(host);

    const form = document.createElement('form');
    form.innerHTML = `
      <input id="search" type="text" placeholder="Query" />
      <select id="env">
        <option value="dev">Development</option>
        <option value="prod">Production</option>
      </select>
      <button id="go" type="button">Run</button>
    `;
    document.body.appendChild(form);

    let shadowClicked = false;
    shadow.getElementById('shadow-btn')!.addEventListener('click', () => {
      shadowClicked = true;
    });

    const inputEvents: string[] = [];
    const searchInput = document.getElementById('search') as HTMLInputElement;
    searchInput.addEventListener('input', () => inputEvents.push('input'));
    searchInput.addEventListener('change', () => inputEvents.push('change'));

    const snap = rt.snapshot();
    const shadowRef = snap.result.elements.find((e: any) => e.name === 'Shadow Go').ref;
    const searchRef = snap.result.elements.find((e: any) => e.name === 'Query').ref;
    const selectRef = snap.result.elements.find((e: any) => e.tag === 'select').ref;

    const clickRes = rt.click({ ref: shadowRef });
    expect(clickRes.ok).toBe(true);
    expect(shadowClicked).toBe(true);

    // Also accepts ref without '@' prefix
    const typeRes = rt.type({ ref: searchRef.slice(1), text: 'hello world', clear: true });
    expect(typeRes.ok).toBe(true);
    expect(searchInput.value).toBe('hello world');
    expect(inputEvents).toEqual(['input', 'change']);

    const selRes = rt.select({ ref: selectRef, value: 'prod' });
    expect(selRes.ok).toBe(true);
    expect((document.getElementById('env') as HTMLSelectElement).value).toBe('prod');

    const keys: string[] = [];
    searchInput.addEventListener('keydown', (e) => keys.push(`${e.metaKey ? 'Meta+' : ''}${e.key}`));
    const pressRes = rt.press({ ref: searchRef, key: 'Meta+K' });
    expect(pressRes.ok).toBe(true);
    expect(keys).toEqual(['Meta+K']);

    window.scrollBy = () => {};
    window.scrollTo = () => {};
    const scrollRes = rt.scroll({ dy: 240 });
    expect(scrollRes.ok).toBe(true);
    expect(scrollRes.result.scrolled).toBe(true);
  });

  it('enforces D3 confirmation on dangerous clicks & sensitive inputs and detects stale/disabled refs', () => {
    const rt = installRuntimeInWindow('dudu_wb_c_d3');
    document.body.innerHTML = `
      <button id="del">删除项目</button>
      <button id="dis" disabled>Submit</button>
      <input id="pwd" type="password" />
      <button id="ephemeral">Temp</button>
    `;
    const snap = rt.snapshot();
    const delRef = snap.result.elements.find((e: any) => e.name === '删除项目').ref;
    const disRef = snap.result.elements.find((e: any) => e.name === 'Submit').ref;
    const pwdRef = snap.result.elements.find((e: any) => e.tag === 'input').ref;
    const ephRef = snap.result.elements.find((e: any) => e.name === 'Temp').ref;

    // Dangerous click blocked without confirmed: true
    const delBlocked = rt.click({ ref: delRef });
    expect(delBlocked.ok).toBe(false);
    expect(delBlocked.error.code).toBe('needs_confirmation');

    // Explicit confirmed: true succeeds
    const delConfirmed = rt.click({ ref: delRef, confirmed: true });
    expect(delConfirmed.ok).toBe(true);

    // Disabled button returns not_enabled
    const disRes = rt.click({ ref: disRef });
    expect(disRes.ok).toBe(false);
    expect(disRes.error.code).toBe('not_enabled');

    // Typing into password blocked without confirmed: true
    const pwdBlocked = rt.type({ ref: pwdRef, text: 'secret' });
    expect(pwdBlocked.ok).toBe(false);
    expect(pwdBlocked.error.code).toBe('needs_confirmation');

    // Detached element returns stale_ref
    document.getElementById('ephemeral')!.remove();
    const staleRes = rt.click({ ref: ephRef });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.error.code).toBe('stale_ref');
  });

  it('captures console logs via isolated channel and redacts Bearer/sk/JWT/query secrets', () => {
    const rt = installRuntimeInWindow('dudu_wb_c_console');
    console.log('ready https://api.local/cb?token=secret123&ok=1');
    console.warn('Authorization: Bearer super_secret_token_999');
    console.error('leaked sk-ant-1234567890abcdef1234 and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.abcdefghijkl');

    const all = rt.console({});
    expect(all.ok).toBe(true);
    expect(all.result.entries.length).toBeGreaterThanOrEqual(3);
    const joined = all.result.entries.map((e: any) => e.text).join('\n');
    expect(joined).not.toContain('secret123');
    expect(joined).not.toContain('super_secret_token_999');
    expect(joined).not.toContain('sk-ant-1234567890abcdef1234');
    expect(joined).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(joined).toContain('[REDACTED]');
    expect(joined).toContain('ok=1');

    // Cursor + level filtering
    const cursor = all.result.cursor;
    console.error('new error after cursor');
    const errs = rt.console({ since: cursor, level: ['error'] });
    expect(errs.ok).toBe(true);
    expect(errs.result.entries).toHaveLength(1);
    expect(errs.result.entries[0].text).toContain('new error after cursor');
  });

  it('waits asynchronously for text appearance and times out cleanly when absent', async () => {
    const rt = installRuntimeInWindow('dudu_wb_c_wait');
    setTimeout(() => {
      const p = document.createElement('p');
      p.textContent = 'Deployment finished';
      document.body.appendChild(p);
    }, 60);

    const okRes = await rt.wait({ text: 'Deployment finished', timeoutMs: 1000 });
    expect(okRes.ok).toBe(true);

    const timeoutRes = await rt.wait({ text: 'Never Appears', timeoutMs: 120 });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.error.code).toBe('timeout');
  });

  it('synchronizes host epoch + refBase across navigations and rejects stale @e1 and epoch mismatches', () => {
    const rt = installRuntimeInWindow('dudu_wb_c_epoch');
    document.body.innerHTML = `<button id="btn-a">Page A Action</button>`;

    const snapA = rt.dispatch('snapshot', { _hostEpoch: 1, _refBase: 0 }) as any;
    expect(snapA.ok).toBe(true);
    expect(snapA.result.epoch).toBe(1);
    expect(snapA.result.maxRefNum).toBe(1);
    expect(snapA.result.elements[0].ref).toBe('@e1');

    // Simulate navigation to page B with host epoch=2 and refBase=1
    document.body.innerHTML = `<button id="btn-b">Page B Action</button>`;
    let bClicked = false;
    document.getElementById('btn-b')!.addEventListener('click', () => {
      bClicked = true;
    });

    // Old @e1 from epoch 1 MUST be rejected with stale_ref before snapshot B
    const staleClick1 = rt.dispatch('click', { ref: '@e1', _hostEpoch: 2, _refBase: 1 }) as any;
    expect(staleClick1.ok).toBe(false);
    expect(staleClick1.error.code).toBe('stale_ref');
    expect(bClicked).toBe(false);

    // Snapshot B reports epoch=2 and allocates @e2 (NEVER reusing @e1!)
    const snapB = rt.dispatch('snapshot', { _hostEpoch: 2, _refBase: 1 }) as any;
    expect(snapB.ok).toBe(true);
    expect(snapB.result.epoch).toBe(2);
    expect(snapB.result.elements[0].ref).toBe('@e2');

    // Old @e1 STILL rejected even after snapshot B!
    const staleClick2 = rt.dispatch('click', { ref: '@e1', _hostEpoch: 2, _refBase: 2 }) as any;
    expect(staleClick2.ok).toBe(false);
    expect(staleClick2.error.code).toBe('stale_ref');
    expect(bClicked).toBe(false);

    // Explicit wrong epoch on @e2 rejected!
    const wrongEpoch = rt.dispatch('click', {
      ref: '@e2',
      epoch: 1,
      _hostEpoch: 2,
      _refBase: 2,
    }) as any;
    expect(wrongEpoch.ok).toBe(false);
    expect(wrongEpoch.error.code).toBe('stale_ref');
    expect(bClicked).toBe(false);

    // Valid @e2 with matching epoch=2 succeeds!
    const okClick = rt.dispatch('click', {
      ref: '@e2',
      epoch: 2,
      _hostEpoch: 2,
      _refBase: 2,
    }) as any;
    expect(okClick.ok).toBe(true);
    expect(bClicked).toBe(true);
  });
});
