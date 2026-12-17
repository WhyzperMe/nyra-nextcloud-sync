import { describe, expect, it } from "vitest";
import { LocalPathPolicy } from "../src/local/path-policy";
import { LocalInventoryScanner } from "../src/local/scanner";
import { LocalHashCacheStore, parseHashCache } from "../src/local/hash-cache-store";
import type { LocalFileSource } from "../src/local/source";
import type { LocalFileMetadata } from "../src/local/types";
import { sha256Hex } from "../src/state/durable/crypto";
import { ObjectStore } from "../src/state/durable/object-store";
import { PersistedList } from "../src/recovery/persisted-list";
import { ServerCheckCache } from "../src/remote/server-check-cache";
import { SyncCycleRunner } from "../src/sync/cycle-runner";
import type { SyncPlan } from "../src/planner/types";
import { MemoryStateBackend } from "./helpers/memory-backend";
import { MemoryVaultAdapter } from "./helpers/memory-vault";

class MemoryFileSource implements LocalFileSource {
  readonly files = new Map<string, { text: string; mtimeMs: number }>();
  readonly reads: string[] = [];

  put(path: string, text: string, mtimeMs = 1000): void { this.files.set(path, { text, mtimeMs }); }

  async listFiles(): Promise<LocalFileMetadata[]> {
    return [...this.files.keys()].map((path) => this.metadata(path)!);
  }

  async stat(path: string): Promise<LocalFileMetadata | null> { return this.metadata(path); }

  async readBinary(path: string): Promise<ArrayBuffer> {
    this.reads.push(path);
    const value = this.files.get(path);
    if (!value) throw new Error("missing file");
    return new TextEncoder().encode(value.text).buffer;
  }

  private metadata(path: string): LocalFileMetadata | null {
    const value = this.files.get(path);
    if (!value) return null;
    return { path, size: new TextEncoder().encode(value.text).byteLength, mtimeMs: value.mtimeMs, ctimeMs: value.mtimeMs };
  }
}

const scannerOptions = { concurrency: 2, maxInFlightBytes: 1024, stableReadAttempts: 1, fullScanRounds: 1, retryDelayMs: 1 };

