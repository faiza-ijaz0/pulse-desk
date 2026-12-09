import { Router, type RequestHandler } from 'express';
import { getAuth } from '../../http/auth-context.ts';
import type { JobsStatusReport } from '../../lib/jobs/background-jobs.ts';

/**
 * `GET /ops/jobs`: the background-job status, for operators listed in OPS_USER_IDS only
 * (docs/deployment.md, "Background jobs: durable scheduler"). Anyone else (signed out, not
 * listed, or with the list empty) falls through to the standard 404, exactly as for an
 * unknown route, so the endpoint's existence isn't revealed. The list is independent of the
 * proxy-chain diagnostic's.
 *
 * The report is aggregate only: modes, reason codes, timestamps, counts and error codes. It
 * never includes ticket, organization, user, run or worker IDs, SQL or error messages.
 */
export function opsRoutes({
  allowedUserIds,
  jobsStatus,
}: {
  allowedUserIds: readonly string[];
  jobsStatus: () => Promise<JobsStatusReport>;
}): Router {
  const allowed = new Set(allowedUserIds.map((id) => id.toLowerCase()));
  const operatorOnly: RequestHandler = (req, _res, next) => {
    const userId = getAuth(req)?.user.id.toLowerCase();
    // 'route' skips this route's remaining handlers: the request falls through to the 404.
    next(userId !== undefined && allowed.has(userId) ? undefined : 'route');
  };
  const router = Router();
  router.get('/ops/jobs', operatorOnly, async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(await jobsStatus());
  });
  return router;
}
