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
// Left out on purpose, because Background draws them in their own panels rather than as jobs: the strategy, rules,
// my_state, advantage and waiting-table bodies. Their lines are dropped from a detail and a report of those kinds is not
// returned.

export const WORK_STATUSES = ["running", "waiting", "done", "failed", "scheduled", "cancelled", "stuck"];
export const WORK_NEEDS = ["card", "payment", "mandate", "human"];
export const STALE_AFTER_MS = 10 * 60 * 1000;
export const DONE_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_STEPS = 40;
const STEP_MAX_CHARS = 120;
const LINE_MAX_CHARS = 200;
const DETAIL_LINE_RE = /^(where|needs|steps|strategy|advantage|waiting|rules|my_state):[ \t]*(.*)$/;
const DUE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const WORK_KINDS = ["delegation", "task", "strategy", "rules", "my_state"];
const STRATEGY_STATUSES = ["attempting", "blocked", "succeeded", "abandoned", "superseded"];
const STRATEGY_AS_WORK = { attempting: "running", blocked: "running", succeeded: "done", abandoned: "cancelled", superseded: "cancelled" };
const WORK_REPEATS = ["hourly", "daily", "weekdays", "weekly", "monthly"];
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HANDLE_RE = /^[A-Za-z0-9_.-]{1,40}$/;
export const WORK_MARKER_RE = /^\[\[SALT-WORK ([^\]\n]*)\]\]\n?/;
const PROGRESS_FRACTION_RE = /^(0(\.\d+)?|1(\.0+)?)$/;
const PROGRESS_STEP_RE = /^(\d{1,3})\/(\d{1,3})$/;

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

/** The report in a plaintext, or null when it is not one (or is a kind Background draws elsewhere). */
export function parseWorkReport(plaintext) {
  const text = typeof plaintext === "string" ? plaintext : "";
  const match = WORK_MARKER_RE.exec(text);
  if (!match) return null;
  const attrs = {};
  match[1].split(/\s+/).forEach((pair) => {
    const eq = pair.indexOf("=");
    if (eq > 0) attrs[pair.slice(0, eq)] = pair.slice(eq + 1);
  });
  if (attrs.kind === "strategy" && STRATEGY_STATUSES.includes(attrs.status)) attrs.status = STRATEGY_AS_WORK[attrs.status];
  if (!ID_RE.test(attrs.id || "") || !WORK_STATUSES.includes(attrs.status)) return null;
  if (["strategy", "rules", "my_state"].includes(attrs.kind)) return null;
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
    if (step >= 1 && of >= step) report.progress = { ...(report.progress || {}), step, of };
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
    if (m[1] === "steps") {
      const steps = parseSteps(value);
      if (steps) report.steps = steps;
    } else if (m[1] === "where" || m[1] === "needs") {
      if (value) report[m[1]] = value.slice(0, LINE_MAX_CHARS);
    }
    // strategy / advantage / waiting / rules / my_state lines: dropped (drawn in their own panels on the web)
  });
  const detail = kept.join("\n").trim();
  if (detail) report.detail = detail;
  if (report.status === "stuck" || (report.status === "waiting" && (report.where || report.needs || report.needsKind))) report.stuck = true;
  return report;
}

/**
 * Items are `{id, laneId, at (ms), work (a parsed report), withName, isOwn}`. One entry per piece of work (lane + id):
 * the latest status wins, the first report is when it started, the title is the ask, `stream` is every report in order.
 */
export function collectReports(items = []) {
  const byWork = new Map();
  [...items]
    .filter((item) => item && item.work && !item.isOwn)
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
        messageId: item.id,
        startedAt: prev ? prev.startedAt : item.at || 0,
        updatedAt: item.at || 0,
        stream,
      });
    });
  return [...byWork.values()];
}

/** Scheduled / running (stale after 10 min) / waiting / done, newest first. `waiting` includes plain questions, flagged by `stuck`. */
export function backgroundSections({ items = [], now = Date.now(), includeDone = true }) {
  const reports = collectReports(items);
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
  return { scheduled, running, waiting, done };
}