describe("remembered local hashes across app launches", () => {
  it("skips reading unchanged files after a restart but rereads changed ones", async () => {
    const source = new MemoryFileSource();
    source.put("a.md", "alpha", 1000);
    source.put("b.md", "beta", 1000);
    const first = new LocalInventoryScanner(source, new LocalPathPolicy(), scannerOptions);
    let notified = 0;
    first.onHashCacheChanged = () => { notified += 1; };
    const before = await first.scanFull();
    expect(notified).toBe(1);

    const adapter = new MemoryVaultAdapter();
    const store = new LocalHashCacheStore(adapter, "cache.json");
    await store.save(first.exportHashCache());

    // "Restart": a fresh scanner seeded from disk.
    source.reads.length = 0;
    source.put("b.md", "beta changed", 2000);
    const second = new LocalInventoryScanner(source, new LocalPathPolicy(), scannerOptions);
    expect(second.importHashCache(await store.load())).toBe(2);
    const after = await second.scanFull([], undefined, { trustMetadata: true });
    expect(after.complete).toBe(true);
    expect(source.reads).toEqual(["b.md"]);
    expect(after.entries.find((entry) => entry.path === "a.md")?.contentHash).toBe(before.entries.find((entry) => entry.path === "a.md")?.contentHash);
    expect(after.entries.find((entry) => entry.path === "b.md")?.contentHash).toBe(await sha256Hex("beta changed"));
  });

  it("re-verifies a bounded slice of trusted files, least recently verified first", async () => {
    const source = new MemoryFileSource();
    for (const name of ["a", "b", "c", "d"]) source.put(`${name}.md`, "0123456789", 1000);
    const scanner = new LocalInventoryScanner(source, new LocalPathPolicy(), scannerOptions);
    scanner.importHashCache(await Promise.all(["a", "b", "c", "d"].map(async (name, index) => ({
      path: `${name}.md`, size: 10, mtimeMs: 1000, contentHash: await sha256Hex("0123456789"), hashedAt: 10_000 + index
    }))));
    await scanner.scanFull([], undefined, { trustMetadata: true, reverifyBytes: 20 });
    expect(source.reads.sort()).toEqual(["a.md", "b.md"]);
    source.reads.length = 0;
    await scanner.scanFull([], undefined, { trustMetadata: true, reverifyBytes: 20 });
    expect(source.reads.sort()).toEqual(["c.md", "d.md"]);
    source.reads.length = 0;
    await scanner.scanFull([], undefined, { trustMetadata: true, reverifyBytes: 1 });
    expect(source.reads).toHaveLength(1); // at least one file even when the budget is smaller than any file
  });

  it("detects content that changed behind unchanged metadata during re-verification", async () => {
    const source = new MemoryFileSource();
    source.put("a.md", "same-size-1", 1000);
    const scanner = new LocalInventoryScanner(source, new LocalPathPolicy(), scannerOptions);
    scanner.importHashCache([{ path: "a.md", size: 11, mtimeMs: 1000, contentHash: await sha256Hex("same-size-0"), hashedAt: 5_000 }]);
    const trusted = await scanner.scanFull([], undefined, { trustMetadata: true });
    expect(trusted.entries[0]?.contentHash).toBe(await sha256Hex("same-size-0"));
    const verified = await scanner.scanFull([], undefined, { trustMetadata: true, reverifyBytes: 1 });
    expect(verified.entries[0]?.contentHash).toBe(await sha256Hex("same-size-1"));
  });

  it("never trusts a remembered hash taken within the racy window of its mtime", async () => {
    const source = new MemoryFileSource();
    source.put("a.md", "alpha", 1000);
    const scanner = new LocalInventoryScanner(source, new LocalPathPolicy(), scannerOptions);
    scanner.importHashCache([{ path: "a.md", size: 5, mtimeMs: 1000, contentHash: await sha256Hex("other"), hashedAt: 1500 }]);
    const result = await scanner.scanFull([], undefined, { trustMetadata: true });
    expect(source.reads).toEqual(["a.md"]);
    expect(result.entries[0]?.contentHash).toBe(await sha256Hex("alpha"));
  });

  it("ignores damaged, foreign or future-dated cache entries", () => {
    const hash = "a".repeat(64);
    expect(parseHashCache("{broken", 10_000)).toEqual([]);
    expect(parseHashCache(JSON.stringify({ version: 2, entries: [] }), 10_000)).toEqual([]);
    const parsed = parseHashCache(JSON.stringify({ version: 1, savedAt: 1, entries: [
      ["ok.md", 1, 1000, hash, 5000],
      ["future.md", 1, 1000, hash, 20_000],
      ["bad-hash.md", 1, 1000, "xyz", 5000],
      ["neg.md", -1, 1000, hash, 5000],
      ["ok.md", 1, 1000, hash, 5000],
      "garbage"
    ] }), 10_000);
    expect(parsed.map((entry) => entry.path)).toEqual(["ok.md"]);
  });
});

describe("automatic sync cycles never re-read the whole vault", () => {
  const plan: SyncPlan = {
    version: 2, createdAt: new Date(0).toISOString(), storeId: "store", stateGeneration: "1", walSequence: "1", walHash: null,
    fingerprint: "f".repeat(64), items: [],
    summary: { total: 0, noop: 0, ready: 0, needsVerification: 0, mergeCandidates: 0, blocked: 0, destructiveSteps: 0, remoteVerifications: 0 }
  };

  for (const trigger of ["startup", "foreground-resume", "manual", "remote-poll"] as const) it(`trusts unchanged metadata on ${trigger}`, async () => {
    const scans: Array<{ trustMetadata: boolean } | undefined> = [];
    await new SyncCycleRunner({
      localFactsComplete: () => scans.length > 0, remoteFactsComplete: () => true, lastFullLocalScanAt: () => 0, now: () => 10_000_000,
      flushLocalHints: async () => undefined, waitForLocalInventory: async () => undefined,
      scanLocalFull: async (_reason, options) => { scans.push(options); return true; },
      scanRemoteFull: async () => true, buildPlan: async () => plan, autoMergeEnabled: () => true,
      applyPlan: async () => { throw new Error("nothing to apply"); }, syncFolders: async () => 0
    }).run(trigger, false);
    expect(scans).toEqual([{ trustMetadata: true }]);
  });
});

