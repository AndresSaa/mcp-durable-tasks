import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { ConcurrentUpdateError, TaskEntryTooLargeError } from "./errors.js";
import { applyPatch, expiresAt, snapshot } from "./record.js";
import type { TaskPatch, TaskRecord, TaskStore } from "./types.js";

export interface NodeSqliteTaskStoreOptions {
  /** Dedicated local database file. Its parent directory must exist. */
  file: string;
  /** Time SQLite waits for a lock, in milliseconds. Defaults to 250. */
  busyTimeoutMs?: number;
  /** Maximum UTF-8 bytes of one JSON record. Defaults to 8 MiB. */
  maxEntryBytes?: number;
  /** Injectable clock for expiry. Defaults to Date.now. */
  now?: () => number;
}

const records = "_mcp_durable_tasks_records";
const meta = "_mcp_durable_tasks_meta";
const expiryIndex = `${records}_expiry`;
const schemaV1 = new Map([
  [
    meta,
    `CREATE TABLE ${meta} (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    schema_version INTEGER NOT NULL
  ) STRICT`,
  ],
  [
    records,
    `CREATE TABLE ${records} (
    task_id TEXT NOT NULL PRIMARY KEY,
    version INTEGER NOT NULL,
    expires_at REAL,
    record_json TEXT NOT NULL
  ) STRICT`,
  ],
  [expiryIndex, `CREATE INDEX ${expiryIndex} ON ${records} (expires_at)`],
]);
const live = "(expires_at IS NULL OR expires_at > ? OR ? IS NULL)";
const bootWait = new Int32Array(new SharedArrayBuffer(4));

function immediate<T>(db: DatabaseSync, work: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Returns false for an empty database. Rejects foreign or unknown schemas. */
function hasSchema(db: DatabaseSync): boolean {
  const objects = db
    .prepare(
      "SELECT name, sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'",
    )
    .all();
  if (objects.length === 0) return false;
  if (
    objects.some(({ name, sql }) => name === meta && sql === schemaV1.get(meta))
  ) {
    const version = db
      .prepare(`SELECT schema_version FROM ${meta} WHERE id = 1`)
      .get()?.schema_version;
    if (version !== 1) {
      throw new Error(
        `Unsupported NodeSqliteTaskStore schema version: ${String(version)}`,
      );
    }
  }
  if (
    objects.length !== schemaV1.size ||
    objects.some(({ name, sql }) => sql !== schemaV1.get(name as string))
  ) {
    throw new Error(
      "NodeSqliteTaskStore requires a dedicated database with its own schema",
    );
  }
  return true;
}

function ensureWal(db: DatabaseSync, busyTimeoutMs: number): void {
  if (db.prepare("PRAGMA journal_mode").get()?.journal_mode === "wal") return;
  const deadline = performance.now() + busyTimeoutMs;
  // Two cold openers can deadlock upgrading the journal mode. SQLite may
  // bypass its busy handler in that case, so reattempt this one bootstrap
  // operation after SQLite drops its locks, within the same timeout budget.
  db.exec("PRAGMA busy_timeout = 0");
  for (;;) {
    try {
      if (
        db.prepare("PRAGMA journal_mode = WAL").get()?.journal_mode !== "wal"
      ) {
        throw new Error("NodeSqliteTaskStore requires SQLite WAL mode");
      }
      break;
    } catch (error) {
      const remaining = deadline - performance.now();
      const errcode = (error as { errcode?: number }).errcode;
      if (remaining <= 0 || errcode === undefined || (errcode & 0xff) !== 5)
        throw error;
      Atomics.wait(bootWait, 0, 0, Math.min(remaining, 2));
    }
  }
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
}

function initialize(db: DatabaseSync, busyTimeoutMs: number): void {
  // Even preparing sqlite_version() may read the schema on a cold open.
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  const version = db
    .prepare("SELECT sqlite_version() AS version")
    .get()?.version;
  const parts =
    typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)
      ? version.split(".").map(Number)
      : [];
  const [major, minor, patch] = parts;
  if (
    parts.length !== 3 ||
    !parts.every(Number.isSafeInteger) ||
    major < 3 ||
    (major === 3 && (minor < 51 || (minor === 51 && patch < 3)))
  ) {
    throw new Error(
      `NodeSqliteTaskStore requires SQLite 3.51.3 or later (found ${String(version)})`,
    );
  }

  const initialized = hasSchema(db);
  ensureWal(db, busyTimeoutMs);
  db.exec("PRAGMA synchronous = FULL");
  if (db.prepare("PRAGMA synchronous").get()?.synchronous !== 2) {
    throw new Error("NodeSqliteTaskStore requires SQLite synchronous=FULL");
  }

  if (initialized) return;
  immediate(db, () => {
    if (hasSchema(db)) return;
    db.exec([...schemaV1.values()].join(";\n"));
    db.exec(`INSERT INTO ${meta} (id, schema_version) VALUES (1, 1)`);
  });
}

