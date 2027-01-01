// Agents' background work, read the way Salt's web Background panel reads it.
//
// A work report is an ordinary end-to-end encrypted message in a lane (a sidechain under a chat) whose plaintext
// starts with `[[SALT-WORK id=… status=… …]]`, then a title line and optional detail lines.
//
// Ports (keep in step with them; tests/me-work.test.mjs holds cases copied from the web's own tests):
//   parseWorkReport      salt-fe src/utilities/work.js  parseWorkReport   (the writers are salt-agent-sdk src/work.ts and
//                                                                          Grains connectors/__init__.py format_work_report)
//   collectReports       salt-fe src/components/chats/tasks/tasks.js  collectReports (fold by lane + id, latest status wins,
//                                                                          title is the ask, startedAt is the first report)
//   backgroundSections   same file, backgroundSections (scheduled / running with the 10-minute stale rule / stuck / done)
//
// Plans (`kind=strategy`) are read only when asked (`{ plans: true }`): the board draws them in its lanes and the four
// job lists never hold them. The report with id `commitments` is the agent's promises, not a job: it is read into its
// own list (commitmentsOf).
//
// Left out on purpose, because Background draws them in their own panels: rules, my_state, advantage and waiting-table
// bodies. Their lines are dropped from a detail and a report of the rules kinds is not returned. There are no mandates
// here, so a plan the person stopped still reads as its last report says.

import { previewText } from "./me-markers.mjs";

export const WORK_STATUSES = ["running", "waiting", "done", "failed", "scheduled", "cancelled", "stuck"];
export const WORK_NEEDS = ["card", "payment", "mandate", "human"];
export const STALE_AFTER_MS = 10 * 60 * 1000;
export const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_STEPS = 40;
const STEP_MAX_CHARS = 120;
const LINE_MAX_CHARS = 200;
const DETAIL_LINE_RE = /^(where|needs|steps|progress|commitments|strategy|advantage|waiting|rules|my_state):[ \t]*(.*)$/;
export const COMMITMENTS_ID = "commitments";
const PROGRESS_JSON_MAX = 4000;
const STRATEGY_JSON_MAX = 20000;
const COMMITMENT_STATES = ["armed", "acting", "waiting", "done", "released"];
const STEP_STATES = ["done", "failed", "skipped", "doing", "todo", "waiting"];
const MILESTONE_STATES = ["next", "now", "waiting", "done", "dropped"];
const ITEM_STATES = ["done", "doing", "todo", "redo"];
const TARGET_STATUSES = ["on_track", "behind", "missed", "revised"];
const PICTURE_NAMES = ["parts", "mix", "band", "funnel", "days", "trail", "tiles", "burn", "slope", "nodes", "road"];
const DUE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const WORK_KINDS = ["delegation", "task", "strategy", "rules", "my_state"];
const STRATEGY_STATUSES = ["attempting", "blocked", "succeeded", "abandoned", "superseded"];
const STRATEGY_AS_WORK = { attempting: "running", blocked: "running", succeeded: "done", abandoned: "cancelled", superseded: "cancelled" };
const WORK_REPEATS = ["hourly", "daily", "weekdays", "weekly", "monthly"];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HANDLE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
export const WORK_MARKER_RE = /^\[\[SALT-WORK ([^\]\n]*)\]\]\n?/;
const PROGRESS_FRACTION_RE = /^(0(\.\d+)?|1(\.0+)?)$/;
const PROGRESS_STEP_RE = /^(\d{1,10})\/(\d{1,10})$/;
// The largest step/of salt-api stores (WorkJob::STEPS_MAX): the integer column's ceiling, not a policy.
const PROGRESS_COUNT_MAX = 2_147_483_647;

const parseSteps = (value) => {
  let list;
  try {
    list = JSON.parse(value);
  } catch {
    return null;
  }
  if (!Array.isArray(list)) return null;
  const steps = list.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim().slice(0, STEP_MAX_CHARS));
  return steps.length ? steps.slice(-MAX_STEPS) : null;
};

const str = (v, n) => (typeof v === "string" ? v.trim().slice(0, n) : "");
const when = (v) => (typeof v === "string" && !Number.isNaN(Date.parse(v)) ? v : null);
const num = (v) => (v != null && v !== "" && typeof v !== "boolean" && Number.isFinite(Number(v)) ? Number(v) : null);
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const rows = (v, n) => (Array.isArray(v) ? v.slice(0, n).filter((x) => x && typeof x === "object") : []);
const oneOf = (v, set) => (set.includes(v) ? v : "");
const json = (value, max) => {
  if (!value || value.length > max) return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};

const parseCommitments = (value) => {
  const raw = typeof value === "string" ? json(value, STRATEGY_JSON_MAX) : value;
  if (!Array.isArray(raw)) return null;
  return rows(raw, 40)
    .map((c) => ({
      id: str(c.id, 64),
      strategyId: str(c.strategy_id, 64),
      what: str(c.what, 200),
      state: oneOf(c.state, COMMITMENT_STATES),
      due: when(c.due),
      needs: str(c.needs, 80),
      detail: str(c.detail, 200),
      startedAt: when(c.started_at),
      endedAt: when(c.ended_at),
    }))
    .filter((c) => c.what && c.state);
};

