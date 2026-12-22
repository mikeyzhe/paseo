import { spawn } from "node:child_process";
import { appendFileSync, readFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const scenario = process.env.MUSE_TEST_SCENARIO || "text-reasoning";
if (process.argv.includes("--version")) {
  if (process.env.MUSE_TEST_VERSION_ERROR) {
    process.stderr.write(process.env.MUSE_TEST_VERSION_ERROR + "\n");
    process.exit(17);
  }
  process.stdout.write(`Muse Code ${process.env.MUSE_TEST_VERSION || "1.4.1"}\n`);
  process.exit(0);
}
if (process.env.MUSE_TEST_STUBBORN) {
  setInterval(() => {}, 1000);
  appendFileSync(
    process.env.MUSE_TEST_REQUESTS,
    JSON.stringify({ event: "stubbornHost", pid: process.pid }) + "\n",
  );
  if (process.env.MUSE_TEST_PIPE_HOLDER) {
    // A detached grandchild keeps the host's stdout open after the host itself is killed.
    const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    });
    holder.unref();
    appendFileSync(
      process.env.MUSE_TEST_REQUESTS,
      JSON.stringify({ event: "pipeHolder", pid: holder.pid }) + "\n",
    );
  }
}
const rows = readFixture(scenario);
if (process.env.MUSE_TEST_REQUESTS)
  appendFileSync(
    process.env.MUSE_TEST_REQUESTS,
    JSON.stringify({ event: "hostStarted", pid: process.pid, args: process.argv.slice(2) }) + "\n",
  );
