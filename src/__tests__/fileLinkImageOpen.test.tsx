// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import tauriBridge from '../bridge/tauri';
import { ProjectConversationView } from '../components/conversation/ProjectConversationView';
import {
  clearLocalImageCache,
  resolveImageSourceTarget,
} from '../components/conversation/localImageCache';
import { MobileConversationView } from '../components/mobile/MobileConversationView';
import { clearMobileWorkbenchCache } from '../components/mobile/MobileWorkbenchSheet';
import { ImageLightboxModal } from '../components/modals/ImageLightboxModal';
import { MarkdownContent } from '../components/shared/MarkdownContent';
import { SplitWorkbench } from '../components/split/SplitWorkbench';
import {
  isWritableDoc,
  normalizeDocLocation,
  parseExternalLocalFilePath,
  parseRefLink,
  resolveLocalRelativePath,
  resolveSafeLocalDiskPath,
} from '../domain';
import { AppProvider } from '../state/AppContext';

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

describe('file:// image and document links (including ~/.gemini/antigravity-cli/brain)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  beforeEach(() => {
    try {
      window.localStorage?.clear?.();
    } catch {
      /* ignore */
    }
    clearLocalImageCache();
    clearMobileWorkbenchCache();
    vi.spyOn(tauriBridge, 'appBootstrap').mockResolvedValue({
      platform: 'macos',
      homeDir: '/Users/user-a',
      ledgerHome: '/Users/user-a/.dudu',
      hcAvailable: true,
      hcPath: '/usr/local/bin/hc',
      hcVersion: '0.1.0',
      pythonPath: '/usr/bin/python3',
      pmlibAvailable: true,
      pmlibVersion: '0.1.0',
    });
    vi.spyOn(tauriBridge, 'pmRemoteStates').mockResolvedValue({});
    vi.spyOn(tauriBridge, 'hcTerminals').mockResolvedValue({ terminals: [], machines: [] });
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
  });

  it('parses file://, tilde, Windows drive, and percent-encoded paths while rejecting traversal/remote/sensitive targets', () => {
    const brainImg =
      'file:///Users/user-a/.gemini/antigravity-cli/brain/conv-1/screenshot.png';
    const brainDocFrag =
      'file:///Users/user-a/.gemini/antigravity-cli/brain/conv-1/walkthrough.md#L10-L25';
    const brainDocLine =
      'file:///Users/user-a/.gemini/antigravity-cli/brain/conv-1/plan.md:42';
    const brainTilde1 =
      'file://~/.gemini/antigravity-cli/brain/conv-1/shot.png';
    const brainTilde2 =
      'file:///~/.gemini/antigravity-cli/brain/conv-1/shot.png';
    const brainLocalhost =
      'file://localhost/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png';
    const brainWin1 =
      'file:///C:/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png';
    const brainWin2 =
      'file://C:/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png';
    const encodedChinese =
      'file:///Users/user-a/.gemini/antigravity-cli/brain/conv-1/%E6%88%AA%E5%9B%BE%201.png';
    const literalPercent =
      'file:///Users/user-a/.gemini/antigravity-cli/brain/conv-1/100%_pass.png';

    expect(parseExternalLocalFilePath(brainImg)).toBe(
      '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/screenshot.png',
    );
    expect(parseExternalLocalFilePath(brainDocFrag)).toBe(
      '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/walkthrough.md',
    );
    expect(parseExternalLocalFilePath(brainDocLine)).toBe(
      '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/plan.md',
    );
    expect(parseExternalLocalFilePath(brainTilde1)).toBe(
      '~/.gemini/antigravity-cli/brain/conv-1/shot.png',
    );
    expect(parseExternalLocalFilePath(brainTilde2)).toBe(
      '~/.gemini/antigravity-cli/brain/conv-1/shot.png',
    );
    expect(parseExternalLocalFilePath(brainLocalhost)).toBe(
      '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png',
    );
    expect(parseExternalLocalFilePath(brainWin1)).toBe(
      'C:/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png',
    );
    expect(parseExternalLocalFilePath(brainWin2)).toBe(
      'C:/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png',
    );
    expect(parseExternalLocalFilePath(encodedChinese)).toBe(
      '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/截图 1.png',
    );
    expect(parseExternalLocalFilePath(literalPercent)).toBe(
      '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/100%_pass.png',
    );

    // Reject traversal, remote file hosts, dangerous schemes, HTTP URLs, and relative paths
    expect(parseExternalLocalFilePath('file:///Users/user-a/../etc/passwd')).toBeNull();
    expect(parseExternalLocalFilePath('file://evil.host/share/secret.md')).toBeNull();
    expect(parseExternalLocalFilePath('javascript:alert(1)')).toBeNull();
    expect(parseExternalLocalFilePath('https://example.com/a.png')).toBeNull();
    expect(parseExternalLocalFilePath('docs/spec.md')).toBeNull();
    expect(parseExternalLocalFilePath('/')).toBeNull();
    expect(parseExternalLocalFilePath('~/')).toBeNull();

    // parseRefLink must NOT misclassify Windows drive or remote file:// URLs as repo-relative
    const ctx = { repo: '/Users/user-a/repos/project-a', slug: 'project-a' };
    expect(parseRefLink(brainWin2, ctx)).toBeNull();
    expect(parseRefLink('file://evil.host/share/a.md', ctx)).toBeNull();

    // `local` root preserves leading slash and is strictly read-only
    expect(
      normalizeDocLocation(
        'local',
        '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/plan.md',
      ),
    ).toEqual({
      root: 'local',
      path: '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/plan.md',
    });
    expect(isWritableDoc({ root: 'local', path: '/Users/user-a/a.md' })).toBe(false);

    // Safe local disk path blocks sensitive files & traversal
    expect(
      resolveSafeLocalDiskPath('/Users/user-a/.gemini/antigravity-cli/brain/conv-1/plan.md'),
    ).toBe('/Users/user-a/.gemini/antigravity-cli/brain/conv-1/plan.md');
    expect(
      resolveSafeLocalDiskPath('/Users/user-a/.gemini/antigravity-cli/brain/conv-1/.env'),
    ).toBeNull();
    expect(resolveSafeLocalDiskPath('/Users/user-a/.ssh/id_rsa')).toBeNull();
    expect(resolveSafeLocalDiskPath('/Users/user-a/.git/config')).toBeNull();

    // Relative links/images inside a `local` brain document preserve leading prefix
    expect(
      resolveLocalRelativePath(
        '/Users/user-a/.gemini/antigravity-cli/brain/conv-1',
        './assets/shot.png',
      ),
    ).toBe('/Users/user-a/.gemini/antigravity-cli/brain/conv-1/assets/shot.png');
    expect(
      resolveLocalRelativePath('~/.gemini/antigravity-cli/brain/conv-1', './next.md'),
    ).toBe('~/.gemini/antigravity-cli/brain/conv-1/next.md');
    expect(
      resolveImageSourceTarget('./assets/shot.png', {
        baseRoot: 'local',
        baseDir: '/Users/user-a/.gemini/antigravity-cli/brain/conv-1',
      }),
    ).toEqual({
      kind: 'local',
      path: '/Users/user-a/.gemini/antigravity-cli/brain/conv-1/assets/shot.png',
    });
    expect(resolveImageSourceTarget(brainTilde1)).toEqual({
      kind: 'local',
      path: '~/.gemini/antigravity-cli/brain/conv-1/shot.png',
    });
    expect(resolveImageSourceTarget(brainWin1)).toEqual({
      kind: 'local',
      path: 'C:/Users/user-a/.gemini/antigravity-cli/brain/conv-1/shot.png',
    });
  });

  it('Desktop: clicking file:// brain/repo image & doc links opens ImageLightboxModal and DocTabView with clear missing/denied errors', async () => {
    const brainDir = '/Users/user-a/.gemini/antigravity-cli/brain/conv-42';
    const brainImgPath = `${brainDir}/screenshot.png`;
    const repoImgPath = '/Users/user-a/repos/project-a/evidence/diagram.svg';
    const brainDocPath = `${brainDir}/walkthrough.md`;
    const brainNextPath = `${brainDir}/details.md`;
    const brainEnvPath = `${brainDir}/.env`;
    const missingImgPath = `${brainDir}/missing.png`;
    const blockedImgPath = '/Users/user-a/Desktop/outside.png';

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user-a/.dudu',
      lang: 'zh',
      pms: [
        {
          name: 'pm-project-a',
          slug: 'project-a',
          project: 'project-a',
          repo: '/Users/user-a/repos/project-a',
          conversation: '/Users/user-a/.dudu/projects/project-a/conversation.jsonl',
          status: 'done',
        },
      ],
      tasks: [],
      events: [],
    });

    const queryCalls: Array<{ sub: string; args: string[] }> = [];
    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(
      async (sub: string, args: string[] = []) => {
        queryCalls.push({ sub, args });
        if (sub === 'events') {
          return {
            events: [
              {
                seq: 1,
                type: 'pm',
                at: '2026-12-04 10:50:00',
                text: [
                  `查看截图 [screenshot.png](file://${brainImgPath})`,
                  `项目内矢量图 [diagram.svg](file://${repoImgPath})`,
                  `查看文档 [walkthrough.md](file://${brainDocPath}#L1-L20)`,
                  `敏感文件 [secret.env](file://${brainEnvPath})`,
                  `缺失图片 [missing.png](file://${missingImgPath})`,
                  `受限图片 [outside.png](file://${blockedImgPath})`,
                ].join('，'),
              },
            ],
            from: 0,
            earlier: false,
          };
        }
        return { files: [] };
      },
    );

    const readBase64Spy = vi
      .spyOn(tauriBridge, 'readLocalFileBase64')
      .mockImplementation(async (path: string) => {
        if (path === brainImgPath) {
          return {
            mime: 'image/png',
            dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            bytes: 68,
          };
        }
        if (path === repoImgPath) {
          return {
            mime: 'image/svg+xml',
            dataBase64: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8').toString('base64'),
            bytes: 45,
          };
        }
        if (path === brainDocPath) {
          return {
            mime: 'text/markdown',
            dataBase64: Buffer.from(
              `# Brain Walkthrough\n\nSee [details.md](./details.md) and ![inline](./screenshot.png).`,
              'utf8',
            ).toString('base64'),
            bytes: 80,
          };
        }
        if (path === brainNextPath) {
          return {
            mime: 'text/markdown',
            dataBase64: Buffer.from('# Nested Brain Details\n\nLoaded relative local doc.', 'utf8').toString('base64'),
            bytes: 48,
          };
        }
        if (path === missingImgPath) {
          throw new Error(`file not found: ${missingImgPath}`);
        }
        throw new Error('access denied: path is outside allowed project workspaces and ledger directories');
      });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AppProvider>
          <ProjectConversationView rightSlot={(w) => <SplitWorkbench viewWidth={w} />} />
          <ImageLightboxModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // 1. Click brain image link -> opens ImageLightboxModal and loads via readLocalFileBase64
    const imgLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('screenshot.png'),
    ) as HTMLAnchorElement;
    expect(imgLink).toBeTruthy();
    expect(imgLink.classList.contains('md-ref-link')).toBe(true);

    await act(async () => {
      imgLink.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(brainImgPath, null);
    let lightboxDialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(lightboxDialog).toBeTruthy();
    expect(lightboxDialog.querySelector('img')?.getAttribute('src')).toContain('data:image/png;base64,');

    await act(async () => {
      (lightboxDialog.querySelector('button[aria-label="关闭"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    // 1b. Click in-repo SVG image link -> opens ImageLightboxModal directly
    const repoImgLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('diagram.svg'),
    ) as HTMLAnchorElement;
    expect(repoImgLink).toBeTruthy();
    await act(async () => {
      repoImgLink.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(repoImgPath, null);
    lightboxDialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(lightboxDialog.querySelector('img')?.getAttribute('src')).toContain('data:image/svg+xml;base64,');

    await act(async () => {
      (lightboxDialog.querySelector('button[aria-label="关闭"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    // 2. Click brain doc link -> opens DocTabView via readLocalFileBase64 (NOT pmProjectQuery('file'))
    const docLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('walkthrough.md'),
    ) as HTMLAnchorElement;
    expect(docLink).toBeTruthy();
    await act(async () => {
      docLink.click();
    });
    await flushMicrotasks();

    expect(queryCalls.some((c) => c.sub === 'file')).toBe(false);
    expect(readBase64Spy).toHaveBeenCalledWith(brainDocPath, '', 1_000_000);
    expect(container.textContent).toContain('Brain Walkthrough');
    expect(container.textContent).toContain(brainDocPath);
    expect(container.textContent).not.toContain(`local/${brainDocPath}`);

    // 3. Click relative link inside the brain doc -> resolves under brainDir and loads cleanly
    const nestedLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('details.md'),
    ) as HTMLAnchorElement;
    expect(nestedLink).toBeTruthy();
    await act(async () => {
      nestedLink.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(brainNextPath, '', 1_000_000);
    expect(container.textContent).toContain('Loaded relative local doc.');

    // 4. Sensitive brain `.env` link is rejected client-side WITHOUT calling readLocalFileBase64
    readBase64Spy.mockClear();
    const envLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('secret.env'),
    ) as HTMLAnchorElement;
    expect(envLink).toBeTruthy();
    await act(async () => {
      envLink.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).not.toHaveBeenCalled();
    expect(container.textContent).toContain('安全策略禁止读取该路径');

    // 5. Missing image shows explicit `file not found` error inside ImageLightboxModal
    const missingImgLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('missing.png'),
    ) as HTMLAnchorElement;
    expect(missingImgLink).toBeTruthy();
    await act(async () => {
      missingImgLink.click();
    });
    await flushMicrotasks();

    const missingDialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(missingDialog).toBeTruthy();
    expect(missingDialog.textContent).toContain('无法加载图片预览');
    expect(missingDialog.textContent).toContain(`file not found: ${missingImgPath}`);

    await act(async () => {
      (missingDialog.querySelector('button[aria-label="关闭"]') as HTMLButtonElement).click();
    });
    await flushMicrotasks();

    // 6. Non-whitelisted image shows explicit `access denied` error + path (never silent!)
    const blockedImgLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('outside.png'),
    ) as HTMLAnchorElement;
    expect(blockedImgLink).toBeTruthy();
    await act(async () => {
      blockedImgLink.click();
    });
    await flushMicrotasks();

    const failedDialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(failedDialog).toBeTruthy();
    expect(failedDialog.textContent).toContain('无法加载图片预览');
    expect(failedDialog.textContent).toContain('access denied');
    expect(failedDialog.textContent).toContain(blockedImgPath);
  });

  it('Mobile: first tap on file:// brain doc & image links opens MobileWorkbenchSheet and ImageLightboxModal', async () => {
    const brainDocPath = '/Users/user-a/.gemini/antigravity-cli/brain/conv-mobile/plan.md';
    const brainImgPath = '/Users/user-a/.gemini/antigravity-cli/brain/conv-mobile/shot.png';

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user-a/.dudu',
      lang: 'zh',
      pms: [
        {
          name: 'pm-project-a',
          slug: 'project-a',
          project: 'project-a',
          repo: '/Users/user-a/repos/project-a',
          conversation: '/Users/user-a/.dudu/projects/project-a/conversation.jsonl',
          status: 'done',
        },
      ],
      tasks: [],
      events: [],
    });

    vi.spyOn(tauriBridge, 'pmProjectQuery').mockImplementation(async (sub: string) => {
      if (sub === 'events') {
        return {
          events: [
            {
              seq: 1,
              type: 'pm',
              at: '2026-12-04 10:55:00',
              text: `移动端测试：[plan.md](file://${brainDocPath}) 和 [shot.png](file://${brainImgPath})`,
            },
          ],
          from: 0,
          earlier: false,
        };
      }
      return { files: [] };
    });

    const readBase64Spy = vi
      .spyOn(tauriBridge, 'readLocalFileBase64')
      .mockImplementation(async (path: string) => {
        if (path === brainDocPath) {
          return {
            mime: 'text/markdown',
            dataBase64: Buffer.from('# Mobile Brain Plan\n\nOpened on first tap.', 'utf8').toString('base64'),
            bytes: 40,
          };
        }
        if (path === brainImgPath) {
          return {
            mime: 'image/png',
            dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            bytes: 68,
          };
        }
        throw new Error(`unexpected path: ${path}`);
      });

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AppProvider>
          <MobileConversationView onBackToProjects={() => {}} />
          <ImageLightboxModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    // First tap on brain doc link must immediately open MobileWorkbenchSheet and load doc
    const docLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('plan.md'),
    ) as HTMLAnchorElement;
    expect(docLink).toBeTruthy();

    await act(async () => {
      docLink.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(brainDocPath, null, 1_000_000);
    expect(container.querySelector('[data-testid="mobile-doc-reader"]')).toBeTruthy();
    expect(container.textContent).toContain('Opened on first tap.');

    // Tapping brain image link opens ImageLightboxModal
    const imgLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('shot.png'),
    ) as HTMLAnchorElement;
    expect(imgLink).toBeTruthy();

    await act(async () => {
      imgLink.click();
    });
    await flushMicrotasks();

    expect(readBase64Spy).toHaveBeenCalledWith(brainImgPath, null);
    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).toBeTruthy();
    expect(dialog.querySelector('img')?.getAttribute('src')).toContain('data:image/png;base64,');
  });

  it('Quick / pm={null}: file:// links respect explicit machine override and onOpenLocalFile callback', async () => {
    const brainImgPath = '/home/user-a/.gemini/antigravity-cli/brain/q-1/preview.png';
    const brainDocPath = '/home/user-a/.gemini/antigravity-cli/brain/q-1/report.md';

    vi.spyOn(tauriBridge, 'pmState').mockResolvedValue({
      home: '/Users/user-a/.dudu',
      lang: 'zh',
      pms: [],
      tasks: [],
      events: [],
    });

    const readBase64Spy = vi.spyOn(tauriBridge, 'readLocalFileBase64').mockResolvedValue({
      mime: 'image/png',
      dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      bytes: 68,
    });
    const onOpenLocalFile = vi.fn();

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    await act(async () => {
      root!.render(
        <AppProvider>
          <MarkdownContent
            markdown={`[preview.png](file://${brainImgPath}) [report.md](file://${brainDocPath}#L5)`}
            pm={null}
            machine="host-a"
            onOpenLocalFile={onOpenLocalFile}
            lang="zh"
          />
          <ImageLightboxModal />
        </AppProvider>,
      );
    });
    await flushMicrotasks();

    const imgLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('preview.png'),
    ) as HTMLAnchorElement;
    await act(async () => {
      imgLink.click();
    });
    await flushMicrotasks();
    expect(readBase64Spy).toHaveBeenCalledWith(brainImgPath, 'host-a');

    const docLink = Array.from(container.querySelectorAll('a')).find((a) =>
      a.textContent?.includes('report.md'),
    ) as HTMLAnchorElement;
    await act(async () => {
      docLink.click();
    });
    expect(onOpenLocalFile).toHaveBeenCalledWith(brainDocPath, 'report.md');
  });
});
