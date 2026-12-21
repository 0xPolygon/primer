import type { Hono } from 'hono';

import type { AdminStatsResponse } from '@polygonlabs/primer-api-types';

import type { AppDeps, AppVariables } from '../app.ts';

import { sessionOnly } from '../auth/sessionOnly.ts';
import {
  buildTotals,
  buildAdoption,
  buildEngagement,
  buildOperational,
} from '../services/adminStats.ts';

export function registerAdminRoute(app: Hono<{ Variables: AppVariables }>, deps: AppDeps): void {
  app.get('/api/admin/stats', sessionOnly, async (c) => {
    const [totals, adoption, engagement, operational] = await Promise.all([
      buildTotals(deps.db.adminStats),
      buildAdoption(deps.db.adminStats),
      buildEngagement(deps.db.adminStats),
      buildOperational(deps.db.adminStats),
    ]);

    const body: AdminStatsResponse = {
      ...totals,
      rangeDays: 30,
      adoption,
      engagement,
      operational,
    };
    return c.json(body, 200);
  });
}
