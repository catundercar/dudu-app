import React from 'react';
import {
  MarkdownContent as SharedMarkdownContent,
  type MarkdownContentProps,
} from '../shared/MarkdownContent';

export type { MarkdownContentProps };

/**
 * Compatibility re-export for split workbench documents & thread details.
 * Preserves GFM paragraph wrapping (`breaks: false`) and sanitized HTML rendering (`allowHtml: true`) by default.
 */
export function MarkdownContent({
  breaks = false,
  allowHtml = true,
  ...rest
}: MarkdownContentProps) {
  return <SharedMarkdownContent breaks={breaks} allowHtml={allowHtml} {...rest} />;
}

export default MarkdownContent;
