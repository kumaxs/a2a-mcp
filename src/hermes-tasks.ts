import { randomUUID } from "node:crypto";
import path from "node:path";
import { JsonStore } from "./json-store.js";
import { canonicalJson, isObject, sha256Id } from "./utils.js";
import { checkStop, findClaim, withGateway, type Claim } from "./hermes-cancel.js";
import type { AgentConfig } from "./types.js";

type Task = { id: string; contextId: string; status: { state: string; [k: string]: unknown }; artifacts?: unknown[] };
type Entry = { key: string; digest: string; task?: Task; claim?: Claim };
type ReadTask = (id: string) => Promise<unknown>;
type OpenStream = (signal: AbortSignal) => Promise<Response>;
const pending = (t: Task) => ["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"].includes(t.status.state);
function valid(task: any): task is Task {
  return typeof task?.id === "string" && !!task.id && typeof task.contextId === "string" &&
    !!task.contextId && typeof task.status?.state === "string" && task.status.state.startsWith("TASK_STATE_");
}

function retain(rows: Entry[]): Entry[] {
  let finished = 500;
  return rows.filter(r => !r.task || pending(r.task) || r.claim || finished-- > 0);
}

// Hermes emits one JSON-RPC envelope per SSE data line, with comments as heartbeats.
async function* events(response: Response, id: string) {
  if (!response.ok || !response.headers.get("content-type")?.includes("text/event-stream") || !response.body)
    throw new Error("Hermes streaming request rejected (HTTP " + response.status + ")");
  const decoder = new TextDecoder();
  let buf = "";
  for await (const bytes of response.body) {
    buf += decoder.decode(bytes, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop()!;
    if (buf.length > 8 * 1024 * 1024) throw new Error("Oversize A2A stream frame");
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      let frame;
      try { frame = JSON.parse(line.slice(5)); } catch { throw new Error("Malformed A2A frame"); }
      if (frame.id !== id || !isObject(frame.result)) throw new Error("Invalid Hermes stream response");
      yield frame.result;
    }
  }
}

// A single writer per configured local agent. Persist acceptance before returning a task ID.
export class HermesTasks {
  private store: JsonStore<Entry[]>;
  private inflight = new Map<string, { digest: string; ready: Promise<Task> }>();
  constructor(dir: string, alias: string, private config: AgentConfig, principal: string) {
    const scope = sha256Id("outbound", canonicalJson([principal, alias, config]));
    this.store = new JsonStore(path.join(dir, scope + ".json"), []);
  }

  async send(message: Record<string, unknown>, rpcId: string, open: OpenStream): Promise<{ task: Task }> {
    const key = sha256Id("message", String(message.messageId), 64);
    const digest = sha256Id("body", canonicalJson(message), 64);
    const existing = this.inflight.get(key);
    if (existing) {
      if (existing.digest !== digest) throw new Error("message_id reused with different content");
      return { task: await existing.ready };
    }
    const ready = this.reserve(key, digest).then(task => task ?? new Promise<Task>((resolve, reject) => {
      void this.drain(key, rpcId, open, resolve).catch(err => {
        // After acceptance GetTask can still reconcile a dropped stream. Never re-submit.
        reject(err);
        console.warn("Hermes stream ended without a verified final status", { request: key.slice(0, 20) });
      });
    }));
    this.inflight.set(key, { digest, ready });
    try { return { task: await ready }; } finally { this.inflight.delete(key); }
  }

  private reserve(key: string, digest: string): Promise<Task | undefined> {
    return this.store.update(rows => {
      const old = rows.find(r => r.key === key);
      if (old) {
        if (old.digest !== digest) throw new Error("message_id reused with different content");
        if (!old.task) throw new Error("Previous delivery uncertain. No duplicate sent.");
        if (old.claim) throw new Error("Cancellation pending. Check task " + old.task.id);
        return [rows, old.task];
      }
      // Never evict unresolved requests to make room for finished ones.
      rows = retain(rows);
      rows.unshift({ key, digest });
      return [rows, undefined];
    });
  }

