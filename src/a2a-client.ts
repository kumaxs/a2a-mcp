import { randomUUID } from "node:crypto";
import type { AgentCard, AgentConfig } from "./types.js";
import { HermesTasks } from "./hermes-tasks.js";
import { isObject } from "./utils.js";

interface CachedCard {
  card: AgentCard;
  endpoint: string;
  expiresAt: number;
}

export class A2AClient {
  #local = new Map<string, HermesTasks>();
  #cache = new Map<string, CachedCard>();

  constructor(
    private readonly agents: Record<string, AgentConfig>,
    private readonly timeoutMs = 120_000,
    private readonly cardTtlMs = 60_000,
    storage?: { dir: string; principal: string },
  ) {
    for (const [alias, config] of Object.entries(agents)) {
      if (config.hermesProfile) {
        if (!storage) throw new Error("Hermes requires durable task storage");
        this.#local.set(alias, new HermesTasks(storage.dir, alias, config, storage.principal));
      }
    }
  }

  aliases(): string[] {
    return Object.keys(this.agents).sort();
  }

  async getAgent(alias: string): Promise<AgentCard> {
    return (await this.resolve(alias)).card;
  }

  async listAgents(): Promise<Array<{ alias: string; name: string; description?: string }>> {
    return Promise.all(
      this.aliases().map(async (alias) => {
        const card = await this.getAgent(alias);
        return { alias, name: card.name || alias, ...(card.description ? { description: card.description } : {}) };
      }),
    );
  }

  async sendMessage(
    alias: string,
    text: string,
    options: { messageId?: string; contextId?: string; taskId?: string; returnImmediately?: boolean } = {},
  ): Promise<unknown> {
    if (!text.trim()) throw new Error("message must not be empty");
    const message: Record<string, unknown> = {
      messageId: options.messageId ?? randomUUID(),
      role: "ROLE_USER",
      parts: [{ text, mediaType: "text/plain" }],
    };
    if (options.contextId) message.contextId = options.contextId;
    if (options.taskId) message.taskId = options.taskId;

    const local = this.#local.get(alias);
    if (local && options.returnImmediately) {
      const { endpoint } = await this.resolve(alias);
      const id = randomUUID();
      return local.send(message, id, signal => fetch(endpoint, {
        method: "POST", signal, redirect: "error",
        headers: { "Content-Type": "application/json", Accept: "text/event-stream",
          "A2A-Version": "1.0", ...this.agents[alias]!.headers },
        body: JSON.stringify({ jsonrpc: "2.0", id, method: "SendStreamingMessage", params: { message } }),
      }));
    }
    const params: Record<string, unknown> = { message };
    if (options.returnImmediately !== undefined) {
      params.configuration = { returnImmediately: options.returnImmediately };
    }
    const result = await this.rpc(alias, "SendMessage", params);
    if (local && isObject(result)) await local.remember(result.task);
    return result;
  }

  async getTask(alias: string, taskId: string, historyLength?: number): Promise<unknown> {
    const params: Record<string, unknown> = { id: taskId };
    if (historyLength !== undefined) params.historyLength = historyLength;
    const read = () => this.rpc(alias, "GetTask", params);
    const local = this.#local.get(alias);
    return local ? local.get(taskId, read) : read();
  }

  async cancelTask(alias: string, taskId: string): Promise<unknown> {
    const local = this.#local.get(alias);
    if (local) return local.cancel(taskId, id => this.rpc(alias, "GetTask", { id }));
    return this.rpc(alias, "CancelTask", { id: taskId });
  }

  private async resolve(alias: string): Promise<CachedCard> {
    const config = this.agents[alias];
    if (!config) throw new Error(`Unknown A2A agent alias ${JSON.stringify(alias)}`);
    const cached = this.#cache.get(alias);
    if (cached && cached.expiresAt > Date.now()) return cached;

    const response = await fetch(config.cardUrl, {
      redirect: config.hermesProfile ? "error" : "follow",
      headers: { Accept: "application/json", ...config.headers },
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 30_000)),
    });
    if (!response.ok) {
      throw new Error(`Agent card ${alias} returned HTTP ${response.status}`);
    }
    const raw = (await response.json()) as unknown;
    if (!isObject(raw) || typeof raw.name !== "string") {
      throw new Error(`Agent card ${alias} is invalid`);
    }
    const card = raw as AgentCard;
    const endpoint = chooseJsonRpcEndpoint(card, config.cardUrl);
    if (config.hermesProfile && new URL(endpoint).origin !== new URL(config.cardUrl).origin)
      throw new Error("Hermes card changed origin");
    const next = { card, endpoint, expiresAt: Date.now() + this.cardTtlMs };
    this.#cache.set(alias, next);
    return next;
  }

  private async rpc(alias: string, method: string, params: Record<string, unknown>): Promise<unknown> {
    const config = this.agents[alias];
    if (!config) throw new Error(`Unknown A2A agent alias ${JSON.stringify(alias)}`);
    const resolved = await this.resolve(alias);
    const id = randomUUID();
    const response = await fetch(resolved.endpoint, {
      method: "POST",
      redirect: config.hermesProfile ? "error" : "follow",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "A2A-Version": "1.0",
        ...config.headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`A2A ${method} on ${alias} returned HTTP ${response.status}: ${body.slice(0, 1000)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error(`A2A ${method} on ${alias} returned non-JSON data`);
    }
    if (!isObject(parsed)) throw new Error(`A2A ${method} on ${alias} returned an invalid envelope`);
    if (parsed.error && isObject(parsed.error)) {
      const code = parsed.error.code;
      const message = parsed.error.message;
      const detail = code !== undefined ? " (" + code + ")" : "";
      throw Object.assign(new Error("A2A " + method + " on " + alias + " failed" + detail + ": " +
        String(message ?? "unknown error")), { code });
    }
    return parsed.result;
  }
}

function chooseJsonRpcEndpoint(card: AgentCard, cardUrl: string): string {
  const interfaces = Array.isArray(card.supportedInterfaces) ? card.supportedInterfaces : [];
  const jsonrpc = interfaces.find((entry) => (entry.protocolBinding || "JSONRPC").toUpperCase() === "JSONRPC");
  const raw = jsonrpc?.url ?? (typeof card.url === "string" ? card.url : undefined);
  if (!raw) throw new Error("Agent card does not advertise a JSON-RPC endpoint");
  return new URL(raw, cardUrl).toString();
}
