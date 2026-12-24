import { rpc } from '@stellar/stellar-sdk';
import { AgreementStatus, MilestoneStatus } from '@prisma/client';
import { config } from '../config.js';
import { SorobanEventDecoder, DecodedEvent } from './event-decoder.js';
import { agreementRepo } from '../repositories/agreement-repo.js';
import { webhookDispatcher } from './webhook-dispatcher.js';
import { CursorManager } from './cursor-manager.js';

export const DEFAULT_INDEXER_CURSOR_TOPIC = 'soroban:contract-events';

export interface RetentionGapRecord {
  requestedLedger: number;
  oldestRetainedLedger: number;
  missedLedgers: number;
  detectedAt: string;
}

export interface SorobanIndexerOptions {
  server?: Pick<rpc.Server, 'getEvents' | 'getLatestLedger'> & {
    getHealth?: () => Promise<{ oldestLedger?: number; latestLedger?: number }>;
  };
  cursorManager?: CursorManager;
  cursorTopic?: string;
  contractId?: string;
  pageLimit?: number;
  maxPagesPerPoll?: number;
  autoSchedule?: boolean;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export class SorobanIndexerService {
  private server: Pick<rpc.Server, 'getEvents' | 'getLatestLedger'> & {
    getHealth?: () => Promise<{ oldestLedger?: number; latestLedger?: number }>;
  };
  private cursorManager: CursorManager;
  private cursorTopic: string;
  private contractIdOverride?: string;
  private pageLimit: number;
  private maxPagesPerPoll: number;
  private autoSchedule: boolean;
  private logger: Pick<Console, 'log' | 'warn' | 'error'>;
  private isRunning: boolean = false;
  private timer: NodeJS.Timeout | null = null;
  private lastLedger: number = 0;
  private processedEventIds: Set<string> = new Set();
  private memoryEvents: DecodedEvent[] = [];
  private retentionGaps: RetentionGapRecord[] = [];
  private consecutiveErrors: number = 0;

  constructor(options: SorobanIndexerOptions = {}) {
    this.server = options.server ?? new rpc.Server(config.SOROBAN_RPC_URL);
    this.cursorManager =
      options.cursorManager ?? new CursorManager({ filePath: process.env.CURSOR_STATE_FILE });
    this.cursorTopic = options.cursorTopic ?? DEFAULT_INDEXER_CURSOR_TOPIC;
    this.contractIdOverride = options.contractId;
    this.pageLimit = options.pageLimit ?? 50;
    this.maxPagesPerPoll = options.maxPagesPerPoll ?? 10;
    this.autoSchedule = options.autoSchedule ?? true;
    this.logger = options.logger ?? console;
  }

  public async start(initialLedger?: number) {
    if (this.isRunning) return;
    this.isRunning = true;

    if (initialLedger !== undefined) {
      this.lastLedger = initialLedger;
      this.cursorManager.resetCursor(this.cursorTopic);
      this.cursorManager.saveLedger(this.cursorTopic, initialLedger);
    } else {
      const persistedCursor = this.cursorManager.peekCursor(this.cursorTopic);
      const persistedLedger = this.cursorManager.getLastLedger(this.cursorTopic);
      if (persistedCursor) {
        this.lastLedger = persistedLedger && persistedLedger > 0
          ? persistedLedger
          : await agreementRepo.getHighestIndexedLedger();
      } else if (persistedLedger && persistedLedger > 0) {
        this.lastLedger = persistedLedger;
      } else {
        try {
          const highestIndexed = await agreementRepo.getHighestIndexedLedger();
          if (highestIndexed && highestIndexed > 0) {
            this.lastLedger = highestIndexed + 1;
          } else {
            const latest = await this.server.getLatestLedger();
            this.lastLedger = latest.sequence;
          }
        } catch {
          this.lastLedger = 1;
        }
      }
    }

    this.logger.log(
      `[SorobanIndexer] Listening to events at ${config.SOROBAN_RPC_URL} starting from ledger ${this.lastLedger}`
    );
    if (this.autoSchedule) {
      this.scheduleNextPoll(1000);
    }
  }

  public stop() {
    this.isRunning = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  public getLastLedger(): number {
    return this.lastLedger;
  }

  public getCurrentCursor(): string | undefined {
    return this.cursorManager.peekCursor(this.cursorTopic);
  }

  public getRetentionGaps(): RetentionGapRecord[] {
    return [...this.retentionGaps];
  }

  public calculateBackoff(attempt: number): number {
    const base = 1000;
    const max = 30000;
    const exp = Math.min(max, base * Math.pow(2, attempt));
    const jitter = Math.floor(Math.random() * 500);
    return exp + jitter;
  }

  public async pollEvents(): Promise<DecodedEvent[]> {
    const contractId = this.contractIdOverride ?? config.STRATAFLOW_CONTRACT_ID;
    if (!contractId || contractId.startsWith('CAAAAA')) {
      return [];
    }

    try {
      const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [contractId] }];
      const newEvents: DecodedEvent[] = [];

      for (let page = 0; page < this.maxPagesPerPoll; page++) {
        const beforeCursor = this.cursorManager.peekCursor(this.cursorTopic);
        const response = await this.fetchEventsPage(filters, beforeCursor);
        const events = response?.events ?? [];

        for (const raw of events) {
          if (raw.ledger > this.lastLedger) {
            this.lastLedger = raw.ledger;
          }
          const alreadyProcessed =
            this.processedEventIds.has(raw.id) || (await agreementRepo.hasIndexedEvent(raw.id));
          this.rememberProcessedId(raw.id);
          this.cursorManager.saveCursor(this.cursorTopic, raw.id, this.lastLedger);
          if (alreadyProcessed) continue;

          const decoded = SorobanEventDecoder.decodeRpcEvent({
            id: raw.id,
            contractId: raw.contractId ? raw.contractId.toString() : contractId,
            ledger: raw.ledger,
            ledgerClosedAt: raw.ledgerClosedAt,
            topic: raw.topic.map((t) => t.toXDR('base64')),
            value: raw.value.toXDR('base64'),
          });

          this.recordEvent(decoded);
          await this.processDecodedEvent(decoded);
          newEvents.push(decoded);
        }

        const pageCursor =
          typeof response?.cursor === 'string' && response.cursor.length > 0
            ? response.cursor
            : events.length > 0
            ? events[events.length - 1].id
            : undefined;
        if (pageCursor) {
          this.cursorManager.saveCursor(this.cursorTopic, pageCursor, this.lastLedger);
        }
        if (events.length < this.pageLimit || !pageCursor || pageCursor === beforeCursor) {
          break;
        }
      }

      this.consecutiveErrors = 0;
      return newEvents;
    } catch {
      this.consecutiveErrors++;
      return [];
    }
  }

