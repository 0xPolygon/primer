import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DataTableBlockProps } from '@primer/blocks';
import { RECORDS_REV_MAP, useLiveEnv } from './liveEnv.ts';
import { fetchRecords, writeRecordOps, type RecordRow } from './recordsApi.ts';
import './dataTable.css';

type Column = { key: string; label: string };

function parseColumns(raw: string): Column[] {
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    return value
      .filter((c): c is { key: string; label?: unknown } => typeof c === 'object' && c !== null && typeof (c as { key?: unknown }).key === 'string')
      .map((c) => ({ key: c.key, label: typeof c.label === 'string' && c.label !== '' ? c.label : c.key }));
  } catch {
    return [];
  }
}

/**
 * A typed cell's value as the column holds it: a column of numbers (by the
 * cell's own value, or else the column's first filled cell) keeps numbers,
 * one of booleans keeps booleans; anything that doesn't parse stays text.
 */
export function cellValue(text: string, current: unknown, column: unknown[]): unknown {
  const kind = typeof (current ?? column.find((v) => v !== null && v !== undefined && v !== ''));
  const trimmed = text.trim();
  if (kind === 'number' && trimmed !== '' && Number.isFinite(Number(trimmed))) return Number(trimmed);
  if (kind === 'boolean' && (trimmed === 'true' || trimmed === 'false')) return trimmed === 'true';
  return text;
}

const show = (v: unknown): string => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * A data-table block: the rows of one records collection, live. Whoever writes
 * the records (an agent through MCP, another person) touches the document's
 * `recordsRev` map, which every connected client observes, so the table
 * refetches by itself. People who may edit change cells, add and remove rows.
 */
