// Pure rendering for `portico watch` — no I/O, no stdout. The driver (commands/watch.ts)
// feeds it the folded runs list + the selected row id and writes the returned frame.
// Kept pure so the bucketing, summary, and row layout are unit-testable.

import { formatAgo, formatDuration } from "../duration.ts";
import type { Run } from "@portico/orchestrator";

export type Bucket = "decide" | "active" | "done";

/** A folded run as the listing returns it, plus the transient `_active`/`_children` fields. */
export interface BoardRun {
  id: string;
  status: string;
  name?: string;
  label?: string;
  task: string;
  targetAgent: string;
  mode?: string;
  role?: string;
  groupId?: string;
  updatedAt: string;
  createdAt: string;
  /** When the agent started working — the duration clock's start (falls back to createdAt). */
  startedAt?: string;
  /** When the run finished computing — preserved across apply/discard, so it's the true
   *  end of the duration clock for a done run. */
  completedAt?: string;
  active: boolean;
  /** Event-log mtime for in-flight runs — lets the board flag silence (time since last event). */
  lastEventAt?: string;
  children: BoardRun[];
}

export interface RunRow {
  run: BoardRun;
  bucket: Bucket;
  isChild: boolean;
}

/** Statuses that need a human decision (apply / resolve), surfaced at the top. */
const DECIDE = new Set(["ready", "partial", "conflict"]);
/** In-flight statuses. */
const ACTIVE = new Set(["created", "planning", "running", "testing", "reviewing"]);

const ANSI = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  inverse: "\x1b[7m",
  green: "\x1b[32m",
  red: "\x1b[31m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  grey: "\x1b[90m",
};

/** Normalize a raw folded Run (with transient `_active`/`_children`) into a BoardRun. */
export function normalizeRun(raw: Run): BoardRun {
  const rec = raw as unknown as Record<string, unknown>;
  const children = (rec["_children"] as Run[] | undefined) ?? [];
  return {
    id: raw.id,
    status: raw.status,
    name: raw.name,
    label: raw.label,
    task: raw.task,
    targetAgent: raw.targetAgent,
    mode: raw.mode,
    role: raw.role,
    groupId: raw.groupId ?? raw.parentRunId,
    updatedAt: raw.updatedAt,
    createdAt: raw.createdAt,
    ...(raw.startedAt ? { startedAt: raw.startedAt } : {}),
    ...(raw.completedAt ? { completedAt: raw.completedAt } : {}),
    active: rec["_active"] === true,
    ...(typeof rec["_lastEventAt"] === "string" ? { lastEventAt: rec["_lastEventAt"] as string } : {}),
    children: children.map(normalizeRun),
  };
}

export function bucketOf(status: string): Bucket {
  if (DECIDE.has(status)) return "decide";
  if (ACTIVE.has(status)) return "active";
  return "done";
}

export interface SummaryCounts {
  ready: number;
  partial: number;
  conflict: number;
  active: number;
  inactive: number;
  failed: number;
}

export function summaryCounts(runs: BoardRun[]): SummaryCounts {
  const c: SummaryCounts = { ready: 0, partial: 0, conflict: 0, active: 0, inactive: 0, failed: 0 };
  for (const r of runs) {
    if (r.status === "ready") c.ready++;
    else if (r.status === "partial") c.partial++;
    else if (r.status === "conflict") c.conflict++;
    else if (r.status === "failed" || r.status === "cancelled") c.failed++;
    if (r.active) c.active++;
    else if (bucketOf(r.status) === "active") c.inactive++;
  }
  return c;
}

/** Compact one-line summary, e.g. "3 ready · 1 conflict · 2 active". Plain text. */
export function summaryLine(runs: BoardRun[]): string {
  const c = summaryCounts(runs);
  const parts: string[] = [];
  if (c.ready) parts.push(`${c.ready} ready`);
  if (c.partial) parts.push(`${c.partial} partial`);
  if (c.conflict) parts.push(`${c.conflict} conflict`);
  if (c.active) parts.push(`${c.active} active`);
  if (c.inactive) parts.push(`${c.inactive} inactive`);
  if (c.failed) parts.push(`${c.failed} failed`);
  return parts.length ? parts.join(" · ") : "no runs";
}

/** Ready/total children for a group row (the `done/total` progress borrow). */
export function groupProgress(run: BoardRun): { ready: number; total: number; failed: number } {
  const total = run.children.length;
  const ready = run.children.filter((c) => c.status === "ready").length;
  const failed = run.children.filter((c) => c.status === "failed" || c.status === "cancelled").length;
  return { ready, total, failed };
}

