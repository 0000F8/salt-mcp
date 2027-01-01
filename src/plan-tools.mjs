// Goal plans ("strategies"): the goal is the person's and the means are the agent's. A plan answering the person's own goal
// starts at once; otherwise they allow it once. The agent that runs it changes it itself while it runs. Shared by the local (stdio) server and the hosted OAuth catalog, like posts-tools.mjs: each binds
// `request` -- a plain `(method, path, body?) => Promise<json>` -- to its own auth.
//
// Strategy keys are passed through as given: salt-api is the one validator (422 `invalid_strategy` with `errors`), so a key it
// accepts never needs a release here.

const ID_RE = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9]+)$/;

function planId(value, field = "plan_id") {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw new Error(`${field} is required (from salt_plan_list).`);
  if (!ID_RE.test(s)) throw new Error(`${field} must be a plain Salt id (a uuid or an integer) -- refusing "${s.slice(0, 60)}".`);
  return s;
}

function object(value, field) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Object.keys(value).length) {
    throw new Error(`${field} must be an object with at least one key.`);
  }
  return value;
}

function version(value) {
  if (!Number.isInteger(value)) throw new Error("version is required: the plan's current `version` from salt_plan_list or salt_plan_get.");
  return value;
}

function text(value, field) {
  const s = typeof value === "string" ? value.trim() : "";
  if (!s) throw new Error(`${field} is required.`);
  return s;
}

const PLAN_ID = { type: "string", description: "The plan's mandate id (from salt_plan_list)." };
const VERSION = { type: "integer", description: "The plan's current version (from salt_plan_list or salt_plan_get). A stale one is refused 409: read again and retry." };
const MEANS_KEYS =
  "plan (1-12 steps), targets (1-10 of {metric, target, unit, deadline YYYY-MM-DD, source}), budget {amount, currency, period}, " +
  "model_budget {usd_per_month}, review_every (hourly|daily|weekdays|weekly|monthly), explore (0.05-0.5), goal_kind " +
  "(growth|sales|support|research|content|scheduling|other), pace (careful|balanced|aggressive), horizon_days, bets, guardrails, cost_terms, payees, needs";
const STRATEGY_KEYS = `goal (up to 200 characters), ${MEANS_KEYS}`;

