import React from 'react';
import type { SystemNoticeTimelineBlock } from '../../domain';
import styles from './SystemNoticePill.module.css';

export interface SystemNoticePillProps {
  notice: SystemNoticeTimelineBlock;
  variant?: 'desktop' | 'mobile';
}

export const SystemNoticePill: React.FC<SystemNoticePillProps> = ({
  notice,
  variant = 'desktop',
}) => {
  return (
    <div
      className={styles.row}
      data-item-key={notice.key}
      data-variant={variant}
      data-notice-kind={notice.noticeKind}
      data-testid="system-notice-pill"
      role="status"
    >
      <span className={styles.pill}>{notice.label}</span>
    </div>
  );
};

export default SystemNoticePill;
