import { describe, it, before, after } from 'node:test';
import assert from 'node:assert';
import { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';

describe('Fastify v5 Server, Plugins & OpenAPI Integration Tests', () => {
  let app: FastifyInstance;

  before(async () => {
    app = await buildApp({
      corsOrigin: 'https://app.strataflow.io',
      enableRateLimit: false,
      logger: false,
    });
    app.get('/docs', async (_req, reply) => reply.redirect('/documentation', 302));
    await app.ready();
  });

  after(async () => {
    await app.close();
  });

  it('runs on Fastify v5 major version', () => {
    assert.ok(app.version.startsWith('5.'), `Expected Fastify 5.x, got ${app.version}`);
  });

  it('renders full OpenAPI 3.0 spec at /documentation/json and Swagger UI at /documentation', async () => {
    const specRes = await app.inject({ method: 'GET', url: '/documentation/json' });
    assert.strictEqual(specRes.statusCode, 200);
    const spec = JSON.parse(specRes.body);
    assert.ok(spec.openapi.startsWith('3.0'));
    assert.strictEqual(spec.info.title, 'StrataFlow Protocol API');
    assert.ok(spec.paths['/api/agreements']);
    assert.ok(spec.paths['/api/auth/challenge']);
    assert.ok(spec.paths['/api/contract/ttl/{agreementId}']);

    const uiRes = await app.inject({ method: 'GET', url: '/documentation' });
    assert.strictEqual(uiRes.statusCode, 200);
    assert.ok(uiRes.headers['content-type']?.includes('text/html'));
    assert.ok(uiRes.body.includes('Swagger UI') || uiRes.body.includes('swagger-ui'));
  });

  it('supports Fastify v5 reply.redirect(url, code) signature', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs' });
    assert.strictEqual(res.statusCode, 302);
    assert.strictEqual(res.headers.location, '/documentation');
  });

  it('enforces full JSON object schemas on params and querystring', async () => {
    const badParams = await app.inject({ method: 'GET', url: '/api/contract/ttl/not-a-number' });
    assert.strictEqual(badParams.statusCode, 400);

    const badQuery = await app.inject({ method: 'GET', url: '/api/contract/ttl/42?currentLedger=abc' });
    assert.strictEqual(badQuery.statusCode, 400);

    const okRes = await app.inject({ method: 'GET', url: '/api/contract/ttl/42?currentLedger=540000&liveUntilLedger=640000' });
    assert.strictEqual(okRes.statusCode, 200);
  });

  it('enforces @fastify/cors v11 origin policy', async () => {
    const allowed = await app.inject({
      method: 'GET',
      url: '/api/diagnostics',
      headers: { origin: 'https://app.strataflow.io' },
    });
    assert.strictEqual(allowed.statusCode, 200);
    assert.strictEqual(allowed.headers['access-control-allow-origin'], 'https://app.strataflow.io');

    const denied = await app.inject({
      method: 'GET',
      url: '/api/diagnostics',
      headers: { origin: 'https://evil.example' },
    });
    assert.ok(denied.statusCode >= 400);
    assert.strictEqual(denied.headers['access-control-allow-origin'], undefined);
  });
});