export interface BuildRowsOptions {
  /** Max folded (applied/discarded) done rows before collapsing into "… N more". */
  doneCap?: number;
}

/**
 * Flatten runs into the ordered, selectable rows the board shows: decide bucket first,
 * then active, then done. Group rows are followed by their (indented) child rows. Failed
 * runs always stay visible; surplus applied/discarded rows fold away.
 */
export function buildRows(runs: BoardRun[], opts: BuildRowsOptions = {}): { rows: RunRow[]; foldedDone: number } {
  const doneCap = opts.doneCap ?? 8;
  const byBucket: Record<Bucket, BoardRun[]> = { decide: [], active: [], done: [] };
  for (const r of runs) byBucket[bucketOf(r.status)].push(r);
  for (const b of Object.keys(byBucket) as Bucket[]) {
    byBucket[b].sort((a, z) => recentTimestamp(z).localeCompare(recentTimestamp(a)));
  }

  const rows: RunRow[] = [];
  const pushRun = (run: BoardRun, bucket: Bucket) => {
    rows.push({ run, bucket, isChild: false });
    for (const child of run.children) rows.push({ run: child, bucket, isChild: true });
  };

  for (const run of byBucket.decide) pushRun(run, "decide");
  for (const run of byBucket.active) pushRun(run, "active");

  // Done: keep failed/cancelled always; fold surplus applied/discarded beyond the cap.
  const done = byBucket.done;
  const alwaysShow = done.filter((r) => r.status === "failed" || r.status === "cancelled");
  const foldable = done.filter((r) => r.status !== "failed" && r.status !== "cancelled");
  const shownFoldable = foldable.slice(0, doneCap);
  const foldedDone = foldable.length - shownFoldable.length;
  for (const run of [...alwaysShow, ...shownFoldable]) pushRun(run, "done");

  return { rows, foldedDone };
}

function color(status: string): string {
  switch (status) {
    case "ready":
      return ANSI.green;
    case "applied":
      return ANSI.green;
    case "partial":
      return ANSI.yellow;
    case "conflict":
    case "failed":
      return ANSI.red;
    case "cancelled":
    case "discarded":
      return ANSI.grey;
    default:
      return ANSI.cyan; // in-flight
  }
}

/** Duration shown in the rightmost time column: elapsed-so-far while in flight, else the
 *  finished span (startedAt → completedAt). Both endpoints survive apply/discard, so the
 *  column always means the same thing — "how long the run took" — regardless of state. */
function durationMs(run: BoardRun, now: number): number {
  const start = Date.parse(run.startedAt ?? run.createdAt);
  if (!Number.isFinite(start)) return 0;
  // A persisted in-flight status keeps accruing elapsed time even if its controller disappeared;
  // the row separately marks that process as inactive instead of presenting a frozen duration.
  const endRaw = bucketOf(run.status) === "active" ? now : Date.parse(run.completedAt ?? run.updatedAt);
  const end = Number.isFinite(endRaw) ? endRaw : now;
  return Math.max(0, end - start);
}

function recentTimestamp(run: BoardRun): string {
  let latest = run.lastEventAt ?? run.updatedAt;
  for (const child of run.children) {
    const candidate = recentTimestamp(child);
    if (candidate.localeCompare(latest) > 0) latest = candidate;
  }
  return latest;
}

function charWidth(char: string): number {
  const cp = char.codePointAt(0) ?? 0;
  if (cp === 0x200d || cp === 0xfe0e || cp === 0xfe0f || /\p{Mark}/u.test(char)) return 0;
  if (
    cp >= 0x1100 &&
    (cp <= 0x115f ||
      cp === 0x2329 ||
      cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1faff) ||
      (cp >= 0x20000 && cp <= 0x3fffd))
  ) return 2;
  return 1;
}

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function graphemes(text: string): string[] {
  return Array.from(GRAPHEME_SEGMENTER.segment(text), (entry) => entry.segment);
}

function graphemeWidth(grapheme: string): number {
  if (/\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(grapheme)) return 2;
  return Array.from(grapheme).reduce((width, char) => width + charWidth(char), 0);
}

function displayWidth(text: string): number {
  return graphemes(text).reduce((width, grapheme) => width + graphemeWidth(grapheme), 0);
}

function truncateDisplay(text: string, width: number): string {
  if (width <= 0) return "";
  if (displayWidth(text) <= width) return text;
  if (width === 1) return "…";
  let out = "";
  let used = 0;
  for (const grapheme of graphemes(text)) {
    const next = graphemeWidth(grapheme);
    if (used + next > width - 1) break;
    out += grapheme;
    used += next;
  }
  return `${out}…`;
}

