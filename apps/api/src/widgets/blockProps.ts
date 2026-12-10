import { editLiveDoc } from '../live/transform.ts';
import { applyOps, OpsError, type LiveOp } from '../live/ops.ts';
import type { HubAttribution } from '../live/hub-client.ts';

/** The widget block's props: the widget, the live publish's hash, the label ids it draws. */
export type WidgetProps = { widgetId: string; hash: string; textIds: string };

const widgetBlock = (id: string | undefined, props: WidgetProps) => ({ json: { ...(id ? { id } : {}), type: 'widget', props } });

/** Places a new, empty widget block after `afterBlockId`, or at the end. Returns its block id. */
export async function placeWidgetBlock(documentId: string, by: HubAttribution, props: WidgetProps, afterBlockId?: string): Promise<string> {
  const blockId = crypto.randomUUID();
  const op: LiveOp = afterBlockId
    ? { op: 'add', at: afterBlockId, position: 'after', blocks: [widgetBlock(blockId, props)] }
    : { op: 'add', position: 'end', blocks: [widgetBlock(blockId, props)] };
  await editLiveDoc(documentId, by, async (before) => (await applyOps(before, [op])).doc);
  return blockId;
}

/** Sets a placed widget block's props (a publish, a chart redraw). A block a person deleted stays deleted. */
export async function setWidgetBlockProps(documentId: string, by: HubAttribution, blockId: string, props: WidgetProps): Promise<void> {
  const op: LiveOp = { op: 'update', target: blockId, block: widgetBlock(undefined, props) };
  try {
    await editLiveDoc(documentId, by, async (before) => (await applyOps(before, [op])).doc);
  } catch (err) {
    if (!(err instanceof OpsError)) throw err;
  }
}
