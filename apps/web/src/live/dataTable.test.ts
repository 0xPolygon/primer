import { describe, expect, it } from 'vitest';
import { cellValue } from './DataTableView.tsx';

describe('data-table cells', () => {
  it('keep numbers as numbers and booleans as booleans; anything else stays text', () => {
    expect(cellValue('42', 7, [7, 8])).toBe(42);
    expect(cellValue(' 3.5 ', undefined, [undefined, 1])).toBe(3.5);
    expect(cellValue('n/a', 7, [7])).toBe('n/a');
    expect(cellValue('', 7, [7])).toBe('');
    expect(cellValue('false', true, [true])).toBe(false);
    expect(cellValue('42', 'x', ['x'])).toBe('42');
    expect(cellValue('02134', undefined, [])).toBe('02134');
  });
});
