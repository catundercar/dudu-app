import React from 'react';
import { File as FileIcon, X } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { StagedAttachment } from '../../bridge/types';
import { fileName, formatBytes, isImagePath, type Lang, t } from '../../domain';
import { useApp } from '../../state/AppContext';
import { useLocalImageSrc } from '../conversation/localImageCache';
import { getUploadedPreviewUrl } from '../mobile/mobileHostAdapter';

export interface StagedAttachmentChipProps {
  item: StagedAttachment;
  variant: 'desktop' | 'mobile';
  lang: Lang;
  /** Machine where the staged file lives (`null` for local desktop staging or Gateway host). */
  machine?: string | null;
  repo?: string;
  slug?: string;
  testIdPrefix?: string;
  onRemove: (path: string) => void;
}

export const StagedAttachmentChip: React.FC<StagedAttachmentChipProps> = ({
  item,
  variant,
  lang,
  machine = null,
  repo,
  slug,
  testIdPrefix = 'quick-staged',
  onRemove,
}) => {
  const { setLightboxImage, mergedState, bootstrap } = useApp();
  const ledgerHome = mergedState.home || bootstrap?.ledgerHome || '~/.dudu';
  const isImg = item.isImage || isImagePath(item.path);
  const blobUrl = isImg ? getUploadedPreviewUrl(item.path) : null;
  const { src: localSrc } = useLocalImageSrc(isImg && !blobUrl ? item.path : null, {
    ledgerHome,
    machine,
    repo,
    slug,
  });
  const previewSrc = blobUrl || localSrc;
  const displayName = item.name || fileName(item.path);
  const sizeStr = item.bytes > 0 ? formatBytes(item.bytes) : '';
  const isMobile = variant === 'mobile';

  return (
    <div
      data-testid={`${testIdPrefix}-attachment-${displayName}`}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 7,
        height: isMobile ? 38 : 36,
        padding: isMobile ? '4px 8px 4px 5px' : '3px 8px 3px 5px',
        borderRadius: isMobile ? 'var(--radius-card)' : 'var(--radius-lg)',
        backgroundColor: isMobile ? 'var(--m-surface-2)' : 'var(--raised)',
        border: isMobile ? '1px solid var(--m-line)' : '1px solid var(--border)',
        maxWidth: isMobile ? 210 : 220,
        flexShrink: 0,
      }}
    >
      {isImg && previewSrc ? (
        <button
          type="button"
          data-testid={`${testIdPrefix}-thumb-${displayName}`}
          onClick={() =>
            setLightboxImage({
              src: previewSrc,
              path: item.path,
              machine,
              alt: displayName,
            })
          }
          title={displayName}
          style={{
            width: 28,
            height: 28,
            padding: 0,
            borderRadius: 'var(--radius-md)',
            overflow: 'hidden',
            flexShrink: 0,
            cursor: 'zoom-in',
          }}
        >
          <img
            src={previewSrc}
            alt={displayName}
            style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
          />
        </button>
      ) : (
        <span
          style={{
            width: 28,
            height: 28,
            borderRadius: 'var(--radius-md)',
            backgroundColor: isMobile ? 'var(--m-surface)' : 'var(--surface)',
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            color: isMobile ? 'var(--m-ink-2)' : 'var(--muted)',
            flexShrink: 0,
          }}
        >
          <FileIcon size={isMobile ? 14 : 13.5} />
        </span>
      )}

      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          minWidth: 0,
          flex: 1,
        }}
      >
        <span
          style={{
            fontSize: isMobile ? 12 : 11.5,
            fontWeight: 500,
            color: isMobile ? 'var(--m-ink)' : 'var(--foreground)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            lineHeight: 1.25,
          }}
          title={item.path}
        >
          {displayName}
        </span>
        {sizeStr ? (
          <span
            className="tabular-nums"
            style={{
              fontSize: 10,
              color: isMobile ? 'var(--m-ink-3)' : 'var(--dim)',
              lineHeight: 1.2,
            }}
          >
            {sizeStr}
          </span>
        ) : null}
      </div>

      <button
        type="button"
        data-testid={`${testIdPrefix}-remove-${displayName}`}
        onClick={() => onRemove(item.path)}
        title={t(lang, 'removeFile', displayName)}
        aria-label={t(lang, 'removeFile', displayName)}
        style={{
          width: isMobile ? 22 : 18,
          height: isMobile ? 22 : 18,
          borderRadius: 'var(--radius-pill)',
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: isMobile ? 'var(--m-ink-2)' : 'var(--muted)',
          flexShrink: 0,
        }}
        onMouseEnter={
          isMobile
            ? undefined
            : (e) => {
                e.currentTarget.style.color = 'var(--foreground)';
                e.currentTarget.style.backgroundColor = 'var(--hover)';
              }
        }
        onMouseLeave={
          isMobile
            ? undefined
            : (e) => {
                e.currentTarget.style.color = 'var(--muted)';
                e.currentTarget.style.backgroundColor = 'transparent';
              }
        }
      >
        <X size={isMobile ? 13 : 11.5} />
      </button>
    </div>
  );
};