/** Durable task records shared by processes on the same host via node:sqlite. */
export class NodeSqliteTaskStore implements TaskStore {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #maxEntryBytes: number;
  readonly #insert: StatementSync;
  readonly #get: StatementSync;
  readonly #update: StatementSync;
  readonly #version: StatementSync;
  readonly #deleteExpired: StatementSync;
  #closed = false;

  constructor(options: NodeSqliteTaskStoreOptions) {
    const {
      file,
      busyTimeoutMs = 250,
      maxEntryBytes = 8 * 1024 * 1024,
      now = Date.now,
    } = options;
    if (
      typeof file !== "string" ||
      file.trim() === "" ||
      /^(?::memory:$|file:)/i.test(file) ||
      file.includes("\0")
    ) {
      throw new TypeError("file must be a dedicated local SQLite file path");
    }
    if (
      !Number.isInteger(busyTimeoutMs) ||
      busyTimeoutMs < 0 ||
      busyTimeoutMs > 0x7fffffff
    ) {
      throw new TypeError(
        "busyTimeoutMs must be an integer between 0 and 2147483647",
      );
    }
    if (!Number.isSafeInteger(maxEntryBytes) || maxEntryBytes < 1) {
      throw new TypeError("maxEntryBytes must be a positive safe integer");
    }

    this.#now = now;
    this.#maxEntryBytes = maxEntryBytes;
    this.#db = new DatabaseSync(file);
    try {
      initialize(this.#db, busyTimeoutMs);
      this.#insert = this.#db.prepare(`
        INSERT INTO ${records} (task_id, version, expires_at, record_json)
        VALUES (?, ?, ?, ?) ON CONFLICT (task_id) DO NOTHING
      `);
      this.#get = this.#db.prepare(`
        SELECT version, record_json FROM ${records} WHERE task_id = ? AND ${live}
      `);
      this.#update = this.#db.prepare(`
        UPDATE ${records} SET version = ?, expires_at = ?, record_json = ?
        WHERE task_id = ? AND version = ? AND record_json = ? AND ${live}
      `);
      this.#version = this.#db.prepare(`
        SELECT version FROM ${records} WHERE task_id = ? AND ${live}
      `);
      this.#deleteExpired = this.#db.prepare(`
        DELETE FROM ${records} WHERE expires_at <= ?
      `);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  async create(record: TaskRecord): Promise<void> {
    this.#assertOpen();
    const stored = snapshot(record);
    const json = this.#encode(stored);
    immediate(this.#db, () => {
      const { changes } = this.#insert.run(
        key(stored.taskId),
        stored.version,
        expiresAt(stored),
        json,
      );
      if (changes === 0)
        throw new Error(`Task ${stored.taskId} already exists`);
    });
  }

  async get(taskId: string): Promise<TaskRecord | undefined> {
    this.#assertOpen();
    const now = this.#now();
    const row = this.#get.get(key(taskId), now, now);
    return row === undefined ? undefined : decode(row.record_json as string);
  }

  async update(
    taskId: string,
    patch: TaskPatch,
    expectedVersion: number,
  ): Promise<TaskRecord> {
    this.#assertOpen();
    const id = key(taskId);
    const readTime = this.#now();
    const current = this.#get.get(id, readTime, readTime);
    // Fail at the read snapshot when there is no candidate to encode.
    if (current === undefined || current.version !== expectedVersion) {
      throw new ConcurrentUpdateError(
        taskId,
        expectedVersion,
        current?.version as number | undefined,
      );
    }
    const previousJson = current.record_json as string;
    const next = applyPatch(decode(previousJson), patch);
    const json = this.#encode(next);
    const expiry = expiresAt(next);
    return immediate(this.#db, () => {
      const now = this.#now();
      const { changes } = this.#update.run(
        next.version,
        expiry,
        json,
        id,
        expectedVersion,
        // A sweep and recreate can reuse both the ID and the version.
        previousJson,
        now,
        now,
      );
      if (changes === 0) {
        const row = this.#version.get(id, now, now);
        throw new ConcurrentUpdateError(
          taskId,
          expectedVersion,
          row?.version as number | undefined,
        );
      }
      return next;
    });
  }

  async sweep(now = this.#now()): Promise<number> {
    this.#assertOpen();
    return immediate(this.#db, () =>
      Number(this.#deleteExpired.run(now).changes),
    );
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#db.close();
    this.#closed = true;
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error("NodeSqliteTaskStore is closed");
  }

  #encode(record: TaskRecord): string {
    const json = JSON.stringify(record);
    if (Buffer.byteLength(json) > this.#maxEntryBytes) {
      throw new TaskEntryTooLargeError(
        this.#maxEntryBytes,
        record.taskId,
        undefined,
      );
    }
    return json;
  }
}

function decode(json: string): TaskRecord {
  return Object.freeze(JSON.parse(json) as TaskRecord);
}

function key(taskId: string): string {
  // Keep JS string identity even for NUL and unpaired UTF-16 surrogates.
  return JSON.stringify(taskId);
}