function pad(text: string, width: number): string {
  const truncated = truncateDisplay(text, width);
  return truncated + " ".repeat(Math.max(0, width - displayWidth(truncated)));
}

function rowLayout(columns: number): { name: number; agent: number; info: number } {
  if (columns >= 90) {
    const name = 22;
    const agent = 10;
    return { name, agent, info: Math.max(12, columns - 23 - name - agent) };
  }
  if (columns >= 70) {
    const name = 16;
    const agent = 8;
    return { name, agent, info: Math.max(10, columns - 23 - name - agent) };
  }
  const name = Math.max(8, Math.min(14, columns - 36));
  return { name, agent: 0, info: Math.max(4, columns - 22 - name) };
}

function rowLine(row: RunRow, selected: boolean, now: number, columns: number): string {
  const { run, isChild } = row;
  const layout = rowLayout(Math.max(40, columns));
  const indent = isChild ? "  └ " : "  ";
  const badge = `${color(run.status)}${pad(run.status, 9)}${ANSI.reset}`;
  const display = isChild ? run.label ?? run.name ?? run.id : run.name ?? run.id;
  const name = pad(display, layout.name);
  const agent = layout.agent ? ` ${ANSI.dim}${pad(run.targetAgent, layout.agent)}${ANSI.reset}` : "";

  let info: string;
  if (!isChild && run.role === "group") {
    const p = groupProgress(run);
    info = `${run.mode ?? "group"} · ${p.ready}/${p.total} ready${p.failed ? ` · ${p.failed} failed` : ""}`;
  } else {
    const task = run.task.replace(/\s+/g, " ").trim();
    const activityAt = run.lastEventAt ?? run.updatedAt;
    // Active rows lead with idle time (since last event) so a stalled run is obvious even when
    // the task text is truncated; the idle marker survives the pad/truncate below.
    if (run.active) info = `⏱ ${formatAgo(activityAt, now)} idle · ${task}`;
    else if (bucketOf(run.status) === "active") {
      const last = ` · last event ${formatAgo(activityAt, now)} ago`;
      info = `⚠ process inactive${last} · ${task}`;
    } else info = task;
  }
  // Rightmost column is the run's duration (elapsed while active, final span when done) —
  // a single consistent meaning. Silence/staleness rides in the inline ⏱ idle marker above.
  const age = `${ANSI.dim}${pad(formatDuration(durationMs(run, now)), 4)}${ANSI.reset}`;
  const activeMark = run.active
    ? `${ANSI.cyan}●${ANSI.reset} `
    : bucketOf(run.status) === "active"
      ? `${ANSI.yellow}!${ANSI.reset} `
      : "  ";

  const line = `${indent}${activeMark}${badge} ${name}${agent} ${pad(info, layout.info)} ${age}`;
  return selected ? `${ANSI.inverse}${stripForSelect(line)}${ANSI.reset}` : line;
}

