import type { AuthUser } from '../app.ts';
import { and, eq, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import { v7 as uuidv7 } from 'uuid';
import { db } from '../db/client.ts';
import { widgets } from '../db/schema.ts';
import { liveDocAccess } from '../live/access.ts';
import { attributionFor, pageRefusal } from '../live/service.ts';
import { patchLiveDoc, WIDGET_LABELS_MAP } from '../live/mapPatch.ts';
import { checkRateLimit } from '../lib/rateLimiter.ts';
import { withLiveDoc } from '../live/transform.ts';
import { HubUnavailableError } from '../live/hub-client.ts';
import { LiveLimitError } from '../live/limits.ts';
import { RECORD_COLLECTION_RE } from '../records/store.ts';
import { placeWidgetBlock, setWidgetBlockProps } from './blockProps.ts';
import { carryLabels, cleanLabel, editedLabels, labelKey, type WidgetLabelOutcome } from './labels.ts';
import type { WidgetError } from './parse.ts';
import { rasterise, TooCostlyToDraw } from './raster.ts';
import { collectionRows } from './records.ts';
import { renderBoth, widgetIdPrefix, type WidgetRow, type WidgetTheme } from './render.ts';
import { labelsOf, withLabels } from './serialize.ts';

export type WidgetFailure = {
  ok: false;
  code: 'not_found' | 'forbidden' | 'bad_request' | 'rate_limited' | 'widget_invalid' | 'conflict';
  message: string;
  fix?: string;
  errors?: WidgetError[];
  previewHash?: string;
};
export type WidgetResult<T> = { ok: true; value: T } | WidgetFailure;

type Caller = AuthUser;
type Row = typeof widgets.$inferSelect;

const MAX_SOURCE_BYTES = 1024 * 1024;
const MAX_ROWS_BYTES = 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A busy or unreachable y/hub is a retryable refusal (429), never a raw 500 or tool error. */
async function guarded<T>(run: () => Promise<WidgetResult<T>>): Promise<WidgetResult<T>> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof LiveLimitError) return { ok: false, code: 'rate_limited', message: err.message, fix: 'Retry shortly.' };
    if (err instanceof HubUnavailableError) return { ok: false, code: 'rate_limited', message: 'The live document service did not answer.', fix: 'Retry shortly; read the widget first: the last call may already be applied.' };
    throw err;
  }
}

const notFound: WidgetFailure = { ok: false, code: 'not_found', message: 'No such widget or document.', fix: 'Check the id; you may not have access.' };

function invalid(message: string, errors: WidgetError[]): WidgetFailure {
  return {
    ok: false,
    code: 'widget_invalid',
    message,
    errors,
    fix: 'Fix each error (its line and fix are in errors) and draft again; the live widget is unchanged.',
  };
}

const TOO_COSTLY: WidgetError = {
  line: 1,
  message: 'The drawing takes too long to draw.',
  fix: 'Draw fewer and smaller shapes: large overlapping shapes, patterns, masks and filters are slow to draw.',
};

/** A render that ran past its time limit becomes a refusal, not a server error. */
async function drawn<T>(render: Promise<T>): Promise<WidgetResult<T>> {
  try {
    return { ok: true, value: await render };
  } catch (e) {
    if (e instanceof TooCostlyToDraw) return invalid('The drawing is too costly to draw.', [TOO_COSTLY]);
    throw e;
  }
}

function overRate(user: Caller, kind: 'draft' | 'png', max: number): WidgetFailure | null {
  if (checkRateLimit(`widget-${kind}:${user.id}`, max)) return null;
  return { ok: false, code: 'rate_limited', message: `Too many widget ${kind === 'draft' ? 'drafts' : 'images'} this minute.`, fix: 'Wait a minute and try again.' };
}

async function load(widgetId: string): Promise<Row | null> {
  if (!UUID.test(widgetId)) return null;
  const [row] = await db.select().from(widgets).where(eq(widgets.id, widgetId));
  return row ?? null;
}

/** The labels people edited, from a live document's Y.Doc. */
export function editedLabelsOf(ydoc: Parameters<Parameters<typeof withLiveDoc>[1]>[0]["ydoc"]): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(ydoc.get(WIDGET_LABELS_MAP).getAttrs() as Record<string, unknown>)) {
    const text = typeof value === 'string' ? cleanLabel(value) : '';
    if (text !== '') out[key] = text;
  }
  return out;
}

