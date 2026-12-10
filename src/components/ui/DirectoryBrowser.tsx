import { useMobileKeyboard } from '../mobile/useMobileKeyboard';
import React, { useEffect, useRef, useState } from 'react';
import { ChevronRight, Folder, FolderOpen, X } from 'lucide-react';
import tauriBridge from '../../bridge/tauri';
import type { DirectoryListing } from '../../bridge/types';
import { Button, IconButton } from './Button';
import styles from './DirectoryBrowser.module.css';

interface Props {
  mobile?: boolean;
  machine?: string | null;
  initialPath?: string;
  lang: string;
  disabled?: boolean;
  onSelect: (path: string) => void;
}

function breadcrumbs(path: string) {
  const windows = /^[a-z]:\\/i.test(path);
  const separator = windows ? '\\' : '/';
  const root = windows ? path.slice(0, 3) : '/';
  let current = root;
  return [
    { name: root, path: root },
    ...path
      .slice(root.length)
      .split(separator)
      .filter(Boolean)
      .map((name) => {
        current += (current.endsWith(separator) ? '' : separator) + name;
        return { name, path: current };
      }),
  ];
}

function Picker({
  machine, mobile,
  initialPath,
  lang,
  onSelect,
  onClose,
}: Props & { onClose: () => void }) {
  const zh = lang === 'zh';
  const keyboard = useMobileKeyboard(Boolean(mobile));
  const dialog = useRef<HTMLDialogElement>(null);
  const [path, setPath] = useState(initialPath || '~');
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => node.close();
  }, []);

  function dismiss() {
    // Close while still in the DOM so the browser restores focus to Browse.
    dialog.current?.close();
    onClose();
  }

  useEffect(() => {
    let active = true;
    tauriBridge
      .listDirs(path, machine)
      .then((result) => {
        if (active) setListing(result);
      })
      .catch((reason) => {
        if (active) setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      active = false;
    };
  }, [path, machine, attempt]);

  function navigate(next: string) {
    setError('');
    setQuery('');
    setListing(null);
    setPath(next);
    setAttempt((n) => n + 1);
  }

  const dirs = listing?.dirs.filter((dir) => dir.name.toLowerCase().includes(query.toLowerCase()));
  const title = zh ? '浏览目录' : 'Browse directories';
  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-label={title}
      data-mobile={mobile || undefined}
      style={mobile ? { bottom: keyboard.bottomOffset, maxHeight: `calc(100dvh - ${keyboard.fixedBottomInset}px - 12px)` } : undefined}
      data-directory-picker
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) e.preventDefault();
      }}
      onClick={(e) => {
        if (e.target === dialog.current) dismiss();
      }}
    >
      <section className={styles.panel}>
        <header className={styles.bar}>
          <strong>
            {title}
            {machine && <small> · {machine}</small>}
          </strong>
          <IconButton icon={<X size={15} />} label={zh ? '关闭' : 'Close'} onClick={dismiss} />
        </header>
        <nav className={styles.crumbs} aria-label={zh ? '当前路径' : 'Current path'}>
          {listing ? (
            breadcrumbs(listing.current).map((part, i) => (
              <React.Fragment key={part.path}>
                {i > 0 && <ChevronRight size={12} />}
                <button
                  type="button"
                  disabled={part.path === listing.current}
                  onClick={() => navigate(part.path)}
                >
                  {part.name}
                </button>
              </React.Fragment>
            ))
          ) : (
            <span>{path}</span>
          )}
        </nav>
        <input
          type="search"
          autoFocus={!mobile}
          className={styles.filter}
          value={query}
          aria-label={zh ? '筛选当前目录' : 'Filter this directory'}
          placeholder={zh ? '筛选当前目录' : 'Filter this directory'}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className={styles.list} aria-busy={!listing && !error}>
          {listing?.parent && (
            <button
              type="button"
              className={styles.row}
              aria-label={zh ? '返回上级目录' : 'Parent directory'}
              onClick={() => navigate(listing.parent!)}
            >
              <FolderOpen size={15} />
              ..
            </button>
          )}
          {dirs?.map((dir) => (
            <button
              type="button"
              key={dir.path}
              className={styles.row}
              onClick={() => navigate(dir.path)}
            >
              <Folder size={15} />
              <span>{dir.name}</span>
              {dir.isGit && <small>Git</small>}
            </button>
          ))}
          {!listing && !error && <p role="status">{zh ? '正在读取…' : 'Loading…'}</p>}
          {dirs?.length === 0 && (
            <p>
              {query
                ? zh
                  ? '没有匹配的目录'
                  : 'No matching directories'
                : zh
                  ? '没有子目录'
                  : 'No subdirectories'}
            </p>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
        <footer className={styles.bar}>
          <Button variant="ghost" onClick={() => navigate(listing?.home || '~')}>
            {zh ? '家目录' : 'Home'}
          </Button>
          {error && <Button onClick={() => navigate(path)}>{zh ? '重试' : 'Retry'}</Button>}
          <Button
            variant="primary"
            disabled={!listing}
            onClick={() => {
              if (listing) {
                onSelect(listing.current);
                dismiss();
              }
            }}
          >
            {zh ? '选择当前目录' : 'Select current directory'}
          </Button>
        </footer>
      </section>
    </dialog>
  );
}

export function DirectoryBrowser(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        disabled={props.disabled}
        onClick={() => setOpen(true)}
        leftIcon={<FolderOpen size={14} />}
      >
        {props.lang === 'zh' ? '浏览' : 'Browse'}
      </Button>
      {open && <Picker {...props} onClose={() => setOpen(false)} />}
    </>
  );
}
