/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useState } from 'react';
import { createReactBlockSpec } from '@blocknote/react';
import { BLOCK_TEXT_EN } from './text.ts';
import { httpUrl } from './url.ts';

/** A PDF by link: shown in the browser's own viewer, with an open link as the fallback. Exports carry just the link. */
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
      <object className="primer-pdf-frame" data={url} type="application/pdf" aria-label={block.props.name || text.pdfOpen}>
        <p>{text.pdfFallback}</p>
      </object>
      <div className="primer-pdf-bar">
        <a href={url} target="_blank" rel="noopener noreferrer">
          {block.props.name || text.pdfOpen}
        </a>
        {editor.isEditable && (
          <button type="button" className="primer-embed-change" onClick={() => set('')}>
            {text.pdfChange}
          </button>
        )}
      </div>
    </div>
  );
}
