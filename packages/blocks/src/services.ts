import { createContext, useContext, type ComponentType } from 'react';

/** Props of a `widget` block (see widget.tsx). */
export type WidgetBlockProps = { widgetId: string; hash: string; textIds: string };
/** Props of a `dataTable` block (see dataTable.tsx). */
export type DataTableBlockProps = { collection: string; columns: string };

/**
 * What Primer's blocks need from the app around them. The web editor provides
 * it; without it (the server editor, static renders) the blocks render a
 * placeholder.
 */
export type PrimerBlockServices = {
  /** Renders a widget block's SVG and in-place label editing (the web editor). */
  WidgetView?: ComponentType<{ blockId: string; props: WidgetBlockProps }>;
  /** Renders a data-table block's rows with cell editing, live (the web editor). */
  DataTableView?: ComponentType<{
    blockId: string;
    props: DataTableBlockProps;
    /** Sets the block's props (the collection, the columns). */
    update: (props: Partial<DataTableBlockProps>) => void;
  }>;
};

export const PrimerBlocksContext = createContext<PrimerBlockServices | null>(null);

export function usePrimerBlockServices(): PrimerBlockServices | null {
  return useContext(PrimerBlocksContext);
}
