import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildNoWaitResult, runSendCommand, type AgentSendOptions } from "./send.js";

const agentId = "11111111-1111-4111-8111-111111111111";

describe("buildNoWaitResult", () => {
  it("reports the behavior the host applied to an agent's message", () => {
    expect(
      buildNoWaitResult(agentId, {
        deliveryStatus: "queued",
        activeTurnBehavior: "steer",
        guidance: "The agent is idle, so your message starts a turn now.",
      }),
    ).toEqual({
      agentId,
      status: "queued",
      activeTurnBehavior: "steer",
      message: "The agent is idle, so your message starts a turn now.",
    });
  });

  it("leaves the behavior out when the host does not report one", () => {
    expect(buildNoWaitResult(agentId, {})).toEqual({
      agentId,
      status: "sent",
      message: "Message sent, not waiting for completion",
    });
  });
});

const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

const sendDaemonAgents = new Set<string>();
const sendAgentMessage = vi.fn(async () => ({}));
const sendFetchAgent = vi.fn(async ({ agentId: requestedAgentId }: { agentId: string }) => {
  if (!sendDaemonAgents.has(requestedAgentId)) {
    throw new Error(`Agent not found: ${requestedAgentId}`);
  }
  return { agent: { id: requestedAgentId } };
});
const sendClose = vi.fn(async () => undefined);

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => ({
    fetchAgent: sendFetchAgent,
    sendAgentMessage,
    close: sendClose,
  })),
  getDaemonHost: vi.fn(() => "ws://127.0.0.1:6767"),
}));

describe("runSendCommand finish notification", () => {
  const originalAgentId = process.env.PASEO_AGENT_ID;

  beforeEach(() => {
    sendDaemonAgents.clear();
    sendAgentMessage.mockClear();
    sendFetchAgent.mockClear();
    sendClose.mockClear();
    delete process.env.PASEO_AGENT_ID;
  });

  afterEach(() => {
    if (originalAgentId === undefined) {
      delete process.env.PASEO_AGENT_ID;
    } else {
      process.env.PASEO_AGENT_ID = originalAgentId;
    }
  });

  async function sendNoWait(options: Omit<AgentSendOptions, "daemonTarget"> = {}) {
    return runSendCommand(
      "agent-1",
      "do the thing",
      { wait: false, daemonTarget, ...options },
      {} as never,
    );
  }

  it("passes notifyOnFinish true when the caller resolves on this daemon", async () => {
    process.env.PASEO_AGENT_ID = "parent-agent";
    sendDaemonAgents.add("parent-agent");

    await sendNoWait();

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      "agent-1",
      "do the thing",
      expect.objectContaining({ sourceAgentId: "parent-agent", notifyOnFinish: true }),
    );
  });

  it("passes notifyOnFinish false with --no-notify", async () => {
    process.env.PASEO_AGENT_ID = "parent-agent";
    sendDaemonAgents.add("parent-agent");

    await sendNoWait({ notify: false });

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      "agent-1",
      "do the thing",
      expect.objectContaining({ sourceAgentId: "parent-agent", notifyOnFinish: false }),
    );
  });

  it("passes notifyOnFinish false with no caller and skips the caller lookup", async () => {
    await sendNoWait();

    expect(sendFetchAgent).not.toHaveBeenCalled();
    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      "agent-1",
      "do the thing",
      expect.objectContaining({ notifyOnFinish: false }),
    );
    expect(sendAgentMessage.mock.calls[0]?.[2]?.sourceAgentId).toBeUndefined();
  });

  it("keeps provenance but passes notifyOnFinish false when PASEO_AGENT_ID belongs to another daemon", async () => {
    process.env.PASEO_AGENT_ID = "foreign-agent";

    await sendNoWait();

    expect(sendAgentMessage).toHaveBeenCalledTimes(1);
    expect(sendAgentMessage).toHaveBeenCalledWith(
      "agent-1",
      "do the thing",
      expect.objectContaining({ sourceAgentId: "foreign-agent", notifyOnFinish: false }),
    );
  });
});
