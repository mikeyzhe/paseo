import { expect, test, onTestFinished } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

// Relative source import on purpose: this test pins the live plugin source,
// not a possibly stale built dist (the server suite must not depend on
// plugin dist freshness).
import { runAcpProvider, type AcpStreamMessage } from "../../../../plugin/src/server/acp.js";
import type { ProviderConnection, ProviderEvent } from "../../../../plugin/src/server/provider.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { createAgentUpdatesService } from "../session/agent-updates/agent-updates-service.js";
import type { AgentSnapshotPayload } from "../messages.js";
import type {
  AgentClient,
  AgentSession,
  AgentSessionConfig,
  AgentPersistenceHandle,
  AgentRunOptions,
  AgentPromptInput,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

const logger = createTestLogger();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// --- minimal ACP connector harness (mirrors packages/plugin/src/server/acp.test.ts) ---

type AcpRequestMessage = Extract<AcpStreamMessage, { id: string | number | null; method: string }>;

interface ConnectorInstance {
  readonly requests: AcpRequestMessage[];
  notify(method: string, params: unknown): void;
  respond(request: AcpRequestMessage, result: unknown): void;
}

function connectorHarness() {
  const instances: ConnectorInstance[] = [];
  const connector = () => {
    let controller!: ReadableStreamDefaultController<AcpStreamMessage>;
    const instance: ConnectorInstance = {
      requests: [],
      notify: (method, params) => controller.enqueue({ jsonrpc: "2.0", method, params }),
      respond: (request, result) => controller.enqueue({ jsonrpc: "2.0", id: request.id, result }),
    };
    instances.push(instance);
    const readable = new ReadableStream<AcpStreamMessage>({
      start(value) {
        controller = value;
      },
    });
    const writable = new WritableStream<AcpStreamMessage>({
      write(message) {
        if (!("method" in message) || !("id" in message)) return;
        const request = message as AcpRequestMessage;
        instance.requests.push(request);
        if (request.method === "initialize") {
          instance.respond(request, { protocolVersion: 1, agentCapabilities: {} });
        } else if (request.method === "session/new") {
          instance.respond(request, { sessionId: "native-1", modes: null, configOptions: [] });
        } else if (request.method === "session/prompt") {
          pendingPrompts.push({ instance, request });
          promptArrived?.();
        }
      },
    });
    return { readable, writable };
  };
  const pendingPrompts: Array<{ instance: ConnectorInstance; request: AcpRequestMessage }> = [];
  let promptArrived: (() => void) | null = null;
  const waitForPrompt = () =>
    new Promise<{ instance: ConnectorInstance; request: AcpRequestMessage }>((resolve) => {
      const existing = pendingPrompts.shift();
      if (existing) {
        resolve(existing);
        return;
      }
      promptArrived = () => {
        promptArrived = null;
        resolve(pendingPrompts.shift()!);
      };
    });
  return { connector, waitForPrompt };
}

async function waitForProviderEvent(
  events: ProviderEvent[],
  predicate: (event: ProviderEvent) => boolean,
): Promise<void> {
  await expect.poll(() => events.find(predicate), { timeout: 5_000 }).toBeTruthy();
}

// --- fake hermes session/client aligned to the connection's turn ids ---

const CAPS = {
  supportsStreaming: false,
  supportsSessionPersistence: false,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: false,
} as const;

class E2ESession implements AgentSession {
  readonly provider = "hermes" as const;
  readonly capabilities = CAPS;
  readonly id = randomUUID();
  readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  nextTurnId = "";

  async run() {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }
  async startTurn(_prompt: AgentPromptInput, _options?: AgentRunOptions) {
    return { turnId: this.nextTurnId };
  }
  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }
  push(event: AgentStreamEvent): void {
    for (const cb of this.subscribers) cb(event);
  }
  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}
  async getRuntimeInfo() {
    return { provider: this.provider, sessionId: this.id, model: null, modeId: null };
  }
  async getAvailableModes() {
    return [];
  }
  async getCurrentMode() {
    return null;
  }
  async setMode(): Promise<void> {}
  getPendingPermissions() {
    return [];
  }
  async respondToPermission(): Promise<void> {}
  describePersistence(): AgentPersistenceHandle | null {
    return { provider: this.provider, sessionId: this.id };
  }
  async interrupt(): Promise<void> {}
  async close(): Promise<void> {}
}

class E2EClient implements AgentClient {
  readonly provider = "hermes" as const;
  readonly capabilities = CAPS;
  session: E2ESession | null = null;

