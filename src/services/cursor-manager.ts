import fs from 'node:fs';
import path from 'node:path';

export interface CursorState {
  cursor?: string;
  lastLedger?: number;
  updatedAt: string;
}

export interface CursorStorage {
  load(): Record<string, CursorState>;
  save(records: Record<string, CursorState>): void;
}

export class FileCursorStorage implements CursorStorage {
  constructor(private readonly filePath: string) {}

  public load(): Record<string, CursorState> {
    try {
      if (!fs.existsSync(this.filePath)) return {};
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  public save(records: Record<string, CursorState>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(records, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }
}

export interface CursorManagerOptions {
  filePath?: string;
  storage?: CursorStorage;
}

export class CursorManager {
  private states: Map<string, CursorState> = new Map();
  private storage?: CursorStorage;

  constructor(options: CursorManagerOptions = {}) {
    this.storage = options.storage ?? (options.filePath ? new FileCursorStorage(options.filePath) : undefined);
    if (this.storage) {
      for (const [topic, state] of Object.entries(this.storage.load())) {
        if (state && typeof state === 'object') {
          this.states.set(topic, state);
        }
      }
    }
  }

  public saveCursor(topic: string, cursor: string, lastLedger?: number): void {
    const prev = this.states.get(topic);
    this.states.set(topic, {
      cursor,
      lastLedger: lastLedger ?? prev?.lastLedger,
      updatedAt: new Date().toISOString(),
    });
    this.flush();
  }

  public saveLedger(topic: string, lastLedger: number): void {
    const prev = this.states.get(topic);
    this.states.set(topic, {
      cursor: prev?.cursor,
      lastLedger,
      updatedAt: new Date().toISOString(),
    });
    this.flush();
  }

  public getCursor(topic: string, fallback: string = 'now'): string {
    return this.states.get(topic)?.cursor || fallback;
  }

  public peekCursor(topic: string): string | undefined {
    return this.states.get(topic)?.cursor;
  }

  public getLastLedger(topic: string): number | undefined {
    return this.states.get(topic)?.lastLedger;
  }

  public resetCursor(topic: string): void {
    this.states.delete(topic);
    this.flush();
  }

  private flush(): void {
    if (!this.storage) return;
    this.storage.save(Object.fromEntries(this.states.entries()));
  }
}
