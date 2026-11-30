import { isWidgetAttributeValue } from '@primer/blocks';

/** A value inside a quoted attribute selector. */
const attr = (value: string) => value.replace(/["\\]/g, '\\$&');

const SVG_NS = 'http://www.w3.org/2000/svg';

// The server's SVG allowlist (apps/api/src/upload/sanitize.ts SVG_TAGS,
// SVG_TAG_ATTRS and SVG_PRESENTATION_ATTRS, as widgets/serialize.ts applies it).
const PRESENTATION = [
  'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity', 'stroke-dasharray',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'opacity', 'transform', 'font-size', 'font-weight',
  'font-style', 'text-anchor', 'dominant-baseline', 'alignment-baseline', 'letter-spacing', 'word-spacing',
  'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end',
  'id', 'data-text-id', 'data-anchor', 'data-row', 'data-col',
];
const TAG_ATTRS: Record<string, string[]> = {
  svg: ['viewBox', 'xmlns', 'preserveAspectRatio', 'width', 'height', 'role', 'aria-label', 'aria-labelledby', 'aria-describedby', 'font-family'],
  g: [], defs: [], title: [], desc: [], symbol: [], textPath: [],
  use: ['href', 'x', 'y', 'width', 'height'],
  path: ['d', 'pathLength'],
  rect: ['x', 'y', 'width', 'height', 'rx', 'ry'],
  circle: ['cx', 'cy', 'r'],
  ellipse: ['cx', 'cy', 'rx', 'ry'],
  line: ['x1', 'y1', 'x2', 'y2'],
  polyline: ['points'],
  polygon: ['points'],
  text: ['x', 'y', 'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust'],
  tspan: ['x', 'y', 'dx', 'dy', 'rotate', 'textLength', 'lengthAdjust'],
  marker: ['markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient', 'viewBox'],
  linearGradient: ['x1', 'y1', 'x2', 'y2', 'gradientUnits', 'gradientTransform', 'spreadMethod'],
  radialGradient: ['cx', 'cy', 'r', 'fx', 'fy', 'gradientUnits', 'gradientTransform', 'spreadMethod'],
  stop: ['offset', 'stop-color', 'stop-opacity'],
  clipPath: ['clipPathUnits'],
  mask: ['maskUnits', 'maskContentUnits', 'x', 'y', 'width', 'height'],
  pattern: ['patternUnits', 'patternContentUnits', 'patternTransform', 'x', 'y', 'width', 'height', 'viewBox'],
  filter: ['x', 'y', 'width', 'height', 'filterUnits', 'primitiveUnits'],
};

/**
 * The widget SVG as a checked element tree, or null. The server allowlists
 * every render (apps/api/src/widgets/serialize.ts); this second check keeps
 * the host window safe should that ever slip, since the SVG sits in Primer's
 * own page, not a sandbox. The string is parsed once, as XML, and only the
 * checked nodes are mounted (`importNode`), never the string itself, so no
 * second parser can read it differently. Anything but SVG elements and text
 * (comments, CDATA, processing instructions, another namespace), and any tag
 * or attribute outside the allowlist, refuses the whole widget.
 */
export function parseSafeSvg(text: string): Element | null {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
  const root = parsed.documentElement;
  if (parsed.getElementsByTagName('parsererror').length > 0 || root.localName !== 'svg') return null;
  for (const child of parsed.childNodes) if (child !== root) return null; // a doctype, PI or comment outside the root
  const ok = (node: Node): boolean => {
    if (node.nodeType === Node.TEXT_NODE) return true;
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as Element;
    const allowed = TAG_ATTRS[el.localName];
    if (el.namespaceURI !== SVG_NS || el.prefix !== null || !allowed) return false;
    for (const a of el.attributes) {
      if (a.name === 'xmlns' && el === root) continue;
      if (a.namespaceURI !== null || (!allowed.includes(a.name) && !PRESENTATION.includes(a.name))) return false;
      if (a.name === 'href' && !/^#[\w-]+$/.test(a.value)) return false;
      if (!isWidgetAttributeValue(a.name, a.value)) return false;
    }
    return [...el.childNodes].every(ok);
  };
  return ok(root) ? root : null;
}

/** Each label's current words into its `[data-text-id]` element (textContent: never markup). */
export function applyLabels(root: Element, labels: Record<string, string>): void {
  for (const [textId, words] of Object.entries(labels)) {
    const el = root.querySelector(`[data-text-id="${attr(textId)}"]`);
    if (el && el.textContent !== words) el.textContent = words;
  }
}
