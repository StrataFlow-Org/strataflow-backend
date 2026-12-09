import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { rpc } from '@stellar/stellar-sdk';
import { PROTOCOL_NETWORKS } from '../src/config/protocol-addresses.js';
import { SorobanEventDecoder } from '../src/services/event-decoder.js';

interface RecordedRpcEvent {
  id: string;
  contractId: string;
  ledger: number;
  ledgerClosedAt: string;
  topic: string[];
  value: string;
}

interface TestnetEventFixture {
  network: string;
  contractId: string;
  recordedAt: string;
  events: RecordedRpcEvent[];
}

const KNOWN_EVENT_TYPES = new Set([
  'create',
  'fund',
  'submit',
  'release',
  'dispute',
  'resolve',
  'refund',
  'cancel',
  'reject',
  'mut_can',
  'arb_chg',
  'disp_to',
  'verdict',
  'nom_adm',
  'fee_paid',
]);

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(__dirname, 'fixtures', 'testnet-contract-events.json');

describe('Event Decoder: recorded testnet contract event fixtures (offline)', () => {
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as TestnetEventFixture;

  test('fixture targets the configured testnet contract and contains events', () => {
    assert.equal(fixture.network, 'TESTNET');
    assert.equal(fixture.contractId, PROTOCOL_NETWORKS.TESTNET.contractId);
    assert.ok(fixture.events.length >= 5, 'expected recorded lifecycle events in fixture');
  });

  test('decodes every recorded fixture event without falling back to unknown', () => {
    const decodedEvents = fixture.events.map((raw) => SorobanEventDecoder.decodeRpcEvent(raw));

    for (const decoded of decodedEvents) {
      assert.notEqual(decoded.type, 'unknown', `event ${decoded.id} fell back to unknown`);
      assert.ok(KNOWN_EVENT_TYPES.has(decoded.type), `unexpected event type: ${decoded.type}`);
      assert.equal(decoded.contractId, fixture.contractId);
      assert.equal(decoded.agreementId, '101');
      assert.equal(
        'payload' in decoded.data,
        false,
        `event ${decoded.id} (${decoded.type}) hit default fallback branch`,
      );
    }

    const byType = new Map(decodedEvents.map((e) => [e.type, e]));
    assert.equal(byType.get('create')?.data.totalAmount, '100000000');
    assert.equal(byType.get('fund')?.data.amount, '100000000');
    assert.equal(byType.get('submit')?.data.milestoneIdx, 0);
    assert.equal(byType.get('release')?.data.remainingBalance, '50000000');
    assert.equal(byType.get('fee_paid')?.data.feeAmount, '500000');
    assert.equal(byType.get('dispute')?.data.milestoneIdx, 1);
    assert.equal(byType.get('resolve')?.data.clientAmount, '20000000');
    assert.equal(byType.get('resolve')?.data.providerAmount, '30000000');
  });
});

test(
  'Event Decoder: live testnet getEvents integration decodes contract events without unknown fallback',
  { skip: process.env.TESTNET_INTEGRATION !== '1' },
  async () => {
    const config = PROTOCOL_NETWORKS.TESTNET;
    const server = new rpc.Server(config.rpcUrl);
    const latest = await server.getLatestLedger();
    const startLedger = Math.max(1, latest.sequence - 10_000);

    const response = await server.getEvents({
      startLedger,
      filters: [{ type: 'contract', contractIds: [config.contractId] }],
      limit: 50,
    });

    for (const ev of response.events) {
      const raw = {
        id: ev.id,
        contractId: typeof ev.contractId === 'string' ? ev.contractId : config.contractId,
        ledger: ev.ledger,
        ledgerClosedAt: ev.ledgerClosedAt,
        topic: ev.topic.map((t) => (typeof t === 'string' ? t : t.toXDR('base64'))),
        value: typeof ev.value === 'string' ? ev.value : ev.value.toXDR('base64'),
      };
      const decoded = SorobanEventDecoder.decodeRpcEvent(raw);
      assert.notEqual(decoded.type, 'unknown', `live event ${ev.id} decoded as unknown`);
      assert.ok(KNOWN_EVENT_TYPES.has(decoded.type), `live event ${ev.id} has unrecognized type ${decoded.type}`);
    }
  },
);
