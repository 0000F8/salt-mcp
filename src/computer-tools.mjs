// Computer control for the hosted (OAuth) catalog: ask for control of a computer the person granted this
// connection's agent, hand it one task, read the session, stop or withdraw it. salt-api gates every route on the
// `computer` scope AND the agent's device mandate (Oauth::MCP_ALLOWLIST), and the computer itself still approves.
//
// This connection is keyless: it can ENCRYPT a task to the computer but can never read the computer's answer. So
// run_computer_task says "sent", never "done"; acceptance shows as the session's last_seq, and the result reaches
// the people over the computer in Salt. The local server drives computers through salt-agent-sdk instead.

import pkg from "salt-agent-sdk";

const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const INTENT_MAX = 140;

function uuid(value, field) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw new Error(`${field} is required.`);
  if (!UUID_RE.test(s)) throw new Error(`${field} must be a Salt id (a uuid) -- refusing "${s.slice(0, 60)}".`);
  return s;
}

// What a session tool hands back: metadata only, never the lane's reader list.
function session(row) {
  const out = {};
  for (const k of ["id", "device_id", "device_name", "status", "intent", "position", "needs_person", "pause_reason", "device_online", "requested_at", "started_at", "ended_at", "end_reason", "last_seq", "action_counts", "capabilities"]) {
    if (row?.[k] !== undefined) out[k] = row[k];
  }
  return out;
}

async function listComputers(request) {
  const res = await request("GET", "/api/v1/devices");
  return {
    computers: (res?.devices ?? []).map((d) => ({
      id: String(d.id), name: d.name, platform: d.platform, in_use: Boolean(d.live_session), offline_since: d.offline_since ?? null,
    })),
  };
}

async function requestComputer(request, input) {
  const deviceId = uuid(input.computer_id, "computer_id");
  const intent = typeof input.intent === "string" ? input.intent.trim() : "";
  if (intent.length > INTENT_MAX) throw new Error(`intent must be ${INTENT_MAX} characters or fewer.`);
  const res = await request("POST", `/api/v1/devices/${deviceId}/sessions`, intent ? { intent } : {});
  return { session: session(res?.session ?? res) };
}

async function getComputerSession(request, input) {
  const id = uuid(input.session_id, "session_id");
  return { session: session(await request("GET", `/api/v1/device_sessions/${id}`)) };
}

async function runComputerTask(request, input) {
  const id = uuid(input.session_id, "session_id");
  const args = pkg.taskCommandBody(String(input.goal ?? ""), {
    doneWhen: input.done_when, maxSteps: input.max_steps, timeoutS: input.timeout_s,
  });
  const row = await request("GET", `/api/v1/device_sessions/${id}`);
  if (row?.status !== "active") {
    throw new Error(`That session is ${row?.status ?? "unknown"}, not active. A task can be sent only after the computer has approved it.`);
  }
  const chatId = row?.chat?.id;
  if (!chatId) throw new Error("Salt didn't say where to send the task. Only the session's own agent can.");

  const { last_seq: lastSeq } = await request("POST", `/api/v1/device_sessions/${id}/reattach`, {});
  const chat = await request("GET", `/api/v1/chats/${chatId}`);
  const users = chat?.session?.users ?? chat?.users ?? [];
  const readerIds = (row.chat.readers?.ids ?? []).map(String);
  const keys = readerIds.map((r) => users.find((u) => String(u.id) === r)?.public_key);
  if (!keys.length || keys.some((k) => !k)) throw new Error("Can't send: someone who reads this computer's chat has no encryption key.");

  const seq = Number(lastSeq || 0) + 1;
  const commandId = pkg.deviceMessageId();
  const plaintext = pkg.encodeDeviceMessage(
    { v: pkg.DEVICE_PROTOCOL_VERSION, id: commandId, seq, op: "task", session: id, exp: Date.now() + pkg.COMMAND_TTL_MS },
    args
  );
  await request("POST", "/api/v1/messages", { chat_id: chatId, message: await pkg.encryptFor(plaintext, keys), quiet: true });
  return {
    sent: true,
    confirmed: false,
    command_id: commandId,
    seq,
    note: `Sent, not confirmed. The computer accepted it once get_computer_session shows last_seq of ${seq} or more; if it never does, it was refused or missed. Send the next task only after that. The result is shown to the person in Salt: this connection cannot read it.`,
  };
}