/**
 * The labels people edited on one document, read from y/hub. Image requests
 * for a page's widgets arrive together; they share one read for 1.5 s, so a
 * busy page cannot take every transform slot.
 */
const editedCache = new Map<string, { settledAt: number | null; read: Promise<Record<string, string>> }>();
const CACHE_MS = 1500;
function allEditedLabels(documentId: string): Promise<Record<string, string>> {
  const hit = editedCache.get(documentId);
  if (hit && (hit.settledAt === null || Date.now() - hit.settledAt < CACHE_MS)) return hit.read;
  const read = withLiveDoc(documentId, async ({ ydoc }) => editedLabelsOf(ydoc));
  const entry = { settledAt: null as number | null, read };
  editedCache.set(documentId, entry);
  read.then(
    () => { entry.settledAt = Date.now(); },
    () => { if (editedCache.get(documentId) === entry) editedCache.delete(documentId); },
  );
  for (const [k, v] of editedCache) if (v.settledAt !== null && Date.now() - v.settledAt >= CACHE_MS) editedCache.delete(k);
  return read;
}

/** The words people see on each published label now: their edits over the publish. `edited` is a snapshot the caller already holds (a frozen export's own); otherwise the shared read. */
async function currentLabels(row: Row, edited?: Record<string, string>): Promise<Record<string, string>> {
  const published = row.publishedSvgLight ? labelsOf(row.publishedSvgLight) : {};
  const labels = edited ?? (await allEditedLabels(row.documentId));
  return Object.fromEntries(Object.entries(published).map(([id, text]) => [id, labels[labelKey(row.id, id)] ?? text]));
}

export type WidgetDraftRequest = {
  source: unknown;
  rows?: unknown;
  /** A records collection to draw from instead of `rows`: the published chart redraws when its records change. */
  collection?: unknown;
  widgetId?: unknown;
  afterBlockId?: unknown;
};

function checkInput(req: WidgetDraftRequest): WidgetError[] {
  const { source, rows, collection } = req;
  if (collection !== undefined && (typeof collection !== 'string' || !RECORD_COLLECTION_RE.test(collection) || rows !== undefined)) {
    return [{ line: 0, message: 'collection is a records collection name, sent instead of rows.', fix: 'Send rows or collection, not both.' }];
  }
  if (typeof source !== 'string' || source.trim() === '') return [{ line: 0, message: 'source is required.', fix: 'Send the whole module as `source`.' }];
  if (Buffer.byteLength(source) > MAX_SOURCE_BYTES) return [{ line: 0, message: 'source is over 1 MB.', fix: 'Draw from rows instead of typing data into the module.' }];
  if (rows !== undefined && JSON.stringify(rows).length > MAX_ROWS_BYTES) return [{ line: 0, message: 'rows are over 1 MB.', fix: 'Aggregate the rows first.' }];
  return [];
}

/**
 * Renders a draft for both themes and stores it beside the live publish. A new
 * widget's block is placed now (it shows nothing until the first publish); a
 * draft with errors changes no live widget. The previews show the draft as
 * people will see it once published, label edits carried.
 */
