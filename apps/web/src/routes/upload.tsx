import { useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { UploadErrorResponse, UploadResponse } from '@polygonlabs/primer-api-types';
import { FileDropZone } from '../components/FileDropZone.tsx';
import { DesktopOnly } from '../components/DesktopOnly.tsx';
import { api } from '../lib/fetch.ts';
import { extractFrontmatterTitle } from '../lib/frontmatterTitle.ts';
import { useMe } from '../queries/me.ts';

export function UploadPage() {
  const navigate = useNavigate();
  const me = useMe();
  const serverRunsLive = me.data?.liveDocuments === true;
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [mode, setMode] = useState<'live' | 'immutable'>('live');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Frontmatter title prefill: when the user picks a .md/.markdown file and
  // hasn't typed a title yet, read the first 8 KB and try to lift `title`
  // out of YAML-ish frontmatter. Silent on any failure — server is
  // authoritative if this misses.
  useEffect(() => {
    if (!file) return;
    if (title.trim().length > 0) return;
    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.md') && !lower.endsWith('.markdown')) return;

    let cancelled = false;
    file
      .slice(0, 8192)
      .text()
      .then((head) => {
        if (cancelled) return;
        const t = extractFrontmatterTitle(head);
        if (t && title.trim().length === 0) {
          setTitle(t);
        }
      })
      .catch(() => {
        // silent
      });

    return () => {
      cancelled = true;
    };
  }, [file, title]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!file) {
      setError('Please choose a file (.html, .md, .markdown, or .txt).');
      return;
    }
    setSubmitting(true);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('title', title);
      if (description) fd.append('description', description);
      // Until /api/me says whether the server runs live documents, a Markdown
      // or HTML upload takes the server's default unless Immutable was picked.
      if (!livable || (me.data && !serverRunsLive) || mode === 'immutable') fd.append('mode', 'immutable');
      else if (serverRunsLive) fd.append('mode', 'live');

      const res = await api('/api/upload', { method: 'POST', body: fd });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as Partial<UploadErrorResponse>;
        setError(body.message ?? `Upload failed (${res.status}).`);
        return;
      }
      const body = (await res.json()) as UploadResponse;
      navigate(body.url);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  }

  // Markdown and HTML can be live; plain text is always immutable.
  const lowerName = file?.name.toLowerCase() ?? '';
  const isHtml = !!file && (lowerName.endsWith('.html') || lowerName.endsWith('.htm'));
  const livable = !file || isHtml || lowerName.endsWith('.md') || lowerName.endsWith('.markdown');
  const liveAvailable = serverRunsLive && livable;
  const canSubmit = file !== null && title.trim().length > 0 && !submitting;

  return (
    <DesktopOnly>
      <form onSubmit={onSubmit} className="mx-auto max-w-xl space-y-5">
        <h1 className="text-2xl font-semibold">Upload a document</h1>

        <FileDropZone file={file} onChange={setFile} />

        <label className="block">
          <span className="mb-1 block text-sm font-medium">Title *</span>
          <input
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={200}
            required
            className="block w-full rounded-md border border-neutral-300 px-3 py-2 text-sm dark:border-neutral-700"
          />
        </label>

        <label className="block">
          <span className="mb-1 block text-sm font-medium">Description (optional)</span>
          <textarea
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            maxLength={2000}
            rows={3}
            className="block w-full rounded-md border border-neutral-300 px-3 py-2 text-sm dark:border-neutral-700"
          />
        </label>

        <fieldset className="space-y-2">
          <legend className="mb-1 text-sm font-medium">Type</legend>
          {(
            [
              ['live', 'Live (editable)', 'Edited in the browser by several people at once, with version history.'],
              ['immutable', 'Immutable', 'Only gains uploaded versions; never edited in place.'],
            ] as const
          ).map(([value, label, hint]) => {
            const disabled = value === 'live' && !liveAvailable;
            return (
              <label key={value} className={`flex items-start gap-2 ${disabled ? 'opacity-60' : ''}`}>
                <input
                  type="radio"
                  name="mode"
                  value={value}
                  checked={(liveAvailable ? mode : 'immutable') === value}
                  disabled={disabled}
                  onChange={() => setMode(value)}
                  className="mt-1"
                />
                <span>
                  <span className="block text-sm font-medium">{label}</span>
                  <span className="block text-xs text-neutral-600 dark:text-neutral-400">
                    {disabled
                      ? serverRunsLive
                        ? 'Plain-text uploads are immutable.'
                        : 'This server does not run live documents.'
                      : value === 'live' && isHtml
                        ? 'People edit the page’s text in place; its buttons, links and scripts keep working as written.'
                        : hint}
                  </span>
                </span>
              </label>
            );
          })}
        </fieldset>

        {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={() => navigate('/')}
            className="rounded-md border border-neutral-300 bg-white px-4 py-2 text-sm text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300 dark:hover:bg-neutral-800"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={!canSubmit}
            className="rounded-md bg-neutral-900 px-4 py-2 text-sm text-white hover:bg-neutral-800 disabled:opacity-50 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-200"
          >
            {submitting ? 'Uploading…' : 'Upload'}
          </button>
        </div>
      </form>
    </DesktopOnly>
  );
}
