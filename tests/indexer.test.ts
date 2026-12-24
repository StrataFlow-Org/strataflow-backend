import { test } from 'node:test';
import assert from 'node:assert';
import { indexerService } from '../src/services/soroban-indexer.js';

test('Indexer: calculates exponential backoff with ceiling', () => {
  const backoff0 = indexerService.calculateBackoff(0);
  assert.ok(backoff0 >= 1000 && backoff0 <= 1500);

  const backoff3 = indexerService.calculateBackoff(3);
  assert.ok(backoff3 >= 8000 && backoff3 <= 8500);

  const backoff10 = indexerService.calculateBackoff(10);
  assert.ok(backoff10 >= 30000 && backoff10 <= 30500);
});

test('Indexer: records and filters events by agreementId and type', () => {
  indexerService.recordEvent({
    id: 'evt-1',
    contractId: 'C1',
    ledger: 100,
    timestamp: new Date().toISOString(),
    type: 'create',
    agreementId: '42',
    topicDetails: ['create', '42'],
    data: { totalAmount: '1000' },
  });

  indexerService.recordEvent({
    id: 'evt-2',
    contractId: 'C1',
    ledger: 101,
    timestamp: new Date().toISOString(),
    type: 'fund',
    agreementId: '42',
    topicDetails: ['fund', '42'],
    data: { amount: '1000' },
  });

  indexerService.recordEvent({
    id: 'evt-3',
    contractId: 'C1',
    ledger: 102,
    timestamp: new Date().toISOString(),
    type: 'create',
    agreementId: '99',
    topicDetails: ['create', '99'],
    data: { totalAmount: '500' },
  });

  const agreement42Events = indexerService.getEvents('42');
  assert.strictEqual(agreement42Events.length, 2);

  const createEvents = indexerService.getEvents(undefined, 'create');
  assert.ok(createEvents.length >= 2);
});


import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { xdr, rpc } from '@stellar/stellar-sdk';
import { SorobanIndexerService } from '../src/services/soroban-indexer.js';
import { CursorManager } from '../src/services/cursor-manager.js';
import { agreementRepo } from '../src/repositories/agreement-repo.js';

const TEST_CONTRACT_ID = 'CDXVD3AA43SE2D52ZBJSH3RDKAPOYG6OCDAZGSQD6M5TCBQIG3HTLY6J';

function makeRpcEvent(id: string, ledger: number, eventType: 'create' | 'fund', agreementId: string) {
  const topic = [
    xdr.ScVal.scvSymbol(eventType),
    xdr.ScVal.scvString(agreementId),
  ];
  const value =
    eventType === 'create'
      ? xdr.ScVal.scvVec([
          xdr.ScVal.scvString('GCLIENT_ADDR'),
          xdr.ScVal.scvString('GPROVIDER_ADDR'),
          xdr.ScVal.scvString('5000000'),
        ])
      : xdr.ScVal.scvVec([
          xdr.ScVal.scvString('GCLIENT_ADDR'),
          xdr.ScVal.scvString('5000000'),
        ]);

  return {
    id,
    type: 'contract' as const,
    ledger,
    ledgerClosedAt: '2026-12-24T21:00:00Z',
    transactionIndex: 0,
    operationIndex: 0,
    txHash: `tx-${id}`,
    topic,
    value,
  } as unknown as rpc.Api.EventResponse;
}

test('Indexer: pages with RPC cursor via CursorManager instead of re-reading lastLedger', async () => {
  agreementRepo.setUseDatabase(false);
  agreementRepo.clearInMemory();

  const calls: rpc.Api.GetEventsRequest[] = [];
  const allEvents = [
    makeRpcEvent('0000000500-0000000001', 500, 'create', '701'),
    makeRpcEvent('0000000500-0000000002', 500, 'fund', '701'),
    makeRpcEvent('0000000501-0000000001', 501, 'create', '702'),
  ];

  const mockServer = {
    getLatestLedger: async () => ({ id: 'h', protocolVersion: 22, sequence: 500 }),
    getEvents: async (req: rpc.Api.GetEventsRequest) => {
      calls.push(req);
      let startIdx = 0;
      if ('cursor' in req && req.cursor) {
        const idx = allEvents.findIndex((e) => e.id === req.cursor);
        startIdx = idx >= 0 ? idx + 1 : allEvents.length;
      }
      const slice = allEvents.slice(startIdx, startIdx + (req.limit ?? 50));
      const cursor = slice.length > 0 ? slice[slice.length - 1].id : ('cursor' in req && req.cursor ? req.cursor : '0000000501-0000000001');
      return {
        events: slice,
        cursor,
        latestLedger: 501,
        oldestLedger: 400,
        latestLedgerCloseTime: '1700000000',
        oldestLedgerCloseTime: '1699990000',
      } as rpc.Api.GetEventsResponse;
    },
  };

  const cursorManager = new CursorManager();
  const indexer = new SorobanIndexerService({
    server: mockServer,
    cursorManager,
    contractId: TEST_CONTRACT_ID,
    pageLimit: 2,
    autoSchedule: false,
    logger: { log: () => {}, warn: () => {}, error: () => {} },
  });

  await indexer.start(500);
  const firstPoll = await indexer.pollEvents();
  assert.strictEqual(firstPoll.length, 3);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual('startLedger' in calls[0] ? calls[0].startLedger : undefined, 500);
  assert.strictEqual('cursor' in calls[1] ? calls[1].cursor : undefined, '0000000500-0000000002');
  assert.strictEqual(indexer.getCurrentCursor(), '0000000501-0000000001');

  const secondPoll = await indexer.pollEvents();
  assert.strictEqual(secondPoll.length, 0);
  assert.strictEqual(calls.length, 3);
  assert.strictEqual('cursor' in calls[2] ? calls[2].cursor : undefined, '0000000501-0000000001');
  assert.strictEqual('startLedger' in calls[2], false);
  indexer.stop();
});

