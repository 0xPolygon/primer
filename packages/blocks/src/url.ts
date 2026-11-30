/** An http(s) link, or ''. The document is client-writable: no other scheme is ever linked or loaded. */
export function httpUrl(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > 2000) return '';
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : '';
  } catch {
    return '';
  }
}

/** What an allowlisted site's link shows in an iframe: the player or viewer URL, or '' when the site isn't allowed. */
export function embedSrc(raw: unknown): string {
  const href = httpUrl(raw);
  if (!href) return '';
  const url = new URL(href);
  if (url.protocol !== 'https:') return '';
  const host = url.hostname.replace(/^(www|m)\./, '');
  const segments = url.pathname.split('/').filter(Boolean);
  const id = /^[\w-]{1,64}$/;
  if (host === 'youtube.com') {
    const v = url.pathname === '/watch' ? url.searchParams.get('v') : segments[0] === 'embed' || segments[0] === 'shorts' ? segments[1] : null;
    return v && id.test(v) ? `https://www.youtube-nocookie.com/embed/${v}` : '';
  }
  if (host === 'youtu.be') return segments[0] && id.test(segments[0]) ? `https://www.youtube-nocookie.com/embed/${segments[0]}` : '';
  if (host === 'vimeo.com') return segments[0] && /^\d{1,20}$/.test(segments[0]) ? `https://player.vimeo.com/video/${segments[0]}` : '';
  if (host === 'loom.com') return (segments[0] === 'share' || segments[0] === 'embed') && segments[1] && id.test(segments[1]) ? `https://www.loom.com/embed/${segments[1]}` : '';
  if (host === 'figma.com') {
    return ['file', 'design', 'proto', 'board'].includes(segments[0] ?? '') ? `https://www.figma.com/embed?embed_host=primer&url=${encodeURIComponent(href)}` : '';
  }
  return '';
}