async function draftWidgetInner(
  user: Caller,
  documentId: string,
  req: WidgetDraftRequest,
): Promise<WidgetResult<{ widgetId: string; blockId: string; previewHash: string; png: { light: string; dark: string }; warnings: string[]; labels: WidgetLabelOutcome[] }>> {
  const limited = overRate(user, 'draft', 30);
  if (limited) return limited;
  const access = await liveDocAccess(documentId, user, true);
  if (!access.ok) return access;
  if (access.format === 'html') return pageRefusal();
  let existing: Row | null = null;
  if (req.widgetId !== undefined) {
    existing = typeof req.widgetId === 'string' ? await load(req.widgetId) : null;
    if (!existing || existing.documentId !== documentId) return notFound;
  }
  const inputErrors = checkInput(req);
  if (inputErrors.length > 0) return invalid('The draft request is invalid.', inputErrors);
  const source = req.source as string;
  const collection = typeof req.collection === 'string' ? req.collection : null;

  const widgetId = existing?.id ?? uuidv7();
  let rows = (req.rows ?? []) as WidgetRow[];
  if (collection !== null) {
    const read = await collectionRows(documentId, collection);
    if ('errors' in read) return invalid("The collection can't be drawn.", read.errors);
    rows = read;
  }
  const draftRows = collection !== null || req.rows !== undefined ? rows : null;
  const rendered = await renderBoth(source, rows, widgetIdPrefix(widgetId));
  if ('errors' in rendered) {
    if (existing) {
      await db
        .update(widgets)
        .set({ draftSource: source, draftRows, draftCollection: collection, draftErrors: rendered.errors, updatedBy: user.id, updatedVia: user.via, updatedAt: new Date() })
        .where(eq(widgets.id, widgetId));
    }
    return invalid(`The draft has ${rendered.errors.length} error${rendered.errors.length === 1 ? '' : 's'}; the live widget is unchanged.`, rendered.errors);
  }

  // Drawn before anything is written, so a drawing refused as too costly saves
  // no draft and places no block.
  const edited = existing ? await withLiveDoc(documentId, async ({ ydoc }) => editedLabels(ydoc, widgetId)) : {};
  const base = existing?.publishedSvgLight ? labelsOf(existing.publishedSvgLight) : {};
  const carried = carryLabels(base, edited, rendered.light.labels);
  const pngs = await drawn(
    Promise.all([rasterise(withLabels(rendered.light.svg, carried.texts), 'light'), rasterise(withLabels(rendered.dark.svg, carried.texts), 'dark')]),
  );
  if (!pngs.ok) return pngs;
  const [light, dark] = pngs.value;

  let blockId: string;
  if (existing) {
    blockId = existing.blockId;
    await db
      .update(widgets)
      .set({ draftSource: source, draftRows, draftCollection: collection, draftErrors: null, updatedBy: user.id, updatedVia: user.via, updatedAt: new Date() })
      .where(eq(widgets.id, widgetId));
  } else {
    try {
      blockId = await placeWidgetBlock(documentId, attributionFor(user, randomUUID()), { widgetId, hash: '', textIds: '' }, typeof req.afterBlockId === 'string' ? req.afterBlockId : undefined);
    } catch (err) {
      return { ok: false, code: 'bad_request', message: `Could not place the widget: ${(err as Error).message}`, fix: 'Read the document and pass a current afterBlockId, or leave it out.' };
    }
    await db.insert(widgets).values({ id: widgetId, documentId, blockId, draftSource: source, draftRows, draftCollection: collection, updatedBy: user.id, updatedVia: user.via });
  }
  return {
    ok: true,
    value: {
      widgetId,
      blockId,
      previewHash: rendered.hash,
      png: { light: light.toString('base64'), dark: dark.toString('base64') },
      warnings: rendered.light.warnings,
      labels: carried.outcomes,
    },
  };
}

/**
 * Publishes the current draft, only if it still renders exactly the preview
 * the agent saw (`previewHash`). Label edits are carried (see carryLabels),
 * and the block gets the new hash so every viewer redraws. The last good
 * publish stays live until this one lands.
 */
