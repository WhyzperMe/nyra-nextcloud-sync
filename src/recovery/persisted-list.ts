import type { DataAdapter } from "obsidian";

export interface PersistedListOptions<T> {
  maxEntries: number;
  /** Returns the parsed entry or null when the stored value is not a valid entry. */
  parse(value: unknown): T | null;
}

/**
 * Small bounded list stored as one JSON file. Damaged or unreadable storage is
 * treated as empty: these lists are conveniences (history, recovery hints) and
 * must never block syncing.
 */
export class PersistedList<T> {
  private entries: T[] = [];
  private loaded = false;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly adapter: DataAdapter, private readonly path: string, private readonly options: PersistedListOptions<T>) {}

  async load(): Promise<T[]> {
    if (!this.loaded) {
      this.entries = await this.read();
      this.loaded = true;
    }
    return [...this.entries];
  }

  /** Newest entries last. Persists before resolving. */
  async append(items: readonly T[]): Promise<void> {
    if (items.length === 0) return;
    await this.load();
    this.entries = [...this.entries, ...items].slice(-this.options.maxEntries);
    await this.persist();
  }

  async replace(items: readonly T[]): Promise<void> {
    await this.load();
    this.entries = items.slice(-this.options.maxEntries);
    await this.persist();
  }

  private async read(): Promise<T[]> {
    // The file is replaced in two steps (remove, then rename the fresh copy into place). An app
    // killed between them leaves only the fresh `.tmp` copy, which is complete and is used instead.
    const primary = await this.readFile(this.path);
    if (primary !== null) return primary;
    const pending = await this.readFile(`${this.path}.tmp`);
    if (pending !== null) return pending;
    // An unreadable list is kept aside before it is ever overwritten, so its entries stay recoverable.
    try {
      if (await this.adapter.exists(this.path)) await this.adapter.copy(this.path, `${this.path}.damaged-${Date.now()}`);
    } catch { /* best effort */ }
    return [];
  }

  /** Parsed entries, or null when the file is missing or not a valid list. */
  private async readFile(path: string): Promise<T[] | null> {
    try {
      if (!await this.adapter.exists(path)) return null;
      const parsed: unknown = JSON.parse(await this.adapter.read(path));
      if (typeof parsed !== "object" || parsed === null || !Array.isArray((parsed as { entries?: unknown }).entries)) return null;
      const output: T[] = [];
      for (const raw of (parsed as { entries: unknown[] }).entries) {
        const entry = this.options.parse(raw);
        if (entry !== null) output.push(entry);
      }
      return output.slice(-this.options.maxEntries);
    } catch {
      return null;
    }
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify({ version: 1, entries: this.entries });
    const task = this.writing.then(async () => {
      const temp = `${this.path}.tmp`;
      await this.adapter.write(temp, snapshot);
      if (await this.adapter.exists(this.path)) await this.adapter.remove(this.path);
      await this.adapter.rename(temp, this.path);
    });
    this.writing = task.catch(() => undefined);
    await task;
  }
}