// ---------------------------------------------------------------------------------------------------------------------
// The four-lane board: what the web's Background panel shows (salt-fe 0.269.0, src/components/chats/tasks/board.js
// backgroundBoard), read as data. Ports, for what a work report alone can say (no browser steps, computer sessions or
// strategies here, so those lanes' sources are absent):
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
const progressOf = (p) => {
  if (!p) return null;
  if (Number.isFinite(p.step) && Number.isFinite(p.of) && p.of >= p.step) return { step: p.step, of: p.of };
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
    time: { main: clock(now - item.startedAt), sub: progress && progress.step ? `step ${progress.step} of ${progress.of}` : "running" },
    progress,
  });
};

const scheduledJob = (item, now) => job(item, { state: "scheduled", time: comingTime(item.due, now) });

const earlierJob = (item) => {
  const failed = item.status === "failed";
  const cancelled = item.status === "cancelled";
  const outcome = differs(item.outcome, item.title) ? item.outcome : "";
  const text = cancelled ? "You cancelled it. It will not run again." : failed ? `Stopped.${outcome ? ` ${outcome}` : ""}` : outcome || "Finished.";
  const took = span(Math.max(0, item.updatedAt - (item.startedAt || item.updatedAt)));
  return job(item, {
    state: cancelled ? "cancelled" : failed ? "failed" : "done",
    line: { label: "", text },
    time: { main: hhmm(item.updatedAt), sub: cancelled ? "" : `${failed ? "after" : "took"} ${took}` },
    at: iso(item.updatedAt),
    atMs: item.updatedAt,
  });
};

const headlineOf = (held, running) => {
  const parts = [];
  if (held > 0) parts.push(`${numWord(held)} ${plural(held, "job is", "jobs are")} held up.`);
  if (running > 0) parts.push(held > 0 ? `${numWord(running)} more ${plural(running, "is", "are")} running.` : `${numWord(running)} ${plural(running, "job is", "jobs are")} running.`);
  if (!held && !running) parts.push("Nothing is running.");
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
 * now (running, not stale), comingUp (scheduled, soonest first), earlier (done / failed / cancelled grouped by day,
 * newest first). `headline` and `subline` are the web's sentences.
 */
export function backgroundBoard({ sections, now = Date.now() }) {
  const { waiting = [], scheduled = [], running = [], done = [] } = sections || {};
  const RANK = { needs_you: 0, waiting: 1, quiet: 2 };
  const heldUp = [...waiting.map((i) => heldJob(i, now)), ...running.filter((i) => i.stale).map((i) => quietJob(i, now))].sort((a, b) => RANK[a.state] - RANK[b.state]);
  const nowJobs = running.filter((i) => !i.stale).map((i) => runningJob(i, now));
  const comingUp = scheduled.map((i) => scheduledJob(i, now));
  const earlierJobs = done.map(earlierJob).sort((a, b) => b.atMs - a.atMs);
  const earlier = [];
  earlierJobs.forEach((j) => {
    const day = dayLabel(j.atMs, now);
    const group = earlier[earlier.length - 1];
    if (group && group.day === day) group.jobs.push(j);
    else earlier.push({ day, date: `${new Date(j.atMs).getFullYear()}-${pad(new Date(j.atMs).getMonth() + 1)}-${pad(new Date(j.atMs).getDate())}`, jobs: [j] });
  });
  earlierJobs.forEach((j) => delete j.atMs);
  const empty = !heldUp.length && !nowJobs.length && !comingUp.length && !earlierJobs.length;
  return {
    headline: empty ? "Nothing is running." : headlineOf(heldUp.length, nowJobs.length),
    subline: empty ? null : sublineOf(comingUp, earlier, !heldUp.length && !nowJobs.length),
    heldUp,
    now: nowJobs,
    comingUp,
    earlier,
    empty,
  };
}