test('Indexer: handles startLedger outside RPC retention window by resuming from oldest retained ledger and logging gap', async () => {
  agreementRepo.setUseDatabase(false);
  agreementRepo.clearInMemory();

  const warnings: string[] = [];
  const calls: rpc.Api.GetEventsRequest[] = [];
  const retainedEvent = makeRpcEvent('0000005000-0000000001', 5000, 'create', '801');

  const mockServer = {
    getLatestLedger: async () => ({ id: 'h', protocolVersion: 22, sequence: 5200 }),
    getHealth: async () => ({ oldestLedger: 5000, latestLedger: 5200 }),
    getEvents: async (req: rpc.Api.GetEventsRequest) => {
      calls.push(req);
      if ('startLedger' in req && req.startLedger !== undefined && req.startLedger < 5000) {
        throw new Error('startLedger must be within the ledger retention window (oldest ledger: 5000)');
      }
      return {
        events: [retainedEvent],
        cursor: retainedEvent.id,
        latestLedger: 5200,
        oldestLedger: 5000,
        latestLedgerCloseTime: '1700005200',
        oldestLedgerCloseTime: '1700005000',
      } as rpc.Api.GetEventsResponse;
    },
  };

  const indexer = new SorobanIndexerService({
    server: mockServer,
    cursorManager: new CursorManager(),
    contractId: TEST_CONTRACT_ID,
    autoSchedule: false,
    logger: {
      log: () => {},
      warn: (msg: string) => warnings.push(String(msg)),
      error: () => {},
    },
  });

  await indexer.start(1200);
  const indexed = await indexer.pollEvents();

  assert.strictEqual(indexed.length, 1);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual('startLedger' in calls[0] ? calls[0].startLedger : undefined, 1200);
  assert.strictEqual('startLedger' in calls[1] ? calls[1].startLedger : undefined, 5000);
  assert.strictEqual(warnings.length, 1);
  assert.ok(warnings[0].includes('1200') && warnings[0].includes('5000') && warnings[0].includes('3800'));
  assert.strictEqual(indexer.getRetentionGaps().length, 1);
  assert.strictEqual(indexer.getRetentionGaps()[0].missedLedgers, 3800);
  assert.strictEqual(indexer.getCurrentCursor(), retainedEvent.id);
  indexer.stop();
});

test('Indexer: restarts and resumes from persisted cursor without duplicate DB writes', async () => {
  agreementRepo.setUseDatabase(false);
  agreementRepo.clearInMemory();

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strataflow-cursor-'));
  const cursorFile = path.join(tmpDir, 'cursors.json');
  const calls: rpc.Api.GetEventsRequest[] = [];

  const evt1 = makeRpcEvent('0000000900-0000000001', 900, 'create', '901');
  const evt2 = makeRpcEvent('0000000900-0000000002', 900, 'fund', '901');
  const evt3 = makeRpcEvent('0000000901-0000000001', 901, 'create', '902');

  let phase = 1;
  const mockServer = {
    getLatestLedger: async () => ({ id: 'h', protocolVersion: 22, sequence: 901 }),
    getEvents: async (req: rpc.Api.GetEventsRequest) => {
      calls.push(req);
      if (phase === 1) {
        return {
          events: [evt1, evt2],
          cursor: evt2.id,
          latestLedger: 900,
          oldestLedger: 800,
          latestLedgerCloseTime: '1700000900',
          oldestLedgerCloseTime: '1700000800',
        } as rpc.Api.GetEventsResponse;
      }
      // Phase 2 after restart: verify cursor was passed, and even include evt2 again to prove idempotency
      return {
        events: [evt2, evt3],
        cursor: evt3.id,
        latestLedger: 901,
        oldestLedger: 800,
        latestLedgerCloseTime: '1700000901',
        oldestLedgerCloseTime: '1700000800',
      } as rpc.Api.GetEventsResponse;
    },
  };

  try {
    const firstInstance = new SorobanIndexerService({
      server: mockServer,
      cursorManager: new CursorManager({ filePath: cursorFile }),
      contractId: TEST_CONTRACT_ID,
      autoSchedule: false,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    await firstInstance.start(900);
    const batch1 = await firstInstance.pollEvents();
    assert.strictEqual(batch1.length, 2);
    assert.strictEqual(agreementRepo.getInMemoryEventLogs().length, 2);
    firstInstance.stop();

    phase = 2;
    const restartedInstance = new SorobanIndexerService({
      server: mockServer,
      cursorManager: new CursorManager({ filePath: cursorFile }),
      contractId: TEST_CONTRACT_ID,
      autoSchedule: false,
      logger: { log: () => {}, warn: () => {}, error: () => {} },
    });
    await restartedInstance.start();
    const batch2 = await restartedInstance.pollEvents();

    assert.strictEqual('cursor' in calls[1] ? calls[1].cursor : undefined, evt2.id);
    assert.strictEqual(batch2.length, 1);
    assert.strictEqual(batch2[0].id, evt3.id);
    assert.strictEqual(agreementRepo.getInMemoryEventLogs().length, 3);
    restartedInstance.stop();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
