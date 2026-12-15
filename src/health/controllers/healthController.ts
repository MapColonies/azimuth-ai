import httpStatus from 'http-status-codes';
import { injectable, inject } from 'tsyringe';
import type { TypedRequestHandlers } from '@openapi';
import { HealthManager } from '../models/healthManager';

@injectable()
export class HealthController {
  public constructor(@inject(HealthManager) private readonly manager: HealthManager) {}

  public getHealth: TypedRequestHandlers['getHealth'] = async (req, res, next) => {
    try {
      const health = await this.manager.getHealth();
      return res.status(health.db === 'up' ? httpStatus.OK : httpStatus.SERVICE_UNAVAILABLE).json(health);
    } catch (error) {
      return next(error);
    }
  };
}
