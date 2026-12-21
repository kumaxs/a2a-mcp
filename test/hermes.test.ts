import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkStop, findClaim } from "../src/hermes-cancel.js";
import * as gateway from "../src/hermes-cancel.js";
import { HermesTasks } from "../src/hermes-tasks.js";
import { loadConfig } from "../src/config.js";

const agent = { cardUrl: "http://127.0.0.1:9901/card", hermesProfile: "a2agent",
  headers: { Authorization: "Bearer test-secret" } };
const message = { messageId: "msg1", parts: [{ text: "private test input" }] };
const task = { id: "task1", contextId: "ctx", status: { state: "TASK_STATE_SUBMITTED" } };
const claim = { admission_id: "adm", session_id: "session1" };
let dir: string;
const client = () => new HermesTasks(dir, "test", agent, "principal");
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "hermes-task-test-")); });
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

function stream() {
  let controller!: ReadableStreamDefaultController;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const emit = (result: unknown) => {
    const buf = Buffer.from(": beat\r\n\r\ndata: " + JSON.stringify({ id: "rpc", result }) + "\r\n\r\n");
    for (const byte of buf) controller.enqueue(Uint8Array.of(byte));
  };
  const open = vi.fn(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
  emit({ task });
  function end() {
    const ids = { taskId: task.id, contextId: task.contextId };
    emit({ artifactUpdate: { ...ids, artifact: { parts: [{ text: "成功" }] } } });
    emit({ statusUpdate: { ...ids, status: { state: "TASK_STATE_COMPLETED" } } });
  }
  return { open, end, closed: () => controller.desiredSize === 0 };
}

it("accepts before completion, deduplicates concurrent and restarted sends, and persists UTF-8", async () => {
  const s = stream(), h = client();
  const send = () => h.send(message, "rpc", s.open);
  expect(await Promise.all([send(), send()])).toEqual([{ task }, { task }]);
  await expect(h.send({ ...message, parts: [] }, "rpc", s.open)).rejects.toThrow("different content");
  s.end();
  await vi.waitFor(() => expect(s.closed()).toBe(true));
  const restart = client();
  const final = await restart.send(message, "rpc", s.open);
  expect(s.open).toHaveBeenCalledOnce();
  expect(final.task.status).toMatchObject({ state: "TASK_STATE_COMPLETED", message: { parts: [{ text: "成功" }] } });
  expect(await restart.get(task.id, vi.fn())).toEqual(final.task);
  const data = await readFile(path.join(dir, (await readdir(dir))[0]!), "utf8");
  expect(data).not.toContain("test-secret");
  expect(data).not.toContain("private test input");
  const other = new HermesTasks(dir, "test", agent, "other");
  await expect(other.cancel(task.id, vi.fn())).rejects.toThrow("Unknown");
});

function rpcFixture(outcome: string) {
  const rpc = vi.fn(async (method: string, params: any) => {
    if (method === "session.active_list") return { sessions: [
      { id: "unrelated", source: "cli", status: "working" },
      { id: "session1", source: "a2a", status: "working" }] };
    if (method === "session.resume") {
      expect(params).toEqual({ session_id: "session1", omit_messages: true });
      return { session_id: "session1", info: { source: "a2a" }, pending: [
        { input_id: "other", status: "started", admission_id: "never", ref: { session_id: "session1" } },
        { input_id: task.id, status: "queued", admission_id: "adm", ref: { session_id: "session1" } }] };
    }
    expect(params).toEqual(claim);
    return { admission_id: "adm", ref: { session_id: "session1" }, status: "terminal", outcome };
  });
  return rpc;
}

it("cancels only the exact admission and keeps the receipt over a late completed frame", async () => {
  const s = stream(), h = client(), rpc = rpcFixture("interrupted");
  vi.spyOn(gateway, "withGateway").mockImplementation(async (_, fn) => fn(rpc));
  await h.send(message, "rpc", s.open);
  const stopped = await h.cancel(task.id, async () => task);
  expect(stopped).toMatchObject({ status: { state: "TASK_STATE_CANCELED" } });
  expect(rpc.mock.calls.map(c => c[0])).toEqual(["session.active_list", "session.resume", "prompt.cancel"]);
  s.end();
  await vi.waitFor(() => expect(s.closed()).toBe(true));
  expect(await client().get(task.id, vi.fn())).toEqual(stopped);
});

it("refuses unverified stops and reconciles an interrupted receipt after restart", async () => {
  const s = stream(), h = client(), rpc = rpcFixture("unknown");
  const binding = vi.spyOn(gateway, "withGateway").mockImplementation(async (_, fn) => fn(rpc));
  await h.send(message, "rpc", s.open);
  await expect(h.cancel(task.id, async () => task)).rejects.toThrow("unconfirmed");
  s.end();
  await vi.waitFor(() => expect(s.closed()).toBe(true));
  const verify = rpcFixture("interrupted");
  binding.mockImplementation(async (_, fn) => fn(verify));
  expect(await client().get(task.id, vi.fn())).toMatchObject({ status: { state: "TASK_STATE_CANCELED" } });
  expect(verify.mock.calls.map(c => c[0])).toEqual(["prompt.receipt"]);
});

it("rejects wrong receipts and does not report a naturally finished task as interrupted", async () => {
  expect(await findClaim(rpcFixture("completed"), task.id)).toEqual(claim);
  expect(await checkStop(rpcFixture("completed"), claim, true)).toBe(false);
  await expect(checkStop(async () => ({ admission_id: "other" }), claim, true)).rejects.toThrow("Mismatched");
});

it("checks a previously persisted admission before any new stop request", async () => {
  const rpc = rpcFixture("completed");
  expect(await checkStop(rpc, claim, true, true)).toBe(false);
  expect(rpc.mock.calls.map(c => c[0])).toEqual(["prompt.receipt"]);
});

it("does not replay a send after ambiguous transport failure", async () => {
  const open = vi.fn(async () => { throw new Error("dropped"); });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  await expect(client().send(message, "rpc", open)).rejects.toThrow("dropped");
  await expect(client().send(message, "rpc", open)).rejects.toThrow("uncertain");
  expect(open).toHaveBeenCalledOnce();
});

it("requires explicit local configuration for native cancellation", () => {
  const config = (v: unknown) => loadConfig({ A2A_MCP_AGENTS: JSON.stringify({ test: v }) });
  expect(config(agent).agents.test?.hermesProfile).toBe("a2agent");
  expect(() => config({ ...agent, cardUrl: "https://remote.example/card" })).toThrow();
  expect(() => config({ ...agent, hermesProfile: "../another" })).toThrow();
  expect(() => config({ ...agent, headers: {} })).toThrow();
});
