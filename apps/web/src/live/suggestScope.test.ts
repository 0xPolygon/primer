import { describe, expect, it } from 'vitest';
import * as Y from '@y/y';
import { addTab, tabFragmentName } from '@primer/blocks';
import { branchDiffersOutside } from './liveConnection.ts';

function fork(main: Y.Doc): Y.Doc {
  const branch = new Y.Doc({ isSuggestionDoc: true });
  Y.applyUpdate(branch, Y.encodeStateAsUpdate(main));
  return branch;
}

describe('accepting all suggestions', () => {
  it('is scoped to the open tab: a suggestion anywhere else (another tab, the tab list) holds it back', () => {
    const main = new Y.Doc();
    (main.get(tabFragmentName('main')) as unknown as { insert(i: number, c: unknown[]): void }).insert(0, ['x']);
    const branch = fork(main);
    // Only the open tab's text differs; the document moving on meanwhile is no suggestion.
    (branch.get(tabFragmentName('main')) as unknown as { insert(i: number, c: unknown[]): void }).insert(1, ['y']);
    addTab(main, 'Added by an editor', 'notes');
    expect(branchDiffersOutside(main, branch, tabFragmentName('main'))).toBe(false);
    // A reader slips a tab into the branch.
    addTab(branch, 'Slipped in', 'other');
    expect(branchDiffersOutside(main, branch, tabFragmentName('main'))).toBe(true);
  });
});