const catalogRows = readFixture("catalog-controls");
const replacements = new Map();
const counts = new Map();
const receipts = new Set();
let pageHung = false;
let deferredChildItem;
const failedChildReads = new Set();
let childReadCalls = 0;
let childPageCalls = 0;
let skillListCalls = 0;
const lines = createInterface({ input: process.stdin });
lines.on("line", receive);
function receive(line) {
  const parsed = JSON.parse(line);
  if (parsed.method === "initialize" && process.env.MUSE_TEST_INITIALIZE_DELAY_MS) {
    setTimeout(() => receiveFrame(line), Number(process.env.MUSE_TEST_INITIALIZE_DELAY_MS));
    return;
  }
  receiveFrame(line);
}
function receiveFrame(line) {
  const frame = JSON.parse(line);
  if (process.env.MUSE_TEST_REQUESTS)
    appendFileSync(process.env.MUSE_TEST_REQUESTS, JSON.stringify(frame) + "\n");
  if (frame.result) {
    receipts.delete(frame.id);
    return;
  }
  if (controlResponse(frame)) return;
  if (queuedResponse(frame)) return;
  const candidates = rows.filter((row) => row.dir === "out" && row.msg.method === frame.method);
  const count = counts.get(frame.method) || 0;
  counts.set(frame.method, count + 1);
  if (retryResponse(frame, count)) return;
  const request = candidates[count];
  if (!request)
    return rpcError(
      frame,
      -32601,
      "unknownMethod",
      `No fixture request for ${frame.method} #${count}`,
    );
  const recorded = request.msg;
  validateCommand(frame, recorded);
  const response = rows.find(
    (row) => row.dir === "in" && row.msg.id === recorded.id && !row.msg.method,
  );
  if (!response) throw new Error(`Fixture response absent: ${frame.method}`);
  const position = rows.indexOf(request);
  let end = position + 1;
  while (end < rows.length && !(rows[end].dir === "out" && rows[end].msg.method)) end++;
  const messages = rows.slice(position + 1, end).filter((row) => row.dir === "in");
  if (!messages.includes(response)) messages.unshift(response);
  if (process.env.MUSE_TEST_ACK_LAST && frame.method === "turn/start") {
    const terminalFirst = messages.filter((row) => row !== response);
    for (const row of terminalFirst) emitFixtureMessage(row.msg, recorded, frame);
    setTimeout(() => emitFixtureMessage(response.msg, recorded, frame), 50);
  } else for (const row of messages) emitFixtureMessage(row.msg, recorded, frame);
  emitPostFrameEvents(frame);
}
function emitPostFrameEvents(frame) {
  // The parent's last live notifications before it waits on the subagent.
  if (process.env.MUSE_TEST_CHILD_APPROVAL && frame.method === "turn/start")
    projectChildApproval(frame.params.sessionId);
  // Sent with the initialize response so the client reads them while the
  // session/start round trip is still in flight (opening is true): they land
  // in the open drain, like a resume suffix replay.
  if (process.env.MUSE_TEST_HOST_TURN_BUFFERED && frame.method === "initialize") {
    const sessionId = responseFor(rows, "session/start").session.sessionId;
    sendHostTurn(sessionId, HOST_TURN_PAST, "completed");
    sendHostTurn(sessionId, HOST_TURN_OPEN, null);
    sendHostTurnStarted(sessionId, HOST_TURN_DOOMED);
    send({
      jsonrpc: "2.0",
      method: "turn/unqueued",
      params: {
        sessionId,
        turnId: HOST_TURN_DOOMED,
        commandId: HOST_TURN_DOOMED,
        viewCursor: "v:host:doomed:unqueued",
      },
    });
  }
}
function controlResponse(frame) {
  if (resumeVariantResponse(frame)) return true;
  if (frame.method === "initialized") return true;
  if (frame.method === "initialize" && process.env.MUSE_TEST_EXIT) {
    process.stderr.write("diagnostic tail, not protocol\n");
    process.exit(Number(process.env.MUSE_TEST_EXIT));
  }
  if (frame.method === "initialize" && process.env.MUSE_TEST_NULL_ERROR_ID) {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Cannot recover request id", data: { kind: "parseError" } },
    });
    return true;
  }
  if (process.env.MUSE_TEST_HANG === frame.method) return true;
  if (scriptedResponse(frame)) return true;
  if (dedupeReplayResponse(frame)) return true;
  if (interruptEchoResponse(frame)) return true;
  if (frame.method === "account/read") {
    respond(frame, { credentialRequired: true, state: process.env.MUSE_TEST_ACCOUNT || "envKey" });
    return true;
  }
  if (parityResponse(frame)) return true;
  if (frame.method === "model/list") {
    const result = responseFor(catalogRows, "model/list");
    if (process.env.MUSE_TEST_MODELS) result.models = JSON.parse(process.env.MUSE_TEST_MODELS);
    respond(frame, result);
    return true;
  }
  if (runtimeFaultResponse(frame)) return true;
  if (readOutputFaultResponse(frame)) return true;
  return false;
}
function resumeVariantResponse(frame) {
  if (frame.method === "session/resume" && process.env.MUSE_TEST_HISTORY) {
    const result = responseFor(readFixture("resume-without-cursor"), "session/resume");
    result.session.sessionId = frame.params.sessionId;
    result.history = frame.params.cursor
      ? { mode: "none", noneReason: "cursorSuffix", items: null, snapshot: null }
      : {
          mode: "inline",
          items: readFileSync(process.env.MUSE_TEST_HISTORY, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line)),
          snapshot: null,
        };
    respond(frame, result);
    return true;
  }
  if (frame.method === "session/resume" && process.env.MUSE_TEST_GONE) {
    rpcError(frame, -32020, "sessionNotFound", "missing");
    return true;
  }
  if (frame.method === "session/resume" && process.env.MUSE_TEST_RUNTIME_FAULT) {
    // Recovery resume on scenarios whose fixture has no session/resume rows.
    // Echo the requested sessionId so later fixture messages still match the
    // adopted session, like the session/read and view/page handlers do.
    const result = responseFor(readFixture("resume-with-cursor"), "session/resume");
    result.session.sessionId = frame.params.sessionId;
    respond(frame, result);
    return true;
  }
  return false;
}
// Commands accepted without a recorded exchange, and the view/page failures some tests script.
function scriptedResponse(frame) {
  if (
    frame.method === "session/setReasoningEffort" ||
    (process.env.MUSE_TEST_CHILD_APPROVAL && frame.method === "approval/decide") ||
    (process.env.MUSE_TEST_RESUMED_MODEL &&
      ["session/setModel", "session/setApprovalMode"].includes(frame.method))
  ) {
    respond(frame, { status: "accepted", commandId: frame.params.commandId });
    return true;
  }
  return (
    deferredChildPage(frame) ||
    (frame.method === "view/page" && failedPage(frame)) ||
    failedChildRead(frame)
  );
}
// Hold an old child page until the consumer has received the final item update.
function deferredChildPage(frame) {
  const releasePath = process.env.MUSE_TEST_CHILD_PAGE_RELEASE;
  if (
    !releasePath ||
    frame.method !== "view/page" ||
    frame.params.sessionId !== "fixture-child" ||
    !deferredChildItem ||
    !failedChildReads.has("view/page")
  )
    return false;
  send(deferredChildItem);
  deferredChildItem = undefined;
  function release() {
    if (!existsSync(releasePath)) {
      setTimeout(release, 5);
      return;
    }
    respond(frame, { events: [], nextCursor: null });
  }
  release();
  return true;
}
const childReadFailures = {
  "view/page": "MUSE_TEST_CHILD_PAGE_FAIL",
  "session/read": "MUSE_TEST_CHILD_READ_FAIL",
};
// Muse 1.4.7 can refuse to read a subagent's view right after creating it ("view range read failed").
function failedChildRead(frame) {
  const failure = process.env[childReadFailures[frame.method]];
  if (!failure || frame.params.sessionId !== "fixture-child") return false;
  if (failure === "once" && failedChildReads.has(frame.method)) return false;
  if (failure === "twice") {
    const key = `child-fail:${frame.method}`;
    const count = counts.get(key) ?? 0;
    if (count >= 2) return false;
    counts.set(key, count + 1);
  }
  failedChildReads.add(frame.method);
  rpcError(frame, -32603, "internal", "view range read failed");
  return true;
}
function failedPage(frame) {
  const anchor = frame.params.cursor;
  // Real Muse rejects an anchor from another session's view the same way (live probe, Muse 1.4.7).
  if (
    process.env.MUSE_TEST_CHILD_APPROVAL &&
    anchor &&
    anchor.split(":")[1] !== frame.params.sessionId
  ) {
    send({
      jsonrpc: "2.0",
      id: frame.id,
      error: {
        code: -32004,
        message: "unknown cursor anchor",
        data: { kind: "notFound", reason: "missingAnchor", anchor },
      },
    });
    return true;
  }
  // Never answering lets the plugin's own request timeout fail the repair on the test's fake clock.
  if (process.env.MUSE_TEST_PAGE_HANG_ONCE && !pageHung) {
    pageHung = true;
    return true;
  }
  return false;
}
// Real-muse parity: a same-commandId turn/start replays the recorded result
// and emits no new view events (verified against `muse serve` 1.4.2 after
// session/resume on a fresh host process).
function dedupeReplayResponse(frame) {
  if (process.env.MUSE_TEST_DEDUPE_REPLAY !== "1" || frame.method !== "turn/start") return false;
  if (priorTurnStartsWith(frame.params.commandId) === 0) return false;
  respond(frame, {
    commandId: frame.params.commandId,
    status: "accepted",
    turnId: frame.params.commandId,
    startedNewTurn: false,
    disposition: "started",
    replayed: true,
  });
  return true;
}
function runtimeFaultResponse(frame) {
  if (process.env.MUSE_TEST_RUNTIME_FAULT !== frame.method) return false;
  const always = process.env.MUSE_TEST_RUNTIME_FAULT_ALWAYS === "1";
  const skip = Number(process.env.MUSE_TEST_RUNTIME_FAULT_SKIP || "0");
  if ((always || !sawSessionResume()) && turnStartCount() !== skip) {
    rpcError(
      frame,
      -32001,
      "internal",
      process.env.MUSE_TEST_RUNTIME_FAULT_MESSAGE ||
        "event log failed: Origin read requires valid checkpoint-suffix",
    );
    return true;
  }
  return false;
}
function sawSessionResume() {
  if (!process.env.MUSE_TEST_REQUESTS) return false;
  try {
    return readFileSync(process.env.MUSE_TEST_REQUESTS, "utf8").includes(
      '"method":"session/resume"',
    );
  } catch {
    return false;
  }
}
// Count includes the frame currently being handled (already appended).
function turnStartCount() {
  if (!process.env.MUSE_TEST_REQUESTS) return 0;
  try {
    return readFileSync(process.env.MUSE_TEST_REQUESTS, "utf8")
      .split("\n")
      .filter((line) => line.includes('"method":"turn/start"')).length;
  } catch {
    return 0;
  }
}
// Prior turn/start frames sharing this commandId, current frame excluded:
// a replay match means real Muse would serve the recorded result verbatim.
function priorTurnStartsWith(commandId) {
  if (!process.env.MUSE_TEST_REQUESTS) return 0;
  try {
    const requestLines = readFileSync(process.env.MUSE_TEST_REQUESTS, "utf8")
      .split("\n")
      .filter((line) => line.trim());
    requestLines.pop();
    return requestLines.filter((line) => {
      if (!line.includes('"method":"turn/start"')) return false;
      try {
        return JSON.parse(line).params?.commandId === commandId;
      } catch {
        return false;
      }
    }).length;
  } catch {
    return 0;
  }
}
function readOutputFaultResponse(frame) {
  if (frame.method !== "item/readOutput" || !process.env.MUSE_TEST_READOUTPUT_FAULT) return false;
  const fault = process.env.MUSE_TEST_READOUTPUT_FAULT;
  if (fault === "nodata") {
    send({
      jsonrpc: "2.0",
      id: frame.id,
      error: { code: -32001, message: "item or attached output ref was not found" },
    });
  } else if (fault === "hang") {
    // No response at all: the provider's per-request timeout is the only way out.
  } else {
    const messages = {
      notFound: "item or attached output ref was not found",
      outputUnavailable: "stored output is unavailable",
    };
    rpcError(frame, -32001, fault, messages[fault] || "boom");
  }
  // The fault replaces the fixture success response; still emit the rest of
  // the readOutput window so the turn continues to its terminal.
  const request = rows.find((row) => row.dir === "out" && row.msg.method === "item/readOutput");
  if (request) {
    const position = rows.indexOf(request);
    let end = position + 1;
    while (end < rows.length && !(rows[end].dir === "out" && rows[end].msg.method)) end++;
    for (const row of rows.slice(position + 1, end).filter((r) => r.dir === "in")) {
      if (!row.msg.method) continue;
      emitFixtureMessage(row.msg, request.msg, frame);
    }
  }
  return true;
}
function parityResponse(frame) {
  if (workflowResponse(frame)) return true;
  if (viewPageResponse(frame)) return true;
  if (frame.method === "session/read") {
    if (childReadFaultResponse(frame)) return true;
    const result = responseFor(readFixture("phase3-child-read"), "session/read");
    result.session.sessionId = frame.params.sessionId;
    respond(frame, result);
    return true;
  }
  if (frame.method === "usage/read") {
    const result = process.env.MUSE_TEST_USAGE
      ? JSON.parse(process.env.MUSE_TEST_USAGE)
      : responseFor(catalogRows, "usage/read");
    respond(frame, result);
    return true;
  }
  if (frame.method === "session/list") {
    const result = responseFor(catalogRows, "session/list");
    result.nextCursor = null;
    if (process.env.MUSE_TEST_NULL_MODEL) {
      for (const session of result.sessions) session.modelId = null;
    }
    respond(frame, result);
    return true;
  }
  if (frame.method === "userInput/cancel" && scenario !== "phase3-cancel") {
    respond(frame, {
      status: "accepted",
      commandId: frame.params.commandId,
      userInputId: frame.params.userInputId,
    });
    send({
      jsonrpc: "2.0",
      method: "userInput/settled",
      params: {
        sessionId: frame.params.sessionId,
        userInputId: frame.params.userInputId,
        outcome: "cancelled",
      },
    });
    return true;
  }
  if (frame.method === "session/compact" && process.env.MUSE_TEST_COMPACT) {
    respond(frame, { status: "accepted", commandId: frame.params.commandId });
    for (const [revision, status] of [
      [1, "inProgress"],
      [2, "completed"],
    ])
      send({
        jsonrpc: "2.0",
        method: revision === 1 ? "item/started" : "item/completed",
        params: {
          sessionId: frame.params.sessionId,
          item: { itemId: "fixture-compaction", revision, kind: "compaction", status },
        },
      });
    return true;
  }
  if (skillResponse(frame)) return true;
  return false;
}
function childReadFaultResponse(frame) {
  const fault = process.env.MUSE_TEST_CHILD_READ_FAULT;
  if (!fault) return false;
  childReadCalls++;
  // "hang" never answers: the provider's per-request timeout is the only way out.
  if (fault === "hang") return true;
  if (fault === "fail-once" && childReadCalls === 1) {
    rpcError(frame, -32001, "internal", "boom");
    return true;
  }
  return false;
}