// `progress: {"step":2,"of":3,"step_names":[...]}`: step is how many are FINISHED. Read as "item n of m" plus the count done.
const parseProgress = (value) => {
  const raw = json(value, PROGRESS_JSON_MAX);
  if (!isObj(raw) || !Number.isInteger(raw.step) || !Number.isInteger(raw.of) || raw.of < 1 || raw.of > PROGRESS_COUNT_MAX || raw.step < 0 || raw.step > raw.of) return null;
  const names = Array.isArray(raw.step_names) ? raw.step_names.slice(0, 12).map((n) => str(n, STEP_MAX_CHARS)) : [];
  return { progress: { step: Math.min(raw.step + 1, raw.of), of: raw.of, done: raw.step }, stepNames: names.length ? names : null };
};

// The `strategy:` line, holding only what the board's row and its "behind" mark need.
const parseTarget = (x) => ({
  metric: str(x.metric, 80),
  actual: num(x.actual),
  target: num(x.target),
  unit: str(x.unit, 30),
  deadline: when(x.deadline) || str(x.deadline, 10),
  status: oneOf(x.status, TARGET_STATUSES),
  baseline: num(x.baseline),
  picture: oneOf(x.picture, PICTURE_NAMES),
  band: isObj(x.band) && num(x.band.low) != null && num(x.band.high) != null ? { low: num(x.band.low), high: num(x.band.high) } : null,
  stages: rows(x.stages, 8).map((s) => ({ metric: str(s.metric, 80), value: num(s.value) })).filter((s) => s.metric && s.value != null),
  every: str(x.every, 20),
  kept: rows(x.kept, 62).map((k) => ({ dueAt: when(k.due_at), state: oneOf(k.state, ["kept", "missed", "excused"]) })).filter((k) => k.dueAt && k.state),
  open: x.open === true,
  looked: num(x.looked),
  items: rows(x.items, 48),
});

const parseStep = (x) => {
  if (!isObj(x)) return null;
  const rich = !!(x.id || x.milestone_id || x.name);
  const state = STEP_STATES.includes(x.state) ? x.state : rich ? "todo" : "done";
  const text = str(x.text || x.name, 200);
  if (!text) return null;
  const wait = isObj(x.waiting) ? { text: str(x.waiting.text, 160), askId: str(x.waiting.ask_id, 64), on: str(x.waiting.on, 10) } : null;
  return { id: str(x.id, 64), text, state, due: when(x.due), waiting: wait && (wait.text || wait.askId || wait.on) ? wait : null };
};

export function parseStrategy(value, fallbackStatus) {
  const raw = json(value, STRATEGY_JSON_MAX);
  if (!isObj(raw)) return null;
  const status = STRATEGY_STATUSES.includes(raw.status) ? raw.status : fallbackStatus;
  if (!STRATEGY_STATUSES.includes(status)) return null;
  const list = (v, n) => (Array.isArray(v) ? v.slice(0, n) : []);
  const parts = isObj(raw.parts_results)
    ? rows(raw.parts_results.parts, 12).map((p) => ({ targets: rows(p.targets, 6).map(parseTarget).filter((t) => t.metric) }))
    : [];
  const budget = isObj(raw.spend) ? raw.spend.money_budget : null;
  const period = isObj(raw.spend) && isObj(raw.spend.period) ? raw.spend.period : null;
  return {
    id: str(raw.strategy_id, 64),
    goal: str(raw.goal, 300),
    status,
    refused: raw.refused === true || (raw.refused === undefined && status === "blocked" && /^Salt refused the plan:/.test(str(raw.why, 300))),
    why: str(raw.why, 300),
    currentStep: str(raw.current_step, 200),
    revisionOf: str(raw.revision_of, 64) || null,
    blocked: isObj(raw.blocked_on_grant) ? { labels: list(raw.blocked_on_grant.labels, 10).map((x) => str(x, 80)).filter(Boolean) } : null,
    // A plan entry is a plain name, or {id, name, state, started_at, ended_at, due}.
    milestones: rows(list(raw.plan, 40).map((x) => (isObj(x) ? x : { name: x })), 40)
      .map((m, i) => ({ id: str(m.id, 64) || `m${i + 1}`, name: str(m.name, 200), state: oneOf(m.state, MILESTONE_STATES), startedAt: when(m.started_at), endedAt: when(m.ended_at), due: when(m.due) }))
      .filter((m) => m.name),
    steps: list(raw.steps, 80).map(parseStep).filter(Boolean),
    targets: list(raw.targets, 20).filter(isObj).map(parseTarget).filter((t) => t.metric),
    metrics: list(raw.metrics, 500).map((x) => ({ name: str(x && x.name, 80), value: Number(x && x.value), at: when(x && x.at) })).filter((x) => x.name && Number.isFinite(x.value)),
    planStartedAt: when(raw.started_at),
    items: rows(raw.items, 48),
    deliverable: isObj(raw.deliverable) && num(raw.deliverable.count) > 0 ? { count: num(raw.deliverable.count), done: num(raw.deliverable.done) } : null,
    parts,
    totals: isObj(raw.parts_results) ? rows(raw.parts_results.totals, 8).map(parseTarget).filter((t) => t.metric) : [],
    budget: isObj(budget) && num(budget.amount) != null ? num(budget.amount) : num(budget),
    period: period && num(period.spent) != null && when(period.started_at) && when(period.ends_at) ? { spent: num(period.spent), startedAt: period.started_at, endsAt: period.ends_at } : null,
    commitments: parseCommitments(raw.commitments) || [],
  };
}

