/** @jsxRuntime automatic */
/** @jsxImportSource react */
import { useState } from 'react';
import { createReactBlockSpec } from '@blocknote/react';
import { BLOCK_TEXT_EN } from './text.ts';
import { embedSrc, httpUrl } from './url.ts';

/**
 * An embed: a link, shown in an iframe when its site is on the allowlist
 * (YouTube, Vimeo, Loom, Figma: see url.ts) and as a plain link otherwise.
 * The frame is sandboxed, and the document is client-writable, so only the
 * allowlist's own player URLs are ever framed. Exports carry just the link.
 */
export const embedBlock = createReactBlockSpec(
  { type: 'embed', propSchema: { url: { default: '' } }, content: 'none' },
  {
    render: (props) => <EmbedView {...(props as unknown as ViewProps)} />,
    toExternalHTML: (props) => <EmbedLink url={httpUrl(props.block.props.url)} />,
  },
);

type ViewProps = {
  block: { id: string; props: { url: string } };
  editor: { isEditable: boolean; updateBlock(id: string, update: { props: { url: string } }): unknown };
};

function EmbedLink({ url }: { url: string }) {
  return url ? (
    <p data-primer-embed="">
      <a href={url}>{url}</a>
    </p>
  ) : (
    <p />
  );
}

function EmbedView({ block, editor }: ViewProps) {
  const text = BLOCK_TEXT_EN;
  const [draft, setDraft] = useState('');
  const url = httpUrl(block.props.url);
  const src = embedSrc(url);
  const set = (next: string) => editor.updateBlock(block.id, { props: { url: next } });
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
        <input type="url" aria-label={text.embedPlaceholder} placeholder={text.embedPlaceholder} value={draft} onChange={(e) => setDraft(e.target.value)} />
        <button type="submit" disabled={!httpUrl(draft)}>
          {text.embedAdd}
        </button>
      </form>
    );
  }
  return (
    <div className="primer-embed" contentEditable={false}>
      {src ? (
        <iframe
          className="primer-embed-frame"
          src={src}
          title={text.embedTitle}
          loading="lazy"
          sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
          referrerPolicy="strict-origin-when-cross-origin"
          allowFullScreen
        />
      ) : (
        <a className="primer-embed-link" href={url} target="_blank" rel="noopener noreferrer">
          {url}
        </a>
      )}
      {editor.isEditable && (
        <button type="button" className="primer-embed-change" onClick={() => set('')}>
          {text.embedChange}
        </button>
      )}
    </div>
  );
}
