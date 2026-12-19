import type { Hono } from 'hono';

import type { AdminStatsResponse } from '@polygonlabs/primer-api-types';

import type { AppVariables } from '../app.ts';

import { sessionOnly } from '../auth/sessionOnly.ts';
import {
  buildTotals,
  buildAdoption,
  buildEngagement,
  buildOperational,
} from '../services/adminStats.ts';

export function registerAdminRoute(app: Hono<{ Variables: AppVariables }>): void {
  app.get('/api/admin/stats', sessionOnly, async (c) => {
    const [totals, adoption, engagement, operational] = await Promise.all([
      buildTotals(),
      buildAdoption(),
      buildEngagement(),
      buildOperational(),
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
