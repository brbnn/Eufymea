import assert from "node:assert/strict";
import test from "node:test";
import {
  AbortableMutex,
  OperationCanceledError,
  abortableDelay,
} from "./operation-control.js";

test("abortable delays stop immediately instead of waiting for the camera timeout", async () => {
  const controller = new AbortController();
  const started = Date.now();
  const waiting = abortableDelay(60_000, controller.signal);
  controller.abort(new OperationCanceledError("Sync stopped"));
  await assert.rejects(waiting, /Sync stopped/);
  assert.ok(Date.now() - started < 1_000);
});

test("a canceled mutex waiter never runs and cannot let later camera work overtake", async () => {
  const mutex = new AbortableMutex();
  let releaseFirst!: () => void;
  const order: string[] = [];
  const first = mutex.run("first", async () => {
    order.push("first:start");
    await new Promise<void>((resolve) => { releaseFirst = resolve; });
    order.push("first:end");
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  const controller = new AbortController();
  const canceled = mutex.run("canceled", async () => { order.push("canceled"); }, controller.signal);
  const third = mutex.run("third", async () => { order.push("third"); });
  controller.abort();

  await assert.rejects(canceled, /canceled/i);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ["first:start"]);

  releaseFirst();
  await Promise.all([first, third]);
  assert.deepEqual(order, ["first:start", "first:end", "third"]);
});
