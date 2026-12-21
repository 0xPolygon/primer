import type { Hono } from 'hono';

import { and, eq, sql as drizzleSql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';

import type { FolderDTO } from '@polygonlabs/primer-api-types';

import { FolderNameRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type { Refusal } from '../lib/validate.ts';

import { db } from '../db/client.ts';
import { folders } from '../db/schema.ts';
import { validateJsonBody } from '../lib/validate.ts';

// A body that is not JSON, is not an object, or has no usable name all get
// the same answer, as they did when the name was checked by hand.
const INVALID_NAME: Refusal = { status: 400, body: { error: 'invalid_name' } };

function isDuplicateName(err: unknown): boolean {
  const e = err as { cause?: unknown; constraint_name?: string; code?: string };
  if (e?.constraint_name === 'folders_user_name_lower_unique') return true;
  const cause = e?.cause as { constraint_name?: string; code?: string } | undefined;
  if (cause?.constraint_name === 'folders_user_name_lower_unique') return true;
  // Fallback: stringify the full error chain
  return String(err).includes('folders_user_name_lower_unique');
}

async function loadCount(userId: string, folderId: string): Promise<number> {
  const [row] = await db.execute<{ count: number }>(drizzleSql`
    SELECT COUNT(*)::int AS count
      FROM document_folders
     WHERE user_id = ${userId}
       AND folder_id = ${folderId}
  `);
  return row?.count ?? 0;
}

export function registerFolderRoutes(app: Hono<{ Variables: AppVariables }>, _deps: AppDeps): void {
  app.post('/api/folders', async (c) => {
    const userId = c.get('user').id;
    const parsed = await validateJsonBody(c, {
      schema: FolderNameRequest,
      malformed: INVALID_NAME,
      invalid: INVALID_NAME,
    });
    if (!parsed.ok) return parsed.response;
    const { name } = parsed.data;

    const id = uuidv7();
    try {
      await db.insert(folders).values({
        id,
        userId,
        name,
      });
    } catch (err) {
      if (isDuplicateName(err)) {
        return c.json({ error: 'duplicate_name' }, 409);
      }
      throw err;
    }
    const dto: FolderDTO = { id, name, docCount: 0 };
    return c.json(dto, 201);
  });

  app.patch('/api/folders/:folderId', async (c) => {
    const userId = c.get('user').id;
    const folderId = c.req.param('folderId');
    const parsed = await validateJsonBody(c, {
      schema: FolderNameRequest,
      malformed: INVALID_NAME,
      invalid: INVALID_NAME,
    });
    if (!parsed.ok) return parsed.response;
    const { name } = parsed.data;

    const [existing] = await db
      .select({ id: folders.id })
      .from(folders)
      .where(and(eq(folders.id, folderId), eq(folders.userId, userId)));
    if (!existing) return c.json({ error: 'not_found' }, 404);

    try {
      await db
        .update(folders)
        .set({ name, updatedAt: new Date() })
        .where(and(eq(folders.id, folderId), eq(folders.userId, userId)));
    } catch (err) {
      if (isDuplicateName(err)) {
        return c.json({ error: 'duplicate_name' }, 409);
      }
      throw err;
    }
    const docCount = await loadCount(userId, folderId);
    const dto: FolderDTO = { id: folderId, name, docCount };
    return c.json(dto, 200);
  });

  app.delete('/api/folders/:folderId', async (c) => {
    const userId = c.get('user').id;
    const folderId = c.req.param('folderId');
    const result = await db
      .delete(folders)
      .where(and(eq(folders.id, folderId), eq(folders.userId, userId)))
      .returning({ id: folders.id });
    if (result.length === 0) return c.json({ error: 'not_found' }, 404);
    return c.body(null, 204);
  });
}