  private async drain(key: string, rpcId: string, open: OpenStream, ready: (t: Task) => void) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    let task: Task | undefined;
    const artifacts: Record<string, unknown>[] = [];
    try {
      for await (const ev of events(await open(controller.signal), rpcId)) {
        const next = ev.task ?? ev.statusUpdate;
        const update = ev.artifactUpdate ?? next;
        if (!update) continue;
        const id = ev.task ? update.id : update.taskId;
        if (task && (task.id !== id || task.contextId !== update.contextId)) throw new Error("A2A task changed in stream");
        if (ev.artifactUpdate) {
          if (!task || !update.artifact) throw new Error("Unexpected A2A artifact");
          artifacts.push(update.artifact);
          continue;
        }
        const t = { id, contextId: next.contextId, status: next.status };
        if (!valid(t)) throw new Error("Malformed Hermes task");
        task = t;
        if (artifacts.length) {
          task.artifacts = artifacts;
          // Match Hermes GetTask, which also includes the final text in status.message.
          if (!task.status.message && task.status.state === "TASK_STATE_COMPLETED")
            task.status.message = { messageId: randomUUID(), role: "ROLE_AGENT", contextId: task.contextId,
              parts: artifacts.flatMap(a => Array.isArray(a.parts) ? a.parts : []) };
        }
        const snapshot = task;
        await this.store.update(rows => {
          const row = rows.find(r => r.key === key)!;
          if (!row.task || pending(row.task)) row.task = snapshot;
          return [retain(rows), undefined];
        });
        clearTimeout(timer);
        ready(snapshot);
        if (!pending(snapshot)) return;
      }
      throw new Error("No terminal frame");
    } finally { clearTimeout(timer); }
  }

  async remember(task: unknown): Promise<void> {
    if (!valid(task) || pending(task)) return;
    await this.store.update(rows => {
      if (!rows.some(r => r.task?.id === task.id))
        rows.unshift({ key: "sync_" + task.id, digest: "", task });
      return [retain(rows), undefined];
    });
  }

  async get(id: string, read: ReadTask): Promise<unknown> {
    const row = (await this.store.read()).find(r => r.task?.id === id);
    if (row?.claim) return this.stop(row, false, read);
    if (!row?.task) return read(id);
    if (!pending(row.task)) return row.task;
    const remote = await read(id).catch(error => {
      if (error?.code !== -32001) throw error;
      // An upgraded/restarted gateway can lose its in-memory task table. Keep the
      // original identity and make the unknown outcome explicit, never resubmit.
      return { id, contextId: row.task!.contextId, status: { state: "TASK_STATE_FAILED",
        timestamp: new Date().toISOString(), message: { role: "ROLE_AGENT", messageId: randomUUID(),
          parts: [{ text: "Gateway lost task history. Execution outcome unknown. Check external effects before retrying." }] } } };
    });
    if (!valid(remote) || remote.id !== id || remote.contextId !== row.task.contextId)
      throw new Error("Mismatched GetTask response");
    return this.store.update(rows => {
      const current = rows.find(r => r.key === row.key)!;
      if (current.claim) throw new Error("Cancellation pending. Check task again.");
      if (pending(current.task!)) current.task = remote;
      return [rows, current.task];
    });
  }

  async cancel(id: string, read: ReadTask) {
    const row = (await this.store.read()).find(r => r.task?.id === id);
    if (!row?.task) throw new Error("Unknown bridge task. No stop sent.");
    if (row.claim) return this.stop(row, true, read);
    if (!pending(row.task)) return row.task;
    const remote = await read(id);
    if (!valid(remote) || remote.id !== id || remote.contextId !== row.task.contextId)
      throw new Error("Task ownership not confirmed. No stop sent.");
    if (!pending(remote)) return this.get(id, read);
    return this.stop(row, true, read);
  }

  private async stop(row: Entry, issue: boolean, read: ReadTask): Promise<unknown> {
    const id = row.task!.id;
    const stopped = await withGateway(this.config.hermesProfile!, async rpc => {
      const claim = row.claim ?? await findClaim(rpc, id);
      if (issue && !row.claim) await this.store.update(rows => {
        const entry = rows.find(r => r.key === row.key)!;
        if (entry.claim || !pending(entry.task!)) throw new Error("Task changed. Check task again.");
        entry.claim = claim;
        return [rows, undefined];
      });
      return checkStop(rpc, claim, issue, !!row.claim);
    });
    const task = await this.store.update(rows => {
      const entry = rows.find(r => r.key === row.key)!;
      delete entry.claim;
      if (stopped) entry.task = { id, contextId: row.task!.contextId,
        status: { state: "TASK_STATE_CANCELED", timestamp: new Date().toISOString() } };
      return [rows, entry.task];
    });
    return stopped ? task : this.get(id, read);
  }
}
