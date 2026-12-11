import { test } from 'node:test';
import assert from 'node:assert';
import { CursorManager } from '../src/services/cursor-manager.js';
import { indexerService, SorobanIndexerService } from '../src/services/soroban-indexer.js';

test('CursorManager: saves, reads and resets the cursor per topic', () => {
  const manager = new CursorManager();
  assert.strictEqual(manager.getCursor('soroban-contract-events', ''), '');
  manager.saveCursor('soroban-contract-events', '0026100000000000000-17');
  assert.strictEqual(manager.getCursor('soroban-contract-events', ''), '0026100000000000000-17');
  manager.resetCursor('soroban-contract-events');
  assert.strictEqual(manager.getCursor('soroban-contract-events', ''), '');
});

test('Indexer cursor: restore/get round-trips without touching lastLedger paging state', () => {
  const fresh = new SorobanIndexerService();
  assert.strictEqual(fresh.getSavedCursor(), '');
  fresh.restoreCursor('0026200000000000000-42');
  assert.strictEqual(fresh.getSavedCursor(), '0026200000000000000-42');
  fresh.restoreCursor('');
  assert.strictEqual(fresh.getSavedCursor(), '0026200000000000000-42');
  assert.ok(indexerService instanceof SorobanIndexerService);
});
