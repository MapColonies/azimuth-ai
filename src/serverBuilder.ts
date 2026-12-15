import express, { Router, json, type RequestHandler } from 'express';
import compression from 'compression';
import { OpenapiViewerRouter } from '@map-colonies/openapi-express-viewer';
import { getErrorHandlerMiddleware } from '@map-colonies/error-express-handler';
import { middleware as OpenApiMiddleware } from 'express-openapi-validator';
import { inject, injectable } from 'tsyringe';
import type { Logger } from '@map-colonies/js-logger';
import { httpLogger } from '@map-colonies/express-access-log-middleware';
import { collectMetricsExpressMiddleware } from '@map-colonies/prometheus';
import { Registry } from 'prom-client';
import type { ConfigType } from '@common/config';
import { SERVICES } from '@common/constants';
import { accessLogOptions } from '@common/accessLog';
import { HEALTH_ROUTER_SYMBOL } from './health/routes/healthRouter';
import { CHAT_ROUTER_SYMBOL } from './chat/chatRouter';
import { A2A_ROUTER_SYMBOL } from './a2a/a2aRouter';
import { chatErrorHandler } from './chat/chatController';
import { chatCors } from './chat/cors';
import { sseAwareCompressionFilter } from './chat/sseWriter';
import { LIMITS_SERVICES } from './limits/tokens';

@injectable()
export class ServerBuilder {
  private readonly serverInstance: express.Application;

  public constructor(
    @inject(SERVICES.CONFIG) private readonly config: ConfigType,
    @inject(SERVICES.LOGGER) private readonly logger: Logger,
    @inject(SERVICES.METRICS) private readonly metricsRegistry: Registry,
    @inject(HEALTH_ROUTER_SYMBOL) private readonly healthRouter: Router,
    @inject(CHAT_ROUTER_SYMBOL) private readonly chatRouter: Router,
    @inject(A2A_ROUTER_SYMBOL) private readonly a2aRouter: Router,
    @inject(LIMITS_SERVICES.IP_RATE_LIMIT_MIDDLEWARE) private readonly ipRateLimit: RequestHandler
  ) {
    this.serverInstance = express();
  }

  public build(): express.Application {
    this.registerPreRoutesMiddleware();
    this.buildRoutes();
    this.registerPostRoutesMiddleware();

    return this.serverInstance;
  }

  private buildDocsRoutes(): void {
    const openapiRouter = new OpenapiViewerRouter({
      ...this.config.get('openapiConfig'),
      filePathOrSpec: this.config.get('openapiConfig.filePath'),
    });
    openapiRouter.setup();
    this.serverInstance.use(this.config.get('openapiConfig.basePath'), openapiRouter.getRouter());
  }

  private buildRoutes(): void {
    this.serverInstance.use('/health', this.healthRouter);
    this.serverInstance.use('/v1/chat', this.chatRouter);
    this.buildDocsRoutes();
  }

  private registerPreRoutesMiddleware(): void {
    // a hop count, never `true`: req.ip is then the X-Forwarded-For entry the outermost trusted proxy appended, and the entries to
    // its left, which the client wrote, are never used
    this.serverInstance.set('trust proxy', this.config.get('services.limits.trustedProxyHops'));
    this.serverInstance.use(collectMetricsExpressMiddleware({ registry: this.metricsRegistry }));
    this.serverInstance.use(httpLogger({ logger: this.logger, ignorePaths: ['/metrics'], ...accessLogOptions }));

    if (this.config.get('server.response.compression.enabled')) {
      const options = (this.config.get('server.response.compression.options') ?? {}) as compression.CompressionOptions;
      // the chat stream must not be compressed: compression buffers, which would hold the SSE events back
      this.serverInstance.use(compression({ ...options, filter: sseAwareCompressionFilter }));
    }

    // before body parsing and validation, so preflights are answered and error responses carry the CORS headers too
    this.serverInstance.use('/v1/chat', chatCors(this.config.get('services.cors.allowedOrigins')));
    // right after CORS, so its 429 is readable by the widget, and before parsing, so a flood costs nothing
    this.serverInstance.use('/v1/chat', this.ipRateLimit);

    // the A2A endpoint (Agent Card + JSON-RPC) parses and answers its own requests: it is not part of the OpenAPI document, and a
    // body that is not JSON gets its JSON-RPC parse error instead of the generic error handler (whose log would quote the body)
    this.serverInstance.use(this.a2aRouter);

    this.serverInstance.use(json(this.config.get('server.request.payload')));

    const ignorePathRegex = new RegExp(`^${this.config.get('openapiConfig.basePath')}/.*`, 'i');
    const apiSpecPath = this.config.get('openapiConfig.filePath');
    this.serverInstance.use(OpenApiMiddleware({ apiSpec: apiSpecPath, validateRequests: true, ignorePaths: ignorePathRegex }));
  }

  private registerPostRoutesMiddleware(): void {
    this.serverInstance.use('/v1/chat', chatErrorHandler);
    this.serverInstance.use(getErrorHandlerMiddleware());
  }
}
