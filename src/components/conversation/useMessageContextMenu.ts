import { ArrowUpRight, Copy, Quote } from 'lucide-react';
import type { MouseEvent } from 'react';
import {
  formatQuoteScopeLabel,
  locateQuoteRange,
  normalizeQuote,
  type Lang,
  type QuoteItem,
} from '../../domain';
import { copyMenuText } from '../../domain/clipboard';
import { useContextMenu } from '../ui';
import type { InlineRemarkAnchorRect } from './InlineQuoteRemarkPopover';

export function useMessageContextMenu(
  lang: Lang,
  addQuote?: (q: QuoteItem, rect: InlineRemarkAnchorRect) => void,
) {
  const openMenu = useContextMenu();
  const zh = lang === 'zh';
  return (event: MouseEvent<HTMLElement>, key: string, markdown: string, openThread?: () => void) => {
    const message = event.currentTarget;
    const { quoteAuthor: author, quoteTime: time } = message.dataset;
    const selection = window.getSelection();
    const stream = message.closest('[data-message-stream]') ?? message;
    const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
    const selected =
      range && stream.contains(range.commonAncestorContainer) && range.intersectsNode(message)
        ? selection!.toString()
        : '';
    const rect = {
      top: event.clientY,
      bottom: event.clientY,
      left: event.clientX,
      right: event.clientX,
      width: 0,
      height: 0,
    };
    const quote = (scope: 'selection' | 'message') => {
      const text = scope === 'selection' ? selected : markdown;
      const range = scope === 'selection' ? locateQuoteRange(markdown, text) : undefined;
      const item = normalizeQuote(
        {
          id: scope === 'selection' ? key + '#sel#' + Date.now().toString(36) : key + '#full',
          sourceEventKey: key,
          author,
          time,
          fullText: text,
          scope,
          scopeLabel: formatQuoteScopeLabel(scope, range, lang),
          range,
        },
        lang,
      );
      if (item && addQuote) addQuote(item, rect);
    };
    openMenu(event, [
      selected.trim()
        ? [
            {
              label: zh ? '复制选中文字' : 'Copy selected text',
              icon: Copy,
              run: () => copyMenuText(selected, lang),
            },
            addQuote && {
              label: zh ? '引用并批注' : 'Quote and comment',
              icon: Quote,
              run: () => quote('selection'),
            },
          ]
        : [],
      [
        {
          label: zh ? '复制整条 Markdown' : 'Copy message Markdown',
          icon: Copy,
          run: () => copyMenuText(markdown, lang),
        },
        addQuote && { label: zh ? '引用整段' : 'Quote message', icon: Quote, run: () => quote('message') },
        openThread && {
          label: zh ? '打开关联线程' : 'Open linked thread',
          icon: ArrowUpRight,
          run: openThread,
        },
      ],
    ]);
  };
}
