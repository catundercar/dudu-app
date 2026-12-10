import type React from 'react';
import { MAX_ATTACHMENT_UPLOAD_BYTES } from '../../bridge/remote';
import tauriBridge from '../../bridge/tauri';
import type { StagedAttachment } from '../../bridge/types';
import { fileName, formatHcErrorMessage, isImagePath, type Lang } from '../../domain';
import { mobileHostAdapter, qualifyMobileTerminalAddress } from '../mobile/mobileHostAdapter';

export function mergeUniqueAttachments(
  prev: StagedAttachment[],
  added: StagedAttachment[],
): StagedAttachment[] {
  if (!added.length) return prev;
  const seen = new Set(prev.map((a) => a.path));
  const merged = [...prev];
  for (const item of added) {
    if (item?.path && !seen.has(item.path)) {
      seen.add(item.path);
      merged.push(item);
    }
  }
  return merged;
}

export function formatQuickAttachmentTooLarge(name: string, lang: Lang): string {
  const maxMb = Math.round(MAX_ATTACHMENT_UPLOAD_BYTES / (1024 * 1024));
  return lang === 'zh'
    ? `附件「${name}」超过 ${maxMb} MiB 限制`
    : `Attachment "${name}" exceeds the ${maxMb} MiB limit`;
}

export function isBrowserImageFile(file: File): boolean {
  return /^image\//i.test(file.type || '') || isImagePath(file.name || '');
}

export function resolveQuickAttachmentsDir(
  ledgerHome?: string | null,
): string | undefined {
  return ledgerHome && ledgerHome !== '~/.dudu'
    ? `${ledgerHome.replace(/\/+$/, '')}/tmp/attachments`
    : undefined;
}

export interface StageQuickResult {
  staged: StagedAttachment[];
  error: string;
}

export async function stageQuickPaths(
  paths: string[],
  opts: { destDir?: string; lang: Lang },
): Promise<StageQuickResult> {
  const cleanPaths = paths.map((p) => String(p ?? '').trim()).filter(Boolean);
  if (!cleanPaths.length) return { staged: [], error: '' };
  const staged: StagedAttachment[] = [];
  let firstError = '';

  for (const p of cleanPaths) {
    try {
      const item = await tauriBridge.stageAttachment(p, opts.destDir);
      if (item?.bytes && Number(item.bytes) > MAX_ATTACHMENT_UPLOAD_BYTES) {
        if (!firstError) {
          firstError = formatQuickAttachmentTooLarge(item.name || fileName(p), opts.lang);
        }
        continue;
      }
      if (item?.path) {
        staged.push(item);
      }
    } catch (err) {
      if (!firstError) {
        firstError = formatHcErrorMessage(
          err,
          opts.lang === 'zh' ? '附件添加失败' : 'Failed to attach file',
        );
      }
    }
  }

  return { staged, error: firstError };
}

export interface StageQuickBrowserFilesOptions {
  destDir?: string;
  machine?: string | null;
  terminal?: string | null;
  lang: Lang;
  useMobileAdapter?: boolean;
}

