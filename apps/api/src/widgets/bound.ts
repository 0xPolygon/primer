import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { db } from '../db/client.ts';
import { widgets } from '../db/schema.ts';
import type { HubAttribution } from '../live/hub-client.ts';
import { logger } from '../logger.ts';
import { setWidgetBlockProps } from './blockProps.ts';
import { collectionRows } from './records.ts';
import { renderBoth, widgetIdPrefix } from './render.ts';

/**
 * Redraws the published widgets bound to any of `collections` from their
 * records, keeping the published source. A render that fails leaves the last
 * good publish live. The compare-and-set on `published_hash` keeps two
 * concurrent refreshes (or a publish) from overwriting each other.
 */
export async function refreshBoundWidgets(documentId: string, collections: string[], by: HubAttribution): Promise<void> {
  if (collections.length === 0) return;
  const bound = await db
    .select()
    .from(widgets)
    .where(and(eq(widgets.documentId, documentId), inArray(widgets.collection, collections), isNotNull(widgets.publishedSource)));
  for (const first of bound) {
    // A lost compare-and-set means another refresh or a publish landed first:
    // draw again from the current records so the newest write is not dropped.
    let widget: typeof first | undefined = first;
    for (let attempt = 0; widget?.publishedSource && collections.includes(widget.collection!) && attempt < 3; attempt++) {
      const rows = await collectionRows(documentId, widget.collection!);
      if ('errors' in rows) {
        logger.warn({ widgetId: widget.id, errors: rows.errors }, 'widget: bound collection is too large to draw');
        break;
      }
      const rendered = await renderBoth(widget.publishedSource, rows, widgetIdPrefix(widget.id));
      if ('errors' in rendered) {
        logger.warn({ widgetId: widget.id, errors: rendered.errors }, 'widget: records no longer render; the last publish stays');
        break;
      }
      if (rendered.hash === widget.publishedHash) break;
      const updated = await db
        .update(widgets)
        .set({ publishedSvgLight: rendered.light.svg, publishedSvgDark: rendered.dark.svg, publishedHash: rendered.hash, rows, updatedAt: new Date() })
        .where(and(eq(widgets.id, widget.id), sql`${widgets.publishedHash} IS NOT DISTINCT FROM ${widget.publishedHash}`))
        .returning({ id: widgets.id });
      if (updated.length > 0) {
        await setWidgetBlockProps(documentId, by, widget.blockId, {
          widgetId: widget.id,
          hash: rendered.hash,
          textIds: Object.keys(rendered.light.labels).join(' '),
        });
        break;
      }
      [widget] = await db.select().from(widgets).where(eq(widgets.id, widget.id));
    }
  }
}
