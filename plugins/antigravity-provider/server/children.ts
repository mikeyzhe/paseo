import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AcpToolCallSnapshot } from "@getpaseo/plugin/server/acp";
import {
  PROVIDER_CAPABILITIES,
  negotiateProviderCapabilities,
  type ProviderCapability,
  type ProviderConnectRequest,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderTimelineItem,
} from "@getpaseo/plugin/server/provider";

export interface ParsedSubagentInfo {
  typeName: string;
  role: string;
  prompt: string;
  conversationId?: string;
  logUri?: string;
  workspaceUris: string[];
}

interface ChildSessionState {
  sessionId: string;
  parentSessionId: string;
  toolCallId: string;
  title: string;
  description: string;
  cwd: string;
  logPath: string;
  turnId: string;
  emittedStepIndices: Set<number>;
  lastEmittedTextByStep: Map<number, string>;
  status: "running" | "completed" | "failed" | "canceled";
}

interface TranscriptLine {
  step_index?: number;
  type?: string;
  created_at?: string;
  content?: string;
  tool_calls?: Array<{
    name?: string;
    args?: Record<string, unknown>;
  }>;
}

function unquoteJsonString(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed === "string") return parsed.trim();
    } catch {
      return trimmed.slice(1, -1).replace(/\\n/g, "\n").replace(/\\"/g, '"').trim();
    }
  }
  return trimmed;
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return unquoteJsonString(val);
    }
  }
  return "";
}

function stringArrayField(record: Record<string, unknown>, ...keys: string[]): string[] {
  for (const key of keys) {
    const val = record[key];
    if (Array.isArray(val)) {
      const items = val
        .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        .map((item) => unquoteJsonString(item));
      if (items.length > 0) return items;
    }
  }
  return [];
}

function parseInputSpecs(input: unknown): Array<{
  typeName: string;
  role: string;
  prompt: string;
  conversationId?: string;
  logUri?: string;
  workspaceUris: string[];
}> {
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  const record = input as Record<string, unknown>;

  let rawList: unknown[] | null = null;
  if (Array.isArray(record.subagents)) {
    rawList = record.subagents;
  } else if (Array.isArray(record.Subagents)) {
    rawList = record.Subagents;
  } else if (typeof record.Subagents === "string") {
    const rawStr = unquoteJsonString(record.Subagents);
    try {
      const parsed: unknown = JSON.parse(rawStr);
      if (Array.isArray(parsed)) rawList = parsed;
    } catch {
      // fall through
    }
  }

  const parseEntry = (entry: Record<string, unknown>) => {
    const typeName = stringField(entry, "type_name", "TypeName", "typeName", "subAgentType");
    const role = stringField(entry, "role", "Role");
    const prompt = stringField(entry, "initial_prompt", "Prompt", "prompt", "description");
    const conversationId =
      stringField(entry, "conversation_id", "conversationId", "childSessionId") || undefined;
    const logUri = stringField(entry, "log_uri", "logAbsoluteUri", "logUri", "log") || undefined;
    const workspaceUris = stringArrayField(entry, "workspace_uris", "workspaceUris");
    return { typeName, role, prompt, conversationId, logUri, workspaceUris };
  };

  if (rawList && rawList.length > 0) {
    return rawList
      .filter(
        (item): item is Record<string, unknown> =>
          Boolean(item) && typeof item === "object" && !Array.isArray(item),
      )
      .map(parseEntry);
  }

  const single = parseEntry(record);
  if (single.typeName || single.role || single.prompt || single.conversationId) {
    return [single];
  }
  return [];
}

