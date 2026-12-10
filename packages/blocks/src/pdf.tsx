/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useState } from 'react';
import { createReactBlockSpec } from '@blocknote/react';
import { BLOCK_TEXT_EN } from './text.ts';
import { httpUrl } from './url.ts';

/**
 * A PDF by link, shown as a card that opens it in a new tab. It is never
 * framed: the link is client-writable, and an `<object>` renders whatever
 * content type the linked server answers with (the `type` attribute is only a
 * hint), which would run any page in the document. Exports carry just the link.
 */
export const pdfBlock = createReactBlockSpec(
  { type: 'pdf', propSchema: { url: { default: '' }, name: { default: '' } }, content: 'none' },
  {
    render: (props) => <PdfView {...(props as unknown as ViewProps)} />,
    toExternalHTML: (props) => {
      const url = httpUrl(props.block.props.url);
      return url ? (
        <p data-primer-pdf="">
          <a href={url}>{props.block.props.name || url}</a>
        </p>
      ) : (
        <p />
      );
    },
  },
);

type ViewProps = {
  block: { id: string; props: { url: string; name: string } };
  editor: { isEditable: boolean; updateBlock(id: string, update: { props: { url: string; name: string } }): unknown };
};

function PdfView({ block, editor }: ViewProps) {
  const text = BLOCK_TEXT_EN;
  const [draft, setDraft] = useState('');
  const url = httpUrl(block.props.url);
  const set = (next: string) => editor.updateBlock(block.id, { props: { url: next, name: block.props.name } });
  if (!url) {
    if (!editor.isEditable) return null;
    return (
      <form
        className="primer-embed-form"
        contentEditable={false}
        onSubmit={(e) => {
          e.preventDefault();
          if (httpUrl(draft)) set(httpUrl(draft));
        }}
      >
        <input type="url" aria-label={text.pdfPlaceholder} placeholder={text.pdfPlaceholder} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" disabled={!httpUrl(draft)}>
          {text.pdfAdd}
        </button>
      </form>
    );
  }
  return (
    <div className="primer-pdf" contentEditable={false}>
      <a className="primer-pdf-card" href={url} target="_blank" rel="noopener noreferrer">
        <span className="primer-pdf-badge" aria-hidden="true">
          PDF
        </span>
        <span className="primer-pdf-name">{block.props.name || url}</span>
        <span className="primer-pdf-open">{text.pdfOpen}</span>
      </a>
      {editor.isEditable && (
        <button type="button" className="primer-embed-change" onClick={() => set('')}>
          {text.pdfChange}
        </button>
      )}
    </div>
  );
}
