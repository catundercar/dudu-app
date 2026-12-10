import React, { useEffect, useRef, useState } from 'react';
import { highlightSegments } from '../../domain';
import { MarkdownContent, type MarkdownContentProps } from '../shared/MarkdownContent';

// Keep the full text in the scroll layout, but only lex and mount rich content
// as it approaches the viewport. Jump targets live on the enclosing message.
export function ChatMarkdown(props: MarkdownContentProps) {
  const preview = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(
    () => typeof IntersectionObserver === 'undefined' || Boolean(props.activeHighlight),
  );
  useEffect(() => {
    if (props.activeHighlight && !visible) {
      setVisible(true);
    }
  }, [props.activeHighlight, visible]);
  useEffect(() => {
    if (visible || !preview.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        setVisible(true);
      }
    }, { root: preview.current.closest('[data-message-stream]'), rootMargin: '300px 0px' });
    observer.observe(preview.current);
    return () => observer.disconnect();
  }, [visible]);
  if (visible) return <MarkdownContent {...props} />;
  const terms = props.highlightTerms;
  return (
    <div ref={preview} className={`markdown-prose selectable-text ${props.className ?? ''}`.trim()} style={{ whiteSpace: 'pre-wrap' }}>
      {terms?.length
        ? highlightSegments(props.markdown, terms).map((seg, i) =>
            seg.match ? (
              <mark key={i} data-search-mark="match" className="m-search-mark">
                {seg.text}
              </mark>
            ) : (
              <React.Fragment key={i}>{seg.text}</React.Fragment>
            ),
          )
        : props.markdown}
    </div>
  );
}
