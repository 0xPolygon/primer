/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { createReactBlockSpec } from '@blocknote/react';
import { usePrimerBlockServices, type DataTableBlockProps } from './services.ts';

/**
 * A `dataTable` block: a view over one records collection of the document,
 * never a store of its own. `columns` is JSON `[{ key, label }]`. The rows are
 * the collection's records, read and written through the records API.
 */
export const dataTableBlock = createReactBlockSpec(
  {
    type: 'dataTable',
    propSchema: {
      collection: { default: '' },
      columns: { default: '[]' },
    },
    content: 'none',
  },
  {
    render: ({ block, editor }) => (
      <DataTableSlot
        blockId={block.id}
        props={block.props as DataTableBlockProps}
        update={(props) => editor.updateBlock(block, { props } as never)}
      />
    ),
    // Markdown and external HTML keep a reference: a fenced `primer-data-table`
    // block with the table's props.
    toExternalHTML: ({ block }) => {
      const { collection, columns } = block.props as DataTableBlockProps;
      return (
        <pre>
          <code className="language-primer-data-table">{JSON.stringify({ collection, columns: safeJson(columns) })}</code>
        </pre>
      );
    },
  },
);

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function DataTableSlot(props: { blockId: string; props: DataTableBlockProps; update: (props: Partial<DataTableBlockProps>) => void }) {
  const DataTableView = usePrimerBlockServices()?.DataTableView;
  if (DataTableView) return <DataTableView {...props} />;
  return <div className="primer-data-table" data-block-id={props.blockId} />;
}
