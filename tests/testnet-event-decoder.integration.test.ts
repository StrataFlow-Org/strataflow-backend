import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SorobanEventDecoder } from '../src/services/event-decoder.js';
import { config } from '../src/config.js';

const RUN_LIVE = process.env.TESTNET_INTEGRATION === '1';

interface RecordedRawEvent {
  id: string;
  contractId: string;
  ledger: number;
  ledgerClosedAt: string;
  topic: string[];
  value: string;
}

interface RecordedFixture {
  network: string;
  contractId: string;
  rpcUrl: string;
  scannedFromLedger: number;
  scannedToLedger: number;
  scannedAt: string;
  retentionLedgers: number;
  events: RecordedRawEvent[];
  note: string;
}

const fixture: RecordedFixture = JSON.parse(
  readFileSync(new URL('./fixtures/testnet-events.json', import.meta.url), 'utf8')
);

test('offline recorded fixture decodes without unknown fallback', () => {
  assert.equal(fixture.network, 'testnet');
  assert.equal(fixture.contractId, config.STRATAFLOW_CONTRACT_ID);
  assert.ok(fixture.scannedToLedger >= fixture.scannedFromLedger);
  for (const raw of fixture.events) {
    const decoded = SorobanEventDecoder.decodeRpcEvent(raw);
    assert.equal(decoded.contractId, fixture.contractId);
    assert.equal(decoded.id, raw.id);
    assert.equal(decoded.ledger, raw.ledger);
    assert.notEqual(decoded.type, 'unknown');
  }
});

test(
  'live testnet getEvents decodes without unknown fallback',
  { skip: !RUN_LIVE ? 'Set TESTNET_INTEGRATION=1 to run against the live Soroban testnet RPC' : false },
  async () => {
    const collected: RecordedRawEvent[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 3; page++) {
      const params: Record<string, unknown> = {
        filters: [{ type: 'contract', contractIds: [fixture.contractId] }],
        limit: 50,
      };
      if (cursor) {
        params.cursor = cursor;
      } else {
        params.startLedger = fixture.scannedFromLedger;
      }
      const res = await fetch(config.SOROBAN_RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getEvents', params }),
      });
      assert.equal(res.status, 200);
      const body: any = await res.json();
      assert.equal(body.error, undefined);
      const events: any[] = body.result?.events ?? [];
      for (const e of events) {
        collected.push({
          id: e.id,
          contractId: e.contractId,
          ledger: e.ledger,
          ledgerClosedAt: e.ledgerClosedAt,
          topic: e.topic,
          value: e.value,
        });
      }
      cursor = body.result?.cursor;
      if (!cursor || events.length === 0) break;
    }
    for (const raw of collected) {
      const decoded = SorobanEventDecoder.decodeRpcEvent(raw);
      assert.notEqual(decoded.type, 'unknown');
    }
  }
);