export function DataTableView(props: { blockId: string; props: DataTableBlockProps; update: (props: Partial<DataTableBlockProps>) => void }) {
  const { doc, documentId, canWrite } = useLiveEnv();
  const { collection } = props.props;
  const [rows, setRows] = useState<RecordRow[]>([]);
  // Columns read from the records count only once they have loaded.
  const [loaded, setLoaded] = useState(false);
  const [more, setMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [newColumn, setNewColumn] = useState('');
  // Only the latest fetch lands: an older one (another collection's, say) never overwrites it.
  const latest = useRef(0);

  const load = useCallback(() => {
    if (!collection) return;
    const request = ++latest.current;
    fetchRecords(documentId, collection)
      .then((out) => request === latest.current && (setRows(out.records), setMore(out.more), setError(null), setLoaded(true)))
      .catch((e: Error) => request === latest.current && setError(e.message));
  }, [documentId, collection]);

  useEffect(() => {
    setRows([]);
    setLoaded(false);
    load();
  }, [load]);
  useEffect(() => {
    if (!collection) return;
    const node = doc.get(RECORDS_REV_MAP);
    const onChange = (event: { keysChanged: Set<string> }) => event.keysChanged.has(collection) && load();
    node.observe(onChange as never);
    return () => node.unobserve(onChange as never);
  }, [doc, collection, load]);

  const columns = useMemo(() => {
    const declared = parseColumns(props.props.columns);
    if (declared.length > 0) return declared;
    const keys = new Set<string>();
    for (const r of rows) for (const k of Object.keys(r.data)) keys.add(k);
    return [...keys].map((key) => ({ key, label: key }));
  }, [props.props.columns, rows]);

  /** A new column (a table with none yet has nowhere to type otherwise). */
  const addColumn = () => {
    const label = newColumn.trim();
    // A record key is at most 64 characters (apps/api/src/records/store.ts); the label keeps the full name.
    const key = label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64).replace(/_+$/, '');
    if (!key || columns.some((c) => c.key === key)) return;
    props.update({ columns: JSON.stringify([...columns, { key, label }]) });
    setNewColumn('');
  };

  const write = async (op: Parameters<typeof writeRecordOps>[1][number]) => {
    const failure = await writeRecordOps(documentId, [op]).catch(() => 'The change could not be sent. Check your connection and try again.');
    setError(failure);
    if (failure) load();
    return failure;
  };

  if (!collection) {
    return (
      <div className="primer-data-table primer-data-table-setup" contentEditable={false}>
        <label>
          Collection
          <input value={name} onChange={(e) => setName(e.target.value)} disabled={!canWrite} placeholder="e.g. tasks" />
        </label>
        <button type="button" disabled={!canWrite || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(name)} onClick={() => props.update({ collection: name })}>
          Show this collection
        </button>
      </div>
    );
  }

  return (
    <div className="primer-data-table" data-collection={collection} contentEditable={false}>
      <div className="primer-data-table-bar">
        <span className="primer-data-table-name">{collection}</span>
        {canWrite && (
          <span className="primer-data-table-column">
            <input value={newColumn} onChange={(e) => setNewColumn(e.target.value)} placeholder="New column" aria-label="New column name" maxLength={100} />
            <button type="button" disabled={newColumn.trim() === '' || !loaded} onClick={addColumn}>
              Add column
            </button>
          </span>
        )}
        {canWrite && (
          <button type="button" className="primer-data-table-add" onClick={() => void write({ verb: 'set', collection, recordId: `row-${Date.now().toString(36)}`, data: {}, expectVersion: 0 })}>
            Add row
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="primer-data-table-error">
          {error}{' '}
          <button type="button" onClick={load}>
            Try again
          </button>
        </p>
      )}
      <div className="primer-data-table-scroll">
        <table>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col">
                  {c.label}
                </th>
              ))}
              {canWrite && <th className="primer-data-table-actions" aria-label="Row actions" />}
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td className="primer-data-table-empty" colSpan={columns.length + 1}>
                  No records yet.
                </td>
              </tr>
            )}
            {rows.map((row, index) => (
              <tr key={row.recordId}>
                {columns.map((c) => (
                  <td key={c.key}>
                    {canWrite ? (
                      <CellInput
                        value={show(row.data[c.key])}
                        label={`${c.label}, row ${index + 1}`}
                        version={row.version}
                        onCommit={(text, version) =>
                          write({
                            verb: 'update',
                            collection,
                            recordId: row.recordId,
                            data: { [c.key]: cellValue(text, row.data[c.key], rows.map((r) => r.data[c.key])) },
                            expectVersion: version,
                          })
                        }
                      />
                    ) : (
                      show(row.data[c.key])
                    )}
                  </td>
                ))}
                {canWrite && (
                  <td className="primer-data-table-actions">
                    <button
                      type="button"
                      aria-label={`Delete row ${index + 1}`}
                      onClick={() => {
                        if (!window.confirm(`Delete row ${index + 1}? Everyone viewing this table loses it.`)) return;
                        void write({ verb: 'delete', collection, recordId: row.recordId, expectVersion: row.version });
                      }}
                    >
                      Delete
                    </button>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {more && <p className="primer-data-table-more">Showing the first 500 records.</p>}
    </div>
  );
}

/**
 * A cell: edits stay local until Enter or blur, then are written once if they
 * changed. While someone types, a remote change to the cell neither replaces
 * their draft nor its base version, so the write meets a version conflict
 * instead of silently discarding either side.
 */
function CellInput(props: { value: string; label: string; version: number; onCommit: (text: string, version: number) => Promise<unknown> }) {
  const [draft, setDraft] = useState<{ text: string; version: number; sent?: boolean } | null>(null);
  // A sent draft shows until the cell's record changes (the write landing, or a refresh after a refusal).
  useEffect(() => setDraft((d) => (d?.sent ? null : d)), [props.value, props.version]);
  const text = draft?.text ?? props.value;
  const commit = () => {
    if (!draft || draft.sent) return;
    if (draft.text === props.value) return setDraft(null);
    const sent = { ...draft, sent: true };
    setDraft(sent);
    // A refused write shows the cell's current value again (the refusal is shown above the table).
    void props.onCommit(draft.text, draft.version).then((failure) => failure && setDraft((d) => (d === sent ? null : d)));
  };
  return (
    <input
      aria-label={props.label}
      value={text}
      onChange={(e) => setDraft({ text: e.target.value, version: draft && !draft.sent ? draft.version : props.version })}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.currentTarget.blur();
      }}
    />
  );
}