  async isAvailable() {
    return true;
  }
  async createSession(_config: AgentSessionConfig): Promise<AgentSession> {
    this.session = new E2ESession();
    return this.session;
  }
  async fetchCatalog() {
    return { models: [], modes: [] };
  }
  async resumeSession(_handle: AgentPersistenceHandle): Promise<AgentSession> {
    this.session = new E2ESession();
    return this.session;
  }
}

type WireEvent =
  | { kind: "stream"; type: string; turnId?: string }
  | { kind: "update"; status: string };

async function collectConnectionEvents(
  respond: (instance: ConnectorInstance, request: AcpRequestMessage) => void,
  clientMessageId: string,
): Promise<{ connection: ProviderConnection; events: ProviderEvent[] }> {
  const { connector, waitForPrompt } = connectorHarness();
  const connection = await runAcpProvider({
    id: "e2e-acp",
    label: "E2E ACP",
    connector,
  }).connect({ versions: [1], capabilities: ["prompt.message"] });
  const events: ProviderEvent[] = [];
  connection.onEvent((event) => events.push(event));
  await connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "session-1",
    config: { cwd: process.cwd(), env: {}, mcpServers: {}, settings: {}, persist: true },
    history: "skip",
  });
  await waitForProviderEvent(events, (event) => event.type === "session.ready");
  events.length = 0;
  const promptSent = connection.send({
    type: "session.prompt",
    sessionId: "session-1",
    prompt: {
      clientMessageId,
      delivery: "auto",
      input: { type: "message", content: [{ type: "text", text: "hi" }] },
    },
  });
  const { instance, request } = await waitForPrompt();
  respond(instance, request);
  await promptSent;
  await waitForProviderEvent(
    events,
    (event) => event.type === "session.turn" && event.state === "completed",
  );
  // Let any post-terminal emits (response usage) land.
  await sleep(150);
  return { connection, events };
}

// Faithful minimal map of the plugin-provider translation
// (plugin-provider.ts translateTurn + session.usage/session.config consumer):
// turn lifecycle and usage only; timeline/config/commands carry no status.
function translateForManager(events: ProviderEvent[]): AgentStreamEvent[] {
  const out: AgentStreamEvent[] = [];
  let currentTurnId: string | null = null;
  for (const event of events) {
    if (event.type === "session.turn") {
      if (event.state === "started") {
        currentTurnId = event.turnId;
        out.push({ type: "turn_started", provider: "hermes", turnId: event.turnId });
      } else if (event.state === "completed") {
        if (currentTurnId === event.turnId) currentTurnId = null;
        out.push({ type: "turn_completed", provider: "hermes", turnId: event.turnId });
      } else if (event.state === "canceled") {
        if (currentTurnId === event.turnId) currentTurnId = null;
        out.push({
          type: "turn_canceled",
          provider: "hermes",
          turnId: event.turnId,
          reason: event.error?.message ?? "canceled",
        });
      }
    } else if (event.type === "session.usage") {
      out.push({
        type: "usage_updated",
        provider: "hermes",
        usage: { ...event.usage },
        ...(event.turnId ? { turnId: event.turnId } : {}),
      });
    }
  }
  return out;
}

async function setupManagerWithSlowPushes() {
  const workdir = mkdtempSync(join(tmpdir(), "acp-idle-e2e-"));
  onTestFinished(() => rmSync(workdir, { recursive: true, force: true }));
  const client = new E2EClient();
  const manager = new AgentManager({ clients: { hermes: client }, logger });
  const agent = await manager.createAgent({ provider: "hermes", cwd: workdir }, undefined, {
    workspaceId: "ws-e2e",
  });
  const wire: WireEvent[] = [];
  const updatePromises: Promise<unknown>[] = [];
  const service = createAgentUpdatesService({
    logger,
    emit: (message) => {
      if (message.type !== "agent_update") return;
      const payload = message.payload;
      wire.push(
        payload.kind === "upsert"
          ? { kind: "update", status: payload.agent.status }
          : { kind: "update", status: "removed" },
      );
    },
    // Deterministic stand-in for the ~40ms production enrich lag (storage +
    // project placement I/O) that lets agent_update delivery fall behind the
    // direct terminal stream.
    enrichAgentPayload: async (payload: AgentSnapshotPayload) => {
      await sleep(60);
      return payload;
    },
    buildStoredAgentPayload: (record) => {
      throw new Error(`unexpected stored payload for ${record.id}`);
    },
    isProviderVisibleToClient: () => true,
    buildProjectPlacementForWorkspaceId: async () =>
      ({ projectKey: "k", projectName: "p", checkout: {} }) as never,
    emitWorkspaceUpdateForWorkspaceId: async () => undefined,
    sequenceAgentUpdate: (payload) => payload,
  });
  service.beginSubscription({ subscriptionId: "sub-1" });
  service.flushBootstrapped("sub-1");
  manager.subscribe((event) => {
    if (event.type === "agent_state" && event.agent.id === agent.id) {
      updatePromises.push(service.forwardLiveAgent(event.agent));
    } else if (event.type === "agent_stream" && event.agentId === agent.id) {
      wire.push({
        kind: "stream",
        type: event.event.type,
        turnId:
          "turnId" in event.event && typeof event.event.turnId === "string"
            ? event.event.turnId
            : undefined,
      });
    }
  });
  onTestFinished(() => service.dispose());
  return { manager, agentId: agent.id, session: client.session!, wire, updatePromises, service };
}