function parseOutputResults(
  output: unknown,
  content?: unknown,
): Array<{
  conversationId?: string;
  logUri?: string;
  workspaceUris: string[];
  typeName?: string;
  role?: string;
  prompt?: string;
}> {
  const results: Array<{
    conversationId?: string;
    logUri?: string;
    workspaceUris: string[];
    typeName?: string;
    role?: string;
    prompt?: string;
  }> = [];

  const inspectObject = (obj: Record<string, unknown>) => {
    if (Array.isArray(obj.subagents)) {
      for (const item of obj.subagents) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          inspectObject(item as Record<string, unknown>);
        }
      }
      return;
    }
    const conversationId =
      stringField(obj, "conversation_id", "conversationId", "childSessionId") || undefined;
    const logUri = stringField(obj, "log_uri", "logAbsoluteUri", "logUri", "log") || undefined;
    const workspaceUris = stringArrayField(obj, "workspace_uris", "workspaceUris");
    const typeName = stringField(obj, "type_name", "TypeName", "typeName") || undefined;
    const role = stringField(obj, "role", "Role") || undefined;
    const prompt = stringField(obj, "initial_prompt", "Prompt", "prompt") || undefined;
    if (conversationId || logUri) {
      results.push({ conversationId, logUri, workspaceUris, typeName, role, prompt });
    }
    if (typeof obj.output === "string") {
      inspectText(obj.output);
    }
    if (typeof obj.text === "string") {
      inspectText(obj.text);
    }
  };

  const inspectText = (text: string) => {
    const blocks = text.match(/\{[\s\S]*?\}/g) ?? [];
    for (const block of blocks) {
      if (!block.includes("conversationId") && !block.includes("conversation_id")) continue;
      try {
        const parsed: unknown = JSON.parse(block);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          inspectObject(parsed as Record<string, unknown>);
        }
      } catch {
        // ignore non-json braces
      }
    }
  };

  const inspectUnknown = (val: unknown) => {
    if (!val) return;
    if (typeof val === "string") {
      inspectText(val);
    } else if (Array.isArray(val)) {
      for (const entry of val) inspectUnknown(entry);
    } else if (typeof val === "object") {
      inspectObject(val as Record<string, unknown>);
    }
  };

  inspectUnknown(output);
  inspectUnknown(content);
  return results;
}

const EMPTY_SUBAGENT_INFO: ParsedSubagentInfo = {
  typeName: "",
  role: "",
  prompt: "",
  workspaceUris: [],
};

function mergeSubagentPair(
  spec: ParsedSubagentInfo = EMPTY_SUBAGENT_INFO,
  out: Partial<ParsedSubagentInfo> = {},
): ParsedSubagentInfo {
  const workspaceUris =
    out.workspaceUris && out.workspaceUris.length > 0 ? out.workspaceUris : spec.workspaceUris;
  return {
    typeName: out.typeName || spec.typeName,
    role: out.role || spec.role,
    prompt: out.prompt || spec.prompt,
    conversationId: out.conversationId ?? spec.conversationId,
    logUri: out.logUri ?? spec.logUri,
    workspaceUris,
  };
}

export function extractSubagentsFromToolCall(
  call: Pick<AcpToolCallSnapshot, "input" | "output" | "content">,
  previousCall?: Pick<AcpToolCallSnapshot, "input" | "output" | "content">,
): ParsedSubagentInfo[] {
  const currentSpecs = parseInputSpecs(call.input);
  let inputSpecs = currentSpecs;
  if (inputSpecs.length === 0 && previousCall) {
    inputSpecs = parseInputSpecs(previousCall.input);
  }
  const outputResults = parseOutputResults(call.output, call.content);

  const count = Math.max(inputSpecs.length, outputResults.length);
  if (count === 0) return [];

  const merged: ParsedSubagentInfo[] = [];
  for (let index = 0; index < count; index += 1) {
    merged.push(mergeSubagentPair(inputSpecs[index] ?? inputSpecs[0], outputResults[index]));
  }
  return merged;
}

export class AntigravityChildrenManager {
  private readonly snapshotsByToolCallId = new Map<string, ParsedSubagentInfo[]>();
  private readonly cwdByParentSession = new Map<string, string>();
  private readonly childrenById = new Map<string, ChildSessionState>();

  recordToolCallSnapshot(toolCallId: string, subagents: ParsedSubagentInfo[]): void {
    if (subagents.length > 0) {
      this.snapshotsByToolCallId.set(toolCallId, subagents);
    }
  }

  noteParentOpen(sessionId: string, cwd: string | undefined): void {
    this.cwdByParentSession.set(sessionId, cwd ?? process.cwd());
  }

