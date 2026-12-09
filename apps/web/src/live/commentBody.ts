import type { MentionableUser } from '@polygonlabs/primer-api-types';
import { reconcileMentions } from '../components/reconcileMentions.ts';

type InlinePart = { type?: string; text?: string; href?: string; content?: unknown };

/**
 * Primer stores comment text; BlockNote's comment editor holds blocks. A link
 * keeps its URL: `label (url)`, or the bare URL when the label is the URL.
 */
export function bodyToText(body: unknown): string {
  const blocks = Array.isArray(body) ? (body as { content?: unknown }[]) : [];
  return blocks
    .map((block) => inlineText(block.content))
    .join('\n')
    .trim();
}

function inlineText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as InlinePart[])
    .map((part) => {
      if (part.type === 'text') return part.text ?? '';
      if (part.type === 'link') {
        const label = inlineText(part.content);
        const href = part.href ?? '';
        return !label || label === href ? href : `${label} (${href})`;
      }
      return '';
    })
    .join('');
}

export function textToBody(text: string): { type: 'paragraph'; content: string }[] {
  return text.split('\n').map((line) => ({ type: 'paragraph', content: line }));
}

/** The people a comment's text mentions: every `@<displayName>` of a known user. */
export function mentionsIn(text: string, users: ReadonlyArray<MentionableUser>): string[] {
  return reconcileMentions(text, new Set(users.map((u) => u.id)), users);
}