export async function stageQuickBrowserFiles(
  files: File[],
  opts: StageQuickBrowserFilesOptions,
): Promise<StageQuickResult> {
  if (!files.length) return { staged: [], error: '' };
  const staged: StagedAttachment[] = [];
  const failedMessages: string[] = [];

  for (const file of files) {
    const displayName = file.name || 'attachment';
    const isImg = isBrowserImageFile(file);
    // Images go through client-side downscale/compression before enforcing the 25 MiB cap.
    if (!isImg && Number(file.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
      failedMessages.push(formatQuickAttachmentTooLarge(displayName, opts.lang));
      continue;
    }

    try {
      const qualifiedTerm = opts.terminal
        ? qualifyMobileTerminalAddress(opts.machine || undefined, opts.terminal)
        : null;
      const uploadOpts = {
        projectSlug: 'quick',
        destDir: opts.destDir,
        machine: opts.machine || null,
        terminal:
          !tauriBridge.isTauri() || tauriBridge.isRemoteModeActive()
            ? qualifiedTerm || null
            : null,
      };
      const item =
        opts.useMobileAdapter || tauriBridge.isRemoteModeActive()
          ? await mobileHostAdapter.uploadBrowserFile(file, uploadOpts)
          : await tauriBridge.uploadBrowserFile(file, uploadOpts);

      if (item?.bytes && Number(item.bytes) > MAX_ATTACHMENT_UPLOAD_BYTES) {
        failedMessages.push(formatQuickAttachmentTooLarge(item.name || displayName, opts.lang));
        continue;
      }
      if (item?.path) {
        staged.push(item);
      }
    } catch (err) {
      failedMessages.push(
        formatHcErrorMessage(
          err,
          opts.lang === 'zh' ? '附件上传失败' : 'Failed to upload file',
        ),
      );
    }
  }

  return {
    staged,
    error: failedMessages.join(opts.lang === 'zh' ? '；' : '; '),
  };
}

function collectClipboardFiles(clipboardData: DataTransfer | null | undefined): {
  hasImageItem: boolean;
  files: File[];
} {
  const items = Array.from(clipboardData?.items ?? []);
  const hasImageItem = items.some((it) => it.type.startsWith('image/'));
  const directFiles = Array.from(clipboardData?.files ?? []);
  if (directFiles.length > 0) {
    return { hasImageItem, files: directFiles };
  }
  const fromItems: File[] = [];
  for (const item of items) {
    if (item.kind === 'file') {
      const f = item.getAsFile();
      if (f) fromItems.push(f);
    }
  }
  return { hasImageItem, files: fromItems };
}

export interface HandleQuickPasteOptions extends StageQuickBrowserFilesOptions {
  disabled?: boolean;
}

export async function handleQuickTextareaPaste(
  e: React.ClipboardEvent<HTMLTextAreaElement>,
  opts: HandleQuickPasteOptions,
): Promise<{ handled: boolean; staged: StagedAttachment[]; error: string }> {
  if (opts.disabled) return { handled: false, staged: [], error: '' };

  const { hasImageItem, files } = collectClipboardFiles(e.clipboardData);
  const plainText = e.clipboardData?.getData('text/plain') ?? '';

  // Let plain text pastes pass through natively with zero latency.
  if (!hasImageItem && files.length === 0 && plainText.length > 0) {
    return { handled: false, staged: [], error: '' };
  }

  const localPaths: string[] = [];
  const browserFiles: File[] = [];
  let tooLargeErr = '';

  for (const f of files) {
    const nativePath = (f as File & { path?: string }).path;
    if (nativePath && nativePath.startsWith('/')) {
      if (Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
        if (!tooLargeErr) {
          tooLargeErr = formatQuickAttachmentTooLarge(f.name || 'attachment', opts.lang);
        }
        continue;
      }
      localPaths.push(nativePath);
    } else if (isBrowserImageFile(f) || !plainText) {
      if (!isBrowserImageFile(f) && Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
        if (!tooLargeErr) {
          tooLargeErr = formatQuickAttachmentTooLarge(f.name || 'attachment', opts.lang);
        }
        continue;
      }
      browserFiles.push(f);
    }
  }

  if (tooLargeErr && localPaths.length === 0 && browserFiles.length === 0) {
    e.preventDefault();
    return { handled: true, staged: [], error: tooLargeErr };
  }

  if (localPaths.length > 0 || browserFiles.length > 0) {
    e.preventDefault();
    const staged: StagedAttachment[] = [];
    const errors: string[] = [];
    if (localPaths.length > 0) {
      const pathRes = await stageQuickPaths(localPaths, opts);
      staged.push(...pathRes.staged);
      if (pathRes.error) errors.push(pathRes.error);
    }
    if (browserFiles.length > 0) {
      const fileRes = await stageQuickBrowserFiles(browserFiles, opts);
      staged.push(...fileRes.staged);
      if (fileRes.error) errors.push(fileRes.error);
    }
    if (tooLargeErr) errors.push(tooLargeErr);
    return {
      handled: true,
      staged,
      error: errors.join(opts.lang === 'zh' ? '；' : '; '),
    };
  }

  if (hasImageItem || (!plainText && tauriBridge.isTauri() && !tauriBridge.isRemoteModeActive())) {
    if (hasImageItem) e.preventDefault();
    try {
      const savedPath = await tauriBridge.saveClipboardImage(opts.destDir);
      if (savedPath) {
        const res = await stageQuickPaths([savedPath], opts);
        return { handled: true, staged: res.staged, error: res.error };
      }
    } catch {
      /* clipboard had no image */
    }
    return { handled: hasImageItem, staged: [], error: '' };
  }

  return { handled: false, staged: [], error: '' };
}

export async function handleQuickContainerDrop(
  e: React.DragEvent<HTMLElement>,
  opts: HandleQuickPasteOptions,
): Promise<StageQuickResult> {
  e.preventDefault();
  e.stopPropagation();
  if (opts.disabled) return { staged: [], error: '' };

  const files = Array.from(e.dataTransfer?.files ?? []);
  const paths: string[] = [];
  const browserFiles: File[] = [];
  let tooLargeErr = '';

  for (const f of files) {
    const nativePath = (f as File & { path?: string }).path;
    if (nativePath && nativePath.startsWith('/')) {
      if (Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
        if (!tooLargeErr) {
          tooLargeErr = formatQuickAttachmentTooLarge(f.name || 'attachment', opts.lang);
        }
        continue;
      }
      paths.push(nativePath);
    } else {
      if (!isBrowserImageFile(f) && Number(f.size || 0) > MAX_ATTACHMENT_UPLOAD_BYTES) {
        if (!tooLargeErr) {
          tooLargeErr = formatQuickAttachmentTooLarge(f.name || 'attachment', opts.lang);
        }
        continue;
      }
      browserFiles.push(f);
    }
  }

  const uriList = e.dataTransfer?.getData('text/uri-list') ?? '';
  for (const line of uriList.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('file://')) {
      try {
        const decoded = decodeURIComponent(trimmed.replace(/^file:\/\/(?:localhost)?/i, ''));
        if (decoded.startsWith('/') && !paths.includes(decoded)) {
          paths.push(decoded);
        }
      } catch {
        /* ignore malformed URI */
      }
    }
  }

  if (tooLargeErr && paths.length === 0 && browserFiles.length === 0) {
    return { staged: [], error: tooLargeErr };
  }

  const staged: StagedAttachment[] = [];
  const errors: string[] = [];
  if (paths.length > 0) {
    const pathRes = await stageQuickPaths(paths, opts);
    staged.push(...pathRes.staged);
    if (pathRes.error) errors.push(pathRes.error);
  }
  if (browserFiles.length > 0) {
    const fileRes = await stageQuickBrowserFiles(browserFiles, opts);
    staged.push(...fileRes.staged);
    if (fileRes.error) errors.push(fileRes.error);
  }
  if (tooLargeErr) errors.push(tooLargeErr);

  return {
    staged,
    error: errors.join(opts.lang === 'zh' ? '；' : '; '),
  };
}
