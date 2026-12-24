import Fastify, { FastifyInstance } from 'fastify';
import cors from '@fastify/cors';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { config } from './config.js';
import { securityPlugin } from './plugins/security.js';
import { errorHandlerPlugin } from './plugins/error-handler.js';
import { auditHookPlugin } from './plugins/audit.js';
import { healthRoutes } from './routes/health.js';
import { healthProbeRoutes } from './routes/health-probes.js';
import { metricsRoutes } from './routes/metrics.js';
import { diagnosticsRoutes } from './routes/diagnostics.js';
import { agreementRoutes } from './routes/agreements.js';
import { authRoutes } from './routes/auth.js';
import { webhookRoutes } from './routes/webhooks.js';
import { stellarRoutes } from './routes/stellar.js';
import { ipfsRoutes } from './routes/ipfs.js';
import { contractRoutes } from './routes/contract.js';
import { setupBigIntSerialization } from './services/serializer.js';
import { sep10Service } from './services/sep10-auth.js';

export interface BuildAppOptions {
  corsOrigin?: string;
  enableRateLimit?: boolean;
  logger?: boolean;
}

export async function buildApp(options: BuildAppOptions = {}): Promise<FastifyInstance> {
  setupBigIntSerialization();

  const app = Fastify({
    trustProxy: true,
    bodyLimit: 1048576, // 1MB payload limit to prevent buffer exhaustion DOS
    logger:
      options.logger === false
        ? false
        : {
            level: config.NODE_ENV === 'development' ? 'info' : 'warn',
            redact: [
              'req.headers.authorization',
              'req.headers.cookie',
              'req.body.token',
              'req.body.jwt',
              'req.body.signedXdr',
              'req.body.secret',
            ],
          },
  });

  app.addHook('onRequest', async (request) => {
    const authHeader = request.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.substring(7);
      const claims = sep10Service.verifyToken(token);
      if (claims) {
        (request as unknown as { user: { address: string } }).user = { address: claims.sub };
      }
    }
  });

  // 1. Security & Header protection
  await app.register(securityPlugin, { enableRateLimit: options.enableRateLimit });
  await app.register(errorHandlerPlugin);
  await app.register(auditHookPlugin);

  // 2. Strict CORS with origin verification (@fastify/cors v11 on Fastify v5)
  const rawCorsOrigin = options.corsOrigin ?? config.CORS_ORIGIN;
  const allowedOrigins = rawCorsOrigin.split(',').map((o) => o.trim());
  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || rawCorsOrigin === '*' || allowedOrigins.includes(origin)) {
        cb(null, true);
        return;
      }
      cb(new Error(`Origin ${origin} not allowed by StrataFlow CORS policy`), false);
    },
    credentials: true,
  });

  // 3. OpenAPI Documentation (@fastify/swagger v9 + @fastify/swagger-ui v6)
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'StrataFlow Protocol API',
        description:
          'API gateway, event indexer, and SEP-10 authentication service for StrataFlow decentralized escrows on Stellar',
        version: '1.2.0',
      },
      servers: [
        { url: `http://${config.HOST}:${config.PORT}`, description: 'Local Server' },
      ],
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/documentation',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: false,
    },
  });

  // 4. Application Routes
  await app.register(healthRoutes);
  await app.register(healthProbeRoutes);
  await app.register(metricsRoutes);
  await app.register(diagnosticsRoutes);
  await app.register(authRoutes);
  await app.register(agreementRoutes);
  await app.register(webhookRoutes);
  await app.register(stellarRoutes);
  await app.register(ipfsRoutes);
  await app.register(contractRoutes);

  return app;
}
