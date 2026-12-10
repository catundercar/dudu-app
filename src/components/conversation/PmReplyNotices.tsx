import { AlertCircle, Info, X } from 'lucide-react';
import { t, type Lang } from '../../domain';
import styles from './PmReplyNotices.module.css';

interface Props {
  lang: Lang;
  notice?: string;
  failures: ReadonlyArray<{ id: string; preview: string }>;
  onDismiss: (id: string) => void;
  mobile?: boolean;
}

export function PmReplyNotices({ lang, notice, failures, onDismiss, mobile }: Props) {
  if (!notice && failures.length === 0) return null;
  return (
    <div className={styles.stack} data-mobile={mobile || undefined} data-testid="pm-reply-notices">
      {notice && (
        <div className={styles.notice}>
          <Info size={13.5} className={styles.noticeIcon} aria-hidden="true" />
          <span role="status">{t(lang, notice)}</span>
        </div>
      )}
      {failures.map(({ id, preview }) => (
        <div key={id} className={styles.failure}>
          <AlertCircle size={14} className={styles.failureIcon} aria-hidden="true" />
          <div className={styles.failureBody}>
            <span role="status" className={styles.failureTitle}>
              {t(lang, 'pmReplyFailed')}
            </span>
            {preview ? (
              <span className={styles.failurePreview} title={preview}>
                {preview}
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className={styles.dismiss}
            onClick={() => onDismiss(id)}
            aria-label={`${t(lang, 'close')} · ${preview}`}
          >
            <X size={13.5} />
          </button>
        </div>
      ))}
    </div>
  );
}
