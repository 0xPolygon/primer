import type { MentionableUser } from '@polygonlabs/primer-api-types';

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

/**
 * The people a comment's text mentions: each `@<displayName>` of a known
 * user, longest name first so `@Ann Lee` never also notifies `Ann`. A name
 * two people share is skipped rather than guessed. At most MAX_MENTIONS, as
 * the API allows.
 */
export function mentionsIn(text: string, users: ReadonlyArray<MentionableUser>): string[] {
  const byName = new Map<string, MentionableUser[]>();
  for (const u of users) byName.set(u.displayName, [...(byName.get(u.displayName) ?? []), u]);
  const names = [...byName.keys()].filter((n) => n.length > 0).sort((a, b) => b.length - a.length);
  if (names.length === 0) return [];
  const pattern = new RegExp(`@(${names.map(escapeRegex).join('|')})(?=\\W|$)`, 'g');
  const out = new Set<string>();
  for (const m of text.matchAll(pattern)) {
    const matched = byName.get(m[1]!);
    if (matched?.length === 1) out.add(matched[0]!.id);
  }
  return [...out].slice(0, MAX_MENTIONS);
}

const MAX_MENTIONS = 25;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