async function waitForManagerIdle(manager: AgentManager, agentId: string): Promise<void> {
  await expect.poll(() => manager.getAgent(agentId)?.lifecycle, { timeout: 5_000 }).toBe("idle");
  await expect
    .poll(() => manager.getAgent(agentId)?.activeForegroundTurnId, { timeout: 5_000 })
    .toBeNull();
}

test("ACP turn end pushes no running snapshot after the terminal", async () => {
  const clientMessageId = "cm-e2e-1";
  const { connection, events } = await collectConnectionEvents(
    (instance, request) =>
      instance.respond(request, {
        stopReason: "end_turn",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    clientMessageId,
  );
  try {
    const { manager, agentId, session, wire, updatePromises, service } =
      await setupManagerWithSlowPushes();
    try {
      // Align the manager's foreground turn with the connection's turn id.
      session.nextTurnId = `acp:${clientMessageId}`;
      const stream = manager.streamAgent(agentId, "hello");
      const drain = (async () => {
        for await (const _ of stream) {
        }
      })();
      await manager.waitForAgentRunStart(agentId);
      // Production turns last seconds, so pre-terminal pushes drain mid-turn.
      // Only the response usage (captured ~1ms before the terminal) races it.
      await service.flushPendingUpdates();
      for (const event of translateForManager(events)) {
        session.push(event);
      }
      await drain;
      await waitForManagerIdle(manager, agentId);
      await Promise.all(updatePromises);
      await service.flushPendingUpdates();

      const terminalIndex = wire.findIndex(
        (entry) => entry.kind === "stream" && entry.type === "turn_completed",
      );
      expect(terminalIndex).toBeGreaterThanOrEqual(0);
      const afterTerminal = wire.slice(terminalIndex + 1);
      expect(
        afterTerminal.filter((entry) => entry.kind === "update"),
        `wire order: ${JSON.stringify(wire)}`,
      ).not.toContainEqual({ kind: "update", status: "running" });
      const updates = wire.filter((entry) => entry.kind === "update");
      expect(updates.length).toBeGreaterThan(0);
      expect(updates[updates.length - 1]).toEqual({ kind: "update", status: "idle" });
      expect(manager.getAgent(agentId)?.lifecycle).toBe("idle");
    } finally {
      await manager.closeAgent(agentId);
    }
  } finally {
    await connection.close();
  }
}, 30000);

test("a genuine new turn after the terminal still broadcasts running", async () => {
  const { manager, agentId, session, wire, updatePromises, service } =
    await setupManagerWithSlowPushes();
  try {
    // First turn completes.
    session.nextTurnId = "acp:cm-guard-1";
    const first = manager.streamAgent(agentId, "first");
    const drainFirst = (async () => {
      for await (const _ of first) {
      }
    })();
    await manager.waitForAgentRunStart(agentId);
    session.push({ type: "turn_started", provider: "hermes", turnId: "acp:cm-guard-1" });
    session.push({ type: "turn_completed", provider: "hermes", turnId: "acp:cm-guard-1" });
    await drainFirst;
    await waitForManagerIdle(manager, agentId);
    const mark = wire.length;

    // A genuine second turn must still broadcast running, then settle idle.
    session.nextTurnId = "acp:cm-guard-2";
    const second = manager.streamAgent(agentId, "second");
    const drainSecond = (async () => {
      for await (const _ of second) {
      }
    })();
    await manager.waitForAgentRunStart(agentId);
    session.push({ type: "turn_started", provider: "hermes", turnId: "acp:cm-guard-2" });
    await sleep(100);
    session.push({ type: "turn_completed", provider: "hermes", turnId: "acp:cm-guard-2" });
    await drainSecond;
    await waitForManagerIdle(manager, agentId);
    await Promise.all(updatePromises);
    await service.flushPendingUpdates();

    const tail = wire.slice(mark);
    expect(tail).toContainEqual({ kind: "update", status: "running" });
    const updates = wire.filter((entry) => entry.kind === "update");
    expect(updates[updates.length - 1]).toEqual({ kind: "update", status: "idle" });
  } finally {
    await manager.closeAgent(agentId);
  }
}, 30000);
