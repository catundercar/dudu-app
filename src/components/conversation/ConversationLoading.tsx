import { Loader2 } from 'lucide-react';
import type { Lang } from '../../domain';

export function ConversationLoading({ lang }: { lang: Lang }) {
  return (
    <div role="status" data-testid="conversation-loading" className="conversation-loading">
      <span className="conversation-loading-lines" aria-hidden="true"><i /><i /></span>
      <span className="conversation-loading-label">
        <Loader2 size={15} className="spin-icon" aria-hidden="true" />
        {lang === 'zh' ? '正在加载对话…' : 'Loading conversation…'}
      </span>
    </div>
  );
}
