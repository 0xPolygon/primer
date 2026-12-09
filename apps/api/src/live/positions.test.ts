import { describe, expect, it } from 'vitest';
import * as Y from '@y/y';
import { isLivePosition } from '@polygonlabs/primer-api-types';

describe('isLivePosition', () => {
  it('takes what Y.relativePositionToJSON writes, item-based and type-only', () => {
    const doc = new Y.Doc();
    const text = doc.get('t');
    text.insert(0, 'hello');
    const inText = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, 2));
    const atEnd = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, 5));
    const empty = Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(doc.get('u'), 0));
    for (const p of [inText, atEnd, empty, JSON.parse(JSON.stringify(inText))]) expect(isLivePosition(p), JSON.stringify(p)).toBe(true);
  });

  it('refuses positions no browser can place', () => {
    expect(isLivePosition({})).toBe(false);
    expect(isLivePosition({ item: { client: 'x', clock: 0 } })).toBe(false);
    expect(isLivePosition({ item: { client: 1, clock: 0 }, extra: 'x' })).toBe(false);
  });
});
