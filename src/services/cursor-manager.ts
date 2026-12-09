import fs from 'node:fs';
import path from 'node:path';

export class CursorManager {
  private cursors: Map<string, string> = new Map();
  private readonly filePath?: string;

  constructor(filePath?: string) {
    this.filePath = filePath;
    if (this.filePath) {
      this.loadFromDisk();
    }
  }

  public saveCursor(topic: string, cursor: string): void {
    this.cursors.set(topic, cursor);
    this.persistToDisk();
  }

  public getCursor(topic: string, fallback: string = 'now'): string {
    return this.cursors.get(topic) || fallback;
  }

  public hasCursor(topic: string): boolean {
    return this.cursors.has(topic);
  }

  public resetCursor(topic: string): void {
    this.cursors.delete(topic);
    this.persistToDisk();
  }

  private loadFromDisk(): void {
    if (!this.filePath) return;
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.length > 0) {
            this.cursors.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt or unreadable cursor file; indexer will fall back to ledger lookup
    }
  }

  private persistToDisk(): void {
    if (!this.filePath) return;
    try {
      const dir = path.dirname(this.filePath);
      fs.mkdirSync(dir, { recursive: true });
      const payload = JSON.stringify(Object.fromEntries(this.cursors.entries()), null, 2);
      const tmpPath = `${this.filePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, 'utf8');
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      console.error(`[CursorManager] Failed to persist cursor file ${this.filePath}:`, err);
    }
  }
}
