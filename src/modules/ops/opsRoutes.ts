import { Router } from 'express';
import { AppConfig } from '../../config';
import { DbAdapter } from '../../infra/db';
import { LocationStore } from '../../infra/geo/locationStore';
import { DispatchQueue } from '../../infra/queue/dispatchQueue';
import { asyncHandler } from '../../middleware/validate';
import { DispatchWorker } from '../dispatch/dispatchWorker';
import { SurgeService } from '../dispatch/surgeService';
import { SupportToolContext, classifyOrderDelay } from '../support/supportTools';

export function createOpsRouter(params: {
  db: DbAdapter;
  locationStore: LocationStore;
  dispatchQueue: DispatchQueue;
  dispatchWorker: DispatchWorker;
  surgeService: SurgeService;
  supportCtx: SupportToolContext;
  config: AppConfig;
  requireAuth: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireAuth'];
  requireRoles: ReturnType<typeof import('../../middleware/auth').createAuthMiddleware>['requireRoles'];
}) {
  const {
    db,
    locationStore,
    dispatchQueue,
    dispatchWorker,
    surgeService,
    supportCtx,
    config,
    requireAuth,
    requireRoles,
  } = params;
  const router = Router();

  router.get(
    '/metrics',
    requireAuth(),
    requireRoles('admin'),
    asyncHandler(async (req, res) => {
      const statusRes = await db.query<{ status: string; count: string | number }>(
        `SELECT status, COUNT(*) AS count FROM orders GROUP BY status`
      );
      const ordersByStatus: Record<string, number> = {};
      for (const r of statusRes.rows) ordersByStatus[r.status] = Number(r.count);

      const riderRes = await db.query<{
        total: string | number;
        online: string | number;
        over_capacity: string | number;
      }>(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN is_online = $1 THEN 1 ELSE 0 END) AS online,
           SUM(CASE WHEN active_load > capacity THEN 1 ELSE 0 END) AS over_capacity
         FROM riders`,
        [true]
      );

      const onlineIds = await locationStore.getOnlineRiderIds(config.riderOfflineSeconds * 1000);
      const queueDepth = await dispatchQueue.size();

      const lat = req.query.lat ? Number(req.query.lat) : 12.9716;
      const lng = req.query.lng ? Number(req.query.lng) : 77.5946;
      const surge = await surgeService.computeZoneSurge({ lat, lng });

      res.json({
        orders_by_status: ordersByStatus,
        riders: {
          total: Number(riderRes.rows[0]?.total ?? 0),
          online_db: Number(riderRes.rows[0]?.online ?? 0),
          online_geo: onlineIds.length,
          over_capacity_violations: Number(riderRes.rows[0]?.over_capacity ?? 0),
        },
        dispatch: {
          queue_depth: queueDepth,
          queue_mode: dispatchQueue.mode,
          geo_mode: locationStore.mode,
          db_dialect: db.dialect,
          ...dispatchWorker.getMetrics(),
        },
        surge,
      });
    })
  );

  router.get(
    '/delays',
    requireAuth(),
    requireRoles('admin'),
    asyncHandler(async (_req, res) => {
      const activeOrders = await db.query<{ id: string }>(
        `SELECT id FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED') ORDER BY created_at DESC LIMIT 100`
      );
      const classifications = [];
      const breakdown: Record<string, number> = {};
      for (const row of activeOrders.rows) {
        const result = await classifyOrderDelay(supportCtx, row.id);
        const reason = String(result.delay_reason ?? 'ON_TIME');
        breakdown[reason] = (breakdown[reason] ?? 0) + 1;
        classifications.push(result);
      }
      res.json({ breakdown, orders: classifications });
    })
  );

  return router;
}
