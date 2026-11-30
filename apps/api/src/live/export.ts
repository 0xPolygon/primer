import type { Node as PmNode } from '@tiptap/pm/model';
import { blocksToHtml, blocksToMarkdownText, pmToBlocks } from './editor.ts';

type Section = { title: string; pm: PmNode };

/**
 * The document as Markdown. A document with several tabs reads as its tabs
 * one after another: the first as it is, each later tab after a rule and its
 * title as a heading.
 */
export async function exportMarkdown(pm: PmNode | Section[]): Promise<string> {
  const sections = Array.isArray(pm) ? pm : [{ title: '', pm }];
  const parts: string[] = [];
  for (const [i, section] of sections.entries()) {
    const body = (await blocksToMarkdownText(pmToBlocks(section.pm))).trimEnd();
    parts.push(i === 0 ? body : `---\n\n# ${section.title || 'Untitled tab'}\n\n${body}`);
  }
  return parts.join('\n\n').trimEnd() + '\n';
}

/** The document's text (every tab), one paragraph per block: what search indexes. */
export function exportText(pm: PmNode | Section[]): string {
  const lines: string[] = [];
  for (const section of Array.isArray(pm) ? pm : [{ title: '', pm }]) {
    if (section.title) lines.push(section.title);
    section.pm.descendants((node) => {
      if (node.type.name === 'blockContainer') {
        const text = node.firstChild?.textContent ?? '';
        if (text !== '') lines.push(text);
      }
      return true;
    });
  }
  return lines.join('\n\n');
}

const STATIC_CSS =
  'body{font:16px/1.6 system-ui,sans-serif;max-width:46rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}' +
  'pre,code{font-family:ui-monospace,monospace}pre{background:#f4f4f5;padding:.75rem;overflow:auto}' +
  'blockquote{border-left:3px solid #d4d4d8;margin-left:0;padding-left:1rem;color:#52525b}' +
  'table{border-collapse:collapse}td,th{border:1px solid #d4d4d8;padding:.25rem .5rem}img{max-width:100%}';

const escapeHtml = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

/** The document as a static HTML page (the frozen rendering a share serves). */
export async function exportHtml(pm: PmNode, title = ''): Promise<string> {
  const body = await blocksToHtml(pmToBlocks(pm));
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    `<title>${escapeHtml(title)}</title><style>${STATIC_CSS}</style></head><body>${body}</body></html>`
  );
}