export interface UserAttachmentThumbProps {
  filePath: string;
  variant: 'desktop' | 'mobile' | 'compact';
  machine?: string | null;
  baseDir?: string | null;
  repo?: string;
  slug?: string;
  isOptimistic?: boolean;
  testIdPrefix?: string;
  onOpenLocalFile?: (diskPath: string, title?: string) => void;
}

export const UserAttachmentThumb: React.FC<UserAttachmentThumbProps> = ({
  filePath,
  variant,
  machine = null,
  baseDir = null,
  repo,
  slug,
  isOptimistic = false,
  testIdPrefix = 'quick-user',
  onOpenLocalFile,
}) => {
  const { setLightboxImage, mergedState, bootstrap } = useApp();
  const isImg = isImagePath(filePath);
  const displayName = fileName(filePath);
  const ledgerHome = mergedState.home || bootstrap?.ledgerHome || '~/.dudu';
  const effectiveMachine =
    isOptimistic && !tauriBridge.isRemoteModeActive() ? null : machine || null;
  const blobUrl = isImg ? getUploadedPreviewUrl(filePath) : null;
  const { src: localSrc } = useLocalImageSrc(isImg && !blobUrl ? filePath : null, {
    ledgerHome,
    baseRoot: baseDir ? 'local' : undefined,
    baseDir: baseDir || undefined,
    repo,
    slug,
    machine: effectiveMachine,
  });
  const src = blobUrl || localSrc;
  const isMobile = variant === 'mobile';
  const isCompact = variant === 'compact';

  if (isImg && src) {
    return (
      <button
        type="button"
        data-testid={`${testIdPrefix}-image-${displayName}`}
        onClick={() =>
          setLightboxImage({
            src,
            path: filePath,
            machine: effectiveMachine,
            alt: displayName,
          })
        }
        title={displayName}
        style={{
          padding: 0,
          borderRadius: isMobile ? 'var(--radius-card)' : 'var(--radius-lg)',
          overflow: 'hidden',
          border: isMobile ? '1px solid var(--m-line)' : '1px solid var(--border)',
          backgroundColor: isMobile ? 'var(--m-surface)' : 'var(--surface)',
          cursor: 'zoom-in',
          display: 'block',
        }}
      >
        <img
          src={src}
          alt={displayName}
          style={{
            maxWidth: isCompact ? 168 : isMobile ? 196 : 210,
            maxHeight: isCompact ? 116 : isMobile ? 136 : 140,
            display: 'block',
            objectFit: 'cover',
          }}
        />
      </button>
    );
  }

  if (isMobile) {
    if (onOpenLocalFile) {
      return (
        <button
          type="button"
          data-testid={`${testIdPrefix}-file-${displayName}`}
          onClick={() => onOpenLocalFile(filePath, displayName)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            padding: '5px 9px',
            borderRadius: 'var(--radius-pill)',
            backgroundColor: 'var(--m-surface)',
            border: '1px solid var(--m-line)',
            fontSize: 12,
            color: 'var(--m-ink)',
            cursor: 'pointer',
          }}
        >
          <FileIcon size={13} style={{ color: 'var(--m-ink-2)' }} />
          <span
            className="font-mono"
            style={{
              maxWidth: 170,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {displayName}
          </span>
        </button>
      );
    }
    return (
      <span
        data-testid={`${testIdPrefix}-file-${displayName}`}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 6,
          padding: '5px 9px',
          borderRadius: 'var(--radius-pill)',
          backgroundColor: 'var(--m-surface)',
          border: '1px solid var(--m-line)',
          fontSize: 12,
          color: 'var(--m-ink)',
        }}
      >
        <FileIcon size={13} style={{ color: 'var(--m-ink-2)' }} />
        <span
          className="font-mono"
          style={{
            maxWidth: 170,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {displayName}
        </span>
      </span>
    );
  }

  return (
    <button
      type="button"
      data-testid={`${testIdPrefix}-file-${displayName}`}
      onClick={() => {
        if (onOpenLocalFile) {
          onOpenLocalFile(filePath, displayName);
        } else if (!effectiveMachine && !tauriBridge.isRemoteModeActive()) {
          void tauriBridge.revealInFinder(filePath);
        }
      }}
      title={filePath}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '4px 9px',
        borderRadius: 'var(--radius-lg)',
        backgroundColor: 'var(--surface)',
        border: '1px solid var(--border)',
        fontSize: isCompact ? 11.5 : 12,
        color: 'var(--foreground)',
      }}
    >
      <FileIcon size={12.5} style={{ color: 'var(--muted)' }} />
      <span
        className="font-mono"
        style={{
          maxWidth: isCompact ? 150 : 180,
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}
      >
        {displayName}
      </span>
    </button>
  );
};

// Backwards-compatible aliases
export type QuickStagedAttachmentChipProps = StagedAttachmentChipProps;
export const QuickStagedAttachmentChip = StagedAttachmentChip;
export type QuickUserAttachmentThumbProps = UserAttachmentThumbProps;
export const QuickUserAttachmentThumb = UserAttachmentThumb;
