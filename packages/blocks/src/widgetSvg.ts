// One positive grammar per widget SVG attribute, used by the server's output check
// (apps/api/src/widgets/serialize.ts) and the browser's check before a widget
// enters the page (apps/web WidgetView). A value either matches its attribute's
// grammar or the widget is refused: no denylist of CSS functions to keep up to date.


const REFERENCE = /^(?:none|url\(#[A-Za-z0-9_-]+\))$/;
const PAINT = /^(?:none|transparent|currentColor|#[0-9a-fA-F]{3,8}|url\(#[A-Za-z0-9_-]+\))$/;
const NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/;
const TRANSFORM_FN = /\s*(matrix|translate|scale|rotate|skewX|skewY)\s*\(([^()]*)\)\s*,?/y;

/** Longest value a grammar attribute (references, paint, transform) takes,
 *  and any attribute at all: checked before any matching. */
const MAX_GRAMMAR_VALUE = 256;
const MAX_VALUE = 100_000;

/** A transform list, read left to right in one pass: each function name,
 *  `(`, numbers separated by whitespace or a comma, `)`. */
function isTransform(value: string): boolean {
  const v = value.trim();
  let at = 0;
  while (at < v.length) {
    TRANSFORM_FN.lastIndex = at;
    const m = TRANSFORM_FN.exec(v);
    if (!m) return false;
    const args = m[2]!.trim();
    if (args !== '' && !args.split(/[\s,]+/).every((n) => NUMBER.test(n))) return false;
    at = TRANSFORM_FN.lastIndex;
  }
  return true;
}

const WIDGET_VALUE_GRAMMAR: Record<string, (value: string) => boolean> = {
  ...Object.fromEntries(['mask', 'clip-path', 'filter', 'marker-start', 'marker-mid', 'marker-end'].map((name) => [name, (v: string) => REFERENCE.test(v.trim())])),
  ...Object.fromEntries(['fill', 'stroke', 'stop-color'].map((name) => [name, (v: string) => PAINT.test(v.trim())])),
  transform: isTransform,
  gradientTransform: isTransform,
  patternTransform: isTransform,
};

/**
 * Whether a widget SVG attribute value is allowed: references only as
 * `url(#id)` where an attribute takes one, paint as a colour, `none`,
 * `currentColor` or `url(#id)`, transforms as numbers only; data-* and aria-*
 * attributes are text without a backslash or character reference; any other
 * attribute holds no `(`, backslash or character reference at all. Every
 * check is linear in the value, and lengths are capped before it.
 */
export function isWidgetAttributeValue(name: string, value: string): boolean {
  if (value.length > MAX_VALUE) return false;
  const grammar = Object.hasOwn(WIDGET_VALUE_GRAMMAR, name) ? WIDGET_VALUE_GRAMMAR[name] : undefined;
  if (grammar) return value.length <= MAX_GRAMMAR_VALUE && grammar(value);
  // data-* and aria-* are plain text (a label like "Revenue (USD)"): nothing reads them as a reference.
  if (/^(data|aria)-/.test(name)) return !/[\\]|&#/.test(value);
  return !/[(\\]|&#/.test(value);
}
