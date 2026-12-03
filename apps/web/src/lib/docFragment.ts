/**
 * In-page anchor (`#fragment`) support for the document viewer.
 *
 * Published documents render inside a sandboxed, cross-origin iframe, so the
 * parent page's `#hash` never reaches the document on its own. The viewer
 * resolves its hash to an element id here and forwards it to the iframe over
 * the companion port (`scroll_to_fragment`), which the companion turns into a
 * `scrollIntoView()` on the matching element.
 *
 * `#thread-<uuid>` hashes belong to the comment sidebar, not the document;
 * they are excluded here and handled by the thread deep-link effect in
 * `routes/document.tsx` (same pattern, keep in sync).
 */

/** Longest id we forward; real ids are far shorter. */
export const MAX_FRAGMENT_ID_LENGTH = 256;

const THREAD_HASH_ID =
  /^thread-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Resolves a location hash (`#id`, possibly percent-encoded) to an element
 *  id, or null when the hash is empty, malformed, too long, or a thread deep
 *  link. */
export function fragmentIdFromHash(hash: string | null | undefined): string | null {
  if (typeof hash !== 'string') return null;
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (raw === '') return null;

  let id: string;
  try {
    id = decodeURIComponent(raw).trim();
  } catch {
    // Malformed percent-escape — treat it as "no anchor", never throw.
    return null;
  }

  if (id === '' || id.length > MAX_FRAGMENT_ID_LENGTH) return null;
  // Control characters cannot match an id the browser would expose.
  if (/[\u0000-\u001f\u007f]/.test(id)) return null;
  if (THREAD_HASH_ID.test(id)) return null;
  return id;
}