function skillResponse(frame) {
  if (frame.method === "skill/list") {
    skillListCalls++;
    // Fail only post-open refreshes (e.g. from skill/changed): open itself must succeed.
    if (process.env.MUSE_TEST_SKILL_LIST_FAULT === "after-open" && skillListCalls > 1) {
      rpcError(frame, -32001, "internal", "boom");
      return true;
    }
    const skillRows =
      scenario.startsWith("phase3-") && rows.some((row) => row.msg.method === "skill/list")
        ? rows
        : readFixture("skill");
    const result = responseFor(skillRows, "skill/list");
    if (process.env.MUSE_TEST_SKILLS_CHANGED && counts.has("skill-read")) result.skills = [];
    counts.set("skill-read", 1);
    respond(frame, result);
    return true;
  }
  return false;
}

function workflowResponse(frame) {
  if (frame.method === "view/page" && process.env.MUSE_TEST_WORKFLOW) {
    const result = responseFor(readFixture("phase3-default-workflow"), "view/page");
    result.events = result.events.filter(
      (event) => event.params.item?.kind === "workflow" || event.params.item?.tool === "workflow",
    );
    for (const event of result.events) event.params.sessionId = frame.params.sessionId;
    respond(frame, result);
    return true;
  }
  return false;
}

function viewPageResponse(frame) {
  if (frame.method !== "view/page") return false;
  if (childPageFaultResponse(frame)) return true;
  let result;
  if (process.env.MUSE_TEST_HOST_TURN_BACKFILL) {
    result = { events: hostBackfillEvents(frame.params.sessionId), nextCursor: null };
  } else if (process.env.MUSE_TEST_GAP || process.env.MUSE_TEST_SILENT) {
    result = {
      events: replace(
        rows
          .filter(
            (row) =>
              row.dir === "in" &&
              row.msg.method &&
              row.msg.params?.viewCursor &&
              !row.msg.id &&
              row.msg.method !== "item/delta",
          )
          .map((row) => ({ method: row.msg.method, params: row.msg.params })),
      ),
      nextCursor: null,
    };
  } else {
    result = replace(
      responseFor(
        readFixture(
          frame.params.sessionId === "fixture-child" ? "phase3-child-read" : "phase3-controls",
        ),
        "view/page",
      ),
    );
    for (const event of result.events) event.params.sessionId = frame.params.sessionId;
  }
  respond(frame, result);
  return true;
}

