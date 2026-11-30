import type * as Y from '@y/y';
import { WIDGET_LABELS_MAP } from '../live/mapPatch.ts';

/**
 * A label's words live in the document's `widgetLabels` map, keyed
 * `<widgetId>/<textId>`, written by people's in-place edits (and by agents
 * through primer_widget_set_label). A label with no entry shows the published
 * words. Labels are one line, capped, never blank (an empty value is no edit): the map is writable by every editor.
 */
export const MAX_LABEL_CHARS = 500;

export const labelKey = (widgetId: string, textId: string) => `${widgetId}/${textId}`;

/** One line, trimmed, capped. */
export function cleanLabel(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS);
}

/** The edited words of a widget's labels in a document state, by text id. */
export function editedLabels(ydoc: Y.Doc, widgetId: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const prefix = `${widgetId}/`;
  for (const [key, value] of Object.entries(ydoc.get(WIDGET_LABELS_MAP).getAttrs() as Record<string, unknown>)) {
    const text = typeof value === 'string' ? cleanLabel(value) : '';
    if (key.startsWith(prefix) && text !== '') out[key.slice(prefix.length)] = text;
  }
  return out;
}

export type WidgetLabelOutcome = { textId: string; status: 'carried' | 'kept'; text: string; agentText: string };

/**
 * Three-way carry of label words over a republish, per text id the new publish
 * draws: `base` = the previous publish's words, `mine` = people's edits,
 * `theirs` = the new publish's. A person's edit is never lost: if the agent
 * changed the same label too, the person's words stay and the agent is told
 * (`kept`). `drop` lists ids whose edit no longer differs from the publish.
 */
export function carryLabels(
  base: Record<string, string>,
  mine: Record<string, string>,
  theirs: Record<string, string>,
): { texts: Record<string, string>; outcomes: WidgetLabelOutcome[]; drop: string[] } {
  const texts: Record<string, string> = Object.create(null);
  const outcomes: WidgetLabelOutcome[] = [];
  const drop: string[] = [];
  for (const [textId, agentText] of Object.entries(theirs)) {
    const current = Object.hasOwn(mine, textId) ? mine[textId]! : null;
    if (current === null || current === agentText || current === base[textId]) {
      texts[textId] = agentText;
      if (current !== null) drop.push(textId);
    } else if (agentText === base[textId]) {
      texts[textId] = current;
      outcomes.push({ textId, status: 'carried', text: current, agentText });
    } else {
      texts[textId] = current;
      outcomes.push({ textId, status: 'kept', text: current, agentText });
    }
  }
  return { texts, outcomes, drop };
}
