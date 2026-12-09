import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativeToScVal, rpc } from '@stellar/stellar-sdk';
import { SorobanIndexerService } from '../src/services/soroban-indexer.js';
import { CursorManager } from '../src/services/cursor-manager.js';
import { agreementRepo } from '../src/repositories/agreement-repo.js';

function makeRawEvent(id: string, ledger: number, eventType: string, agreementId: number) {
  return {
    id,
    contractId: { toString: () => 'CDLZ73VU7Y4Z45ETK26QU62NDXQJ2277NY2Y57C2ZFU7SS7M6HWT7G4H' },
    ledger,
    ledgerClosedAt: '2026-12-09T00:00:00Z',
    topic: [nativeToScVal(eventType, { type: 'symbol' }), nativeToScVal(BigInt(agreementId), { type: 'u64' })],
    value: nativeToScVal({ amount: '1000' }),
    pagingToken: `pt-${id}`,
  };
}

describe('SorobanIndexerService RPC cursor paging & retention recovery', () => {
  it('persists RPC cursor and resumes across restarts without duplicate DB writes', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strataflow-cursor-'));
    const cursorFile = path.join(tmpDir, 'cursor.json');

    const originalRecordEventLog = agreementRepo.recordEventLog.bind(agreementRepo);
    const originalUpdateStatus = agreementRepo.updateAgreementStatus.bind(agreementRepo);
    const recordedTxHashes: string[] = [];

    agreementRepo.recordEventLog = async (entry: any) => {
      recordedTxHashes.push(entry.txHash);
      return entry;
    };
    agreementRepo.updateAgreementStatus = async () => null as any;

    const getEventsCalls: any[] = [];
    const mockServer = {
      getLatestLedger: async () => ({ sequence: 500 }),
      getEvents: async (req: any) => {
        getEventsCalls.push(req);
        if (!req.cursor) {
          return {
            events: [makeRawEvent('evt-100', 500, 'fund', 101)],
            cursor: 'cursor-page-1',
            latestLedger: 500,
          };
        }
        if (req.cursor === 'cursor-page-1') {
          return {
            events: [makeRawEvent('evt-101', 501, 'fund', 102)],
            cursor: 'cursor-page-2',
            latestLedger: 501,
          };
        }
        return { events: [], cursor: 'cursor-page-2', latestLedger: 501 };
      },
    } as unknown as rpc.Server;

    try {
      // First run
      const cm1 = new CursorManager(cursorFile);
      const indexer1 = new SorobanIndexerService({
        server: mockServer,
        cursorManager: cm1,
        contractId: 'CDLZ73VU7Y4Z45ETK26QU62NDXQJ2277NY2Y57C2ZFU7SS7M6HWT7G4H',
      });
      const firstBatch = await indexer1.pollEvents();
      assert.equal(firstBatch.length, 1);
      assert.equal(firstBatch[0].id, 'evt-100');
      assert.equal(indexer1.getCursor(), 'cursor-page-1');
      assert.equal(getEventsCalls[0].startLedger, 500);
      assert.equal(getEventsCalls[0].cursor, undefined);

      // Simulate restart with fresh CursorManager + SorobanIndexerService (empty processedEventIds)
      const cm2 = new CursorManager(cursorFile);
      const indexer2 = new SorobanIndexerService({
        server: mockServer,
        cursorManager: cm2,
        contractId: 'CDLZ73VU7Y4Z45ETK26QU62NDXQJ2277NY2Y57C2ZFU7SS7M6HWT7G4H',
      });
      assert.equal(indexer2.getCursor(), 'cursor-page-1');

      const secondBatch = await indexer2.pollEvents();
      assert.equal(secondBatch.length, 1);
      assert.equal(secondBatch[0].id, 'evt-101');
      assert.equal(getEventsCalls[1].cursor, 'cursor-page-1');
      assert.equal(getEventsCalls[1].startLedger, undefined);
      assert.equal(indexer2.getCursor(), 'cursor-page-2');

      // Third poll with no new events should keep cursor and write nothing
      const thirdBatch = await indexer2.pollEvents();
      assert.equal(thirdBatch.length, 0);
      assert.equal(getEventsCalls[2].cursor, 'cursor-page-2');

      // Verify zero duplicate DB writes across restart
      assert.deepEqual(recordedTxHashes, ['evt-100', 'evt-101']);
    } finally {
      agreementRepo.recordEventLog = originalRecordEventLog;
      agreementRepo.updateAgreementStatus = originalUpdateStatus;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers when startLedger falls outside RPC retention window and logs the gap', async () => {
    const originalRecordEventLog = agreementRepo.recordEventLog.bind(agreementRepo);
    const originalUpdateStatus = agreementRepo.updateAgreementStatus.bind(agreementRepo);
    const originalWarn = console.warn;

    const warnings: string[] = [];
    const recordedTxHashes: string[] = [];
    console.warn = (...args: any[]) => warnings.push(args.join(' '));
    agreementRepo.recordEventLog = async (entry: any) => {
      recordedTxHashes.push(entry.txHash);
      return entry;
    };
    agreementRepo.updateAgreementStatus = async () => null as any;

    const getEventsCalls: any[] = [];
    const mockServer = {
      getLatestLedger: async () => ({ sequence: 2000 }),
      getEvents: async (req: any) => {
        getEventsCalls.push(req);
        if (req.startLedger && req.startLedger < 1500) {
          throw new Error('startLedger must be within the ledger range: 1500 - 2000');
        }
        return {
          events: [makeRawEvent('evt-1500', 1500, 'fund', 201)],
          cursor: 'cursor-1500',
          latestLedger: 2000,
        };
      },
    } as unknown as rpc.Server;

    try {
      const indexer = new SorobanIndexerService({
        server: mockServer,
        cursorManager: new CursorManager(),
        contractId: 'CDLZ73VU7Y4Z45ETK26QU62NDXQJ2277NY2Y57C2ZFU7SS7M6HWT7G4H',
      });
      await indexer.start(100);
      indexer.stop();

      const events = await indexer.pollEvents();
      assert.equal(events.length, 1);
      assert.equal(events[0].id, 'evt-1500');
      assert.equal(getEventsCalls.length, 2);
      assert.equal(getEventsCalls[0].startLedger, 100);
      assert.equal(getEventsCalls[1].startLedger, 1500);
      assert.equal(indexer.getLastLedger(), 1500);
      assert.equal(indexer.getCursor(), 'cursor-1500');
      assert.deepEqual(recordedTxHashes, ['evt-1500']);
      assert.ok(warnings.some((w) => w.includes('Ledger gap detected') && w.includes('1500')));
    } finally {
      console.warn = originalWarn;
      agreementRepo.recordEventLog = originalRecordEventLog;
      agreementRepo.updateAgreementStatus = originalUpdateStatus;
    }
  });
});
