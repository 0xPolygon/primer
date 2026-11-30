// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { applyLabels, parseSafeSvg } from './widgetSvg.ts';

const SVG = (inner: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${inner}</svg>`;

describe('parseSafeSvg', () => {
  it('accepts plain drawings and sets a label by textContent', () => {
    const root = parseSafeSvg(SVG('<text data-text-id="t" x="1" y="2" fill="#111111">Sales</text>'));
    expect(root).not.toBeNull();
    applyLabels(root!, { t: '<b>Units</b>' });
    expect(root!.querySelector('text')!.textContent).toBe('<b>Units</b>');
    expect(root!.querySelector('b')).toBeNull();
  });

  it.each([
    ['a script', SVG('<script>alert(1)</script>')],
    ['an event handler', SVG('<rect width="1" height="1" onload="x()" />')],
    ['foreignObject', SVG('<foreignObject />')],
    ['a style attribute', SVG('<rect width="1" height="1" style="fill:red" />')],
    ['an external reference', SVG('<use href="https://example.com/x.svg#a" />')],
    ['a CSS function in a paint', SVG('<rect width="1" height="1" fill="url(https://example.com/x)" />')],
  ])('refuses %s', (_name, svg) => {
    expect(parseSafeSvg(svg)).toBeNull();
  });
});
