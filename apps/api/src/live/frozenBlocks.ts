import { sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { frozenWidgetSvg } from '../widgets/store.ts';

// A frozen export (what a share serves) has no live parts. The two live blocks
// export to Markdown as fenced references (`primer-data-table`, `primer-widget`);
// here they become what a reader of a static page needs: the table's records
// as they are now, and the widget's drawing with people's label edits.

const MAX_FROZEN_ROWS = 500;
// A block nested under another (a toggle's children) exports indented.
const TABLE_FENCE = /^([ \t]*)```primer-data-table\n([\s\S]*?)\n[ \t]*```/gm;
const WIDGET_FENCE = /^([ \t]*)```primer-widget\n[ \t]*([0-9a-f-]{36})\n[ \t]*```/gm;
const indented = (text: string, indent: string): string => text.split('\n').map((line) => indent + line).join('\n');

// A cell is literal text: every Markdown punctuation character is escaped
// (CommonMark lets any ASCII punctuation be backslash-escaped), so `*x*`,
// links and entities stay as the table showed them.
const cell = (v: unknown): string => {
  const text = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return text.replace(/\r?\n/g, ' ').replace(/[!-\/:-@\[-`{-~]/g, '\\$&');
};

async function tableMarkdown(documentId: string, spec: string): Promise<string> {
  let parsed: { collection?: unknown; columns?: unknown };
  try {
    parsed = JSON.parse(spec);
  } catch {
    return '';
  }
  if (typeof parsed.collection !== 'string' || parsed.collection === '') return '';
  const rows = (await db.execute(sql`
    SELECT record_id AS "recordId", data FROM doc_records
     WHERE document_id = ${documentId} AND collection = ${parsed.collection}
     ORDER BY record_id LIMIT ${MAX_FROZEN_ROWS}
  `)) as unknown as { recordId: string; data: Record<string, unknown> }[];
  let columns = (Array.isArray(parsed.columns) ? parsed.columns : [])
    .filter((c): c is { key: string; label?: string } => typeof c === 'object' && c !== null && typeof (c as { key?: unknown }).key === 'string')
    .map((c) => ({ key: c.key, label: typeof c.label === 'string' && c.label !== '' ? c.label : c.key }));
  if (columns.length === 0) {
    const keys = new Set<string>();
    for (const r of rows) for (const k of Object.keys(r.data)) keys.add(k);
    columns = [...keys].map((key) => ({ key, label: key }));
  }
  if (columns.length === 0) return '';
  const head = `| ${columns.map((c) => cell(c.label)).join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |`;
  const body = rows.map((r) => `| ${columns.map((c) => cell(r.data[c.key])).join(' | ')} |`);
  return [head, ...body].join('\n');
}

/** The Markdown with live blocks replaced, and the drawings to put back after it becomes HTML. */
export async function freezeLiveBlocks(documentId: string, markdown: string, editedLabels: Record<string, string>): Promise<{ markdown: string; drawings: Map<string, string> }> {
  const drawings = new Map<string, string>();
  const tables = new Map<string, string>();
  for (const [whole, indent, spec] of markdown.matchAll(TABLE_FENCE)) tables.set(whole, indented(await tableMarkdown(documentId, spec!), indent!));
  for (const [whole, , id] of markdown.matchAll(WIDGET_FENCE)) {
    const svg = await frozenWidgetSvg(documentId, id!, editedLabels);
    if (svg) drawings.set(whole, svg);
  }
  const tokens = new Map<string, string>();
  let out = markdown.replace(TABLE_FENCE, (whole) => tables.get(whole) ?? '');
  out = out.replace(WIDGET_FENCE, (whole, indent: string) => {
    const svg = drawings.get(whole);
    if (!svg) return '';
    const token = `PRIMERWIDGETDRAWING${tokens.size}END`;
    tokens.set(token, svg);
    return indent + token;
  });
  return { markdown: out, drawings: tokens };
}

/** Puts each drawing where its token paragraph is. */
export function placeDrawings(html: string, drawings: Map<string, string>): string {
  let out = html;
  // A token in a tight list item has no paragraph of its own.
  for (const [token, svg] of drawings) {
    const paragraph = `<p>${token}</p>`;
    out = out.replace(out.includes(paragraph) ? paragraph : token, () => `<figure>${svg}</figure>`);
  }
  return out;
}
