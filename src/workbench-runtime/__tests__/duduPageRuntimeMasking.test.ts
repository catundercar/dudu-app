// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';

interface RuntimeApi {
  maskSecrets: (enabled: boolean) => {
    ok: boolean;
    result?: { masked: number; crossOriginFramesMasked?: number };
    error?: { code: string; message: string };
  };
}

function getRuntime(): RuntimeApi {
  return (globalThis as unknown as { __duduPageRuntime: RuntimeApi }).__duduPageRuntime;
}

function mockRect(el: Element, rect: { left: number; top: number; width: number; height: number }) {
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      x: rect.left,
      y: rect.top,
      left: rect.left,
      top: rect.top,
      right: rect.left + rect.width,
      bottom: rect.top + rect.height,
      width: rect.width,
      height: rect.height,
      toJSON: () => ({}),
    }),
  });
}

describe('dudu-page-runtime maskSecrets recursive Shadow DOM & iframe fail-closed security', () => {
  beforeAll(() => {
    const runtimePath = path.resolve(__dirname, '../dudu-page-runtime.js');
    const source = fs.readFileSync(runtimePath, 'utf8');
    // Evaluate runtime once inside jsdom global scope (same as WKContentWorld injection)
    // eslint-disable-next-line no-new-func
    new Function(source)();
  });

  afterEach(() => {
    getRuntime().maskSecrets(false);
    document.body.innerHTML = '';
  });

  it('recursively masks sensitive fields in light DOM, aria-hidden visual fields, open Shadow DOM, same-origin iframe (with border+scale), and redacts cross-origin/rotated iframes', () => {
    const rt = getRuntime();

    // 1. Light DOM password field inside an aria-hidden="true" visual container (MUST STILL BE MASKED!)
    const ariaHiddenWrap = document.createElement('div');
    ariaHiddenWrap.setAttribute('aria-hidden', 'true');
    const lightPwd = document.createElement('input');
    lightPwd.type = 'password';
    ariaHiddenWrap.appendChild(lightPwd);
    document.body.appendChild(ariaHiddenWrap);
    mockRect(ariaHiddenWrap, { left: 0, top: 0, width: 200, height: 60 });
    mockRect(lightPwd, { left: 10, top: 20, width: 120, height: 30 });

    // 2. Open Shadow DOM containing password + nested shadow DOM containing data-dudu-secret
    const shadowHost = document.createElement('div');
    document.body.appendChild(shadowHost);
    mockRect(shadowHost, { left: 0, top: 60, width: 300, height: 100 });
    const sr1 = shadowHost.attachShadow({ mode: 'open' });
    const shadowPwd = document.createElement('input');
    shadowPwd.type = 'password';
    sr1.appendChild(shadowPwd);
    mockRect(shadowPwd, { left: 20, top: 70, width: 150, height: 32 });

    const nestedHost = document.createElement('div');
    sr1.appendChild(nestedHost);
    mockRect(nestedHost, { left: 20, top: 110, width: 200, height: 40 });
    const sr2 = nestedHost.attachShadow({ mode: 'open' });
    const nestedSecret = document.createElement('span');
    nestedSecret.setAttribute('data-dudu-secret', '1');
    nestedSecret.textContent = 'sk-nested-secret';
    sr2.appendChild(nestedSecret);
    mockRect(nestedSecret, { left: 25, top: 115, width: 180, height: 24 });

    // 3. Same-origin iframe with border (10px left, 20px top) AND transform scale(2, 1.5)
    const sameOriginFrame = document.createElement('iframe');
    sameOriginFrame.style.borderLeftWidth = '10px';
    sameOriginFrame.style.borderTopWidth = '20px';
    sameOriginFrame.style.borderStyle = 'solid';
    sameOriginFrame.style.transform = 'scale(2, 1.5)';
    document.body.appendChild(sameOriginFrame);
    mockRect(sameOriginFrame, { left: 200, top: 300, width: 400, height: 200 });
    const idoc = sameOriginFrame.contentDocument!;
    const framePwd = idoc.createElement('input');
    framePwd.type = 'password';
    idoc.body.appendChild(framePwd);
    mockRect(framePwd, { left: 15, top: 25, width: 100, height: 28 });

    // 4. Rotated same-origin iframe (non-axis-aligned transform) -> fail-closed mask over entire frame
    const rotatedFrame = document.createElement('iframe');
    rotatedFrame.style.transform = 'rotate(15deg)';
    document.body.appendChild(rotatedFrame);
    mockRect(rotatedFrame, { left: 650, top: 100, width: 200, height: 120 });

    // 5. Cross-origin iframe (contentDocument getter throws SecurityError) -> fail-closed mask over entire frame
    const crossOriginFrame = document.createElement('iframe');
    crossOriginFrame.src = 'https://third-party.example.com/embed';
    document.body.appendChild(crossOriginFrame);
    mockRect(crossOriginFrame, { left: 50, top: 550, width: 320, height: 180 });
    Object.defineProperty(crossOriginFrame, 'contentDocument', {
      configurable: true,
      get() {
        throw new DOMException('Blocked a frame with origin from accessing a cross-origin frame', 'SecurityError');
      },
    });

    const res = rt.maskSecrets(true);
    expect(res.ok).toBe(true);
    expect(res.result?.masked).toBe(6);
    expect(res.result?.crossOriginFramesMasked).toBe(1);

    const masks = Array.from(document.querySelectorAll<HTMLDivElement>('[data-dudu-internal-mask="1"]'));
    expect(masks.length).toBe(6);

    // Verify aria-hidden password input WAS masked at (10, 20, 120x30)
    expect(
      masks.some((m) => m.style.left === '10px' && m.style.top === '20px' && m.style.width === '120px'),
    ).toBe(true);

    // Verify same-origin iframe password mask accounts for borderLeft=10, borderTop=20, scale(2, 1.5):
    // left = 200 + (10 + 15) * 2 = 250; top = 300 + (20 + 25) * 1.5 = 367.5; width = 100 * 2 = 200; height = 28 * 1.5 = 42
    expect(
      masks.some(
        (m) =>
          m.style.left === '250px' &&
          m.style.top === '367.5px' &&
          m.style.width === '200px' &&
          m.style.height === '42px',
      ),
    ).toBe(true);

    // Verify rotated iframe failed closed by masking entire frame bounding box
    const rotMask = masks.find(
      (m) => m.getAttribute('data-dudu-mask-reason') === 'transformed-iframe',
    );
    expect(rotMask).toBeTruthy();
    expect(rotMask!.style.left).toBe('650px');
    expect(rotMask!.style.width).toBe('200px');

    // Verify cross-origin iframe mask covers the full iframe rect with explicit reason
    const crossMask = masks.find(
      (m) => m.getAttribute('data-dudu-mask-reason') === 'cross-origin-iframe',
    );
    expect(crossMask).toBeTruthy();
    expect(crossMask!.style.left).toBe('50px');
    expect(crossMask!.style.top).toBe('550px');
    expect(crossMask!.style.width).toBe('320px');
    expect(crossMask!.style.height).toBe('180px');

    // Unmask removes every overlay cleanly
    const unmaskRes = rt.maskSecrets(false);
    expect(unmaskRes.ok).toBe(true);
    expect(unmaskRes.result?.masked).toBe(0);
    expect(document.querySelectorAll('[data-dudu-internal-mask="1"]').length).toBe(0);
  });

  it('fails closed with policy_denied when DOM nesting exceeds MAX_MASK_DEPTH instead of silently skipping', () => {
    const rt = getRuntime();
    let cur: HTMLElement = document.body;
    for (let i = 0; i < 20; i += 1) {
      const div = document.createElement('div');
      cur.appendChild(div);
      cur = div;
    }
    const deepPwd = document.createElement('input');
    deepPwd.type = 'password';
    cur.appendChild(deepPwd);
    mockRect(deepPwd, { left: 10, top: 10, width: 100, height: 24 });

    const res = rt.maskSecrets(true);
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe('policy_denied');
    expect(res.error?.message).toContain('depth');
    // Partial masks cleaned up on fail-closed error
    expect(document.querySelectorAll('[data-dudu-internal-mask="1"]').length).toBe(0);
  });

  it('fail-closed masks an entire same-origin iframe when an ancestor element has a non-axis-aligned transform (rotate/skew)', () => {
    const rt = getRuntime();

    const rotatedAncestor = document.createElement('div');
    rotatedAncestor.style.transform = 'rotate(12deg)';
    document.body.appendChild(rotatedAncestor);
    mockRect(rotatedAncestor, { left: 40, top: 60, width: 320, height: 220 });

    const frame = document.createElement('iframe');
    // Note: iframe itself has transform: none, only its ancestor is rotated!
    rotatedAncestor.appendChild(frame);
    mockRect(frame, { left: 60, top: 80, width: 260, height: 160 });
    const idoc = frame.contentDocument!;
    const pwd = idoc.createElement('input');
    pwd.type = 'password';
    idoc.body.appendChild(pwd);
    mockRect(pwd, { left: 10, top: 10, width: 100, height: 24 });

    const res = rt.maskSecrets(true);
    expect(res.ok).toBe(true);
    expect(res.result?.masked).toBe(1);

    const masks = Array.from(document.querySelectorAll<HTMLDivElement>('[data-dudu-internal-mask="1"]'));
    expect(masks.length).toBe(1);
    expect(masks[0].getAttribute('data-dudu-mask-reason')).toBe('transformed-iframe-ancestor');
    expect(masks[0].style.left).toBe('60px');
    expect(masks[0].style.top).toBe('80px');
    expect(masks[0].style.width).toBe('260px');
    expect(masks[0].style.height).toBe('160px');
  });
});
