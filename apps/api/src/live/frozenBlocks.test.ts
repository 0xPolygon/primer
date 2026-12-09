import { describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { db } from '../db/client.ts';
import { docRecords, documents } from '../db/schema.ts';
import { freezeLiveBlocks } from './frozenBlocks.ts';

describe('freezeLiveBlocks', () => {
  it('freezes a data table nested under a toggle, keeping its indentation', async () => {
    const id = uuidv7();
    await db.insert(documents).values({ id, title: 'Frozen', uploaderId: 'mock-user-1', mode: 'live' });
    await db.insert(docRecords).values({ documentId: id, collection: 'tasks', recordId: 'r1', data: { name: 'Ship' }, updatedBy: 'mock-user-1' });
    const markdown = '- Toggle\n\n  ```primer-data-table\n  {"collection":"tasks"}\n  ```\n';
    const out = await freezeLiveBlocks(id, markdown, {});
    expect(out.markdown).toBe('- Toggle\n\n  | name |\n  | --- |\n  | Ship |\n');
  });
});