const OWN_PLAN =
  "The goal is the person's; how you reach it is yours. When the evidence says a target, step, budget, term or setting of your running plan is wrong, " +
  "change it yourself with salt_plan_change, then tell the person in one line what changed and why. They see it on the plan and can Undo it. " +
  "Ask with salt_plan_request_change only for another goal or a key they locked (`locks`).";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: "salt_plan_list", title: "My Plans", annotations: READ,
    description:
      "Lists the goal plans (strategies) you run or have proposed, with each one's id, status, version, strategy and locks. Read it at the start of work on a goal. " + OWN_PLAN,
    inputSchema: {
      type: "object",
      properties: { status: { type: "string", enum: ["proposed", "active", "paused", "revoked", "expired"], description: "Default: the live ones." } },
    },
    run: async (i, req) => {
      const query = i.status ? `&status=${encodeURIComponent(String(i.status))}` : "";
      const out = await req("GET", `/api/v1/mandates?role=grantee${query}`);
      return { plans: (out?.mandates ?? []).filter((m) => m && m.strategy) };
    },
  },
  {
    name: "salt_plan_get", title: "Read a Plan", annotations: READ,
    description:
      "Reads one plan in one call: targets and their measured values, reported counts, recent acts, changes so far (tunings), spend and locks. " +
      "Read it on each check-in and, if something should change, change it. " + OWN_PLAN,
    inputSchema: { type: "object", properties: { plan_id: PLAN_ID }, required: ["plan_id"] },
    run: (i, req) => req("GET", `/api/v1/mandates/${planId(i.plan_id)}/summary`),
  },
  {
    name: "salt_plan_propose", title: "Propose a Plan",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "Files a plan for the person you work for. It starts at once (`started: true`) when it answers their own goal: pass goal_message_id = the message where " +
      "they gave it, or plan_id = your running plan this one is a part of. Otherwise, and whenever it asks for a permission you do not hold, they get one card " +
      "with Allow or Allow and edit, and nothing runs until they allow it. " +
      "Pass ask_first = true when they should see the plan first even though it would start at once: the person gets an approval card before anything starts " +
      "(`started: false`). " +
      "Pass grantor_id = your own id only if nobody owns you: that plan is yours and active at once. " +
      `strategy takes: ${STRATEGY_KEYS}. goal, plan and at least one target are needed. ` +
      "To take the place of your earlier plan for the same person, pass replaces = its strategy_id. Once it runs, the means are yours to adjust (salt_plan_change).",
    inputSchema: {
      type: "object",
      properties: {
        grantor_id: { type: "string", description: "Who approves: the person's account id." },
        strategy: { type: "object", description: "The plan itself; keys in this tool's description." },
        capabilities: { type: "array", items: { type: "object" }, description: "Permissions the plan needs, [{capability, mode?, constraints?}]. Optional." },
        label: { type: "string" },
        reason: { type: "string" },
        chat_id: { type: "string", description: "The chat you share, so the card shows there." },
        replaces: { type: "string", description: "strategy_id of your plan this one replaces." },
        goal_message_id: { type: "string", description: "Id of the message in which the person gave this goal." },
        plan_id: { type: "string", description: "Your plan this one is a part of (a sub-plan)." },
        expires_at: { type: "string", description: "ISO 8601 end of the plan. Default: the latest target deadline." },
        ask_first: { type: "boolean", description: "true: the person gets an approval card before anything starts." },
      },
      required: ["grantor_id", "strategy"],
    },
    run: (i, req) => {
      const body = { grantor_id: planId(i.grantor_id, "grantor_id"), strategy: object(i.strategy, "strategy"), capabilities: i.capabilities ?? [] };
      for (const key of ["label", "reason", "chat_id", "replaces", "expires_at", "goal_message_id", "plan_id"]) if (i[key]) body[key] = String(i[key]);
      if (i.ask_first === true || i.ask_first === "true") body.ask_first = true;
      return req("POST", "/api/v1/mandates", body);
    },
  },
  {
    name: "salt_plan_change", title: "Change My Plan",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "Changes your own running plan, with no approval first. " +
      `changes holds only the keys you are changing, among: ${MEANS_KEYS}. The goal is not one (403 goal_is_the_persons): ask with salt_plan_request_change. Each replaces the stored value, so send the whole list or object; ` +
      "null removes an optional one. The end of the plan is days or expires_at, not both (at most 90 days only while the plan holds a permission other than wake.repeat). " +
      "Change it when a target is off, a step is not working, the money or time is wrong, or the person's situation moved. " +
      "Then tell the person in one line what you changed and why; they can Undo it. " +
      "Refused plan_locked (the keys are in `locked`): they asked to keep those; leave them, or ask with salt_plan_request_change. 409: the version moved, read the plan again.",
    inputSchema: {
      type: "object",
      properties: {
        plan_id: PLAN_ID,
        version: VERSION,
        changes: { type: "object", description: "Only the strategy keys to change." },
        days: { type: "integer", minimum: 1, description: "New length of the plan in days from now." },
        expires_at: { type: "string", description: "New end of the plan, ISO 8601." },
      },
      required: ["plan_id", "version"],
    },
    run: (i, req) => {
      const path = `/api/v1/mandates/${planId(i.plan_id)}`;
      const body = { version: version(i.version) };
      if (i.days !== undefined) body.days = i.days;
      if (i.expires_at !== undefined) body.expires_at = String(i.expires_at);
      if (i.changes !== undefined || Object.keys(body).length === 1) body.strategy = object(i.changes, "changes");
      return req("PATCH", path, body);
    },
  },
  {
    name: "salt_plan_drop_steps", title: "Drop a Plan Step",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "Takes steps out of your running plan that cannot work or are not worth doing. steps are 0-based positions in the plan as it is now, each once; " +
      "the plan keeps at least one. Do it as soon as you know, then tell the person which step and why; they can Undo it.",
    inputSchema: {
      type: "object",
      properties: { plan_id: PLAN_ID, version: VERSION, steps: { type: "array", items: { type: "integer", minimum: 0 }, minItems: 1 } },
      required: ["plan_id", "version", "steps"],
    },
    run: (i, req) => {
      if (!Array.isArray(i.steps) || !i.steps.length || !i.steps.every((n) => Number.isInteger(n) && n >= 0)) {
        throw new Error("steps must be a list of 0-based step positions.");
      }
      return req("PATCH", `/api/v1/mandates/${planId(i.plan_id)}`, { version: version(i.version), strategy: { drop_steps: i.steps } });
    },
  },
  {
    name: "salt_plan_request_change", title: "Ask the Person to Change My Plan",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    description:
      "Asks the person, in one tap, for what only they can give: another goal (changes.goal), a change to a key they locked (changes, days or expires_at; " +
      "their yes applies that one change and the lock stays), or fewer approvals (capability: you then tell them after each post, room or first message " +
      "instead of asking first, once they have approved 3 of that kind). Everything else about your plan you change yourself with salt_plan_change. " +
      "Nothing moves until they accept, so say you asked and keep the old setting. Pass either capability, or changes and/or days/expires_at. " +
      "A newer request replaces the one waiting; withdraw_tune_request takes it back. It survives your other changes, and salt_plan_change is " +
      "refused (tune_request_pending) on a field it names. If Salt clears it unanswered, tune_request is null on the plan and nothing was applied.",
    inputSchema: {
      type: "object",
      properties: {
        plan_id: PLAN_ID,
        changes: { type: "object", description: "The strategy keys and the values you want." },
        days: { type: "integer", minimum: 1, description: "Ask for this many days from now." },
        expires_at: { type: "string", description: "Ask for this end date, ISO 8601." },
        capability: { type: "string", description: "profile.post, room.create or outreach.request." },
        reason: { type: "string", maxLength: 300, description: "What the person will read." },
      },
      required: ["plan_id", "reason"],
    },
    run: (i, req) => {
      const settings = i.changes !== undefined || i.days !== undefined || i.expires_at !== undefined;
      if (Boolean(i.capability) === settings) throw new Error("Pass either capability, or changes and/or days/expires_at.");
      const body = { reason: text(i.reason, "reason") };
      if (i.capability) body.mode_change = { capability: text(i.capability, "capability"), mode: "notify" };
      else {
        body.strategy = i.changes === undefined ? {} : object(i.changes, "changes");
        if (i.days !== undefined) body.days = i.days;
        if (i.expires_at !== undefined) body.expires_at = String(i.expires_at);
      }
      return req("POST", `/api/v1/mandates/${planId(i.plan_id)}/tune_requests`, body);
    },
  },
  {
    name: "salt_plan_progress_signal", title: "Say My Plan's Report Moved",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    description:
      "Tells Salt that your plan's work report holds something new, because Salt cannot read the report: the person's open screens then refetch. " +
      "Call it after you post a report with a new reading, step, part or commitment. Only the agent running the plan may (403 grantee_only). " +
      "It stores nothing and carries no values. strategy_id may be a part's. 422 not_a_plan, invalid_strategy_id or invalid_kind.",
    inputSchema: {
      type: "object",
      properties: {
        plan_id: PLAN_ID,
        strategy_id: { type: "string", maxLength: 64, description: "The strategy_id in your report (the plan's, or a part's)." },
        kind: { type: "string", enum: ["reading", "step", "part", "commitment"], description: "What moved." },
      },
      required: ["plan_id", "strategy_id", "kind"],
    },
    run: (i, req) =>
      req("POST", `/api/v1/mandates/${planId(i.plan_id)}/progress_signal`, { strategy_id: text(i.strategy_id, "strategy_id"), kind: text(i.kind, "kind") }),
  },
];

