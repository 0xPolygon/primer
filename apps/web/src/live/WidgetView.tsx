import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { WidgetBlockProps } from '@primer/blocks';
import { api } from '../lib/fetch.ts';
import { WIDGET_LABELS_MAP, useLiveEnv } from './liveEnv.ts';
import { applyLabels, parseSafeSvg } from './widgetSvg.ts';
import './widget.css';
import robotoRegular from 'roboto-fontface/fonts/roboto/Roboto-Regular.woff2?url';
import robotoMedium from 'roboto-fontface/fonts/roboto/Roboto-Medium.woff2?url';
import robotoBold from 'roboto-fontface/fonts/roboto/Roboto-Bold.woff2?url';

let fontLoaded = false;

/** Widgets draw in Roboto here and on the server (apps/api/src/widgets/raster.ts), so the page shows what the agent's preview showed. */
function loadWidgetFont(): void {
  if (fontLoaded || typeof FontFace === 'undefined' || typeof document === 'undefined') return;
  fontLoaded = true;
  for (const [url, weight] of [[robotoRegular, '400'], [robotoMedium, '500'], [robotoBold, '700']] as const) {
    const face = new FontFace('Roboto', `url(${url}) format('woff2')`, { weight });
    document.fonts.add(face);
    void face.load().catch(() => undefined);
  }
}

const MAX_LABEL = 500;

/** The edited words of this widget's labels in the shared map, by text id. */
function editedLabels(attrs: Record<string, unknown>, widgetId: string): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const prefix = `${widgetId}/`;
  for (const [key, value] of Object.entries(attrs)) {
    if (key.startsWith(prefix) && typeof value === 'string' && value !== '') out[key.slice(prefix.length)] = value.slice(0, MAX_LABEL);
  }
  return out;
}

/**
 * A widget block: the published SVG for the page's theme, checked
 * (parseSafeSvg) and mounted as nodes, never as markup. Each label shows the
 * words people gave it (the document's `widgetLabels` map, followed live);
 * people who may edit click a label to change its words in place.
 */
export function WidgetView(props: { blockId: string; props: WidgetBlockProps }) {
  const { doc, canWrite, theme } = useLiveEnv();
  const { widgetId, hash } = props.props;
  const box = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<Element | null>(null);
  const [failed, setFailed] = useState(false);
  const [editing, setEditing] = useState<{ textId: string; rect: DOMRect; text: string } | null>(null);
  useEffect(loadWidgetFont, []);

  // The live publish, redrawn when it changes (its hash is on the block) or the theme flips.
  useEffect(() => {
    if (!widgetId || !hash) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // The image route applies labels too; the map below keeps them current
    // without a refetch. A busy server (429, 5xx) is asked again, backing off.
    const load = (attempt: number) =>
      void api(`/api/widgets/${encodeURIComponent(widgetId)}/image?theme=${theme}&v=${hash}`)
        .then(async (res) => {
          if (!live) return;
          if ((res.status === 429 || res.status >= 500) && attempt < 5) {
            timer = setTimeout(() => load(attempt + 1), 500 * 2 ** attempt);
            return;
          }
          const safe = res.ok ? parseSafeSvg(await res.text()) : null;
          setFailed(safe === null);
          setSvg(safe);
        })
        .catch(() => live && attempt < 5 && (timer = setTimeout(() => load(attempt + 1), 500 * 2 ** attempt)));
    load(0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [widgetId, hash, theme]);

  // The checked tree is mounted as nodes, never as markup.
  useLayoutEffect(() => {
    box.current?.replaceChildren(...(svg ? [document.importNode(svg, true)] : []));
  }, [svg]);

  // Labels show their current words, and follow every edit.
  useLayoutEffect(() => {
    const root = box.current;
    if (!root || !svg) return;
    const node = doc.get(WIDGET_LABELS_MAP);
    const push = () => applyLabels(root, editedLabels(node.getAttrs() as Record<string, unknown>, widgetId));
    push();
    node.observe(push as never);
    return () => node.unobserve(push as never);
  }, [doc, svg, widgetId]);

  const onClick = (e: React.MouseEvent) => {
    if (!canWrite) return;
    const el = (e.target as Element).closest('[data-text-id]');
    if (!el || !box.current?.contains(el)) return;
    setEditing({ textId: el.getAttribute('data-text-id')!, rect: el.getBoundingClientRect(), text: el.textContent ?? '' });
  };

  const commit = (text: string) => {
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL);
    if (editing && clean !== '' && clean !== editing.text) doc.get(WIDGET_LABELS_MAP).setAttr(`${widgetId}/${editing.textId}`, clean);
    setEditing(null);
  };

  if (!hash) {
    return (
      <div className="primer-widget primer-widget-empty" data-widget-id={widgetId} contentEditable={false}>
        Drawing in progress.
      </div>
    );
  }
  return (
    <div className="primer-widget" data-widget-id={widgetId} contentEditable={false}>
      {failed && <p role="alert">This drawing could not be shown.</p>}
      <div ref={box} className={`primer-widget-svg${canWrite ? ' primer-widget-editable' : ''}`} onClick={onClick} />
      {editing && (
        <input
          className="primer-widget-edit"
          aria-label="Chart label"
          autoFocus
          defaultValue={editing.text}
          maxLength={MAX_LABEL}
          style={{
            // Cover the label it edits, at about its size.
            left: editing.rect.left - 4,
            top: editing.rect.top - 2,
            height: Math.max(editing.rect.height + 4, 28),
            minWidth: Math.max(editing.rect.width + 16, 120),
            fontSize: Math.min(Math.max(Math.round(editing.rect.height * 0.75), 13), 32),
          }}
          onBlur={(e) => commit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit(e.currentTarget.value);
            if (e.key === 'Escape') setEditing(null);
          }}
        />
      )}
    </div>
  );
}
