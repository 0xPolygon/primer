import { it, expect } from 'vitest';
import { z } from 'zod';
import { LIVE_TOOL_CONFIGS } from './liveTools.ts';
it('every live tool schema parses an add at the end and an add after a block', () => {
  const schema = z.object(LIVE_TOOL_CONFIGS.primer_suggest_ops.inputSchema);
  expect(schema.safeParse({ documentId: 'd', ops: [{ op: 'add', position: 'end', blocks: ['x'] }, { op: 'add', at: 'b', position: 'after', blocks: ['y'] }] }).success).toBe(true);
  expect(z.object(LIVE_TOOL_CONFIGS.primer_apply_ops.inputSchema).safeParse({ documentId: 'd', ops: [{ op: 'add', position: 'start', blocks: ['x'] }] }).success).toBe(true);
  // `at` never goes with start or end, and always with a position relative to it.
  expect(schema.safeParse({ documentId: 'd', ops: [{ op: 'add', at: 'b', position: 'end', blocks: ['x'] }] }).success).toBe(false);
  expect(schema.safeParse({ documentId: 'd', ops: [{ op: 'add', position: 'after', blocks: ['x'] }] }).success).toBe(false);
  for (const c of Object.values(LIVE_TOOL_CONFIGS)) z.toJSONSchema(z.object(c.inputSchema));
});
