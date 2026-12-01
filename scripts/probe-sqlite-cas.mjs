/* global AbortSignal */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const taskId = "sqlite-probe";
const initial = {
  taskId,
  version: 0,
  status: "working",
  createdAt: "2026-07-28T00:00:00.000Z",
  lastUpdatedAt: "2026-07-28T00:00:00.000Z",
  ttlMs: null,
};

function worker(file) {
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout = 2000");
  db.exec("PRAGMA synchronous = FULL; PRAGMA wal_autocheckpoint = 0");

  const read = () => {
    const row = db
      .prepare("SELECT version, record_json FROM tasks WHERE task_id = ?")
      .get(taskId);
    assert.ok(row, "missing task record");
    const record = JSON.parse(row.record_json);
    assert.equal(
      record.version,
      row.version,
      "JSON and indexed versions disagree",
    );
    return record;
  };

  const commands = {
    seed() {
      assert.equal(
        db.prepare("PRAGMA journal_mode = WAL").get().journal_mode,
        "wal",
      );
      db.exec(`CREATE TABLE tasks (
        task_id TEXT PRIMARY KEY NOT NULL,
        version INTEGER NOT NULL,
        record_json TEXT NOT NULL
      ) STRICT`);
      db.prepare("INSERT INTO tasks VALUES (?, ?, ?)").run(
        taskId,
        initial.version,
        JSON.stringify(initial),
      );
    },
    settings() {
      return {
        pid: process.pid,
        sqlite: db.prepare("SELECT sqlite_version() AS version").get().version,
        journal: db.prepare("PRAGMA journal_mode").get().journal_mode,
        synchronous: db.prepare("PRAGMA synchronous").get().synchronous,
      };
    },
    read,
    cas({ expected, record, hold = false }) {
      assert.equal(record.version, expected + 1);
      db.exec("BEGIN IMMEDIATE");
      try {
        const { changes } = db
          .prepare(
            `UPDATE tasks
          SET version = ?, record_json = ? WHERE task_id = ? AND version = ?`,
          )
          .run(record.version, JSON.stringify(record), taskId, expected);
        if (changes === 0) {
          // Read the conflicting version before releasing the write lock.
          const actualVersion = read().version;
          db.exec("ROLLBACK");
          return { outcome: "conflict", actualVersion };
        }
        assert.equal(changes, 1);
        if (hold) return { outcome: "uncommitted", record: read() };
        db.exec("COMMIT");
        return { outcome: "committed", record };
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };

  process.on("message", ({ command, args }) => {
    try {
      process.send({ value: commands[command](args) });
    } catch (error) {
      process.send({ error: error.stack });
    }
  });
  process.on("disconnect", () => db.close());
}

async function probe() {
  const directory = mkdtempSync(join(tmpdir(), "mdt-sqlite-probe-"));
  const file = join(directory, "tasks.sqlite");
  const children = [];

  function start() {
    const child = fork(fileURLToPath(import.meta.url), ["worker", file], {
      execArgv: [],
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    const finished = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
      child.once("error", (error) => resolve({ error: error.message }));
    });
    const handle = {
      child,
      finished,
      async call(command, args) {
        const reply = once(child, "message", {
          signal: AbortSignal.timeout(10_000),
        });
        child.send({ command, args });
        const [{ value, error }] = await Promise.race([
          reply,
          finished.then((result) => {
            throw new Error(
              `Worker exited during ${command}: ${JSON.stringify(result)}`,
            );
          }),
        ]);
        if (error) throw new Error(error);
        return value;
      },
      async close() {
        child.disconnect();
        assert.deepEqual(await finished, { code: 0, signal: null });
      },
      async kill() {
        assert.ok(child.kill("SIGKILL"), "failed to kill the writer");
        assert.deepEqual(await finished, { code: null, signal: "SIGKILL" });
      },
    };
    children.push(handle);
    return handle;
  }

  try {
    const a = start();
    await a.call("seed");
    const b = start();
    const settings = await Promise.all([
      a.call("settings"),
      b.call("settings"),
    ]);
    for (const info of settings) {
      assert.equal(info.journal, "wal");
      assert.equal(info.synchronous, 2, "expected synchronous=FULL");
    }
    assert.notEqual(settings[0].pid, settings[1].pid);
    console.log(
      `Node ${process.version}, SQLite ${settings[0].sqlite}, ${process.platform}, WAL/FULL`,
    );

    // Both contenders read v0 before either attempts its update.
    const before = await Promise.all([a.call("read"), b.call("read")]);
    assert.deepEqual(before, [initial, initial]);
    const candidates = before.map((record, index) => ({
      ...record,
      version: 1,
      statusMessage: `writer-${index + 1}`,
      lastUpdatedAt: "2026-07-28T00:00:01.000Z",
    }));
    const results = await Promise.all(
      [a, b].map((contender, index) =>
        contender.call("cas", {
          expected: before[index].version,
          record: candidates[index],
        }),
      ),
    );
    assert.deepEqual(results.map(({ outcome }) => outcome).sort(), [
      "committed",
      "conflict",
    ]);
    const winner = results.findIndex(({ outcome }) => outcome === "committed");
    const loser = 1 - winner;
    const writer = [a, b][winner];
    const peer = [a, b][loser];
    const committed = candidates[winner];
    assert.deepEqual(results[winner], {
      outcome: "committed",
      record: committed,
    });
    assert.deepEqual(results[loser], { outcome: "conflict", actualVersion: 1 });
    assert.deepEqual(await peer.call("read"), committed);
    console.log(
      `CAS: ${committed.statusMessage} committed v1; competing v0 CAS reported actualVersion=1.`,
    );

    const terminal = {
      ...committed,
      version: 2,
      status: "completed",
      lastUpdatedAt: "2026-07-28T00:00:02.000Z",
      result: {
        content: [{ type: "text", text: "result recovered after SIGKILL" }],
      },
    };
    assert.deepEqual(
      await writer.call("cas", { expected: 1, record: terminal, hold: true }),
      { outcome: "uncommitted", record: terminal },
    );
    assert.deepEqual(
      await peer.call("read"),
      committed,
      "uncommitted version is visible to the peer",
    );
    await peer.close();
    await writer.kill();
    assert.ok(
      statSync(`${file}-wal`).size > 32,
      "WAL frames must remain before reopening",
    );

    const restarted = start();
    assert.deepEqual(await restarted.call("read"), committed);
    console.log(
      "SIGKILL before COMMIT: fresh process recovered v1 and discarded uncommitted v2.",
    );
    assert.deepEqual(
      await restarted.call("cas", { expected: 1, record: terminal }),
      { outcome: "committed", record: terminal },
    );
    await restarted.kill();
    assert.ok(
      statSync(`${file}-wal`).size > 32,
      "WAL frames must remain before reopening",
    );

    const recovered = start();
    assert.deepEqual(await recovered.call("read"), terminal);
    await recovered.close();
    console.log(
      "SIGKILL after COMMIT: fresh process recovered v2 and its terminal payload.",
    );
  } finally {
    for (const { child, finished } of children) {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await finished;
    }
    for (const path of [
      file,
      `${file}-wal`,
      `${file}-shm`,
      `${file}-journal`,
    ]) {
      if (existsSync(path)) unlinkSync(path);
    }
    rmdirSync(directory);
  }
}

if (process.argv[2] === "worker") worker(process.argv[3]);
else await probe();