function childPageFaultResponse(frame) {
  if (
    process.env.MUSE_TEST_CHILD_PAGE_FAULT !== "split-fail-second" ||
    frame.params.sessionId !== "fixture-child"
  )
    return false;
  childPageCalls++;
  // Split the recorded child transcript across two pages and fail the second
  // fetch: the provider must keep its cursor and resume there on retry.
  if (childPageCalls === 2) {
    rpcError(frame, -32001, "internal", "boom");
    return true;
  }
  const full = replace(responseFor(readFixture("phase3-child-read"), "view/page"));
  const first = childPageCalls === 1;
  const events = first ? full.events.slice(0, 3) : full.events.slice(3);
  for (const event of events) event.params.sessionId = frame.params.sessionId;
  respond(frame, { events, nextCursor: first ? "fixture-child-cursor-1" : null });
  return true;
}

// Host-initiated turns (verified against the real W1 session view, 2026-11-12):
// turn/started carries a host-generated commandId equal to the turnId, items
// follow with that turnId, then a commandId-less turn/completed.
const HOST_TURN_PAST = "host-turn-past-000000000001";
const HOST_TURN_OPEN = "host-turn-open-000000000002";
const HOST_TURN_LIVE = "host-turn-live-000000000003";
const HOST_TURN_DOOMED = "host-turn-doomed-000000000004";
function sendHostTurnStarted(sessionId, turnId) {
  send({
    jsonrpc: "2.0",
    method: "turn/started",
    params: { sessionId, turnId, commandId: turnId, viewCursor: `v:host:${turnId}:started` },
  });
}
function sendHostTurnItem(sessionId, turnId) {
  send({
    jsonrpc: "2.0",
    method: "item/completed",
    params: {
      sessionId,
      viewCursor: `v:host:${turnId}:item`,
      item: {
        itemId: `item-${turnId}`,
        revision: 1,
        kind: "agentMessage",
        status: "completed",
        turnId,
        text: "HOST_DELIVERY_OK",
      },
    },
  });
}
function sendHostTurnTerminal(sessionId, turnId, terminal) {
  const params = { sessionId, turnId, terminal, viewCursor: `v:host:${turnId}:terminal` };
  if (terminal === "failed") params.error = { kind: "hostFault", message: "host turn failed" };
  send({ jsonrpc: "2.0", method: "turn/completed", params });
}
function sendHostTurn(sessionId, turnId, terminal) {
  sendHostTurnStarted(sessionId, turnId);
  sendHostTurnItem(sessionId, turnId);
  if (terminal) sendHostTurnTerminal(sessionId, turnId, terminal);
}
function afterStartedHostTurn(message, frame) {
  if (
    process.env.MUSE_TEST_HOST_TURN_AFTER_STARTED &&
    message.method === "turn/started" &&
    frame.method === "turn/start"
  ) {
    const open = process.env.MUSE_TEST_HOST_TURN_AFTER_STARTED === "open";
    sendHostTurn(message.params.sessionId, HOST_TURN_LIVE, open ? null : "completed");
  }
}
function hostBackfillEvents(sessionId) {
  const started = (turnId) => ({
    method: "turn/started",
    params: { sessionId, turnId, commandId: turnId, viewCursor: `v:host:${turnId}:started` },
  });
  const item = (turnId) => ({
    method: "item/completed",
    params: {
      sessionId,
      viewCursor: `v:host:${turnId}:item`,
      item: {
        itemId: `item-${turnId}`,
        revision: 1,
        kind: "agentMessage",
        status: "completed",
        turnId,
        text: "HOST_DELIVERY_OK",
      },
    },
  });
  const terminal = (turnId) => ({
    method: "turn/completed",
    params: { sessionId, turnId, terminal: "completed", viewCursor: `v:host:${turnId}:terminal` },
  });
  return [
    started(HOST_TURN_PAST),
    item(HOST_TURN_PAST),
    terminal(HOST_TURN_PAST),
    started(HOST_TURN_OPEN),
    item(HOST_TURN_OPEN),
  ];
}