describe("state store opening cost", () => {
  class ReadCountingBackend extends MemoryStateBackend {
    binaryReads = 0;
    override async readBinary(path: string): Promise<ArrayBuffer> {
      this.binaryReads += 1;
      return await super.readBinary(path);
    }
  }

  it("verifies an object's content once per session and on demand for audits", async () => {
    const backend = new ReadCountingBackend();
    const objects = new ObjectStore(backend);
    const stored = await objects.put(new TextEncoder().encode("base text").buffer);
    backend.binaryReads = 0;
    expect(await objects.hasIntact(stored.hash, stored.size)).toBe(true);
    expect(await objects.hasIntact(stored.hash, stored.size + 1)).toBe(false);
    expect(backend.binaryReads).toBe(0);
    expect(await objects.hasVerified(stored.hash, stored.size)).toBe(true);
    expect(backend.binaryReads).toBe(1);
    expect(await objects.hasVerified(stored.hash, stored.size)).toBe(true);
    expect(backend.binaryReads).toBe(1); // already verified in this session
    const path = `objects/${stored.hash.slice(0, 2)}/${stored.hash}.blob`;
    backend.tamperBinary(path, new TextEncoder().encode("BASE text"));
    expect(await objects.hasVerified(stored.hash, stored.size, { fresh: true })).toBe(false);
    expect(backend.binaryReads).toBe(2);
    await expect(objects.get(stored.hash)).rejects.toThrow(/failed content verification/);
  });
});

describe("crash-tolerant small lists", () => {
  const parse = (value: unknown): number | null => typeof value === "number" ? value : null;

  it("recovers the fresh copy when the app stopped between remove and rename", async () => {
    const adapter = new MemoryVaultAdapter();
    await adapter.write("list.json.tmp", JSON.stringify({ version: 1, entries: [1, 2, 3] }));
    expect(await new PersistedList<number>(adapter, "list.json", { maxEntries: 10, parse }).load()).toEqual([1, 2, 3]);
  });

  it("keeps an unreadable list aside before it is ever overwritten", async () => {
    const adapter = new MemoryVaultAdapter();
    await adapter.write("list.json", "{broken");
    const list = new PersistedList<number>(adapter, "list.json", { maxEntries: 10, parse });
    await list.append([7]);
    const listing = await adapter.list("");
    expect(listing.files.some((file) => file.startsWith("list.json.damaged-"))).toBe(true);
    expect(await new PersistedList<number>(adapter, "list.json", { maxEntries: 10, parse }).load()).toEqual([7]);
  });
});

describe("remembered server capability checks", () => {
  it("reuses a result only within its age limit and forgets it on demand", async () => {
    let now = 1_000_000;
    const adapter = new MemoryVaultAdapter();
    const cache = new ServerCheckCache(adapter, "checks.json", () => now);
    expect(await cache.get("conditional:server-a", 60_000)).toBeNull();
    await cache.set("conditional:server-a", true);
    const reopened = new ServerCheckCache(adapter, "checks.json", () => now);
    expect(await reopened.get("conditional:server-a", 60_000)).toBe(true);
    expect(await reopened.get("conditional:server-b", 60_000)).toBeNull();
    expect(await adapter.read("checks.json")).not.toContain("server-a");
    now += 60_001;
    expect(await reopened.get("conditional:server-a", 60_000)).toBeNull();
    now -= 60_001;
    await reopened.forget("conditional:server-a");
    expect(await new ServerCheckCache(adapter, "checks.json", () => now).get("conditional:server-a", 60_000)).toBeNull();
  });
});

describe("state storage self-healing", () => {
  it("opens despite a foreign file in the journal folder", async () => {
    const { DurableStateStore } = await import("../src/state/durable/store");
    const { ConsoleLogger } = await import("../src/diagnostics/logger");
    const backend = new MemoryStateBackend();
    const store = await DurableStateStore.open(backend, new ConsoleLogger());
    await store.close();
    await backend.writeText("wal/notes (conflicted copy).wal.json", "{}");
    const reopened = await DurableStateStore.open(backend, new ConsoleLogger());
    expect(reopened.summary().status).toBeTruthy();
    await reopened.close();
  });

  it("replaces a damaged BASE object instead of refusing that content forever", async () => {
    const backend = new MemoryStateBackend();
    const bytes = new TextEncoder().encode("baseline text");
    const hash = await sha256Hex(bytes);
    async function* chunks() { yield bytes.slice(0).buffer; }
    await new ObjectStore(backend).putChunks(chunks(), hash, bytes.byteLength);
    backend.tamperBinary(`objects/${hash.slice(0, 2)}/${hash}.blob`, new TextEncoder().encode("BASELINE TEXT"));
    const restarted = new ObjectStore(backend);
    await expect(restarted.get(hash)).rejects.toThrow(/failed content verification/);
    await restarted.putChunks(chunks(), hash, bytes.byteLength);
    expect(new TextDecoder().decode(await restarted.get(hash))).toBe("baseline text");
  });
});
