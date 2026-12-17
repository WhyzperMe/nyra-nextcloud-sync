import type { DataAdapter } from "obsidian";
import { sha256Hex } from "../state/durable/crypto";

const FORMAT_VERSION = 1;
const MAX_ENTRIES = 32;
const MAX_FILE_BYTES = 64 * 1024;

interface StoredCheck { result: boolean; at: number }
interface StoredChecks { version: number; checks: Record<string, StoredCheck> }

/**
 * Device-local memory of server capability probes (conditional writes, root ETag propagation).
 *
 * Each probe writes and deletes several files on Nextcloud and takes many round trips; repeating
 * it on every app launch made the first sync on a phone noticeably slow. A remembered result is
 * used only for a bounded time and only for the exact server, account and folder it was proven
 * for; a write that later contradicts it clears it. Keys are stored as hashes, so the file holds
 * no server address or account name.
 */
export class ServerCheckCache {
  private checks: Record<string, StoredCheck> | null = null;
  private writing: Promise<void> = Promise.resolve();

  constructor(private readonly adapter: DataAdapter, private readonly path: string, private readonly now: () => number = Date.now) {}

  /** The remembered result when it is younger than `maxAgeMs`, otherwise null. */
  async get(key: string, maxAgeMs: number): Promise<boolean | null> {
    const checks = await this.load();
    const entry = checks[await hashKey(key)];
    if (!entry) return null;
    const age = this.now() - entry.at;
    return age >= 0 && age < maxAgeMs ? entry.result : null;
  }

  async set(key: string, result: boolean): Promise<void> {
    const checks = await this.load();
    checks[await hashKey(key)] = { result, at: this.now() };
    const newest = Object.entries(checks).sort((left, right) => right[1].at - left[1].at).slice(0, MAX_ENTRIES);
    this.checks = Object.fromEntries(newest);
    await this.persist();
  }

  async forget(key: string): Promise<void> {
    const checks = await this.load();
    const hashed = await hashKey(key);
    if (!(hashed in checks)) return;
    delete checks[hashed];
    await this.persist();
  }

  private async load(): Promise<Record<string, StoredCheck>> {
    if (this.checks) return this.checks;
    this.checks = Object.create(null) as Record<string, StoredCheck>;
    try {
      if (!await this.adapter.exists(this.path)) return this.checks;
      const stat = await this.adapter.stat(this.path);
      if (!stat || stat.type !== "file" || stat.size > MAX_FILE_BYTES) return this.checks;
      const raw: unknown = JSON.parse(await this.adapter.read(this.path));
      if (!raw || typeof raw !== "object" || (raw as Partial<StoredChecks>).version !== FORMAT_VERSION) return this.checks;
      const stored = (raw as Partial<StoredChecks>).checks;
      if (!stored || typeof stored !== "object") return this.checks;
      for (const [key, value] of Object.entries(stored)) {
        if (!/^[0-9a-f]{64}$/.test(key) || !value || typeof value !== "object") continue;
        const { result, at } = value as Partial<StoredCheck>;
        if (typeof result === "boolean" && typeof at === "number" && Number.isFinite(at)) this.checks[key] = { result, at };
      }
    } catch { /* damaged or unreadable: probes simply run again */ }
    return this.checks;
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify({ version: FORMAT_VERSION, checks: this.checks ?? {} } satisfies StoredChecks);
    this.writing = this.writing.then(async () => { await this.adapter.write(this.path, snapshot); }).catch(() => undefined);
    await this.writing;
  }
}

async function hashKey(key: string): Promise<string> { return await sha256Hex(`nyra-server-check:${key}`); }