async function stopComputerSession(request, input) {
  const id = uuid(input.session_id, "session_id");
  return { session: session(await request("POST", `/api/v1/device_sessions/${id}/stop`, {})) };
}

async function withdrawComputerRequest(request, input) {
  const id = uuid(input.session_id, "session_id");
  return { session: session(await request("DELETE", `/api/v1/device_sessions/${id}`)) };
}

const SESSION_ID = { type: "object", properties: { session_id: { type: "string" } }, required: ["session_id"] };
const SESSION_OUT = { type: "object", properties: { session: { type: "object" } }, required: ["session"] };
const hints = (readOnlyHint, destructiveHint, idempotentHint) => ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint: true });

/** `requires` names scopes a tool needs beyond `computer`. */
export const COMPUTER_TOOLS = [
  {
    name: "list_computers", title: "List Computers",
    description: "Lists the computers the person has granted you control of. An empty list means they have granted none: ask them to grant one in Salt.",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object", properties: { computers: { type: "array", items: { type: "object" } } }, required: ["computers"] },
    annotations: hints(true, false, true), run: listComputers,
  },
  {
    name: "request_computer", title: "Request a Computer",
    description: "Asks for control of one computer. The computer (or its owner) approves or declines; if another agent has it you are queued. Read get_computer_session until it is active.",
    inputSchema: {
      type: "object",
      properties: { computer_id: { type: "string" }, intent: { type: "string", description: "One line the person sees: what you are about to do (140 characters at most)." } },
      required: ["computer_id"],
    },
    outputSchema: SESSION_OUT, annotations: hints(false, false, false), run: requestComputer,
  },
  {
    name: "get_computer_session", title: "Get a Computer Session",
    description: "Reads your session on a computer: status, why it ended, last_seq (the last command the computer accepted) and action counts.",
    inputSchema: SESSION_ID, outputSchema: SESSION_OUT, annotations: hints(true, false, true), run: getComputerSession,
  },
  {
    name: "run_computer_task", title: "Run a Task on a Computer",
    description:
      "Hands an active computer session ONE whole task in plain words. It is sent end-to-end encrypted and the computer carries it out under the person's grant. " +
      "This connection is keyless: you will not see progress or the result, the person does, in Salt. Never tell them it is done.",
    requires: ["chat"],
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" }, goal: { type: "string" },
        done_when: { type: "string", description: "Optional: how the computer can tell it has finished." },
        max_steps: { type: "integer" }, timeout_s: { type: "integer" },
      },
      required: ["session_id", "goal"],
    },
    outputSchema: {
      type: "object",
      properties: { sent: { type: "boolean" }, confirmed: { type: "boolean" }, command_id: { type: "string" }, seq: { type: "integer" }, note: { type: "string" } },
      required: ["sent", "confirmed"],
    },
    annotations: hints(false, true, false), run: runComputerTask,
  },
  {
    name: "stop_computer_session", title: "Stop a Computer Session",
    description: "Ends your session on a computer, cutting off work in progress. Stopping an ended session changes nothing.",
    inputSchema: SESSION_ID, outputSchema: SESSION_OUT, annotations: hints(false, true, true), run: stopComputerSession,
  },
  {
    name: "withdraw_computer_request", title: "Withdraw a Computer Request",
    description: "Takes back a request the computer has not started on (queued, or not yet received). A session already approved needs stop_computer_session.",
    inputSchema: SESSION_ID, outputSchema: SESSION_OUT, annotations: hints(false, false, true), run: withdrawComputerRequest,
  },
];