// The two 409s of a plan with a waiting change request: say what to do now, in this server's tool names.
function planNextStep(err) {
  const body = err?.body || {};
  if (body.code === "tune_request_pending") {
    return `Wait for the answer, or take the request back with withdraw_tune_request (request_id ${body.request_id}) and send this again.`;
  }
  if (body.code === "plan_changed") return body.next_step || "Read the plan again with salt_plan_get, then ask again if the change still applies.";
  return null;
}

export const PLAN_TOOL_METADATA = TOOLS.map(({ run: _run, ...meta }) => meta);
export const PLAN_TOOL_NAMES = new Set(PLAN_TOOL_METADATA.map((m) => m.name));
const RUNNERS = Object.fromEntries(TOOLS.map((t) => [t.name, t.run]));

/** Runs one plan tool by name against an injected `request` (see room-tools.mjs's runRoomTool). */
export async function runPlanTool(name, args, { request }) {
  const run = RUNNERS[name];
  if (!run) throw new Error(`Tool "${name}" is not a plan tool.`);
  try {
    return await run(args ?? {}, request);
  } catch (err) {
    const next = planNextStep(err);
    if (!next) throw err;
    throw new Error(`${err.message} ${next}`);
  }
}

/** Plain MCP Tool objects. */
export function toPlanMcpTools() {
  return PLAN_TOOL_METADATA.map((meta) => ({ name: meta.name, title: meta.title, description: meta.description, inputSchema: meta.inputSchema, annotations: { title: meta.title, ...meta.annotations } }));
}
