import { describe, expect, it } from 'vitest';
import { bodyToText, mentionsIn, textToBody } from './commentBody.ts';

describe('live comment bodies', () => {
  it('keeps a link: its label and URL, or the bare URL', () => {
    const body = [
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'See ' },
          { type: 'link', href: 'https://example.com/spec', content: [{ type: 'text', text: 'the spec' }] },
        ],
      },
      { type: 'paragraph', content: [{ type: 'link', href: 'https://example.com', content: [{ type: 'text', text: 'https://example.com' }] }] },
    ];
    expect(bodyToText(body)).toBe('See the spec (https://example.com/spec)\nhttps://example.com');
    // An unchanged edit round-trips without growing.
    const text = bodyToText(body);
    expect(bodyToText(textToBody(text))).toBe(text);
  });

  it('sends the people its @mentions name', () => {
    const users = [
      { id: 'u-ann', displayName: 'Ann Lee', email: 'ann@x.test' },
      { id: 'u-bo', displayName: 'Bo', email: 'bo@x.test' },
    ];
    expect(mentionsIn('@Ann Lee please look', users)).toEqual(['u-ann']);
    expect(mentionsIn('no one here, not @Bob', users)).toEqual([]);
    // The longest name wins, and a name two people share notifies no one.
    const more = [...users, { id: 'u-ann2', displayName: 'Ann', email: 'a@x.test' }];
    expect(mentionsIn('@Ann Lee and @Bo', more)).toEqual(['u-ann', 'u-bo']);
    const twins = [...users, { id: 'u-bo2', displayName: 'Bo', email: 'b2@x.test' }];
    expect(mentionsIn('@Bo hi', twins)).toEqual([]);
  });
});
