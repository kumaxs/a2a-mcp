import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { A2AClient } from "./a2a-client.js";
import { InboundA2AServer } from "./a2a-server.js";
import type { BridgeConfig } from "./types.js";
import { EventManager } from "./events.js";
import { InboundTaskStore } from "./inbound-tasks.js";
import { createBridgeMcpHandler } from "./mcp.js";
import { SERVER_INFO, constantTimeEqual, isObject, sha256Id } from "./utils.js";

const MAX_BODY_BYTES = 8 * 1024 * 1024;

export interface RunningBridge {
  url: string;
  close(): Promise<void>;
}

export async function startBridge(config: BridgeConfig): Promise<RunningBridge> {
  const principal = config.mcpBearerToken
    ? sha256Id("principal", config.mcpBearerToken)
    : "anonymous";
  const a2a = new A2AClient(config.agents, undefined, undefined, { dir: config.dataDir, principal });
  const events = new EventManager(config.dataDir, config.subscriptionTtlMs, undefined, principal);
  const inboundTasks = new InboundTaskStore(config.dataDir);
  const inboundA2A = new InboundA2AServer(config, inboundTasks, events);
  const mcp = createBridgeMcpHandler({ a2a, events, inboundTasks });

  const server = createServer((req, res) => {
    void route(req, res, { config, mcp, inboundA2A }).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  const printableHost =
    config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host.includes(":") ? `[${config.host}]` : config.host;
  return {
    url: `http://${printableHost}:${address.port}`,
    async close() {
      await mcp.close();
      await closeServer(server);
    },
  };
}

async function route(
  req: IncomingMessage,
  res: ServerResponse,
  services: {
    config: BridgeConfig;
    mcp: ReturnType<typeof createBridgeMcpHandler>;
    inboundA2A: InboundA2AServer;
  },
): Promise<void> {
  const origin = requestOrigin(req);
  const url = new URL(req.url ?? "/", origin);

  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { status: "ok", service: SERVER_INFO.name, version: SERVER_INFO.version });
  }

  if (req.method === "GET" && (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/.well-known/agent.json")) {
    return json(res, 200, services.inboundA2A.agentCard(origin));
  }

  if (req.method === "POST" && url.pathname === "/a2a") {
    const body = await readJson(req);
    const result = await services.inboundA2A.handle(body, header(req, "authorization"));
    return json(res, 200, result, { "A2A-Version": "1.0" });
  }

  if (url.pathname === "/mcp") {
    if (!authorizedMcp(req, services.config.mcpBearerToken)) {
      return json(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
    }
    return serveMcp(req, res, services.mcp, origin);
  }

  return json(res, 404, { error: "Not found" });
}

async function serveMcp(
  req: IncomingMessage,
  res: ServerResponse,
  handler: ReturnType<typeof createBridgeMcpHandler>,
  origin: string,
): Promise<void> {
  const body = req.method === "GET" || req.method === "HEAD" ? Buffer.alloc(0) : await readBody(req);
  // Log only known method names: request arguments can contain messages and signing secrets.
  let observedMethod: string | undefined;
  let toolName: string | undefined;
  let taskId: string | undefined;
  const traceId = randomUUID();
  try {
    const message = JSON.parse(body.toString("utf8")) as { method?: unknown; params?: unknown };
    if (
      typeof message.method === "string" &&
      ["server/discover", "tools/list", "tools/call", "events/list", "events/subscribe", "events/unsubscribe"].includes(message.method)
    ) {
      observedMethod = message.method;
      const params = isObject(message.params) ? message.params : {};
      const knownTools = ["a2a_list_agents", "a2a_get_agent", "a2a_send_message", "a2a_get_task", "a2a_cancel_task", "a2a_get_inbound_task", "a2a_get_wake_status", "a2a_set_wake_enabled", "a2a_reply_inbound"];
      if (observedMethod === "tools/call" && typeof params.name === "string" && knownTools.includes(params.name)) {
        toolName = params.name;
        const args = isObject(params.arguments) ? params.arguments : {};
        if (typeof args.task_id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(args.task_id)) taskId = args.task_id;
      }
      console.info(JSON.stringify({ at: new Date().toISOString(), event: "mcp.request", traceId, method: observedMethod, ...(toolName ? { toolName } : {}), ...(taskId ? { taskId } : {}) }));
    }
  } catch {
    // The protocol handler owns malformed-request errors.
  }
  const headers = new Headers();
  for (const [name, raw] of Object.entries(req.headers)) {
    if (raw === undefined) continue;
    for (const value of Array.isArray(raw) ? raw : [raw]) headers.append(name, value);
  }
  const init: RequestInit & { duplex?: "half" } = { method: req.method ?? "GET", headers };
  if (body.length > 0) {
    init.body = new Uint8Array(body);
    init.duplex = "half";
  }
  const response = await handler.fetch(new Request(new URL(req.url ?? "/mcp", origin), init));
  if (observedMethod) {
    let errorCode: number | undefined;
    let reason: string | undefined;
    let toolError: boolean | undefined;
    let taskState: string | undefined;
    if (response.headers.get("content-type")?.includes("application/json")) {
      const value: unknown = await response.clone().json().catch(() => null);
      if (isObject(value)) {
        const error = isObject(value.error) ? value.error : {};
        if (typeof error.code === "number") errorCode = error.code;
        const data = isObject(error.data) ? error.data : {};
        if (data.reason === "challenge_failed" || data.reason === "timeout") reason = data.reason;
        const result = isObject(value.result) ? value.result : {};
        if (toolName) toolError = result.isError === true || errorCode !== undefined;
        const structured = isObject(result.structuredContent) ? result.structuredContent : {};
        const task = isObject(structured.task) ? structured.task : structured;
        const status = isObject(task.status) ? task.status : {};
        if (typeof status.state === "string" && /^TASK_STATE_[A-Z_]+$/.test(status.state)) taskState = status.state;
      }
    }
    console.info(JSON.stringify({
      at: new Date().toISOString(), event: "mcp.response", traceId, method: observedMethod,
      ...(toolName ? { toolName } : {}), ...(taskId ? { taskId } : {}),
      ...(toolError !== undefined ? { toolError } : {}), ...(taskState ? { taskState } : {}),
      status: response.status, ...(errorCode !== undefined ? { errorCode } : {}), ...(reason ? { reason } : {}),
    }));
  }
  const outgoing: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    outgoing[name] = value;
  });
  res.writeHead(response.status, outgoing);
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    res.write(Buffer.from(chunk.value));
  }
  res.end();
}

function authorizedMcp(req: IncomingMessage, expected: string | undefined): boolean {
  if (!expected) return true;
  const match = /^Bearer\s+(.+)$/i.exec(header(req, "authorization") ?? "");
  return !!match && constantTimeEqual(match[1]!, expected);
}

function requestOrigin(req: IncomingMessage): string {
  const forwardedProto = header(req, "x-forwarded-proto")?.split(",")[0]?.trim();
  const protocol = forwardedProto === "https" ? "https" : "http";
  const host = header(req, "x-forwarded-host")?.split(",")[0]?.trim() || req.headers.host || "127.0.0.1";
  return `${protocol}://${host}`;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const buffer = await readBody(req);
  try {
    return JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error("Invalid JSON body");
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, { "Content-Type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(body));
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