async function publishWidgetInner(
  user: Caller,
  widgetId: string,
  previewHash: string,
): Promise<WidgetResult<{ widgetId: string; blockId: string; publishedHash: string; labels: WidgetLabelOutcome[] }>> {
  const row = await load(widgetId);
  if (!row) return notFound;
  const access = await liveDocAccess(row.documentId, user, true);
  if (!access.ok) return access;
  if (row.draftSource === null && row.publishedHash !== null && row.publishedHash === previewHash && row.publishedSvgLight) {
    // A publish that committed but could not reach y/hub: retrying it finishes the block update.
    editedCache.delete(row.documentId);
    await setWidgetBlockProps(row.documentId, attributionFor(user, randomUUID()), row.blockId, { widgetId, hash: row.publishedHash, textIds: Object.keys(labelsOf(row.publishedSvgLight)).join(' ') });
    return { ok: true, value: { widgetId, blockId: row.blockId, publishedHash: row.publishedHash, labels: [] } };
  }
  if (row.draftSource === null || row.draftErrors !== null) {
    return invalid('There is no valid draft to publish.', (row.draftErrors as WidgetError[] | null) ?? []);
  }
  // A chart bound to a collection publishes its records as they are now: if
  // they changed since the draft, the preview no longer matches.
  let rows = (row.draftRows ?? []) as WidgetRow[];
  if (row.draftCollection !== null) {
    const read = await collectionRows(row.documentId, row.draftCollection);
    if ('errors' in read) return invalid("The collection can't be drawn.", read.errors);
    rows = read;
  }
  const rendered = await renderBoth(row.draftSource, rows, widgetIdPrefix(widgetId));
  if ('errors' in rendered) return invalid('The draft no longer renders.', rendered.errors);
  if (rendered.hash !== previewHash) {
    return {
      ok: false,
      code: 'widget_invalid',
      message: 'The current draft is not the preview you saw (its records may have changed).',
      fix: 'Draft again, look at the new preview, and publish its previewHash.',
      previewHash: rendered.hash,
    };
  }
  const updated = await db
    .update(widgets)
    .set({
      publishedSource: row.draftSource,
      publishedSvgLight: rendered.light.svg,
      publishedSvgDark: rendered.dark.svg,
      publishedHash: rendered.hash,
      rows: row.draftCollection !== null ? rows : row.draftRows,
      collection: row.draftCollection,
      draftSource: null,
      draftRows: null,
      draftCollection: null,
      draftErrors: null,
      updatedBy: user.id,
      updatedVia: user.via,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(widgets.id, widgetId),
        eq(widgets.draftSource, row.draftSource),
        sql`${widgets.draftRows} IS NOT DISTINCT FROM ${row.draftRows === null ? null : JSON.stringify(row.draftRows)}::jsonb`,
        sql`${widgets.publishedHash} IS NOT DISTINCT FROM ${row.publishedHash}`,
      ),
    )
    .returning({ id: widgets.id });
  if (updated.length === 0) {
    return { ok: false, code: 'conflict', message: 'The widget changed while publishing.', fix: 'Read the widget, draft again and publish the new preview.' };
  }

  const by = attributionFor(user, randomUUID());
  const base = row.publishedSvgLight ? labelsOf(row.publishedSvgLight) : {};
  const edited = await withLiveDoc(row.documentId, async ({ ydoc }) => editedLabels(ydoc, widgetId));
  const carried = carryLabels(base, edited, rendered.light.labels);
  if (carried.drop.length > 0) {
    await patchLiveDoc(row.documentId, by, (ydoc) => {
      // A cleared entry is an empty string: editedLabels reads it as no edit.
      const node = ydoc.get(WIDGET_LABELS_MAP);
      for (const textId of carried.drop) node.setAttr(labelKey(widgetId, textId), '');
    });
  }
  editedCache.delete(row.documentId);
  await setWidgetBlockProps(row.documentId, by, row.blockId, {
    widgetId,
    hash: rendered.hash,
    textIds: Object.keys(rendered.light.labels).join(' '),
  });
  return { ok: true, value: { widgetId, blockId: row.blockId, publishedHash: rendered.hash, labels: carried.outcomes } };
}

export type WidgetLabelDTO = { textId: string; text: string; published: string; edited: boolean };
export type WidgetDTO = {
  id: string;
  documentId: string;
  blockId: string;
  source: string | null;
  rows: unknown;
  collection: string | null;
  publishedHash: string | null;
  labels: WidgetLabelDTO[];
  draft: { source: string; rows: unknown; collection: string | null; errors: WidgetError[] | null } | null;
  updatedAt: string;
};

