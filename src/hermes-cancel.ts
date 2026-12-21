import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as wait } from "node:timers/promises";
import { isObject } from "./utils.js";

export type Claim = { session_id: string; admission_id: string };
type Rpc = (method: string, params: Record<string, unknown>) => Promise<any>;

// Use only the local CLI's one-use ticket. Never put it in a URL, argv, logs or the journal.
async function connect(profile: string): Promise<WebSocket> {
  const bin = process.env.A2A_MCP_HERMES_BIN || "hermes";
  const { HOME, PATH, USER, TMPDIR, LANG } = process.env;
  const { stdout } = await promisify(execFile)(bin, ["-p", profile, "gateway", "attach", "--json"], {
    timeout: 10000, env: { HOME, PATH, USER, TMPDIR, LANG },
  }).catch(() => { throw new Error("Unable to attach to the configured Hermes profile"); });
  let dial;
  try { dial = JSON.parse(stdout); } catch { throw new Error("Invalid Hermes attach response"); }
  const url = new URL(dial.url);
  if (url.protocol !== "ws:" || !["127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.pathname !== "/api/ws" || url.search || url.username || url.password ||
      dial.protocol !== "hermes-gateway-v1" || !Array.isArray(dial.protocols)) {
    throw new Error("Unsupported local Hermes Gateway endpoint");
  }
  const ws = new WebSocket(url, dial.protocols);
  return new Promise((resolve, reject) => {
    const fail = () => { clearTimeout(timer); reject(new Error("Hermes Gateway connection failed")); ws.close(); };
    const timer = setTimeout(fail, 5000);
    ws.onerror = fail;
    ws.onopen = () => {
      if (ws.protocol !== dial.protocol) return fail();
      clearTimeout(timer);
      resolve(ws);
    };
  });
}

// Sequential RPCs on a short-lived socket. Ignore unrelated events and response IDs.
export async function withGateway<T>(profile: string, fn: (rpc: Rpc) => Promise<T>): Promise<T> {
  const ws = await connect(profile);
  let seq = 0;
  const rpc: Rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const fail = () => { clearTimeout(timer); reject(new Error("Hermes did not confirm " + method)); };
    const timer = setTimeout(fail, 10000);
    ws.onclose = ws.onerror = fail;
    ws.onmessage = ({ data }) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { return fail(); }
      if (msg?.id !== id) return;
      if (msg.error || !isObject(msg.result)) return fail();
      clearTimeout(timer);
      resolve(msg.result);
    };
    if (ws.readyState !== WebSocket.OPEN) return fail();
    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
  try { return await fn(rpc); } finally { ws.close(); }
}

export async function findClaim(rpc: Rpc, taskId: string): Promise<Claim> {
  // The streaming acknowledgement may arrive just before session admission.
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await wait(300 * attempt);
    const { sessions } = await rpc("session.active_list", {});
    for (const s of sessions) {
      if (s.source !== "a2a" || s.status === "idle") continue;
      const view = await rpc("session.resume", { session_id: s.id, omit_messages: true });
      if (view.session_id !== s.id || view.info?.source !== "a2a") continue;
      const claim = view.pending?.find((p: any) => p.input_id === taskId &&
        p.ref?.session_id === s.id && !p.steering && (p.status === "started" || p.status === "queued"));
      if (claim?.admission_id) return { session_id: s.id, admission_id: claim.admission_id };
    }
  }
  throw new Error("No matching active Hermes admission. No stop was sent.");
}

export async function checkStop(rpc: Rpc, claim: Claim, issue: boolean, recovering = false): Promise<boolean> {
  // prompt.cancel targets this admission (including the queued -> running race).
  // Never issue a session-wide stop, and never infer success from the A2A status.
  // A previous attempt may have disconnected after recording the claim. Consult
  // the exact receipt first. Only an explicit new cancel can reissue a stop.
  const sendAt = recovering ? 1 : 0;
  for (let i = 0; i < 21; i++) {
    if (i) await wait(500);
    const receipt = await rpc(issue && i === sendAt ? "prompt.cancel" : "prompt.receipt", claim);
    if (receipt.admission_id !== claim.admission_id || receipt.ref?.session_id !== claim.session_id)
      throw new Error("Mismatched Hermes receipt");
    if (receipt.status === "terminal") {
      if (["interrupted", "canceled", "cancelled"].includes(receipt.outcome)) return true;
      if (["completed", "failed", "error"].includes(receipt.outcome)) return false;
      break;
    }
    if (!issue || !["started", "queued"].includes(receipt.status)) break;
  }
  throw new Error("Hermes interruption unconfirmed. Check the same task again.");
}
