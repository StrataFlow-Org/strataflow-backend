import { config } from './config.js';
import { buildApp } from './app.js';
import { indexerService } from './services/soroban-indexer.js';
import { webhookDispatcher } from './services/webhook-dispatcher.js';
import { disconnectDatabase } from './services/db.js';

async function main() {
  const app = await buildApp();

  await indexerService.start();

  const shutdown = async () => {
    console.log('Shutting down gracefully...');
    indexerService.stop();
    webhookDispatcher.clear();
    await disconnectDatabase();
    await app.close();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  try {
    await app.listen({ port: config.PORT, host: config.HOST });
    console.log(`StrataFlow backend listening on port ${config.PORT}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

main();