  observeTimelineToolCall(
    parentSessionId: string,
    item: Extract<ProviderTimelineItem, { type: "tool_call" }>,
    emit: (event: ProviderEvent) => void,
  ): void {
    if (item.name !== "invoke_subagent") return;
    const parentCwd = this.cwdByParentSession.get(parentSessionId) ?? process.cwd();
    const recorded = this.snapshotsByToolCallId.get(item.id) ?? [];
    let subagents: ParsedSubagentInfo[] = [];
    if (recorded.length > 0) {
      subagents = recorded;
    } else if (item.detail.type === "sub_agent") {
      subagents = [
        {
          typeName: item.detail.subAgentType ?? "",
          role: "",
          prompt: item.detail.description ?? "",
          conversationId: item.detail.childSessionId,
          logUri: item.detail.log,
          workspaceUris: [],
        },
      ];
    }

    for (const sub of subagents) {
      const childId = sub.conversationId?.trim();
      if (!childId) continue;
      let existing = this.childrenById.get(childId);
      const title = sub.role.trim() || sub.typeName.trim() || childId;
      const description = sub.prompt.trim();
      const childCwd = resolveWorkspacePath(sub.workspaceUris[0], parentCwd) ?? parentCwd;
      const logPath =
        resolveFileUriPath(sub.logUri, parentCwd) ?? defaultTranscriptPath(childId, parentCwd);
      if (!existing) {
        existing = {
          sessionId: childId,
          parentSessionId,
          toolCallId: item.id,
          title,
          description,
          cwd: childCwd,
          logPath,
          turnId: `${childId}:turn`,
          emittedStepIndices: new Set(),
          lastEmittedTextByStep: new Map(),
          status: "running",
        };
        this.childrenById.set(childId, existing);
        emit({
          type: "session.opened",
          sessionId: childId,
          parentSessionId,
          toolCallId: item.id,
          capabilities: [],
          restoration: "parent",
          cwd: childCwd,
          title,
          description: description || undefined,
        });
      }
      if (item.status === "failed") {
        this.settleChild(existing, "failed", emit);
      } else if (item.status === "canceled") {
        this.settleChild(existing, "canceled", emit);
      } else {
        void this.syncTranscript(existing, emit);
      }
    }
  }

  async finishParentTurn(
    parentSessionId: string,
    state: "completed" | "failed" | "canceled",
    emit: (event: ProviderEvent) => void,
  ): Promise<void> {
    const active = [...this.childrenById.values()].filter(
      (child) => child.parentSessionId === parentSessionId && child.status === "running",
    );
    await Promise.all(
      active.map(async (child) => {
        await this.syncTranscript(child, emit);
        this.settleChild(child, state, emit);
      }),
    );
  }

  closeParent(parentSessionId: string, emit: (event: ProviderEvent) => void): void {
    this.cwdByParentSession.delete(parentSessionId);
    for (const [childId, child] of this.childrenById) {
      if (child.parentSessionId !== parentSessionId) continue;
      if (child.status === "running") {
        this.settleChild(child, "canceled", emit);
      }
      emit({ type: "session.closed", sessionId: child.sessionId });
      this.childrenById.delete(childId);
    }
  }

  closeAll(emit: (event: ProviderEvent) => void): void {
    for (const parentId of this.cwdByParentSession.keys()) {
      this.closeParent(parentId, emit);
    }
    this.snapshotsByToolCallId.clear();
  }

  private settleChild(
    child: ChildSessionState,
    state: "completed" | "failed" | "canceled",
    emit: (event: ProviderEvent) => void,
  ): void {
    if (child.status === state) return;
    child.status = state;
    emit({
      type: "session.turn",
      sessionId: child.sessionId,
      turnId: child.turnId,
      state,
    });
  }

  private async syncTranscript(
    child: ChildSessionState,
    emit: (event: ProviderEvent) => void,
  ): Promise<void> {
    if (!child.logPath) return;
    let raw: string;
    try {
      raw = await readFile(child.logPath, "utf8");
    } catch {
      return;
    }
    const lines = raw.split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      let parsed: TranscriptLine;
      try {
        parsed = JSON.parse(trimmed) as TranscriptLine;
      } catch {
        continue;
      }
      if (parsed.type !== "PLANNER_RESPONSE" || typeof parsed.step_index !== "number") continue;
      const stepIndex = parsed.step_index;
      const text = extractPlannerOutput(parsed);
      if (!text) continue;
      const previous = child.lastEmittedTextByStep.get(stepIndex);
      if (previous === text && child.emittedStepIndices.has(stepIndex)) continue;
      child.emittedStepIndices.add(stepIndex);
      child.lastEmittedTextByStep.set(stepIndex, text);
      const itemId = `${child.sessionId}:${stepIndex}`;
      emit({
        type: "timeline.item",
        sessionId: child.sessionId,
        timestamp: parsed.created_at,
        item: {
          type: "assistant_message",
          id: itemId,
          messageId: itemId,
          text,
        },
      });
    }
  }
}