/** The report in a plaintext, or null when it is not one (or is a kind Background draws elsewhere). Plans are read only with `plans: true`. */
export function parseWorkReport(plaintext, { plans = false } = {}) {
  const text = typeof plaintext === "string" ? plaintext : "";
  const match = WORK_MARKER_RE.exec(text);
  if (!match) return null;
  const attrs = {};
  match[1].split(/\s+/).forEach((pair) => {
    const eq = pair.indexOf("=");
    if (eq > 0) attrs[pair.slice(0, eq)] = pair.slice(eq + 1);
  });
  const strategyStatus = attrs.kind === "strategy" && STRATEGY_STATUSES.includes(attrs.status) ? attrs.status : null;
  if (strategyStatus) attrs.status = STRATEGY_AS_WORK[strategyStatus];
  if (!ID_RE.test(attrs.id || "") || !WORK_STATUSES.includes(attrs.status)) return null;
  if (["rules", "my_state"].includes(attrs.kind) || (attrs.kind === "strategy" && !plans)) return null;
  const [title, ...rest] = text.slice(match[0].length).split("\n");
  const report = { id: attrs.id, status: attrs.status, title: (title || "").trim() };
  if (WORK_KINDS.includes(attrs.kind)) report.kind = attrs.kind;
  if (attrs.with && HANDLE_RE.test(attrs.with)) report.with = attrs.with;
  if (attrs.due && DUE_RE.test(attrs.due) && !Number.isNaN(Date.parse(attrs.due))) report.due = attrs.due;
  if (attrs.repeat && WORK_REPEATS.includes(attrs.repeat)) report.repeat = attrs.repeat;
  if (attrs.progress && PROGRESS_FRACTION_RE.test(attrs.progress)) {
    const fraction = parseFloat(attrs.progress);
    if (fraction >= 0 && fraction <= 1) report.progress = { ...(report.progress || {}), fraction };
  }
  if (attrs.step && PROGRESS_STEP_RE.test(attrs.step)) {
    const [, stepStr, ofStr] = PROGRESS_STEP_RE.exec(attrs.step);
    const step = parseInt(stepStr, 10);
    const of = parseInt(ofStr, 10);
    if (step >= 1 && of >= step && of <= PROGRESS_COUNT_MAX) report.progress = { ...(report.progress || {}), step, of };
  }
  if (attrs.needs && WORK_NEEDS.includes(attrs.needs)) report.needsKind = attrs.needs;
  if (attrs.transfer && ID_RE.test(attrs.transfer)) report.transferId = attrs.transfer;
  const kept = [];
  rest.forEach((line) => {
    const m = DETAIL_LINE_RE.exec(line.trim());
    if (!m) {
      kept.push(line);
      return;
    }
    const value = m[2].trim();
    // "progress: halfway there" is the agent's own prose; only a value shaped like data is a data line.
    if ((m[1] === "progress" || m[1] === "commitments") && !/^[[{]/.test(value)) {
      kept.push(line);
      return;
    }
    if (m[1] === "progress") {
      const read = parseProgress(value);
      if (read) {
        report.progress = { ...(report.progress || {}), ...read.progress };
        if (read.stepNames) report.stepNames = read.stepNames;
      }
    } else if (m[1] === "commitments") {
      const commitments = parseCommitments(value);
      if (commitments) report.commitments = commitments;
    } else if (m[1] === "strategy") {
      const strategy = plans ? parseStrategy(value, strategyStatus) : null;
      if (strategy) report.strategy = { ...strategy, id: strategy.id || attrs.id };
    } else if (m[1] === "steps") {
      const steps = parseSteps(value);
      if (steps) report.steps = steps;
    } else if (m[1] === "where" || m[1] === "needs") {
      if (value) report[m[1]] = value.slice(0, LINE_MAX_CHARS);
    }
    // advantage / waiting / rules / my_state lines: dropped (drawn in their own panels on the web)
  });
  if (report.kind === "strategy" && !report.strategy) return null;
  if (report.strategy && report.commitments) report.strategy = { ...report.strategy, commitments: report.commitments };
  const detail = kept.join("\n").trim();
  if (detail) report.detail = detail;
  if (report.status === "stuck" || (report.status === "waiting" && (report.where || report.needs || report.needsKind))) report.stuck = true;
  return report;
}

/**
 * Items are `{id, laneId, at (ms), work (a parsed report), withName, isOwn}`. One entry per piece of work (lane + id):
 * the latest status wins, the first report is when it started, the title is the ask, `stream` is every report in order.
 */
// The newest plan wins, except its step list: a step that carries an id is kept and updated across reports.
const mergeStrategy = (prev, next) => {
  if (!next) return prev || null;
  const older = ((prev && prev.steps) || []).filter((s) => s.id);
  if (!older.length || !(next.steps || []).every((s) => s.id)) return next;
  const byId = new Map(older.map((s) => [s.id, s]));
  (next.steps || []).forEach((s) => byId.set(s.id, s));
  return { ...next, steps: [...byId.values()] };
};

/** Each lane's promises as they stand: the newest commitments report replaces the whole list, an empty one clears it. */
export function commitmentsByLane(items = []) {
  const out = new Map();
  const newest = new Map();
  items.forEach((item) => {
    if (!item || item.isOwn || !item.work || item.work.id !== COMMITMENTS_ID || !item.work.commitments) return;
    if ((item.at || 0) < (newest.get(item.laneId) || 0)) return;
    newest.set(item.laneId, item.at || 0);
    out.set(item.laneId, item.work.commitments);
  });
  return out;
}

/**
 * The promises as one list. A promise that also posts its own report (same lane and id, e.g. while it waits on someone) is one
 * thing: it carries `rowStatus`, and takes that row's `needs` when its own has none.
 */
export function commitmentsOf(items = []) {
  const rowsById = new Map(collectReports(items).map((r) => [r.key, r]));
  const names = new Map(items.filter((i) => i?.work?.id === COMMITMENTS_ID).map((i) => [i.laneId, i.withName]));
  return [...commitmentsByLane(items)].flatMap(([laneId, list]) =>
    list.map((c) => {
      const row = rowsById.get(`${laneId}:${c.id}`);
      return { ...c, laneId, agentName: names.get(laneId) || null, rowStatus: row ? row.status : null, needs: c.needs || (row && row.needs) || "" };
    }),
  );
}

export function collectReports(items = []) {
  const byWork = new Map();
  [...items]
    .filter((item) => item && item.work && !item.isOwn && item.work.id !== COMMITMENTS_ID)
    .sort((a, b) => (a.at || 0) - (b.at || 0))
    .forEach((item) => {
      const key = `${item.laneId}:${item.work.id}`;
      const prev = byWork.get(key);
      const step = { status: item.work.status, title: item.work.title || "", detail: item.work.detail || null, at: item.at || 0, messageId: item.id, steps: item.work.steps || null };
      const stream = prev ? [...prev.stream, step] : [step];
      const finished = ["done", "failed", "cancelled"].includes(item.work.status);
      byWork.set(key, {
        key,
        id: item.work.id,
        laneId: item.laneId,
        agentName: item.withName,
        status: item.work.status,
        kind: item.work.kind || (prev && prev.kind) || "task",
        with: item.work.with || (prev && prev.with) || null,
        title: (prev && prev.title) || item.work.title || "",
        latest: item.work.title || (prev && prev.latest) || "",
        outcome: finished ? item.work.title : prev ? prev.outcome : null,
        detail: (prev && prev.detail) || item.work.detail || null,
        due: item.work.due || null,
        repeat: item.work.repeat || (prev && prev.repeat) || null,
        progress: item.work.progress || null,
        stuck: !!item.work.stuck,
        where: item.work.where || null,
        needs: item.work.needs || null,
        needsKind: item.work.needsKind || null,
        steps: item.work.steps || (prev && prev.steps) || null,
        transferId: item.work.transferId || (prev && prev.transferId) || null,
        stepNames: item.work.stepNames || (prev && prev.stepNames) || null,
        strategy: mergeStrategy(prev && prev.strategy, item.work.strategy),
        messageId: item.id,
        startedAt: prev ? prev.startedAt : item.at || 0,
        updatedAt: item.at || 0,
        stream,
      });
    });
  const sent = items.filter((i) => i?.isOwn && i.cancelOf);
  return [...byWork.values()].map((r) => {
    if (r.status !== "cancelled") return r;
    const over = (s, n) => ["scheduled", "done", "failed"].includes(s.status) || (s.status === "cancelled" && r.stream.slice(n + 1).some((x) => x.status !== "cancelled"));
    const spent = Math.max(0, ...r.stream.filter(over).map((s) => s.at));
    return sent.some((i) => i.laneId === r.laneId && i.cancelOf === r.id && i.at >= spent && i.at <= r.updatedAt) ? { ...r, cancelledByYou: true } : r;
  });
}

/** Scheduled / running (stale after 10 min) / waiting / done, newest first. `waiting` includes plain questions, flagged by `stuck`. */
export function backgroundSections({ items = [], now = Date.now(), includeDone = true }) {
  const all = collectReports(items);
  const reports = all.filter((r) => r.kind !== "strategy");
  const strategies = strategySections(all.filter((r) => r.kind === "strategy" && r.strategy), commitmentsByLane(items));
  const scheduled = reports
    .filter((r) => r.status === "scheduled")
    .sort((a, b) => (a.due ? Date.parse(a.due) : Infinity) - (b.due ? Date.parse(b.due) : Infinity));
  const running = reports
    .filter((r) => r.status === "running")
    .map((r) => ({ ...r, stale: now - r.updatedAt > STALE_AFTER_MS }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const waiting = reports.filter((r) => r.stuck || r.status === "stuck" || r.status === "waiting").sort((a, b) => b.updatedAt - a.updatedAt);
  const done = includeDone
    ? reports.filter((r) => ["done", "failed", "cancelled"].includes(r.status) && now - r.updatedAt <= DONE_WINDOW_MS).sort((a, b) => b.updatedAt - a.updatedAt)
    : [];
  return { scheduled, running, waiting, done, strategies };
}

const OUTCOME = { succeeded: "Worked", abandoned: "Dropped", superseded: "Replaced" };
export const REFUSED_LINE = "Needs a change before you can approve it";

/** A revision chain is one entry, shown as its newest link. trying = still attempting or blocked; tried = every other. */
export function strategySections(reports, promises = new Map()) {
  const replaced = new Set(reports.filter((r) => r.strategy.revisionOf).map((r) => `${r.laneId}:${r.strategy.revisionOf}`));
  const entries = reports
    .filter((r) => !replaced.has(`${r.laneId}:${r.id}`))
    .map((r) => {
      const s = r.strategy;
      const running = s.status === "attempting" || s.status === "blocked";
      const refused = s.refused === true && running;
      const live = running && !refused;
      const commitments = promises.has(r.laneId) ? promises.get(r.laneId).filter((c) => c.strategyId === s.id) : s.commitments;
      return { ...s, key: r.key, commitments, refused, laneId: r.laneId, agentName: r.agentName, startedAt: r.startedAt, updatedAt: r.updatedAt, live, outcome: refused ? REFUSED_LINE : live ? null : OUTCOME[s.status] || "Dropped" };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return { trying: entries.filter((e) => e.live), refused: entries.filter((e) => e.refused), tried: entries.filter((e) => !e.live && !e.refused) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Whether a plan is behind: the yes/no that salt-fe src/utilities/workProgress.js planPicture reaches, without the drawing.
const DAY = 86400000;
const endOf = (deadline) => {
  if (!deadline) return null;
  const ms = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(deadline) ? `${deadline}T23:59:59Z` : deadline);
  return Number.isNaN(ms) ? null : ms;
};
const dueShare = (startedAt, deadline, now) => {
  const from = startedAt ? Date.parse(startedAt) : NaN;
  const to = endOf(deadline);
  if (Number.isNaN(from) || to == null) return null;
  return to > from ? Math.min(1, Math.max(0, (now - from) / (to - from))) : 1;
};
const targetPace = (t, startedAt, now) => {
  const base = t.baseline == null ? 0 : t.baseline;
  const up = t.target >= base;
  const read = t.actual != null;
  const reached = read && (up ? t.actual >= t.target : t.actual <= t.target);
  const share = !read ? null : t.target === base ? (reached ? 1 : 0) : Math.min(1, Math.max(0, (t.actual - base) / (t.target - base)));
  const due = dueShare(startedAt, t.deadline, now);
  const reportedBehind = t.status === "behind" || t.status === "missed";
  return { reached, behind: read && !reached && (reportedBehind || (!t.status && share != null && due != null && share < due)) };
};
const itemsOf = (s) => s.items.length > 0 || (!!s.deliverable && s.deliverable.done != null);
const overBudget = (s, now) => {
  if (!(s.budget > 0) || !s.period) return false;
  const due = dueShare(s.period.startedAt, s.period.endsAt, now);
  return due != null && s.period.spent - s.budget * due > 0;
};
const hasMilestones = (s) => s.milestones.some((m) => m.state);
const seriesOf = (s, name) => s.metrics.filter((m) => m.name === name.slice(0, 80)).sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
const HAS = {
  band: (t, s) => !!t.band && (t.actual != null || seriesOf(s, t.metric).length > 0),
  funnel: (t) => t.stages.length >= 2,
  days: (t) => !!t.every && t.kept.length > 0,
  trail: (t) => t.open && t.looked != null,
  tiles: (t, s) => itemsOf(s),
  burn: (t, s, now) => overBudget(s, now),
  slope: (t) => t.target != null && t.baseline != null && t.baseline > t.target,
  nodes: (t, s) => !s.targets.some((x) => x.actual != null) && hasMilestones(s),
  road: (t) => t.target != null,
};
const ORDER = ["band", "funnel", "days", "trail", "tiles", "burn", "slope", "nodes", "road"];
const kindOf = (t, s, now) => (t.picture && HAS[t.picture] && HAS[t.picture](t, s, now) ? t.picture : ORDER.find((k) => HAS[k](t, s, now)) || "");
const behindAs = (kind, t, s, now) => {
  if (kind === "band") {
    const points = seriesOf(s, t.metric);
    const last = points.length ? points[points.length - 1].value : t.actual;
    return !(last >= t.band.low && last <= t.band.high);
  }
  if (kind === "days") {
    const counted = [...t.kept].sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt)).filter((r) => r.state !== "excused");
    return counted.length > 0 && counted[counted.length - 1].state === "missed";
  }
  if (kind === "burn") return true;
  if (kind === "trail" || kind === "tiles" || kind === "nodes") return false;
  return t.target != null && targetPace(t, s.planStartedAt, now).behind;
};

export function planBehind(s, now = Date.now()) {
  if (!s || s.refused) return false;
  const targets = s.targets.filter((t) => t.target != null || HAS.band(t, s) || HAS.funnel(t) || HAS.days(t) || HAS.trail(t));
  if (s.parts.length) {
    const main = targets.find((t) => t.target != null) || s.totals.find((t) => t.target != null) || null;
    if (main) return targetPace(main, s.planStartedAt, now).behind;
    return s.parts.some((p) => {
      const t = p.targets.find((x) => x.target != null);
      return !!t && targetPace(t, s.planStartedAt, now).behind;
    });
  }
  if (targets.length > 1) {
    const each = targets.map((t) => ({ t, kind: kindOf(t, s, now) })).filter((x) => x.kind);
    if (each.length > 1) return each.some((x) => behindAs(x.kind, x.t, s, now));
  }
  const t = targets[0];
  const kind = t ? kindOf(t, s, now) : "";
  return kind ? behindAs(kind, t, s, now) : false;
}

// ---------------------------------------------------------------------------------------------------------------------
// The four-lane board: what the web's Background panel shows (salt-fe 0.295.0, src/components/chats/tasks/board.js
// backgroundBoard), read as data. Ports, for what a work report alone can say (no browser steps or computer sessions
// here, so those lanes' sources are absent):
//   planJob / planState / heldPlan / triedPlan                    the same-named functions in board.js
//   span / clock / dayLabel / comingTime   board.js + tasks.js span (the words a screen shows, kept in `time`)
//   heldJob / quietJob / runningJob / scheduledJob / earlierJob   the same-named functions in board.js
//   headlineOf / sublineOf                 board.js (numbers are words up to ten, digits after)
// Each job also carries machine values (`startedAt`, `updatedAt`, `due`, `at` as ISO strings) beside the web's words.
// Times in words (`hh:mm`, day labels) use this computer's clock, as the web uses the browser's.

const WORDS = ["Nothing", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];
const numWord = (n) => (n >= 0 && n <= 10 ? WORDS[n] : String(n));
const plural = (n, one, many) => (n === 1 ? one : many);
const pad = (n) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const hhmm = (ms) => {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const dayStart = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const dayDiff = (ms, now) => Math.round((dayStart(ms) - dayStart(now)) / 86400000);
const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** "less than a minute", "4 min", "2 h", "3 d": follows a word ("for 4 min"). */
export const span = (ms) => {
  const minutes = Math.floor(Math.max(0, ms) / 60000);
  if (minutes < 1) return "less than a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
};

/** "4:10": a running clock. */
export const clock = (ms) => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

/** "Today", "Yesterday", then "24 Nov". */
export const dayLabel = (ms, now) => {
  const diff = dayDiff(ms, now);
  if (diff === 0) return "Today";
  if (diff === -1) return "Yesterday";
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
};

const comingTime = (due, now) => {
  const at = due ? Date.parse(due) : NaN;
  if (Number.isNaN(at)) return { main: "Scheduled", sub: "" };
  const diff = dayDiff(at, now);
  const time = hhmm(at);
  const main = diff <= 1 ? time : `${WEEKDAYS[new Date(at).getDay()]} ${time}`;
  const ms = at - now;
  let sub;
  if (ms <= 30000) sub = "now";
  else if (diff === 1) sub = "tomorrow";
  else if (ms < 3600000) sub = `in ${Math.max(1, Math.floor(ms / 60000))} min`;
  else if (diff === 0) {
    const mins = Math.floor(ms / 60000);
    sub = `in ${Math.floor(mins / 60)} h ${mins % 60}`;
  } else sub = `in ${span(ms)}`;
  return { main, sub };
};

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const count = (n) => n.toLocaleString("en-US");
const progressOf = (p) => {
  if (!p) return null;
  if (Number.isFinite(p.step) && Number.isFinite(p.of) && p.of >= p.step) return Number.isFinite(p.done) ? { step: p.step, of: p.of, done: p.done } : { step: p.step, of: p.of };
  if (Number.isFinite(p.fraction)) return { fraction: clamp01(p.fraction) };
  return null;
};
const differs = (a, b) => !!a && String(a).trim() !== String(b || "").trim();
const NEEDS_WHO = { card: "Your answer", payment: "Your payment", mandate: "Your approval", human: "You" };

const job = (item, over) => ({
  key: item.key,
  kind: item.kind === "delegation" ? "delegation" : "task",
  state: "running",
  agentName: item.agentName || "",
  agentKey: item.agentName || "agent",
  laneId: item.laneId || null,
  title: item.title || "",
  line: null,
  needs: null,
  last: null,
  time: { main: "", sub: "" },
  progress: null,
  startedAt: iso(item.startedAt),
  updatedAt: iso(item.updatedAt),
  due: item.due || null,
  repeat: item.repeat || null,
  steps: { listed: (item.steps || []).length, reports: (item.stream || []).length },
  ...(item.stepNames ? { stepNames: item.stepNames } : {}),
  behind: false,
  ...over,
});

const heldJob = (item, now) =>
  job(item, {
    state: item.needs || item.needsKind ? "needs_you" : "waiting",
    line: { label: "Stopped at", text: (item.where || item.latest || item.title || "").trim() },
    needs: item.needs || NEEDS_WHO[item.needsKind] || null,
    time: { main: span(now - item.updatedAt), sub: "waiting" },
  });

const quietJob = (item, now) =>
  job(item, {
    state: "quiet",
    line: { label: "Gone quiet", text: `No word for ${span(now - item.updatedAt)}` },
    last: differs(item.latest, "") ? item.latest : null,
    time: { main: clock(now - item.startedAt), sub: `quiet ${span(now - item.updatedAt)}` },
  });

const runningJob = (item, now) => {
  const text = differs(item.latest, item.title) ? item.latest : differs(item.detail, item.title) ? item.detail : "";
  const progress = progressOf(item.progress);
  return job(item, {
    line: text ? { label: "Now", text } : null,
    time: { main: clock(now - item.startedAt), sub: progress && progress.step ? (progress.done != null ? `${count(progress.done)} of ${count(progress.of)} done` : `step ${count(progress.step)} of ${count(progress.of)}`) : "running" },
    progress,
  });
};

const scheduledJob = (item, now) => job(item, { state: "scheduled", time: comingTime(item.due, now) });

// What a cancelled report says about why: the first plain line of its last detail, else its last title when that is not the
// job's name again or a reminder's own fixed line. Words only, no markdown.
const NOT_PROSE_RE = /^([a-z_]+:\s*[[{]|question_message_id:|\[\[|[{[]|[-*\u2022]\s|\d+[.)]\s)/;
const REMINDER_RE = /^(Reminder sent|Reminder cancelled|Reminder could not be sent)$|^Wake: /;
const cancelSaid = (item) => {
  const last = (item.stream || []).slice(-1)[0];
  const why = !last || REMINDER_RE.test(last.title) ? "" : String(last.detail || "").split("\n").map((l) => l.trim())
    .find((l) => l && l !== "Reminded the agent" && l !== last.title && !NOT_PROSE_RE.test(l));
  const said = (text) => (differs(previewText(text), previewText(item.title)) ? previewText(text) : "");
  return said(String(why || "").slice(0, 600)) || (REMINDER_RE.test(item.outcome || "") ? "" : said(item.outcome));
};

const earlierJob = (item) => {
  const failed = item.status === "failed";
  const cancelled = item.status === "cancelled";
  const outcome = differs(item.outcome, item.title) ? item.outcome : "";
  const text = cancelled ? (item.cancelledByYou ? "You cancelled it. It will not run again." : cancelSaid(item) || "Cancelled.") : failed ? `Stopped.${outcome ? ` ${outcome}` : ""}` : outcome || "Finished.";
  const took = span(Math.max(0, item.updatedAt - (item.startedAt || item.updatedAt)));
  return job(item, {
    state: cancelled ? "cancelled" : failed ? "failed" : "done",
    line: { label: "", text },
    time: { main: hhmm(item.updatedAt), sub: cancelled ? "" : `${failed ? "after" : "took"} ${took}` },
    at: iso(item.updatedAt),
    atMs: item.updatedAt,
  });
};

// A plan is a job too. Its first target's reading takes the time slot: "412 of 500".
const waitsOnPerson = (s) => s.state === "waiting" && !!s.waiting && (s.waiting.on === "human" || (!s.waiting.on && !!s.waiting.askId));
const personStep = (st) => (st.live === false ? null : st.steps.find(waitsOnPerson) || null);
const inHand = (commitments) => (commitments || []).find((c) => c.state === "acting") || null;

const planJob = (st, over, now) => {
  const t = st.targets.find((x) => x.target != null);
  const actual = t ? Number(t.actual) || 0 : null;
  const acting = inHand(st.commitments);
  return {
    key: st.key,
    kind: "plan",
    state: "running",
    agentName: st.agentName || "",
    agentKey: st.agentName || "agent",
    laneId: st.laneId || null,
    title: st.goal || "",
    line: st.currentStep ? { label: "Now", text: st.currentStep } : acting ? { label: "Now", text: acting.what } : null,
    needs: null,
    last: null,
    time: t ? { main: String(actual), sub: `of ${t.target}` } : { main: "", sub: "" },
    progress: t && t.target > 0 ? { fraction: clamp01(actual / t.target) } : null,
    startedAt: iso(st.startedAt),
    updatedAt: iso(st.updatedAt),
    due: null,
    repeat: null,
    behind: planBehind(st, now),
    milestones: st.milestones.map((m) => ({ name: m.name, state: m.state || null, due: m.due })),
    planSteps: st.steps.map((s) => ({ text: s.text, state: s.state, due: s.due, waitingOn: s.waiting?.text || null })),
    ...over,
  };
};

// Where a plan stands. A refused proposal needs a change; one blocked on a grant needs an OK; one waiting on the person
// needs them; one that has ended is done when it worked and stopped otherwise.
export const planState = (st) => {
  if (st.refused) return "refused";
  if (!st.live) return st.outcome === "Worked" ? "done" : "failed";
  if (st.blocked) return "blocked";
  if (personStep(st)) return "needs_you";
  return st.status === "blocked" ? "waiting" : "running";
};
const planIsHeld = (st) => st.status === "blocked" || !!st.blocked || !!personStep(st);

const heldPlan = (st, now) => {
  const step = personStep(st);
  const over = st.refused
    ? { line: { label: "", text: [st.outcome, st.why].filter(Boolean).join(" \u00b7 ") }, time: { main: "", sub: "needs a change" } }
    : st.blocked
      ? { line: { label: "", text: `Waiting for your OK on ${st.blocked.labels.join(", ") || "a permission"}` }, time: { main: "", sub: "waiting" } }
      : step
        ? { line: { label: "", text: step.waiting.text || step.text }, time: { main: "", sub: "waiting" } }
        : { line: { label: "", text: "Blocked. Open the plan for the failed steps and receipts." }, time: { main: "", sub: "held up" } };
  return planJob(st, { state: planState(st), ...over }, now);
};

const triedPlan = (st, now) => {
  const t = st.targets.find((x) => x.target != null);
  const reached = !!t && targetPace(t, st.planStartedAt, now).reached;
  return planJob(
    st,
    {
      state: st.outcome === "Worked" ? "done" : "cancelled",
      line: { label: "", text: [st.outcome === "Worked" && reached ? "" : st.outcome, st.why].filter(Boolean).join(" \u00b7 ") },
      progress: null,
      time: { main: "", sub: "" },
      at: iso(st.updatedAt),
      atMs: st.updatedAt || 0,
    },
    now,
  );
};

const headlineOf = (held, running, scheduled) => {
  const parts = [];
  if (held > 0) parts.push(`${numWord(held)} ${plural(held, "job is", "jobs are")} held up.`);
  if (running > 0) parts.push(held > 0 ? `${numWord(running)} more ${plural(running, "is", "are")} running.` : `${numWord(running)} ${plural(running, "job is", "jobs are")} running.`);
  if (!held && !running) parts.push(scheduled > 0 ? "Nothing is running right now." : "Nothing is running.");
  return parts.join(" ");
};

const sublineOf = (comingUp, earlier, quietBoard) => {
  const parts = [];
  if (comingUp.length) {
    const first = comingUp[0];
    const label = first.time.sub === "tomorrow" ? `${first.time.main} tomorrow` : first.time.main;
    parts.push(quietBoard || comingUp.length === 1 ? `${first.title} is next, at ${label}.` : `${numWord(comingUp.length)} coming up, the next at ${label}.`);
  }
  const today = earlier.filter((g) => g.day === "Today").flatMap((g) => g.jobs).filter((j) => j.state !== "cancelled");
  if (today.length) parts.push(`${numWord(today.length)} finished today.`);
  return parts.length ? parts.join(" ") : null;
};

/**
 * `sections` = backgroundSections(...) output. Lanes: heldUp (waiting / needs you, then running and stale = quiet),
 * now (running, not stale; what is behind first), comingUp (scheduled, soonest first), earlier (done / failed /
 * cancelled jobs and plans that worked, grouped by day, newest first), triedPlans (plans that ended without working).
 * `headline` and `subline` are the web's sentences.
 */
export function backgroundBoard({ sections, now = Date.now() }) {
  const { waiting = [], scheduled = [], running = [], done = [], strategies = {} } = sections || {};
  const { trying = [], refused = [], tried = [] } = strategies;
  const RANK = { needs_you: 0, blocked: 0, refused: 0, waiting: 1, quiet: 2 };
  const heldUp = [
    ...waiting.map((i) => heldJob(i, now)),
    ...running.filter((i) => i.stale).map((i) => quietJob(i, now)),
    ...refused.map((st) => heldPlan(st, now)),
    ...trying.filter(planIsHeld).map((st) => heldPlan(st, now)),
  ].sort((a, b) => (RANK[a.state] ?? 3) - (RANK[b.state] ?? 3));
  // What is behind comes first, then the newest report.
  const nowJobs = [...running.filter((i) => !i.stale).map((i) => runningJob(i, now)), ...trying.filter((st) => !planIsHeld(st)).map((st) => planJob(st, {}, now))].sort(
    (a, b) => Number(b.behind) - Number(a.behind) || Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0),
  );
  const comingUp = scheduled.map((i) => scheduledJob(i, now));
  // A plan that worked is a finished job; the fold keeps the ones that did not.
  const worked = tried.filter((st) => st.outcome === "Worked").map((st) => triedPlan(st, now));
  const earlierJobs = [...done.map(earlierJob), ...worked].sort((a, b) => b.atMs - a.atMs);
  const triedPlans = tried.filter((st) => st.outcome !== "Worked").map((st) => triedPlan(st, now));
  triedPlans.forEach((j) => delete j.atMs);
  const earlier = [];
  earlierJobs.forEach((j) => {
    const day = dayLabel(j.atMs, now);
    const group = earlier[earlier.length - 1];
    if (group && group.day === day) group.jobs.push(j);
    else earlier.push({ day, date: `${new Date(j.atMs).getFullYear()}-${pad(new Date(j.atMs).getMonth() + 1)}-${pad(new Date(j.atMs).getDate())}`, jobs: [j] });
  });
  earlierJobs.forEach((j) => delete j.atMs);
  const empty = !heldUp.length && !nowJobs.length && !comingUp.length && !earlierJobs.length && !triedPlans.length;
  return {
    headline: empty ? "Nothing is running." : headlineOf(heldUp.length, nowJobs.length, comingUp.length),
    subline: empty ? null : sublineOf(comingUp, earlier, !heldUp.length && !nowJobs.length),
    heldUp,
    now: nowJobs,
    comingUp,
    earlier,
    triedPlans,
    empty,
  };
}