/** Inverse video doesn't compose with nested color codes; flatten to plain text when selected. */
function stripForSelect(line: string): string {
  // eslint-disable-next-line no-control-regex
  return line.replace(/\x1b\[[0-9;]*m/g, "");
}

const HEADERS: Record<Bucket, string> = {
  decide: "Needs decision",
  active: "Working",
  done: "Done",
};

export interface RenderOptions {
  doneCap?: number;
  repoLabel?: string;
  columns?: number;
  rows?: number;
}

/** Build the full frame string for the current runs + selection. */
export function renderFrame(
  runs: BoardRun[],
  selectedId: string | undefined,
  opts: RenderOptions = {},
  now = Date.now(),
): string {
  const { rows, foldedDone } = buildRows(runs, { doneCap: opts.doneCap });
  const columns = Math.max(40, opts.columns ?? 100);
  const terminalRows = Math.max(6, opts.rows ?? Number.POSITIVE_INFINITY);
  const lines: string[] = [];
  const title = `${ANSI.bold}portico watch${ANSI.reset}`;
  const titleWidth = displayWidth("portico watch");
  const summary = truncateDisplay(summaryLine(runs), Math.max(8, columns - titleWidth - 3));
  const repoWidth = Math.max(0, columns - titleWidth - displayWidth(summary) - 4);
  const repo = opts.repoLabel && repoWidth ? ` ${ANSI.dim}${truncateDisplay(opts.repoLabel, repoWidth)}${ANSI.reset}` : "";
  lines.push(`${title}${repo}   ${summary}`);
  lines.push("");

  const body: Array<{ text: string; runId?: string }> = [];
  if (rows.length === 0) {
    body.push({ text: `${ANSI.dim}${truncateDisplay('No runs. Start one with: portico delegate --to <agent> --task "…"', columns)}${ANSI.reset}` });
  }

  let lastBucket: Bucket | undefined;
  for (const row of rows) {
    if (row.bucket !== lastBucket) {
      if (lastBucket !== undefined) body.push({ text: "" });
      body.push({ text: `${ANSI.bold}${HEADERS[row.bucket]}${ANSI.reset}` });
      lastBucket = row.bucket;
    }
    body.push({ text: rowLine(row, row.run.id === selectedId, now, columns), runId: row.run.id });
  }
  if (foldedDone > 0) body.push({ text: `${ANSI.dim}  … ${foldedDone} more done${ANSI.reset}` });

  const bodyBudget = Number.isFinite(terminalRows) ? Math.max(1, terminalRows - 4) : body.length;
  lines.push(...viewport(body, selectedId, bodyBudget).map((entry) => entry.text));

  lines.push("");
  const help = columns >= 110
    ? "↑/↓ move · a apply · d discard · c cancel · f follow · r review · i integrate · enter status · q quit"
    : "↑↓ move · a/d/c · f/r/i · ↵ status · q quit";
  lines.push(`${ANSI.dim}${truncateDisplay(help, columns)}${ANSI.reset}`);
  return lines.join("\n");
}

function viewport(
  body: Array<{ text: string; runId?: string }>,
  selectedId: string | undefined,
  budget: number,
): Array<{ text: string; runId?: string }> {
  if (body.length <= budget) return body;
  const selected = Math.max(0, body.findIndex((entry) => entry.runId === selectedId));
  if (budget === 1) return [body[selected] ?? body[0]!];

  let contentBudget = Math.max(1, budget - 2);
  let start = Math.max(0, Math.min(body.length - contentBudget, selected - Math.floor(contentBudget / 2)));
  let end = Math.min(body.length, start + contentBudget);
  if (start === 0) end = Math.min(body.length, budget - 1);
  if (end === body.length) start = Math.max(0, body.length - (budget - 1));

  const out: Array<{ text: string; runId?: string }> = [];
  if (start > 0) out.push({ text: `${ANSI.dim}  … ${start} rows above${ANSI.reset}` });
  out.push(...body.slice(start, end));
  if (end < body.length) out.push({ text: `${ANSI.dim}  … ${body.length - end} rows below${ANSI.reset}` });
  return out.slice(0, budget);
}

/** The selectable rows in display order — the driver navigates this with ↑/↓. */
export function selectableRows(runs: BoardRun[], opts: BuildRowsOptions = {}): RunRow[] {
  return buildRows(runs, opts).rows;
}

/** ANSI-free snapshot, used when stdout is not a TTY (pipes / `--once`). Tab-separated. */
export function renderPlain(runs: BoardRun[], now = Date.now()): string {
  const lines: string[] = [`portico watch — ${summaryLine(runs)}`];
  const { rows, foldedDone } = buildRows(runs);
  let lastBucket: Bucket | undefined;
  for (const row of rows) {
    if (row.bucket !== lastBucket) {
      lines.push(`\n${HEADERS[row.bucket]}`);
      lastBucket = row.bucket;
    }
    const r = row.run;
    const disp = row.isChild ? r.label ?? r.name ?? r.id : r.name ?? r.id;
    let info: string;
    if (!row.isChild && r.role === "group") {
      const p = groupProgress(r);
      info = `${r.mode ?? "group"} ${p.ready}/${p.total} ready`;
    } else {
      const task = r.task.replace(/\s+/g, " ").trim();
      const activityAt = r.lastEventAt ?? r.updatedAt;
      if (r.active) info = `idle ${formatAgo(activityAt, now)} · ${task}`;
      else if (bucketOf(r.status) === "active") {
        const last = ` · last event ${formatAgo(activityAt, now)} ago`;
        info = `process inactive${last} · ${task}`;
      } else info = task;
    }
    const mark = r.active ? "* " : "  ";
    lines.push(
      `${row.isChild ? "  └ " : "  "}${mark}${r.status.padEnd(9)}\t${disp}\t${r.targetAgent}\t${info}\t${formatDuration(durationMs(r, now))}`,
    );
  }
  if (foldedDone > 0) lines.push(`  … ${foldedDone} more done`);
  return lines.join("\n");
}
