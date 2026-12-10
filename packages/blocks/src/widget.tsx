/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { createReactBlockSpec } from '@blocknote/react';
import { usePrimerBlockServices, type WidgetBlockProps } from './services.ts';

/**
 * A `widget` block: an agent-drawn SVG diagram or chart. The drawing itself
 * (source, rows, the published SVG for each theme) lives in the API's `widgets`
 * table; the document holds its id, the hash of the live publish (viewers
 * redraw when it changes) and its label text ids, space-separated. Each
 * label's words live in the document's `widgetLabels` map.
 */
export const widgetBlock = createReactBlockSpec(
  {
    type: 'widget',
    propSchema: {
      widgetId: { default: '' },
      hash: { default: '' },
      textIds: { default: '' },
    },
    content: 'none',
  },
  {
    render: ({ block }) => <WidgetSlot blockId={block.id} props={block.props as WidgetBlockProps} />,
    // Markdown and external HTML keep a reference: a fenced `primer-widget`
    // block naming the widget.
    toExternalHTML: ({ block }) => (
      <pre>
        <code className="language-primer-widget">{(block.props as WidgetBlockProps).widgetId}</code>
      </pre>
    ),
  },
);

function WidgetSlot(props: { blockId: string; props: WidgetBlockProps }) {
  const WidgetView = usePrimerBlockServices()?.WidgetView;
  if (WidgetView) return <WidgetView {...props} />;
  return <div className="primer-widget" data-widget-id={props.props.widgetId} />;
}
