import { Buffer } from "node:buffer";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  isConcurrentUpdateError,
  isTaskEntryTooLargeError,
} from "../src/index.js";
import {
  NodeSqliteTaskStore,
  type NodeSqliteTaskStoreOptions,
} from "../src/sqlite.js";
import type { TaskRecord } from "../src/types.js";

const table = "_mcp_durable_tasks_records";
const metadata = "_mcp_durable_tasks_meta";
const createdAt = "2026-07-28T00:00:00.000Z";
const epoch = Date.parse(createdAt);
const record: TaskRecord = {
  taskId: "task",
  status: "working",
  version: 0,
  ttlMs: null,
  createdAt,
  lastUpdatedAt: createdAt,
};

let dir: string;
let file: string;
const stores: NodeSqliteTaskStore[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mdt-sqlite-"));
  file = join(dir, "tasks.sqlite");
});

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  rmSync(dir, { recursive: true, force: true });
});

function open(options?: Omit<NodeSqliteTaskStoreOptions, "file">) {
  const store = new NodeSqliteTaskStore({ file, ...options });
  stores.push(store);
  return store;
}

describe("NodeSqliteTaskStore", () => {
  it("validates options before touching a file", () => {
    for (const unsafeFile of [
      "",
      " ",
      ":memory:",
      "file:test?mode=memory",
      `x\0${file}`,
    ]) {
      expect(() => new NodeSqliteTaskStore({ file: unsafeFile })).toThrow(
        TypeError,
      );
    }
    for (const busyTimeoutMs of [-1, 0.5, Infinity, NaN, 0x80000000]) {
      expect(() => open({ busyTimeoutMs })).toThrow(TypeError);
    }
    for (const maxEntryBytes of [0, -1, 0.5, Infinity, NaN]) {
      expect(() => open({ maxEntryBytes })).toThrow(TypeError);
    }
    expect(existsSync(file)).toBe(false);
    expect(
      () =>
        new NodeSqliteTaskStore({ file: join(dir, "absent", "tasks.sqlite") }),
    ).toThrow();
    expect(() => open({ busyTimeoutMs: 0 })).not.toThrow();
  });

  it("rejects foreign files before switching their journal mode", () => {
    using db = new DatabaseSync(file);
    db.exec("CREATE TABLE app (payload TEXT); INSERT INTO app VALUES ('keep')");
    expect(() => open()).toThrow(/dedicated database/);
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
      journal_mode: "delete",
    });
    expect(db.prepare("SELECT payload FROM app").get()).toMatchObject({
      payload: "keep",
    });
  });

  it("reports a foreign schema when an unrelated table reuses the metadata name", () => {
    using db = new DatabaseSync(file);
    db.exec(
      `CREATE TABLE ${metadata} (name TEXT); INSERT INTO ${metadata} VALUES ('keep')`,
    );
    expect(() => open()).toThrow(
      /requires a dedicated database with its own schema/,
    );
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
      journal_mode: "delete",
    });
    expect(db.prepare(`SELECT name FROM ${metadata}`).get()).toMatchObject({
      name: "keep",
    });
  });

  it("rejects an incompatible schema with the expected names before switching its journal mode", async () => {
    {
      using db = new DatabaseSync(file);
      db.exec(`
        CREATE TABLE ${metadata} (id INTEGER PRIMARY KEY, schema_version INTEGER);
        INSERT INTO ${metadata} VALUES (1, 1);
        CREATE TABLE ${table} (task_id TEXT PRIMARY KEY, expires_at REAL, record_json TEXT);
        CREATE INDEX ${table}_expiry ON ${table} (expires_at);
      `);
    }
    expect(() => open()).toThrow();
    using reopened = new DatabaseSync(file);
    expect(reopened.prepare("PRAGMA journal_mode").get()).toMatchObject({
      journal_mode: "delete",
    });
  });

  it("rejects a future schema without changing it or its journal mode", async () => {
    await open().close();
    using db = new DatabaseSync(file);
    db.exec(
      `PRAGMA journal_mode = DELETE; UPDATE ${metadata} SET schema_version = 2; CREATE TABLE future (data TEXT)`,
    );
    expect(() => open()).toThrow(/schema version: 2/);
    expect(db.prepare("PRAGMA journal_mode").get()).toMatchObject({
      journal_mode: "delete",
    });
    expect(
      db.prepare(`SELECT schema_version FROM ${metadata}`).get(),
    ).toMatchObject({ schema_version: 2 });
  });

  it("leaves other connections open and rejects operations after close", async () => {
    const first = open();
    const second = open();
    await first.create(record);
    await first.close();
    await first.close();
    await expect(first.get("task")).rejects.toThrow(/closed/);
    await expect(first.create(record)).rejects.toThrow(/closed/);
    await expect(first.update("task", {}, 0)).rejects.toThrow(/closed/);
    await expect(first.sweep()).rejects.toThrow(/closed/);
    await expect(second.get("task")).resolves.toEqual(record);
    await expect(second.create(record)).rejects.toThrow(/already exists/);
  });

  it("measures UTF-8 bytes before taking the write lock", async () => {
    const initial = { ...record, statusMessage: "🍵" };
    const limit = Buffer.byteLength(JSON.stringify(initial));
    const store = open({ maxEntryBytes: limit, busyTimeoutMs: 0 });
    await store.create(initial);
    using lock = new DatabaseSync(file);
    lock.exec("BEGIN IMMEDIATE");
    try {
      for (const write of [
        () => store.create({ ...initial, taskId: "much-longer" }),
        () => store.update("task", { statusMessage: "🍵🍵" }, 0),
      ]) {
        const error: unknown = await write().catch((error: unknown) => error);
        expect(isTaskEntryTooLargeError(error)).toBe(true);
        expect(error).toMatchObject({ maxEntryBytes: limit });
      }
    } finally {
      lock.exec("ROLLBACK");
    }
    expect(await store.get("task")).toEqual(initial);
  });

  it("keeps task IDs distinct across reopen, including arbitrary JS strings", async () => {
    const store = open();
    const ids = ["id", "id\0tail", "\ud800", "\ufffd", "🍵"];
    for (const taskId of ids) await store.create({ ...record, taskId });
    await store.close();
    const reopened = open();
    for (const taskId of ids) {
      expect(
        await reopened.update(taskId, { statusMessage: taskId }, 0),
      ).toMatchObject({ taskId, statusMessage: taskId, version: 1 });
    }
  });

  it("diagnoses a CAS lost after preflight under the write lock", async () => {
    const a = open();
    const b = open();
    await a.create(record);
    let winner: Promise<TaskRecord> | undefined;
    const loser = await a
      .update(
        "task",
        {
          get statusMessage() {
            // The patch is applied after a reads version zero and before it tries CAS.
            winner = b.update("task", { statusMessage: "from b" }, 0);
            return "from a";
          },
        },
        0,
      )
      .catch((error: unknown) => error);
    expect(isConcurrentUpdateError(loser)).toBe(true);
    expect(loser).toMatchObject({ actualVersion: 1 });
    expect(await a.get("task")).toEqual(await winner);
    expect(await b.update("task", {}, 1)).toMatchObject({
      version: 2,
      statusMessage: "from b",
    });
  });

  it("keeps a replacement task when its ID and version match the preflight read", async () => {
    const first = open({ now: () => epoch });
    const second = open({ now: () => epoch + 10 });
    await first.create({ ...record, ttlMs: 10 });
    const replacement = {
      ...record,
      createdAt: new Date(epoch + 10).toISOString(),
      lastUpdatedAt: new Date(epoch + 10).toISOString(),
      statusMessage: "replacement",
    };
    let replaced: Promise<[number, void]> | undefined;
    const error: unknown = await first
      .update(
        "task",
        {
          get statusMessage() {
            // Both writes finish before the stale update opens its transaction.
            replaced = Promise.all([
              second.sweep(),
              second.create(replacement),
            ]);
            return "stale";
          },
        },
        0,
      )
      .catch((error: unknown) => error);

    expect(await replaced).toEqual([1, undefined]);
    expect(isConcurrentUpdateError(error)).toBe(true);
    expect(error).toMatchObject({ expectedVersion: 0, actualVersion: 0 });
    expect(await second.get("task")).toEqual(replacement);
  });

  it("rechecks live TTL after preparing the patch and preserves fractional expiry", async () => {
    let time = epoch;
    const store = open({ now: () => time });
    await store.create({ ...record, ttlMs: 0.5 });
    const error: unknown = await store
      .update(
        "task",
        {
          get statusMessage() {
            time = epoch + 0.5;
            return "too late";
          },
        },
        0,
      )
      .catch((error: unknown) => error);
    expect(isConcurrentUpdateError(error)).toBe(true);
    expect(error).toHaveProperty("actualVersion", undefined);
    expect(await store.get("task")).toBeUndefined();
    time = NaN;
    expect(await store.sweep()).toBe(0);
    expect(await store.get("task")).toMatchObject({ version: 0 });
    expect(await store.sweep(epoch + 0.25)).toBe(0);
    expect(await store.sweep(epoch + 0.5)).toBe(1);
    expect(await store.get("task")).toBeUndefined();
  });

  it("uses the primary key and expiry index with a large live set", async () => {
    await open().close();
    using db = new DatabaseSync(file);
    db.exec(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 10_000)
      INSERT INTO ${table}
      SELECT json_quote(CAST(i AS TEXT)), 0, i, json_object('taskId', CAST(i AS TEXT)) FROM n;
      ANALYZE;
    `);
    const live = "(expires_at IS NULL OR expires_at > ? OR ? IS NULL)";
    const check = (sql: string, index: RegExp) => {
      const { detail } = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()[0]!;
      expect(detail).toMatch(index);
    };
    check(
      `SELECT version, record_json FROM ${table} WHERE task_id = ? AND ${live}`,
      /SEARCH .* USING INDEX sqlite_autoindex/,
    );
    check(
      `UPDATE ${table} SET version = ?, expires_at = ?, record_json = ? WHERE task_id = ? AND version = ? AND record_json = ? AND ${live}`,
      /SEARCH .* USING INDEX sqlite_autoindex/,
    );
    check(
      `DELETE FROM ${table} WHERE expires_at <= ?`,
      /SEARCH .* USING INDEX .*_expiry/,
    );
    expect(await open().sweep(1)).toBe(1);
  });
});