// Echo interrupt: acknowledge turn/interrupt for whatever turnId was requested
// and confirm it with a cancelled terminal carrying that exact id, so a
// daemon-targeted interrupt of an untracked turn still completes.
function interruptEchoResponse(frame) {
  if (process.env.MUSE_TEST_INTERRUPT_ECHO !== "1" || frame.method !== "turn/interrupt")
    return false;
  respond(frame, { status: "accepted", turnId: frame.params.turnId });
  send({
    jsonrpc: "2.0",
    method: "turn/completed",
    params: {
      sessionId: frame.params.sessionId,
      turnId: frame.params.turnId,
      terminal: "cancelled",
      viewCursor: "v:interrupt-echo:1",
    },
  });
  return true;
}

function queuedResponse(frame) {
  if (
    process.env.MUSE_TEST_QUEUE &&
    frame.method === "turn/start" &&
    counts.get(frame.method) === 1
  ) {
    respond(frame, {
      turnId: frame.params.commandId,
      disposition: "queued",
      startedNewTurn: false,
    });
    // Optionally complete the queued turn after a delay, exercising terminals
    // for turns that never emitted turn/started.
    if (process.env.MUSE_TEST_QUEUE_TERMINAL === "1") {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: {
            sessionId: frame.params.sessionId,
            turnId: frame.params.commandId,
            terminal: "completed",
            viewCursor: "v:queue-terminal:1",
          },
        });
      }, 25);
    }
    return true;
  }
  return false;
}
function retryResponse(frame, count) {
  if (process.env.MUSE_TEST_RETRY === frame.method && count === 0) {
    counts.set(frame.method, 0);
    delete process.env.MUSE_TEST_RETRY;
    replacements.set("retryCommandId", frame.params.commandId);
    rpcError(frame, -32001, process.env.MUSE_TEST_RETRY_KIND || "overloaded", "busy");
    return true;
  }
  if (
    replacements.has("retryCommandId") &&
    replacements.get("retryCommandId") !== frame.params.commandId
  )
    throw new Error("Retry changed commandId");
  replacements.delete("retryCommandId");
  return false;
}
function validateCommand(frame, recorded) {
  if (recorded.params.commandId) {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
        frame.params.commandId,
      )
    )
      throw new Error("Not UUIDv7");
    replacements.set(recorded.params.commandId, frame.params.commandId);
  }
  if (
    frame.method === "approval/decide" &&
    recorded.params.requirementId.sourceIndex !== frame.params.requirementId.sourceIndex
  )
    throw new Error("Wrong approval stage");
}
function emitFixtureMessage(recordedMessage, recorded, frame) {
  const message = replace(recordedMessage);
  if (!message.method && message.id === recorded.id) message.id = frame.id;
  if (
    message.method === "session/closed" ||
    (message.method === "session/statusChanged" && message.params.status === "notLoaded")
  )
    return;
  if (frame.method === "session/start" && message.result?.session?.approvalMode)
    message.result.session.approvalMode.mode = frame.params.approvalMode;
  applyWireVariants(message);
  if (message.result?.viewCursor && process.env.MUSE_TEST_EMPTY_CURSOR)
    message.result.viewCursor = "";
  applyTestVariants(message);
  if (parityDelivery(message)) return;
  if (message.method && message.id !== undefined) receipts.add(message.id);
  send(message);
  afterStartedHostTurn(message, frame);
  if (
    process.env.MUSE_TEST_STALE &&
    message.method === "item/completed" &&
    message.params.item.kind === "agentMessage"
  ) {
    send({
      ...message,
      params: {
        ...message.params,
        item: { ...message.params.item, revision: 1, text: "STALE_REVISION" },
      },
    });
  }
}
function applyWireVariants(message) {
  if (
    message.method === "item/delta" &&
    message.params?.field === "text" &&
    process.env.MUSE_TEST_IMPLICIT_TEXT_DELTA
  ) {
    delete message.params.field;
  }
  if (message.result?.session && process.env.MUSE_TEST_NULL_MODEL) {
    message.result.session.modelId = null;
    message.result.session.providerId = null;
  }
  // Muse 1.4.7 can resume a session on its default model and approval mode.
  if (message.result?.session && message.result.history && process.env.MUSE_TEST_RESUMED_MODEL) {
    message.result.session.modelId = process.env.MUSE_TEST_RESUMED_MODEL;
    message.result.session.approvalMode = {
      lastCommandId: null,
      mode: "onRequest",
      source: "replay",
    };
  }
}
function parityDelivery(message) {
  if (message.method === "session/tokenUsage" && process.env.MUSE_TEST_PRICED_USAGE) {
    const context = (usedTokens) => ({
      jsonrpc: "2.0",
      method: "session/contextUsage",
      params: { sessionId: message.params.sessionId, usedTokens, windowTokens: 100000 },
    });
    message.params.cumulative.cacheReadTokens = 12000;
    message.params.cumulative.cost = {
      usd: 0.25,
      partial: process.env.MUSE_TEST_PRICED_USAGE === "partial",
    };
    send(context(5000));
    send(message);
    send(context(7000));
    return true;
  }
  if (
    process.env.MUSE_TEST_CHILD_PAGE_RELEASE &&
    message.method === "item/completed" &&
    message.params.item?.childSessionId === "fixture-child"
  ) {
    deferredChildItem = message;
    return true;
  }
  if (process.env.MUSE_TEST_WORKFLOW && message.method === "turn/completed")
    send({
      jsonrpc: "2.0",
      method: "view/gap",
      params: { sessionId: message.params.sessionId, after: "", next: message.params.viewCursor },
    });
  if (
    process.env.MUSE_TEST_SILENT &&
    ["item/started", "item/delta", "item/completed", "turn/completed"].includes(message.method) &&
    message.params.item?.kind !== "userMessage"
  )
    return true;
  if (
    process.env.MUSE_TEST_GAP &&
    message.method === "item/completed" &&
    message.params.item.kind === "agentMessage"
  ) {
    send({
      jsonrpc: "2.0",
      method: "view/gap",
      params: {
        sessionId: message.params.sessionId,
        after: "fixture-last-cursor",
        next: message.params.viewCursor,
      },
    });
    return true;
  }
  if (process.env.MUSE_TEST_SKILLS_CHANGED && message.method === "turn/completed")
    send({
      jsonrpc: "2.0",
      method: "skill/changed",
      params: { sessionId: message.params.sessionId },
    });
  if (process.env.MUSE_TEST_HOST_TURN && message.method === "turn/completed") {
    const terminal = process.env.MUSE_TEST_HOST_TURN;
    const sessionId = message.params.sessionId;
    setTimeout(() => sendHostTurn(sessionId, HOST_TURN_LIVE, terminal), 25);
  }
  return false;
}
// A subagent's approval projected onto the parent's plane, shaped like Muse 1.4.7's: the parent's
// sessionId, but a viewCursor and sourceRange from the child's stream.
function projectChildApproval(sessionId) {
  const child = "fixture-child";
  const subagentOrigin = { subagentId: "subagent-1", childSessionId: child, childRunId: child };
  const sourceRange = {
    stream: { kind: "session", id: child },
    first: { id: "fixture-child-record", sequence: 2 },
    last: { id: "fixture-child-record", sequence: 2 },
  };
  const approvalId = "fixture-child-approval";
  send({
    jsonrpc: "2.0",
    method: "approval/requested",
    params: {
      sessionId,
      approvalId,
      itemId: "fixture-child-tool",
      toolName: "bash",
      subject: { kind: "shell", command: "FOO=1 ls ~" },
      currentRequirementId: { approvalId, sourceIndex: 0 },
      availableChoices: [
        { choiceId: "approve-once", decision: "approved", scope: "once", label: "Approve once" },
        { choiceId: "deny-once", decision: "denied", scope: "once", label: "Deny" },
      ],
      sourceRange,
      subagentOrigin,
      viewCursor: `v:${child}:2`,
    },
  });
  send({
    jsonrpc: "2.0",
    method: "approval/resolved",
    params: { sessionId, approvalId, sourceRange, subagentOrigin, viewCursor: `v:${child}:3` },
  });
}
function applyTestVariants(message) {
  applyParityVariants(message);
  applyTerminalVariants(message);
  if (message.params?.availableChoices && process.env.MUSE_TEST_CHOICES)
    message.params.availableChoices = message.params.availableChoices.toReversed();
  if (message.result?.schema && process.env.MUSE_TEST_FINGERPRINT)
    message.result.schema.fingerprint = process.env.MUSE_TEST_FINGERPRINT;
  applyToolVariants(message);
}
function applyTerminalVariants(message) {
  if (message.method !== "turn/completed") return;
  if (process.env.MUSE_TEST_INTERRUPT_TERMINAL)
    message.params.terminal = process.env.MUSE_TEST_INTERRUPT_TERMINAL;
  if (process.env.MUSE_TEST_AUTH_REQUIRED) {
    message.params.terminal = "failed";
    message.params.error = { kind: "authRequired", message: "authentication expired" };
  }
  if (process.env.MUSE_TEST_TERMINAL_FAULT) {
    message.params.terminal = "failed";
    message.params.error = {
      kind: process.env.MUSE_TEST_TERMINAL_FAULT_KIND || "internal",
      message: process.env.MUSE_TEST_TERMINAL_FAULT,
    };
  }
}
function applyToolVariants(message) {
  if (message.params?.item?.tool !== "read_file") return;
  if (process.env.MUSE_TEST_TOOL) {
    message.params.item.tool = process.env.MUSE_TEST_TOOL;
    message.params.item.args = JSON.stringify({
      path: "f",
      query: "needle",
      url: "https://example.com",
    });
  }
  if (process.env.MUSE_TEST_UNKNOWN_KIND) {
    message.params.item.kind = "futureItem";
    message.params.item.fallbackText = "New MSP item";
  }
}
function applyParityVariants(message) {
  if (process.env.MUSE_TEST_CHILD && message.params?.item?.tool === "subagent_spawn") {
    message.params.item.childSessionId = "fixture-child";
    if (process.env.MUSE_TEST_CHILD === "workflow") message.params.item.kind = "workflow";
    if (process.env.MUSE_TEST_CHILD === "dedicated") {
      message.params.item.kind = "subagent";
      message.params.item.role = "worker";
      message.params.item.objective = "Child objective";
    }
    // Muse 1.4.7 leaves a finished subagent `inProgress` and reports the end in controlStatus.
    if (process.env.MUSE_TEST_CHILD_OUTCOME && message.method === "item/completed") {
      message.params.item.status = "inProgress";
      message.params.item.controlStatus = "resultReady";
      message.params.item.result = { summary: "Child done", evidenceRefs: [], artifactRefs: [] };
      if (process.env.MUSE_TEST_CHILD_OUTCOME === "failed")
        message.params.item.result.errorKind = "childFailed";
    }
  }
  if (message.params?.availableChoices && process.env.MUSE_TEST_DENIED)
    message.params.availableChoices.push({
      choiceId: "reject_once",
      decision: "denied",
      scope: "once",
      label: "Reject tool",
    });
}
lines.on("close", () => {
  if (process.env.MUSE_TEST_REQUESTS)
    appendFileSync(process.env.MUSE_TEST_REQUESTS, JSON.stringify({ event: "hostClosed" }) + "\n");
  if (receipts.size) throw new Error("Missing presentation receipt");
});
function readFixture(name) {
  const transcript = readFileSync(path.join(root, name + ".ndjson"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  // The duplicate-decision probe is a separate negative action, not part of the approval flow.
  const duplicateIds = new Set(
    transcript
      .filter((row) => row.msg.error?.data?.kind === "approvalAlreadyResolved")
      .map((row) => row.msg.id),
  );
  return transcript.filter((row) => !duplicateIds.has(row.msg.id));
}
function responseFor(transcript, method) {
  const request = transcript.find((row) => row.dir === "out" && row.msg.method === method);
  return transcript.find(
    (row) => row.dir === "in" && row.msg.id === request.msg.id && !row.msg.method,
  ).msg.result;
}
function replace(value) {
  if (typeof value === "string") return replacements.get(value) || value;
  if (Array.isArray(value)) return value.map(replace);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, replace(entry)]));
  return value;
}
function send(frame) {
  if (frame.method === "item/completed" && process.env.MUSE_TEST_HISTORY) {
    appendFileSync(process.env.MUSE_TEST_HISTORY, JSON.stringify(frame.params.item) + "\n");
  }
  process.stdout.write(JSON.stringify(frame) + "\n");
}
function respond(frame, result) {
  send({ jsonrpc: "2.0", id: frame.id, result });
}
function rpcError(frame, code, kind, message) {
  send({ jsonrpc: "2.0", id: frame.id, error: { code, message, data: { kind } } });
}
