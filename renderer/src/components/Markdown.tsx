import React, { useMemo } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

// Safe Markdown: marked parses, DOMPurify sanitizes (no scripts/handlers).
marked.setOptions({ breaks: true, gfm: true });

// Anchors: model output is untrusted. Force noopener on any target=_blank
// (reverse-tabnabbing) and drop target values other than _blank/_self.
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') {
    const el = node as HTMLAnchorElement;
    const target = el.getAttribute('target');
    if (target && target !== '_blank' && target !== '_self') el.removeAttribute('target');
    if (el.getAttribute('target') === '_blank') el.setAttribute('rel', 'noopener noreferrer');
  }
});

export function Markdown({ text, className }: { text: string; className?: string }) {
  const html = useMemo(() => {
    try {
      const raw = marked.parse(text || '') as string;
      return DOMPurify.sanitize(raw, { ADD_ATTR: ['target'] });
    } catch {
      return '';
    }
  }, [text]);
  if (!html) return <div className={className} style={{ whiteSpace: 'pre-wrap' }}>{text}</div>;
  return <div className={'md ' + (className || '')} dangerouslySetInnerHTML={{ __html: html }} />;
}
