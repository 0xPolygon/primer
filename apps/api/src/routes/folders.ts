import type { Hono } from 'hono';

import { v7 as uuidv7 } from 'uuid';

import type { FolderDTO } from '@polygonlabs/primer-api-types';

import { FolderNameRequest } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';
import type { Refusal } from '../lib/validate.ts';

import { validateJsonBody } from '../lib/validate.ts';

// A body that is not JSON, is not an object, or has no usable name all get
// the same answer, as they did when the name was checked by hand.
const INVALID_NAME: Refusal = { status: 400, body: { error: 'invalid_name' } };

export function registerFolderRoutes(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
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
    if ((await deps.db.folders.create({ id, userId, name })) === 'duplicate_name') {
      return c.json({ error: 'duplicate_name' }, 409);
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

    if (!(await deps.db.folders.isOwnedBy({ folderId, userId }))) return c.json({ error: 'not_found' }, 404);

    if ((await deps.db.folders.rename({ folderId, userId, name, updatedAt: new Date() })) === 'duplicate_name') {
      return c.json({ error: 'duplicate_name' }, 409);
    }
    const docCount = await deps.db.folders.countDocuments({ userId, folderId });
    const dto: FolderDTO = { id: folderId, name, docCount };
    return c.json(dto, 200);
  });

  app.delete('/api/folders/:folderId', async (c) => {
    const userId = c.get('user').id;
    const folderId = c.req.param('folderId');
    if (!(await deps.db.folders.delete({ folderId, userId }))) return c.json({ error: 'not_found' }, 404);
    return c.body(null, 204);
  });
}
