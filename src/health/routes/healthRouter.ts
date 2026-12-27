import { Router } from 'express';
import type { FactoryFunction } from 'tsyringe';
import { HealthController } from '../controllers/healthController';

const healthRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const controller = dependencyContainer.resolve(HealthController);

  router.get('/', controller.getHealth);

  return router;
};

export const HEALTH_ROUTER_SYMBOL = Symbol('healthRouterFactory');

export { healthRouterFactory };
