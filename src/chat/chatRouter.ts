import { Router } from 'express';
import type { FactoryFunction } from 'tsyringe';
import { ChatController } from './chatController';

const chatRouterFactory: FactoryFunction<Router> = (dependencyContainer) => {
  const router = Router();
  const controller = dependencyContainer.resolve(ChatController);

  router.post('/', controller.postChat);

  return router;
};

export const CHAT_ROUTER_SYMBOL = Symbol('chatRouterFactory');

export { chatRouterFactory };
