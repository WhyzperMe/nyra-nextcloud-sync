import type { DataAdapter } from "obsidian";
import type { LocalHashCacheEntry } from "./scanner";

const FORMAT_VERSION = 1;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
/** Upper bound for the cache file; a larger file is ignored and rebuilt by hashing. */
const MAX_CACHE_FILE_BYTES = 64 * 1024 * 1024;

type StoredEntry = [path: string, size: number, mtimeMs: number, contentHash: string, hashedAt: number];

interface StoredCache {
  version: number;
  savedAt: number;
  entries: StoredEntry[];
}

/**
 * Device-local memory of "this file, with this size and mtime, hashed to H at time T".
 *
 * It lets the first sync after an app launch skip re-reading every unchanged file, which on a
 * phone can take minutes. The cache is advisory only: an entry is used solely while the file's
 * size and mtime still match exactly and the file was already stable when it was hashed, the
 * scanner re-verifies a slice of trusted files on every scan, and a missing, damaged or foreign
 * cache file simply means files are hashed again.
 */
export class LocalHashCacheStore {
  constructor(private readonly adapter: DataAdapter, private readonly path: string, private readonly now: () => number = Date.now) {}

  async load(): Promise<LocalHashCacheEntry[]> {
    try {
      if (!await this.adapter.exists(this.path)) return [];
      const stat = await this.adapter.stat(this.path);
      if (!stat || stat.type !== "file" || stat.size > MAX_CACHE_FILE_BYTES) return [];
      return parseHashCache(await this.adapter.read(this.path), this.now());
    } catch {
      return [];
    }
  }

  async save(entries: readonly LocalHashCacheEntry[]): Promise<void> {
    const stored: StoredCache = {
      version: FORMAT_VERSION,
      savedAt: this.now(),
      entries: entries.map((entry) => [entry.path, entry.size, entry.mtimeMs, entry.contentHash, entry.hashedAt])
    };
    const temporary = `${this.path}.tmp`;
    await this.adapter.write(temporary, JSON.stringify(stored));
    // Replace in two steps: some mobile adapters refuse to rename onto an existing file.
    if (await this.adapter.exists(this.path)) await this.adapter.remove(this.path);
    await this.adapter.rename(temporary, this.path);
  }
}

/** Parses a stored cache; any malformed entry is dropped, a malformed file yields no entries. */
export function parseHashCache(text: string, nowMs: number): LocalHashCacheEntry[] {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return []; }
  if (!raw || typeof raw !== "object") return [];
  const cache = raw as Partial<StoredCache>;
  if (cache.version !== FORMAT_VERSION || !Array.isArray(cache.entries)) return [];
  const output: LocalHashCacheEntry[] = [];
  const seen = new Set<string>();
  for (const item of cache.entries) {
    if (!Array.isArray(item) || item.length !== 5) continue;
    const [path, size, mtimeMs, contentHash, hashedAt] = item as unknown[];
    if (typeof path !== "string" || path.length === 0 || seen.has(path)) continue;
    if (!isNonNegativeSafeInteger(size) || typeof mtimeMs !== "number" || !Number.isFinite(mtimeMs)) continue;
    if (typeof contentHash !== "string" || !HASH_PATTERN.test(contentHash)) continue;
    // A hash time in the future (clock moved back) cannot prove the file was stable when hashed.
    if (typeof hashedAt !== "number" || !Number.isFinite(hashedAt) || hashedAt > nowMs) continue;
    seen.add(path);
    output.push({ path, size, mtimeMs, contentHash, hashedAt });
  }
  return output;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
