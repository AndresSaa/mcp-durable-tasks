import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TaskLifecycle } from "../src/index.js";
import { NodeSqliteTaskStore } from "../src/sqlite.js";
import type { TaskRecord } from "../src/types.js";

const worker = fileURLToPath(
  new URL("./crash/sqlite-child.mjs", import.meta.url),
);
const stamp = "2026-07-28T00:00:00.000Z";
const record: TaskRecord = {
  taskId: "task",
  status: "working",
  version: 0,
  ttlMs: null,
  createdAt: stamp,
  lastUpdatedAt: stamp,
};

let dir: string;
let file: string;
const stores: NodeSqliteTaskStore[] = [];
const children: { child: ChildProcess; exited: Promise<unknown[]> }[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mdt-sqlite-process-"));
  file = join(dir, "tasks.sqlite");
});

afterEach(async () => {
  for (const { child, exited } of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
  }
  for (const store of stores.splice(0)) await store.close();
  rmSync(dir, { recursive: true, force: true });
});

function open() {
  const store = new NodeSqliteTaskStore({ file });
  stores.push(store);
  return store;
}

interface Response {
  phase?: string;
  result?: unknown;
  error?: { name: string; errcode?: number; actualVersion?: number };
}

function waitFor(child: ChildProcess, filter: (message: Response) => boolean) {
  return new Promise<Response>((resolve, reject) => {
    const exited = () => {
      child.off("message", received);
      reject(new Error("SQLite worker exited before replying"));
    };
    const received = (message: Response) => {
      if (!filter(message)) return;
      child.off("message", received);
      child.off("exit", exited);
      resolve(message);
    };
    child.on("message", received);
    child.once("exit", exited);
  });
}

async function spawn(busyTimeoutMs = 250) {
  const child = fork(worker, [file, String(busyTimeoutMs)], {
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  children.push({ child, exited });
  await waitFor(child, (message) => message.phase === "ready");
  return {
    child,
    exited,
    async send(command: string, args?: object) {
      const response = waitFor(child, (message) => message.phase === undefined);
      child.send({ command, args });
      return response;
    },
  };
}

describe("SQLite across processes", () => {
  it("cold-opens from two processes and reports one CAS winner", async () => {
    const [a, b] = await Promise.all([spawn(), spawn()]);
    expect(await Promise.all([a.send("open"), b.send("open")])).toEqual([
      {},
      {},
    ]);
    await open().create(record);
    const results = await Promise.all([
      a.send("write", { taskId: "task", expected: 0, message: "first" }),
      b.send("write", { taskId: "task", expected: 0, message: "second" }),
    ]);
    const winner = results.find((result) => result.error === undefined);
    const loser = results.find((result) => result.error !== undefined);
    expect(winner?.result).toMatchObject({ version: 1 });
    expect(loser?.error).toMatchObject({
      name: "ConcurrentUpdateError",
      actualVersion: 1,
    });
    for (const peer of [a, b]) {
      expect((await peer.send("get", { taskId: "task" })).result).toEqual(
        winner?.result,
      );
    }
  });

  it("allows four processes to commit a hundred mutations each without retries", async () => {
    // Let the four writers finish their durable flushes on slow runners.
    // The retained-lock test exercises timeout exhaustion separately.
    const workers = await Promise.all(
      Array.from({ length: 4 }, () => spawn(30_000)),
    );
    const reader = open();
    expect(await Promise.all(workers.map((peer) => peer.send("open")))).toEqual(
      [{}, {}, {}, {}],
    );
    const results = await Promise.all(
      workers.map((peer, i) => peer.send("stress", { taskId: String(i) })),
    );
    for (const [i, result] of results.entries()) {
      expect(
        result.error,
        `writer ${i}: ${JSON.stringify(result.error)}`,
      ).toBeUndefined();
      expect(result.result).toMatchObject({
        taskId: String(i),
        version: 100,
        statusMessage: "99",
      });
      expect(await reader.get(String(i))).toEqual(result.result);
    }
  }, 60_000);

  it("surfaces SQLITE_BUSY while a lock is held and succeeds when it is released", async () => {
    const store = open();
    await store.create(record);
    const [holder, contender] = await Promise.all([spawn(), spawn(2000)]);
    expect(await holder.send("hold")).toEqual({});
    expect(await contender.send("open")).toEqual({});
    const patch = { taskId: "task", expected: 0, message: "acquired" };
    const busy = await contender.send("write", patch);
    expect(busy.error).toMatchObject({ code: "ERR_SQLITE_ERROR", errcode: 5 });
    expect(await store.get("task")).toEqual(record);

    const writing = waitFor(
      contender.child,
      (message) => message.phase === "writing",
    );
    const pending = contender.send("write", { ...patch, announce: true });
    await writing;
    expect(await holder.send("release")).toEqual({});
    expect((await pending).result).toMatchObject({
      version: 1,
      statusMessage: "acquired",
    });
    expect(await store.get("task")).toMatchObject({
      version: 1,
      statusMessage: "acquired",
    });
  }, 15_000);

  it.each([
    ["created", { status: "working", version: 0 }],
    [
      "input",
      {
        status: "input_required",
        inputRequests: { approval: { method: "elicitation/create" } },
      },
    ],
    ["terminal", { status: "completed", result: { survived: true } }],
    [
      "uncommitted",
      { status: "working", version: 1, statusMessage: "committed" },
    ],
  ])("recovers %s state after SIGKILL", async (scenario, expected) => {
    const peer = await spawn();
    expect(await peer.send("open")).toEqual({});
    const response = await peer.send("crash", { scenario });
    expect(response).toEqual({ result: expect.any(String) });
    const bytes = statSync(`${file}-wal`).size;
    expect(bytes).toBeGreaterThan(scenario === "uncommitted" ? 65_536 : 0);
    expect(peer.child.kill("SIGKILL")).toBe(true);
    expect(await peer.exited).toEqual([null, "SIGKILL"]);
    expect(await open().get(response.result as string)).toMatchObject(expected);
  });

  it("recovers an acknowledgement received while its worker was absent", async () => {
    const peer = await spawn();
    expect(await peer.send("open")).toEqual({});
    const { result } = await peer.send("crash", { scenario: "input" });
    expect(result).toEqual(expect.any(String));
    peer.child.kill("SIGKILL");
    await peer.exited;
    const taskId = result as string;
    const responder = await spawn();
    expect(await responder.send("open")).toEqual({});
    expect((await responder.send("answer", { taskId })).result).toEqual({
      resultType: "complete",
    });
    expect(responder.child.kill("SIGKILL")).toBe(true);
    expect(await responder.exited).toEqual([null, "SIGKILL"]);
    const engine = new TaskLifecycle({ store: open(), sweepIntervalMs: null });
    const handle = engine.handle(taskId);
    expect(await handle.resumeInput()).toEqual({
      approval: { action: "accept", content: {} },
    });
    expect(await handle.resumeInput()).toBeUndefined();
    await engine.close();
  });
});