/** The widget as an agent reads it: the published source and rows, each label with the words people see now. */
async function getWidgetInner(user: Caller, widgetId: string): Promise<WidgetResult<WidgetDTO>> {
  const row = await load(widgetId);
  if (!row) return notFound;
  const read = await liveDocAccess(row.documentId, user, false);
  if (!read.ok) return notFound;
  const write = await liveDocAccess(row.documentId, user, true);
  const published = row.publishedSvgLight ? labelsOf(row.publishedSvgLight) : {};
  const edited = await withLiveDoc(row.documentId, async ({ ydoc }) => editedLabels(ydoc, row.id));
  return {
    ok: true,
    value: {
      id: row.id,
      documentId: row.documentId,
      blockId: row.blockId,
      source: row.publishedSource,
      rows: row.rows,
      collection: row.collection,
      publishedHash: row.publishedHash,
      labels: Object.entries(published).map(([textId, words]) => ({ textId, text: Object.hasOwn(edited, textId) ? edited[textId]! : words, published: words, edited: Object.hasOwn(edited, textId) })),
      // A draft is the editors' work in progress; readers see only what is published.
      draft:
        row.draftSource === null || !write.ok
          ? null
          : { source: row.draftSource, rows: row.draftRows, collection: row.draftCollection, errors: row.draftErrors as WidgetError[] | null },
      updatedAt: row.updatedAt.toISOString(),
    },
  };
}

/** Sets a published label's words (what a person's in-place edit does), as an agent. */
async function setWidgetLabelInner(user: Caller, widgetId: string, textId: string, text: string): Promise<WidgetResult<{ widgetId: string; textId: string; text: string }>> {
  const row = await load(widgetId);
  if (!row) return notFound;
  const access = await liveDocAccess(row.documentId, user, true);
  if (!access.ok) return access;
  const published = row.publishedSvgLight ? labelsOf(row.publishedSvgLight) : {};
  if (!Object.hasOwn(published, textId)) {
    return { ok: false, code: 'bad_request', message: `The widget has no label ${JSON.stringify(textId)}.`, fix: `Use one of: ${Object.keys(published).join(', ') || '(none; publish first)'}.` };
  }
  const clean = cleanLabel(text);
  editedCache.delete(row.documentId);
  await patchLiveDoc(row.documentId, attributionFor(user, randomUUID()), (ydoc) => {
    ydoc.get(WIDGET_LABELS_MAP).setAttr(labelKey(widgetId, textId), clean);
  });
  return { ok: true, value: { widgetId, textId, text: clean } };
}

/** The live widget as people see it (their label edits applied), as SVG or PNG. */
async function widgetImageInner(user: Caller, widgetId: string, theme: WidgetTheme, format: 'svg' | 'png'): Promise<WidgetResult<{ svg: string } | { png: Buffer }>> {
  const row = await load(widgetId);
  if (!row) return notFound;
  const access = await liveDocAccess(row.documentId, user, false);
  if (!access.ok) return notFound;
  const published = theme === 'light' ? row.publishedSvgLight : row.publishedSvgDark;
  const limited = format === 'png' ? overRate(user, 'png', 120) : null;
  if (limited) return limited;
  if (!published) return { ok: false, code: 'not_found', message: 'The widget has not been published yet.', fix: 'Publish a draft first.' };
  const svg = withLabels(published, await currentLabels(row));
  if (format === 'svg') return { ok: true, value: { svg } };
  const png = await drawn(rasterise(svg, theme));
  return png.ok ? { ok: true, value: { png: png.value } } : png;
}

/** The published SVG of a widget of `documentId`, the way a frozen export draws it (light theme, label edits applied from the export's own `edited` snapshot). */
export async function frozenWidgetSvg(documentId: string, widgetId: string, edited: Record<string, string>): Promise<string | null> {
  const row = await load(widgetId);
  if (!row || row.documentId !== documentId || !row.publishedSvgLight) return null;
  return withLabels(row.publishedSvgLight, await currentLabels(row, edited));
}

export const draftWidget = (...args: Parameters<typeof draftWidgetInner>) => guarded(() => draftWidgetInner(...args)) as ReturnType<typeof draftWidgetInner>;
export const publishWidget = (...args: Parameters<typeof publishWidgetInner>) => guarded(() => publishWidgetInner(...args)) as ReturnType<typeof publishWidgetInner>;
export const getWidget = (...args: Parameters<typeof getWidgetInner>) => guarded(() => getWidgetInner(...args)) as ReturnType<typeof getWidgetInner>;
export const setWidgetLabel = (...args: Parameters<typeof setWidgetLabelInner>) => guarded(() => setWidgetLabelInner(...args)) as ReturnType<typeof setWidgetLabelInner>;
export const widgetImage = (...args: Parameters<typeof widgetImageInner>) => guarded(() => widgetImageInner(...args)) as ReturnType<typeof widgetImageInner>;