  private scheduleNextPoll(delayMs: number) {
    if (!this.isRunning) return;

    this.timer = setTimeout(async () => {
      await this.pollEvents();
      const nextDelay = this.consecutiveErrors > 0
        ? this.calculateBackoff(this.consecutiveErrors)
        : 4000;
      this.scheduleNextPoll(nextDelay);
    }, delayMs);
  }

  public recordEvent(event: DecodedEvent) {
    this.memoryEvents.unshift(event);
    if (this.memoryEvents.length > 1000) {
      this.memoryEvents.pop();
    }
  }

  public async processDecodedEvent(event: DecodedEvent): Promise<void> {
    try {
      // 1. Record in repository event log
      await agreementRepo.recordEventLog({
        agreementId: event.agreementId,
        type: event.type,
        ledger: event.ledger,
        txHash: event.id,
        payload: event.data,
      });

      // 2. Dispatch to registered webhook subscribers
      webhookDispatcher.queueEvent(event.type, {
        agreementId: event.agreementId,
        ledger: event.ledger,
        txHash: event.id,
        timestamp: event.timestamp,
        ...event.data,
      });

      if (!event.agreementId) return;
      const onChainId = BigInt(event.agreementId);
      const payload = event.data;

      switch (event.type) {
        case 'create':
        case 'AgreementCreated': {
          await this.handleAgreementCreated(onChainId, payload);
          break;
        }

        case 'fund':
        case 'AgreementFunded': {
          await this.handleAgreementFunded(onChainId, payload);
          break;
        }

        case 'submit':
        case 'MilestoneSubmitted': {
          await this.handleMilestoneSubmitted(onChainId, payload);
          break;
        }

        case 'release':
        case 'MilestoneApproved': {
          await this.handleMilestoneApproved(onChainId, payload);
          break;
        }

        case 'dispute':
        case 'DisputeRaised': {
          await this.handleDisputeRaised(onChainId);
          break;
        }

        case 'resolve':
        case 'DisputeResolved': {
          await this.handleDisputeResolved(onChainId);
          break;
        }

        case 'cancel':
        case 'AgreementCancelled': {
          await this.handleAgreementCancelled(onChainId);
          break;
        }

        case 'refund':
        case 'TimeoutRefund': {
          await this.handleTimeoutRefund(onChainId);
          break;
        }

        case 'mut_can':
        case 'MutualCancelled': {
          await this.handleMutualCancelled(onChainId);
          break;
        }

        case 'arb_chg':
        case 'ArbiterReassigned': {
          await this.handleArbiterReassigned(onChainId, payload);
          break;
        }

        case 'disp_to':
        case 'DisputeTimeout': {
          await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.CANCELLED, '0');
          break;
        }

        case 'verdict':
        case 'DisputeVerdict': {
          break;
        }

        case 'init': {
          // Protocol initialized on-chain
          break;
        }

        case 'upgrade': {
          const { ContractVersionTrackerService } = await import('./version-tracker.js');
          ContractVersionTrackerService.recordUpgrade(String(payload.payload ?? payload), event.ledger);
          break;
        }

        case 'reject':
        case 'MilestoneRejected': {
          await this.handleMilestoneRejected(onChainId, payload);
          break;
        }
      }
    } catch (err) {
      console.error(`[SorobanIndexer] Error processing event ${event.id}:`, err);
    }
  }

  private async handleAgreementCreated(onChainId: bigint, payload: any): Promise<void> {
    const client = (payload.client || '').toString();
    const provider = (payload.provider || '').toString();
    const arbiter = (payload.arbiter || '').toString();
    const token = (payload.token || '').toString();
    const totalAmount = (payload.totalAmount ?? payload.total_amount ?? payload.amount ?? '0').toString();
    const deadline = payload.deadline
      ? new Date(Number(payload.deadline) * 1000)
      : new Date(Date.now() + 86400000 * 30);

    const milestones = Array.isArray(payload.milestones)
      ? payload.milestones.map((m: any, idx: number) => ({
          index: idx,
          description: m.description || `Milestone #${idx + 1}`,
          amount: (m.amount ?? '0').toString(),
          status: MilestoneStatus.PENDING,
        }))
      : undefined;

    await agreementRepo.upsertAgreement({
      onChainId,
      clientAddress: client,
      providerAddress: provider,
      arbiterAddress: arbiter,
      tokenAddress: token,
      totalAmount,
      balance: '0',
      status: AgreementStatus.CREATED,
      deadline,
      milestones,
    });
  }

  private async handleAgreementFunded(onChainId: bigint, payload: any): Promise<void> {
    const fundedAmount = (payload.amount ?? payload.totalAmount ?? '0').toString();
    await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.FUNDED, fundedAmount);
  }

  private async handleMilestoneSubmitted(onChainId: bigint, payload: any): Promise<void> {
    const milestoneIndex = typeof payload.milestoneIdx === 'number'
      ? payload.milestoneIdx
      : (typeof payload.milestone_index === 'number' ? payload.milestone_index : 0);
    const proofHash = payload.proofHash
      ? payload.proofHash.toString()
      : (payload.proof_hash ? payload.proof_hash.toString() : undefined);
    await agreementRepo.updateMilestoneStatus(
      onChainId,
      milestoneIndex,
      MilestoneStatus.SUBMITTED,
      proofHash
    );
  }

  private async handleMilestoneApproved(onChainId: bigint, payload: any): Promise<void> {
    const milestoneIndex = typeof payload.milestoneIdx === 'number'
      ? payload.milestoneIdx
      : (typeof payload.milestone_index === 'number' ? payload.milestone_index : 0);
    await agreementRepo.updateMilestoneStatus(
      onChainId,
      milestoneIndex,
      MilestoneStatus.APPROVED
    );

    const remVal = payload.remainingBalance !== undefined ? payload.remainingBalance : payload.remaining_balance;
    if (remVal !== undefined) {
      const rem = remVal.toString();
      const newStatus = rem === '0' ? AgreementStatus.COMPLETED : AgreementStatus.FUNDED;
      await agreementRepo.updateAgreementStatus(onChainId, newStatus, rem);
    }
  }

  private async handleDisputeRaised(onChainId: bigint): Promise<void> {
    await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.DISPUTED);
  }

  private async handleDisputeResolved(onChainId: bigint): Promise<void> {
    await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.RESOLVED, '0');
  }

  private async handleAgreementCancelled(onChainId: bigint): Promise<void> {
    await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.CANCELLED, '0');
  }

  private async handleTimeoutRefund(onChainId: bigint): Promise<void> {
    await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.CANCELLED, '0');
  }

  private async handleMutualCancelled(onChainId: bigint): Promise<void> {
    await agreementRepo.updateAgreementStatus(onChainId, AgreementStatus.CANCELLED, '0');
  }

  private async handleArbiterReassigned(onChainId: bigint, payload: any): Promise<void> {
    const newArbiter = String(payload.newArbiter ?? '');
    if (newArbiter) {
      await agreementRepo.updateAgreementArbiter(onChainId, newArbiter);
    }
  }

  private async handleMilestoneRejected(onChainId: bigint, payload: any): Promise<void> {
    const milestoneIdx = Number(payload.milestoneIdx ?? 0);
    const feedbackHash = String(payload.feedbackHash ?? '');
    await agreementRepo.updateMilestoneRejection(onChainId, milestoneIdx, feedbackHash);
  }

  public getEvents(agreementId?: string, type?: string, limit: number = 50): DecodedEvent[] {
    let result = this.memoryEvents;

    if (agreementId) {
      result = result.filter((e) => e.agreementId === agreementId);
    }

    if (type) {
      result = result.filter((e) => e.type === type);
    }

    return result.slice(0, limit);
  }

  private rememberProcessedId(id: string): void {
    this.processedEventIds.add(id);
    if (this.processedEventIds.size > 10000) {
      const ids = Array.from(this.processedEventIds);
      for (let i = 0; i < 3000; i++) {
        this.processedEventIds.delete(ids[i]);
      }
    }
  }

  private async fetchEventsPage(
    filters: rpc.Api.EventFilter[],
    cursor?: string
  ): Promise<rpc.Api.GetEventsResponse> {
    if (cursor) {
      try {
        return await this.server.getEvents({ cursor, filters, limit: this.pageLimit });
      } catch (err) {
        if (!this.isRetentionWindowError(err)) throw err;
        const fromLedger = this.lastLedger || 1;
        this.cursorManager.resetCursor(this.cursorTopic);
        const oldest = await this.resolveOldestRetainedLedger(err, filters);
        this.lastLedger = oldest;
        this.cursorManager.saveLedger(this.cursorTopic, oldest);
        this.recordRetentionGap(fromLedger, oldest);
        return this.server.getEvents({ startLedger: oldest, filters, limit: this.pageLimit });
      }
    }

    const startLedger =
      this.lastLedger > 0 ? this.lastLedger : (await this.server.getLatestLedger()).sequence;
    try {
      const response = await this.server.getEvents({
        startLedger,
        filters,
        limit: this.pageLimit,
      });
      if (typeof response?.oldestLedger === 'number' && startLedger < response.oldestLedger) {
        this.lastLedger = response.oldestLedger;
        this.cursorManager.saveLedger(this.cursorTopic, response.oldestLedger);
        this.recordRetentionGap(startLedger, response.oldestLedger);
      }
      return response;
    } catch (err) {
      if (!this.isRetentionWindowError(err)) throw err;
      const oldest = await this.resolveOldestRetainedLedger(err, filters);
      this.lastLedger = oldest;
      this.cursorManager.saveLedger(this.cursorTopic, oldest);
      this.recordRetentionGap(startLedger, oldest);
      return this.server.getEvents({ startLedger: oldest, filters, limit: this.pageLimit });
    }
  }

  private isRetentionWindowError(err: unknown): boolean {
    if (!err) return false;
    const anyErr = err as { oldestLedger?: number; data?: { oldestLedger?: number }; message?: string };
    if (typeof anyErr.oldestLedger === 'number' || typeof anyErr.data?.oldestLedger === 'number') {
      return true;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return /retention|oldest|ledger range|out of range|before oldest|startLedger.*range|cursor.*(?:expired|range)/i.test(
      msg
    );
  }

  private async resolveOldestRetainedLedger(
    err: unknown,
    filters: rpc.Api.EventFilter[]
  ): Promise<number> {
    const anyErr = err as { oldestLedger?: number; data?: { oldestLedger?: number }; message?: string };
    if (typeof anyErr.oldestLedger === 'number' && anyErr.oldestLedger > 0) return anyErr.oldestLedger;
    if (typeof anyErr.data?.oldestLedger === 'number' && anyErr.data.oldestLedger > 0) {
      return anyErr.data.oldestLedger;
    }
    const msg = err instanceof Error ? err.message : String(err);
    const rangeMatch =
      /ledger range[:\s]+\[?(\d+)\s*(?:[-–,]|to)\s*(\d+)/i.exec(msg) ??
      /oldest(?:\s+retained)?\s+ledger[:\s=]+(\d+)/i.exec(msg);
    if (rangeMatch) return Number(rangeMatch[1]);

    if (typeof this.server.getHealth === 'function') {
      const health = await this.server.getHealth();
      if (typeof health?.oldestLedger === 'number' && health.oldestLedger > 0) {
        return health.oldestLedger;
      }
    }
    const latest = await this.server.getLatestLedger();
    const probe = await this.server.getEvents({ startLedger: latest.sequence, filters, limit: 1 });
    return typeof probe?.oldestLedger === 'number' && probe.oldestLedger > 0
      ? probe.oldestLedger
      : latest.sequence;
  }

  private recordRetentionGap(requestedLedger: number, oldestRetainedLedger: number): void {
    const missedLedgers = Math.max(0, oldestRetainedLedger - requestedLedger);
    this.retentionGaps.push({
      requestedLedger,
      oldestRetainedLedger,
      missedLedgers,
      detectedAt: new Date().toISOString(),
    });
    this.logger.warn(
      `[SorobanIndexer] Ledger retention gap detected: startLedger ${requestedLedger} is outside RPC retention window (oldest retained ledger: ${oldestRetainedLedger}, missed ${missedLedgers} ledgers). Resuming from ledger ${oldestRetainedLedger}.`
    );
  }
}

export { SorobanIndexerService as SorobanEventIndexer };
export const indexerService = new SorobanIndexerService();
