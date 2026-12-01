import { once } from "node:events";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { TaskLifecycle } from "../../dist/index.js";
import { NodeSqliteTaskStore } from "../../dist/sqlite.js";

const [file, timeout] = process.argv.slice(2);
const stamp = "2026-07-28T00:00:00.000Z";
let store;
let lock;

const commands = {
  open() {
    store = new NodeSqliteTaskStore({ file, busyTimeoutMs: Number(timeout) });
  },
  get: ({ taskId }) => store.get(taskId),
  async write({ taskId, expected, message, announce }) {
    const patch = {
      get statusMessage() {
        if (announce) process.send({ phase: "writing" });
        return message;
      },
    };
    return store.update(taskId, patch, expected);
  },
  async stress({ taskId }) {
    await store.create({
      taskId,
      version: 0,
      status: "working",
      ttlMs: null,
      createdAt: stamp,
      lastUpdatedAt: stamp,
    });
    for (let version = 0; version < 100; version += 1) {
      await store.update(taskId, { statusMessage: String(version) }, version);
    }
    return store.get(taskId);
  },
  hold({ message } = {}) {
    lock = new DatabaseSync(file);
    lock.exec("BEGIN IMMEDIATE");
    if (message !== undefined) {
      // Write enough pages to spill before commit, then die holding the lock.
      lock.exec("PRAGMA cache_size = 8");
      lock
        .prepare(
          `UPDATE _mcp_durable_tasks_records
         SET version = version + 1,
             record_json = json_set(record_json, '$.statusMessage', ?, '$.version', version + 1)`,
        )
        .run(message);
    }
  },
  release() {
    lock.exec("ROLLBACK");
    lock.close();
    lock = undefined;
  },
  async crash({ scenario }) {
    const engine = new TaskLifecycle({ store, sweepIntervalMs: null });
    const { taskId } = await engine.createTask({ ttlMs: null });
    const task = engine.handle(taskId);
    if (scenario === "input") {
      const parked = new Promise((resolve) =>
        engine.onTaskChanged(task.taskId, resolve),
      );
      void task.requestInput({
        approval: {
          method: "elicitation/create",
          params: {
            message: "Proceed?",
            requestedSchema: { type: "object", properties: {} },
          },
        },
      });
      await parked;
    } else if (scenario === "terminal") {
      await task.complete({ survived: true });
    } else if (scenario === "uncommitted") {
      await task.progress("committed");
      commands.hold({ message: "uncommitted".repeat(16_384) });
    }
    return task.taskId;
  },
  async answer({ taskId }) {
    const engine = new TaskLifecycle({ store, sweepIntervalMs: null });
    return engine.updateTask(taskId, {
      approval: { action: "accept", content: {} },
    });
  },
  async close() {
    lock?.close();
    await store?.close();
  },
};

async function serve() {
  const message = once(process, "message");
  process.send({ phase: "ready" });
  let next = message;
  while (process.connected) {
    const [{ command, args }] = await next;
    try {
      const result = await commands[command](args);
      if (command === "close") {
        process.send({ result }, () => process.disconnect());
        return;
      }
      next = once(process, "message");
      process.send({ result });
    } catch (error) {
      next = once(process, "message");
      process.send({
        error: {
          name: error.name,
          message: error.message,
          code: error.code,
          errcode: error.errcode,
          actualVersion: error.actualVersion,
        },
      });
    }
  }
}

await serve();