export function wrapAntigravityConnection(
  innerPromise: Promise<ProviderConnection>,
  request: ProviderConnectRequest,
  children: AntigravityChildrenManager,
): Promise<ProviderConnection> {
  const offersSubsession = request.capabilities.includes("session.subsession");
  return innerPromise.then((inner) => {
    const capabilities: readonly ProviderCapability[] = negotiateProviderCapabilities(
      request.capabilities,
      PROVIDER_CAPABILITIES.filter(
        (cap) =>
          (offersSubsession && cap === "session.subsession") || inner.capabilities.includes(cap),
      ),
    );
    const listeners = new Set<(event: ProviderEvent) => void>();
    const emit = (event: ProviderEvent) => {
      for (const listener of listeners) listener(event);
    };

    inner.onEvent((rawEvent) => {
      let event = rawEvent;
      if (
        event.type === "session.opened" &&
        !event.parentSessionId &&
        offersSubsession &&
        !event.capabilities.includes("session.subsession")
      ) {
        event = {
          ...event,
          capabilities,
        };
      }
      emit(event);
      if (event.type === "timeline.item" && event.item.type === "tool_call") {
        children.observeTimelineToolCall(event.sessionId, event.item, emit);
      } else if (
        event.type === "session.turn" &&
        (event.state === "completed" || event.state === "failed" || event.state === "canceled")
      ) {
        void children.finishParentTurn(event.sessionId, event.state, emit);
      } else if (event.type === "session.closed") {
        children.closeParent(event.sessionId, emit);
      }
    });

    return {
      ...inner,
      capabilities,
      onEvent(listener: (event: ProviderEvent) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      async send(input: ProviderInput) {
        if (input.type === "session.open") {
          children.noteParentOpen(input.sessionId, input.config.cwd);
        }
        return inner.send(input);
      },
      async close() {
        children.closeAll(emit);
        return inner.close();
      },
    };
  });
}

function extractPlannerOutput(step: TranscriptLine): string {
  if (typeof step.content === "string" && step.content.trim().length > 0) {
    return step.content.trim();
  }
  if (!Array.isArray(step.tool_calls)) return "";
  for (const call of step.tool_calls) {
    if (call?.name !== "send_message" || !call.args) continue;
    const rawMessage = call.args.Message;
    if (typeof rawMessage !== "string" || rawMessage.trim().length === 0) continue;
    const unquoted = unquoteJsonString(rawMessage.trim());
    if (unquoted.length > 0) return unquoted;
  }
  return "";
}

function resolveFileUriPath(uri: string | undefined, cwd: string): string | undefined {
  const raw = uri?.trim();
  if (!raw) return undefined;
  const home = homeFromCwd(cwd) ?? os.homedir();
  const trimmed = raw.replaceAll("<HOME>", home).replaceAll("<WORKSPACE>", cwd);
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return undefined;
    }
  }
  if (path.isAbsolute(trimmed)) return trimmed;
  return undefined;
}

function resolveWorkspacePath(uri: string | undefined, cwd: string): string | undefined {
  return resolveFileUriPath(uri, cwd);
}

function defaultTranscriptPath(conversationId: string, cwd: string): string {
  const home = homeFromCwd(cwd) ?? os.homedir();
  return path.join(
    home,
    ".gemini",
    "antigravity-cli",
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function homeFromCwd(cwd: string): string | undefined {
  const parts = cwd.split(path.sep).filter(Boolean);
  if (parts.length >= 2 && (parts[0] === "Users" || parts[0] === "home")) {
    return path.join(path.sep, parts[0], parts[1]);
  }
  return undefined;
}
