import type {
  ProviderEvent,
  ProviderInput,
  ProviderLaunch,
  ProviderPersistence,
  ProviderSessionConfig,
  ProviderConfigChanges,
  ProviderPrompt,
  ProviderPermissionResponse,
  ProviderMcpServerConfig,
  ProviderCatalog,
  ProviderToolCallDetail,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import type { z } from "zod";
import { MspConnection, commandId, type Notification } from "./connection.js";
import { MuseError, actionableError, isMuseRuntimeFault } from "./errors.js";
import { withServeModel } from "./options.js";
import { Timeline, todoItem } from "./timeline.js";
import { modes, efforts, presentCatalog } from "./catalog.js";
import {
  pendingSchema,
  itemNotificationSchema,
  approvalResolvedSchema,
  usageSchema,
  ackSchema,
  gapSchema,
  catalogSchema,
  approvalModeSchema,
  approvalSchema,
  deltaSchema,
  effortSchema,
  notificationSchema,
  persistenceSchema,
  promptResultSchema,
  sessionSchema,
  turnSchema,
  tokenUsageSchema,
  contextUsageSchema,
  type WireItem,
  type WireApproval,
} from "./wire.js";
import type { SessionMcpServerConfig, TurnStartParams } from "./msp.js";

import { Children } from "./children.js";
import { Recovery } from "./recovery.js";
import { Questions } from "./questions.js";
import { Commands } from "./commands.js";

function tokenUsage(input: unknown): ProviderUsage {
  const { cumulative, usage } = tokenUsageSchema.parse(input);
  return {
    inputTokens: cumulative.promptTokens,
    outputTokens: cumulative.outputTokens,
    cachedInputTokens: cumulative.cacheReadTokens ?? usage?.cachedTokens,
    totalCostUsd: cumulative.cost?.partial === false ? cumulative.cost.usd : undefined,
  };
}

interface SessionOptions {
  serveArgs: string[];
  id: string;
  config: ProviderSessionConfig;
  launch: ProviderLaunch;
  emit(event: ProviderEvent): void;
  capabilities: readonly string[];
}

interface Live {
  nativeId: string;
  timeline: Timeline;
  children: Children;
  questions: Questions;
  commands: Commands;
  recovery: Recovery;
}

export class Session {
  private host: MspConnection;
  private liveState: Live | undefined;
  private providerId: string | undefined;
  // HOTFIX (2026-10-05, fleet-local): Muse #79 — in-memory gap-recovery
  // cursor only (upstream #6159 deleted the persisted Session cursor; nothing
  // here is persisted). Kept current in the notify path and used by
  // host-replacement recovery. Remove when Paseo ships a fix.
  private cursor: string | undefined;
  private config: ProviderSessionConfig;
  private catalog: ProviderCatalog = { models: [], modes };
  private readonly approvals = new Map<string, WireApproval>();
  private readonly messages = new Map<string, string>();
  // commandId → the user's own words for that prompt (see Timeline's echoText):
  // the exact text the daemon must echo so HomeTool's user-echo envelope match
  // stamps client_send_id/provenance onto the turn card.
  private readonly echoTexts = new Map<string, string>();
  private readonly turns = new Map<string, "queued" | "active" | "completed">();
  // Host-initiated turns seen inside a replay batch (open-drain or gap
  // backfill) whose terminal has not appeared yet. They surface via
  // flushHostTurns() only if still open when the outermost batch drains, so a
  // past started+completed pair never resurrects a run.
  private readonly pendingHostTurns = new Set<string>();
  private replayDepth = 0;
  private notifications: Promise<void> = Promise.resolve();
  private readonly buffered: Notification[] = [];
  private opening = true;
  private closing = false;
  private systemPromptPending = true;
  private lastUsage: ProviderUsage = {};
  // HOTFIX (2026-10-05, fleet-local): Muse #79 — loop guards for host-
  // replacement recovery: at most one recovery per session per 5 minutes and at
  // most one fault resubmit per clientMessageId, so a persistently poisoned
  // workspace surfaces its original error instead of looping. Remove when Paseo
  // ships a fix.
  private static readonly FAULT_RECOVERY_COOLDOWN_MS = 5 * 60 * 1000;
  private lastFaultRecoveryAt = 0;
  private readonly resubmittedMessageIds = new Set<string>();
  private readonly hostOptions: {
    launch: ProviderLaunch;
    wrap?: ProviderSessionConfig["wrap"];
    cwd?: string;
    serveArgs?: string[];
  };
  private interruptCompletion: {
    turnId: string;
    resolve(): void;
    reject(error: Error): void;
  } | null = null;

  constructor(private readonly options: SessionOptions) {
    this.config = options.config;
    this.hostOptions = {
      launch: { ...options.launch, env: { ...options.launch.env, ...options.config.env } },
      wrap: options.config.wrap,
      cwd: options.config.cwd,
      serveArgs: options.serveArgs,
    };
    this.host = this.spawnHost();
  }

  // HOTFIX (2026-10-05, fleet-local): Muse #79 — spawn and wire one host
  // process; shared by the constructor and fault recovery so a replacement
  // host gets identical listeners and launch options. Remove when Paseo ships
  // a fix.
  private spawnHost(): MspConnection {
    const host = new MspConnection(this.hostOptions);
    host.onNotification((notification) => {
      // Drop late notifications from a host that has since been replaced.
      if (this.host !== host) return;
      if (this.opening) this.buffered.push(notification);
      else this.enqueue(notification);
    });
    host.onExit((error) => {
      if (this.host !== host) return;
      if (!this.opening && !this.closing) this.runtimeFailed(error);
    });
    return host;
  }

  async open(input: Extract<ProviderInput, { type: "session.open" }>): Promise<void> {
    await this.host.initialize();
    let response;
    if (input.persistence) {
      if (input.persistence.version !== 1)
        throw new MuseError("invalidPersistence", "Unsupported Muse persistence version");
      const saved = persistenceSchema.parse(input.persistence.data);
      for (const [key, text] of Object.entries(saved.echoTexts ?? {}))
        this.echoTexts.set(key, text);
      // Upstream #6159: open-resume carries no persisted cursor; gap
      // recovery cursors stay in memory (this.cursor) only.
      response = await this.resumeSession(saved.sessionId, undefined);
      this.config = {
        ...this.config,
        model: this.config.model ?? saved.model,
        thinkingOption: this.config.thinkingOption ?? saved.thinkingOption,
      };
    } else {
      response = await this.host.command(
        "session/start",
        {
          workspaceRoot: this.config.cwd,
          modelId: this.config.model,
          approvalMode: approvalModeSchema.parse(this.config.mode ?? "onRequest"),
          config: this.mcpServersParam(),
        },
        sessionSchema,
      );
    }
    if (!response.viewCursor)
      throw new MuseError(
        "emptyViewCursor",
        "Muse returned an empty resume viewCursor; this session cannot be watched.",
      );
    const configured = this.adoptSession(response);
    if (input.persistence) await this.restoreControls(response.session.sessionId, configured);
    this.options.emit({
      type: "session.opened",
      requestId: input.requestId,
      sessionId: this.options.id,
      cwd: this.config.cwd,
      restoration: "core",
      capabilities: this.options.capabilities,
      persistence: this.persistence(),
    });
    if (input.history === "replay" && response.history?.mode === "inline") {
      if (!response.history.items)
        throw new MuseError("invalidHistory", "Muse inline history has no items");
      for (const item of response.history.items) await this.fold(item);
    }
    await this.restorePending(response.pendingRequests);
    // Inline history precedes suffix events; replayed turn terminals do not own a fresh run.
    this.opening = false;
    await this.drainBuffered();
    await this.readCatalog();
    await this.live().commands.refresh();
    this.publishPersistence();
    this.publishConfig();
    this.options.emit({
      type: "session.ready",
      requestId: input.requestId,
      sessionId: this.options.id,
    });
  }

  private live(): Live {
    if (!this.liveState) throw new MuseError("sessionNotOpen", "Muse session is not open");
    return this.liveState;
  }

  private mcpServersParam(): { mcpServers: Record<string, SessionMcpServerConfig> } {
    return {
      mcpServers: Object.fromEntries(
        Object.entries(this.config.mcpServers).map(([id, server]) => [id, mcpServer(server)]),
      ),
    };
  }

  // HOTFIX (2026-10-05, fleet-local): Muse #79 — open()'s session/resume
  // branch extracted so host-replacement recovery resumes with exactly the
  // same params (sessionId + latest cursor + config.mcpServers). Remove when
  // Paseo ships a fix.
  private async resumeSession(
    sessionId: string,
    cursor: string | undefined,
  ): Promise<z.infer<typeof sessionSchema>> {
    return this.host.command(
      "session/resume",
      { sessionId, cursor, config: this.mcpServersParam() },
      sessionSchema,
      // Large preserved histories can take several minutes to load. Keep
      // other RPC deadlines short; only resume gets this bounded budget.
      300_000,
    );
  }

  // HOTFIX (2026-10-05, fleet-local): Muse #79 — open()'s liveState wiring
  // extracted so a replacement host re-adopts the session with identical
  // children/timeline/questions/commands/recovery listeners. Remove when Paseo
  // ships a fix.
  private adoptSession(
    response: z.infer<typeof sessionSchema>,
  ): Pick<ProviderSessionConfig, "model" | "mode"> {
    const nativeId = response.session.sessionId;
    this.liveState = {
      nativeId,
      children: new Children(this.host, this.options.id, this.config.cwd, this.options.emit),
      timeline: new Timeline(
        this.host,
        nativeId,
        this.options.id,
        this.options.emit,
        (messageCommandId) => this.messages.get(messageCommandId),
        (messageCommandId) => this.echoTexts.get(messageCommandId),
      ),
      questions: new Questions(this.host, nativeId, this.options.id, this.options.emit),
      commands: new Commands(this.host, nativeId, this.options.id, this.options.emit),
      recovery: new Recovery(
        this.host,
        nativeId,
        response.viewCursor,
        (event) => this.notify(event),
        () => {
          this.notifications = this.notifications
            .then(async () => {
              const live = this.live();
              await this.backfillReplay();
              return live.children.refresh();
            })
            .catch((error: unknown) => this.repairFailed(error));
        },
      ),
    };
    this.providerId = response.session.providerId ?? undefined;
    const configured = { model: this.config.model, mode: this.config.mode };
    this.cursor = response.viewCursor;
    this.config = {
      ...this.config,
      model: response.session.modelId ?? this.config.model,
      mode: response.session.approvalMode?.mode ?? this.config.mode ?? "onRequest",
    };
    return configured;
  }

  // session/resume takes no model or approval mode, and Muse can reload a session on its defaults.
  private async restoreControls(
    sessionId: string,
    configured: Pick<ProviderSessionConfig, "model" | "mode">,
  ): Promise<void> {
    if (configured.model && configured.model !== this.config.model) {
      await this.host.command(
        "session/setModel",
        { sessionId, model: { providerId: this.providerId, modelId: configured.model } },
        ackSchema,
      );
      this.config = { ...this.config, model: configured.model };
    }
    if (configured.mode && configured.mode !== this.config.mode) {
      const mode = approvalModeSchema.parse(configured.mode);
      await this.host.command("session/setApprovalMode", { sessionId, mode }, ackSchema);
      this.config = { ...this.config, mode };
    }
  }

  // HOTFIX (2026-10-05, fleet-local): Muse #79 — replace a runtime-faulted
  // `muse serve` process (event-log/MCP-audit poisoning is per-process, the
  // on-disk session stays healthy): close the host tolerating errors, spawn a
  // fresh one with the same launch options, initialize, session/resume the
  // saved sessionId at the latest cursor, and re-wire liveState exactly as
  // open() does. Returns false (caller surfaces the original error unchanged)
  // when closing, when the 5-minute loop guard trips, or when the swap itself
  // fails. Remove when Paseo ships a fix.
  private async recoverRuntimeFault(faultError: unknown, willResubmit: boolean): Promise<boolean> {
    if (this.closing || !this.liveState) return false;
    const now = Date.now();
    if (now - this.lastFaultRecoveryAt < Session.FAULT_RECOVERY_COOLDOWN_MS) return false;
    this.lastFaultRecoveryAt = now;
    const faultMessage = faultError instanceof Error ? faultError.message : String(faultError);
    const live = this.live();
    const sessionId = live.nativeId;
    this.opening = true;
    try {
      live.recovery.close();
      live.children.stop();
      // Drain in-flight notification handling first so the faulting terminal
      // itself advances this.cursor before it is captured below.
      await this.notifications;
      const cursor = this.cursor;
      try {
        await this.host.close();
      } catch {
        /* Tolerate errors closing the faulted host. */
      }
      this.host = this.spawnHost();
      await this.host.initialize();
      const response = await this.resumeSession(sessionId, cursor);
      if (!response.viewCursor)
        throw new MuseError(
          "emptyViewCursor",
          "Muse returned an empty resume viewCursor; this session cannot be watched.",
        );
      const configured = this.adoptSession(response);
      // Post-adopt steps are best-effort: the session already recovered, so a
      // failure here must not report the recovery itself as failed.
      const benign = (step: string) => (error: unknown) => {
        process.stderr.write(
          `[muse-provider HOTFIX #79] post-recovery ${step} failed (session ${sessionId} already resumed): ${
            error instanceof Error ? error.message : String(error)
          }\n`,
        );
      };
      await this.restoreControls(sessionId, configured).catch(benign("restoreControls"));
      await this.restorePending(response.pendingRequests).catch(benign("restorePending"));
      this.opening = false;
      await this.drainBuffered();
      await this.live().commands.refresh().catch(benign("commands.refresh"));
      this.publishPersistence();
      process.stderr.write(
        `[muse-provider HOTFIX #79] runtime fault "${faultMessage.slice(0, 120)}" → fresh muse serve, session ${sessionId} resumed (resubmit=${willResubmit ? "yes" : "no"})\n`,
      );
      return true;
    } catch (error) {
      this.buffered.length = 0;
      this.opening = false;
      process.stderr.write(
        `[muse-provider HOTFIX #79] runtime fault recovery failed for session ${sessionId}: ${
          error instanceof Error ? error.message : String(error)
        }\n`,
      );
      // Single surfacing with the original error (kind preserved): the prompt
      // path rethrows it itself, so only the detached terminal path — which
      // has no caller to surface — marks the session failed here.
      if (!willResubmit && !this.closing) this.runtimeFailed(faultError);
      return false;
    }
  }

  private async restorePending(
    pointers: z.infer<typeof sessionSchema>["pendingRequests"],
  ): Promise<void> {
    if (!pointers.some((pending) => ["approval", "userInput"].includes(pending.kind))) return;
    const pending = await this.host.request(
      "approval/listPending",
      { sessionId: this.live().nativeId },
      pendingSchema,
    );
    for (const approval of pending.approvals) await this.permission(approval);
    for (const question of pending.userInputs) this.live().questions.requested(question);
  }
  private async readCatalog(): Promise<void> {
    this.catalog = presentCatalog(
      await this.host.request("model/list", { sessionId: this.live().nativeId }, catalogSchema),
    );
    const model = this.config.model ?? this.catalog.defaultModel;
    const selected = this.catalog.models.find((entry) => entry.id === model);
    this.config = {
      ...this.config,
      model,
      thinkingOption: this.config.thinkingOption ?? selected?.defaultThinkingOptionId,
    };
  }

  async prompt(prompt: ProviderPrompt): Promise<void> {
    if (await this.live().commands.compact(prompt)) return;
    const id = commandId();
    const { input, text } = this.turnInput(prompt);
    this.messages.set(id, prompt.clientMessageId);
    this.echoTexts.set(id, text.join("\n"));
    const params: TurnStartParams = {
      commandId: id,
      sessionId: this.live().nativeId,
      input,
      displayText: text.join("\n"),
      ifBusy: prompt.delivery === "steer" ? "steer" : "queue",
      reasoningEffort: this.config.thinkingOption
        ? effortSchema.parse(this.config.thinkingOption)
        : undefined,
    };
    // HOTFIX (2026-10-05, fleet-local): Muse #79 — a turn/start rejected with
    // an event-log/MCP-audit fault means the host process is poisoned: replace
    // it (session/resume re-establishes state) and resubmit the same
    // turn/start once. Any second fault, a used resubmit, or a blocked
    // recovery surfaces the original error unchanged. Remove when Paseo ships
    // a fix.
    let response: z.infer<typeof promptResultSchema>;
    try {
      response = await this.host.command("turn/start", params, promptResultSchema);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        !isMuseRuntimeFault(message) ||
        this.resubmittedMessageIds.has(prompt.clientMessageId) ||
        !(await this.recoverRuntimeFault(error, true))
      )
        throw error;
      this.resubmittedMessageIds.add(prompt.clientMessageId);
      // Resubmit with a FRESH commandId: real Muse serves a value-identical
      // same-commandId turn/start as a replay of its recorded result (verified
      // against `muse serve` 1.4.2 in an isolated sandbox: the recorded result
      // returns with no new view events), so a command whose intake landed
      // before an MCP-audit fault would re-serve that fault instead of
      // retrying. Event-log faults never recorded intake (the append itself
      // failed), so a fresh id retries there too. The fresh id maps to the
      // original clientMessageId so turn notifications and user-echo identity
      // stay correct.
      const resubmitId = commandId();
      this.messages.set(resubmitId, prompt.clientMessageId);
      this.echoTexts.set(resubmitId, text.join("\n"));
      response = await this.host.command(
        "turn/start",
        { ...params, commandId: resubmitId },
        promptResultSchema,
      );
    }
    this.systemPromptPending = false;
    // Track every turn Muse admits for us — started, queued, or steered. A queued
    // turn's terminal (or its unqueued/retracted reclaim) must still reach the
    // daemon, or the daemon-side run bound to it never settles.
    if (this.turns.get(response.turnId) !== "completed")
      this.turns.set(response.turnId, response.disposition === "queued" ? "queued" : "active");
    this.live().recovery.activity(undefined, this.unfinishedTurnIds().length > 0);
    const type = response.disposition === "steered" ? "steer" : "turn";
    this.options.emit({
      type: "session.prompt_result",
      sessionId: this.options.id,
      clientMessageId: prompt.clientMessageId,
      result: { type, turnId: response.turnId },
    });
  }
  private turnInput(prompt: ProviderPrompt): {
    input: TurnStartParams["input"];
    text: string[];
  } {
    const input: TurnStartParams["input"] = [];
    const text: string[] = [];
    if (this.systemPromptPending && this.config.systemPrompt)
      input.push({
        type: "text",
        text: `<system_instructions>\n${this.config.systemPrompt}\n</system_instructions>`,
      });
    if (prompt.input.type === "command") {
      input.push(this.live().commands.input(prompt.input));
      text.push(
        `/${prompt.input.name}${prompt.input.arguments ? ` ${prompt.input.arguments}` : ""}`,
      );
      return { input, text };
    }
    for (const part of prompt.input.content) {
      if (part.type === "text") {
        input.push({ type: "text", text: part.text });
        text.push(part.text);
      } else if (part.type === "image")
        input.push({ type: "image", base64Data: part.data, mediaType: part.mimeType });
      else if (part.type === "uploaded_file") {
        // Muse has no file part: pass the same reference text every builtin
        // provider renders for uploaded_file
        // (packages/server/src/server/agent/prompt-attachments.ts) so the
        // agent can read the file at its path. Nothing is written to disk.
        if (!part.path)
          throw new MuseError(
            "unsupported",
            `Muse cannot attach uploaded file "${part.fileName}": it has no path on disk`,
          );
        const reference = [
          `Uploaded file: ${part.fileName}`,
          `Path: ${part.path}`,
          `MIME: ${part.mimeType}`,
          `Size: ${part.size} bytes`,
        ].join("\n");
        // The reference is model input ONLY: displayText stays the user's own
        // words (2026-10-06 live bug, Muse2 run_123b0b4b turn:2015 — the
        // reference leaked into displayText and the card showed
        // "…still there[Image #1]Uploaded file: …"). Images have never
        // contributed to displayText here; files match that behaviour.
        input.push({ type: "text", text: reference });
      } else throw new MuseError("unsupported", `Muse does not support ${part.type} attachments`);
    }
    return { input, text };
  }
  async configure(changes: ProviderConfigChanges): Promise<void> {
    if (changes.model !== undefined) {
      if (!changes.model) throw new MuseError("invalidModel", "Choose a Muse model");
      await this.host.command(
        "session/setModel",
        {
          sessionId: this.live().nativeId,
          model: { providerId: this.providerId, modelId: changes.model },
        },
        ackSchema,
      );
      this.config = { ...this.config, model: changes.model };
      // Keep future host spawns (fault recovery, daemon restart) on the new
      // model — otherwise the next reattach re-stamps metadata with the stale
      // host default. No respawn here: setModel already moved the live session.
      this.hostOptions.serveArgs = withServeModel(
        this.hostOptions.serveArgs ?? this.options.serveArgs,
        changes.model,
      );
    }
    // Muse receives configured thinking effort on each turn/start, rather than a session mutation.
    if (changes.thinkingOption !== undefined) {
      const thinkingOption =
        changes.thinkingOption === null ? undefined : effortSchema.parse(changes.thinkingOption);
      this.config = { ...this.config, thinkingOption };
    }
    if (changes.mode !== undefined) {
      const mode = approvalModeSchema.parse(changes.mode ?? "onRequest");
      await this.host.command(
        "session/setApprovalMode",
        { sessionId: this.live().nativeId, mode },
        ackSchema,
      );
      this.config = { ...this.config, mode };
    }
    this.publishConfig();
    this.publishPersistence();
  }
  async answer(permissionId: string, response: ProviderPermissionResponse): Promise<void> {
    if (await this.live().questions.answer(permissionId, response)) return;
    const approval = this.approvals.get(permissionId);
    if (!approval)
      throw new MuseError("approvalNotFound", "This Muse approval is no longer pending");
    const choice = response.selectedActionId
      ? approval.availableChoices.find(
          (candidate) => candidate.choiceId === response.selectedActionId,
        )
      : (approval.availableChoices.find((candidate) =>
          response.behavior === "allow"
            ? candidate.decision === "approved" && candidate.scope === "once"
            : candidate.decision === "denied" && candidate.scope === "once",
        ) ??
        (response.behavior === "deny"
          ? approval.availableChoices.find(
              (candidate) => candidate.decision === "abort" && candidate.scope === "once",
            )
          : undefined));
    if (!choice)
      throw new MuseError(
        "invalidApprovalChoice",
        "Choose one of Muse's available approval actions",
      );
    await this.decide(approval, choice.choiceId);
  }
  private async decide(approval: WireApproval, choiceId: string): Promise<void> {
    await this.host.command(
      "approval/decide",
      {
        sessionId: this.live().nativeId,
        approvalId: approval.approvalId,
        choiceId,
        requirementId: approval.currentRequirementId,
      },
      ackSchema,
    );
  }
  async readUsage() {
    return this.host.request("usage/read", {}, usageSchema);
  }
  async interrupt(turnId?: string): Promise<void> {
    // Prefer the daemon-supplied turnId so the interrupt reaches the exact turn
    // the daemon is canceling, even when this session never tracked it (a busy
    // or queued Muse left it untracked). Without one, target the latest turn
    // that actually started running.
    const target = turnId ?? this.runningTurnIds().at(-1);
    if (!target) return;
    let timer: ReturnType<typeof setTimeout>;
    const completion = new Promise<void>((resolve, reject) => {
      this.interruptCompletion = { turnId: target, resolve, reject };
      timer = setTimeout(() => {
        this.runtimeFailed(
          new MuseError(
            "interruptTimeout",
            "Muse did not confirm cancellation within 10000ms. Reopen the session before sending another prompt.",
          ),
        );
        void this.host.close();
      }, 10000);
    });
    try {
      await Promise.all([
        this.host.command(
          "turn/interrupt",
          { sessionId: this.live().nativeId, turnId: target },
          ackSchema,
        ),
        completion,
      ]);
    } finally {
      clearTimeout(timer!);
      this.interruptCompletion = null;
    }
  }
  async close(): Promise<void> {
    this.closing = true;
    if (this.liveState) {
      this.live().recovery.close();
      this.live().children.stop();
    }
    await this.host.close();
    await this.notifications;
    if (this.liveState) this.live().children.close();
  }
  private enqueue(notification: Notification): void {
    this.notifications = this.notifications
      .then(() => this.notify(notification))
      .catch((error: unknown) => this.runtimeFailed(error));
  }
  // The silence repair is best effort: the live view still delivers, so a failed page waits for the
  // next silence instead of failing the session. Host death reaches runtimeFailed through onExit.
  private repairFailed(error: unknown): void {
    process.stderr.write(
      `Muse silence repair failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    this.live().recovery.activity(undefined, this.unfinishedTurnIds().length > 0);
  }
  // Notifications buffered while opening can replay turns that already started
  // AND finished in the past. Host-initiated turns inside the batch stay
  // pending until the drain completes; only a still-open turn surfaces.
  private async drainBuffered(): Promise<void> {
    this.replayDepth++;
    try {
      for (const notification of this.buffered) this.enqueue(notification);
      this.buffered.length = 0;
      await this.notifications;
    } finally {
      this.replayDepth--;
      this.flushHostTurns();
    }
  }
  // Same rule as drainBuffered for gap backfill, which replays retained view
  // events (a backfill nested inside an open-drain flushes only with the outer
  // batch, via the depth counter).
  private async backfillReplay(after?: string): Promise<void> {
    this.replayDepth++;
    try {
      await this.live().recovery.backfill(after);
    } finally {
      this.replayDepth--;
      this.flushHostTurns();
    }
  }
  private flushHostTurns(): void {
    if (this.replayDepth > 0) return;
    for (const turnId of this.pendingHostTurns) {
      this.pendingHostTurns.delete(turnId);
      if (this.turns.has(turnId)) continue;
      this.turns.set(turnId, "active");
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId,
        state: "started",
      });
    }
  }
  private runtimeFailed(error: unknown): void {
    this.live().recovery.close();
    this.live().children.stop();
    this.options.emit({
      type: "session.runtime_failed",
      sessionId: this.options.id,
      error: actionableError(error, this.options.launch),
    });
    const interrupt = this.interruptCompletion;
    if (interrupt) interrupt.reject(error instanceof Error ? error : new Error(String(error)));
  }
  private async notify(notification: Notification): Promise<void> {
    const envelope = notificationSchema.parse(notification.params);
    if (envelope.sessionId && envelope.sessionId !== this.live().nativeId) {
      await this.live().children.notify(envelope.sessionId, notification);
      return;
    }
    await this.processNotification(notification);
    // A projected subagent event carries the child's view cursor, which this session's view rejects.
    const cursor = envelope.subagentOrigin === undefined ? envelope.viewCursor : undefined;
    this.live().recovery.activity(cursor, this.unfinishedTurnIds().length > 0);
    if (cursor) {
      this.cursor = cursor;
      this.publishPersistence();
    }
  }
  private async processNotification(notification: Notification): Promise<void> {
    switch (notification.method) {
      case "view/gap":
        // The gap lower bound remains authoritative even if a later live event arrived first.
        await this.backfillReplay(gapSchema.parse(notification.params).after);
        break;
      case "userInput/requested":
        this.live().questions.requested(notification.params);
        break;
      case "userInput/settled":
        this.live().questions.resolved(notification.params);
        break;
      case "session/todoListChanged":
        this.options.emit({
          type: "timeline.item",
          sessionId: this.options.id,
          item: todoItem(notification.params),
        });
        break;
      case "skill/changed":
        await this.refreshCommandsBestEffort();
        break;
      case "item/started":
      case "item/updated":
      case "item/completed": {
        const params = itemNotificationSchema.parse(notification.params);
        await this.fold(params.item);
        break;
      }
      case "item/delta":
        this.live().timeline.delta(deltaSchema.parse(notification.params));
        break;
      case "approval/requested":
      case "approval/updated":
        await this.permission(approvalSchema.parse(notification.params));
        break;
      case "approval/resolved": {
        const params = approvalResolvedSchema.parse(notification.params);
        this.approvals.delete(params.approvalId);
        this.options.emit({
          type: "session.permission_resolved",
          sessionId: this.options.id,
          permissionId: params.approvalId,
        });
        break;
      }
      case "turn/started":
        this.startTurn(notification.params);
        break;
      case "turn/completed":
        this.completeTurn(notification.params);
        break;
      case "turn/unqueued":
      case "turn/retracted":
        this.cancelTrackedTurn(notification.params);
        break;
      case "session/tokenUsage":
        this.updateUsage(tokenUsage(notification.params));
        break;
      case "session/contextUsage": {
        const params = contextUsageSchema.parse(notification.params);
        this.updateUsage({
          contextWindowUsedTokens: params.usedTokens,
          contextWindowMaxTokens: params.windowTokens,
        });
        break;
      }
    }
  }
  private updateUsage(update: ProviderUsage): void {
    this.lastUsage = { ...this.lastUsage, ...update };
    this.options.emit({ type: "session.usage", sessionId: this.options.id, usage: this.lastUsage });
  }
  // Cosmetic catalog refresh, same best-effort rule as child
  // drill-down reads: a slow or failed skill/list must not kill the parent
  // session. The next skill/changed retries naturally.
  private async refreshCommandsBestEffort(): Promise<void> {
    try {
      await this.live().commands.refresh();
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 120);
      process.stderr.write(
        `[muse-provider] skill/changed refresh failed: ${message} — catalog unchanged\n`,
      );
    }
  }
  private startTurn(input: unknown): void {
    const params = turnSchema.parse(input);
    if (
      params.commandId &&
      this.messages.has(params.commandId) &&
      this.turns.get(params.turnId) !== "completed"
    ) {
      this.turns.set(params.turnId, "active");
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: params.turnId,
        state: "started",
      });
      return;
    }
    if (params.commandId && this.messages.has(params.commandId)) return;
    // Host-initiated turn (Muse started it on its own, e.g. to deliver a
    // background task result): the commandId is absent or one we never sent.
    // Adopt it so the daemon tracks an autonomous run — otherwise the agent
    // reads idle while Muse works and no finish notification ever fires.
    // Real wire (W1, 2026-11-12): turn/started carries a host-generated
    // commandId equal to the turnId, items follow with that turnId, then a
    // commandId-less turn/completed.
    if (this.turns.has(params.turnId) || this.pendingHostTurns.has(params.turnId)) return;
    if (this.replayDepth > 0) {
      this.pendingHostTurns.add(params.turnId);
      return;
    }
    this.turns.set(params.turnId, "active");
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId: params.turnId,
      state: "started",
    });
  }
  private unfinishedTurnIds(): string[] {
    return [...this.turns].filter(([, state]) => state !== "completed").map(([id]) => id);
  }
  private runningTurnIds(): string[] {
    return [...this.turns].filter(([, state]) => state === "active").map(([id]) => id);
  }
  private completeTurn(input: unknown): void {
    const params = turnSchema.parse(input);
    if (this.pendingHostTurns.delete(params.turnId)) {
      // Started and finished inside one replay batch: never surfaced, so its
      // terminal stays silent too.
      if (this.interruptCompletion?.turnId === params.turnId) this.interruptCompletion.resolve();
      return;
    }
    const tracked = this.turns.get(params.turnId);
    if (tracked !== undefined && tracked !== "completed") {
      this.turns.set(params.turnId, "completed");
      let state: "completed" | "canceled" | "failed" = "completed";
      let error;
      if (params.terminal === "cancelled") state = "canceled";
      else if (params.error || params.terminal === "failed") {
        state = "failed";
        error = params.error
          ? actionableError(
              new MuseError(params.error.kind, params.error.message),
              this.options.launch,
            )
          : { message: "Muse turn failed" };
      }
      this.options.emit({
        type: "session.turn",
        sessionId: this.options.id,
        turnId: params.turnId,
        state,
        error,
      });
      // HOTFIX (2026-10-05, fleet-local): Muse #79 — a run terminal that failed
      // with an event-log/MCP-audit fault poisoned only the host process;
      // replace it and resume. Muse re-runs the pending failed turn itself
      // after resume, so the prompt is NOT resubmitted (that would duplicate
      // it); the failed turn above already surfaced to Paseo unchanged. Remove
      // when Paseo ships a fix.
      if (state === "failed" && params.error && isMuseRuntimeFault(params.error.message)) {
        // Deliberately not awaited: recovery drains this.notifications, and this
        // runs inside the notification chain — awaiting here would deadlock.
        const faultError = new MuseError(params.error.kind, params.error.message);
        void this.recoverRuntimeFault(faultError, false).catch(() => {});
      }
    }
    // The host confirmed this turn is over even when we never tracked it (e.g. an
    // interrupt that targeted a daemon-supplied turnId): release the waiter.
    if (this.interruptCompletion?.turnId === params.turnId) this.interruptCompletion.resolve();
  }

  /** A queued turn Muse reclaimed (turn/unqueued) or retracted (turn/retracted) never runs. */
  private cancelTrackedTurn(input: unknown): void {
    const params = turnSchema.parse(input);
    if (this.pendingHostTurns.delete(params.turnId)) {
      if (this.interruptCompletion?.turnId === params.turnId) this.interruptCompletion.resolve();
      return;
    }
    const tracked = this.turns.get(params.turnId);
    if (tracked === undefined || tracked === "completed") return;
    this.turns.set(params.turnId, "completed");
    this.options.emit({
      type: "session.turn",
      sessionId: this.options.id,
      turnId: params.turnId,
      state: "canceled",
    });
    if (this.interruptCompletion?.turnId === params.turnId) this.interruptCompletion.resolve();
  }

  private async fold(item: WireItem): Promise<void> {
    if (await this.live().timeline.fold(item)) await this.live().children.update(item);
  }
  private async permission(approval: WireApproval): Promise<void> {
    const current = approval.subject.stages.find(
      (stage) => stage.requirementId.sourceIndex === approval.currentRequirementId?.sourceIndex,
    );
    if (current && current.resolution.kind !== "unresolved") return;
    this.approvals.set(approval.approvalId, approval);
    if (this.config.mode === "allowAll") {
      const choice = approval.availableChoices.find(
        (candidate) => candidate.decision === "approved" && candidate.scope === "once",
      );
      if (!choice)
        throw new MuseError("noAllowOnceChoice", "Muse escalation has no allow-once action");
      await this.decide(approval, choice.choiceId);
      return;
    }
    let title = approval.toolName;
    if (current) title = `Stage ${current.position} of ${current.totalStages}`;
    let detail: ProviderToolCallDetail;
    const subject = approval.subject;
    if (subject.kind === "shell")
      detail = {
        type: "shell",
        command: current ? current.argv.join(" ") : subject.command,
        cwd: subject.workspaceRoot,
      };
    else if (subject.kind === "fileAccess") detail = { type: "edit", filePath: subject.path };
    else
      detail = {
        type: "plain_text",
        label: subject.kind,
        text: subject.host || subject.path || subject.command,
      };
    const actions = approval.availableChoices.map((choice) => {
      const behavior = choice.decision.startsWith("approved") ? "allow" : "deny";
      return { id: choice.choiceId, label: choice.label, behavior } as const;
    });
    this.options.emit({
      type: "session.permission",
      sessionId: this.options.id,
      request: {
        id: approval.approvalId,
        name: approval.toolName,
        kind: "tool",
        title,
        detail,
        actions,
      },
    });
  }
  private persistence(): ProviderPersistence {
    return {
      version: 1,
      data: {
        sessionId: this.live().nativeId,
        ...(this.config.model ? { model: this.config.model } : {}),
        ...(this.config.thinkingOption ? { thinkingOption: this.config.thinkingOption } : {}),
        // Restored sessions must echo the same user words, or the client's
        // text-exact envelope match loses the turn's identity after a resume.
        ...(this.echoTexts.size > 0 ? { echoTexts: Object.fromEntries(this.echoTexts) } : {}),
      },
    };
  }
  private publishPersistence(): void {
    this.options.emit({
      type: "session.persistence",
      sessionId: this.options.id,
      persistence: this.persistence(),
    });
  }
  private publishConfig(): void {
    this.options.emit({
      type: "session.config",
      sessionId: this.options.id,
      config: {
        model: this.config.model,
        mode: this.config.mode,
        thinkingOption: this.config.thinkingOption,
        models: this.catalog.models,
        modes,
        thinkingOptions:
          this.catalog.models.find((model) => model.id === this.config.model)?.thinkingOptions ??
          efforts.map((id) => ({ id, label: id })),
        settings: [],
      },
    });
  }
}
function mcpServer(server: ProviderMcpServerConfig): SessionMcpServerConfig {
  if (server.type === "stdio")
    return {
      transport: "stdio",
      command: server.command,
      args: server.args,
      env: server.env,
      framing: "lineDelimitedJson",
    };
  return { transport: "streamableHttp", url: server.url, headers: server.headers };
}
