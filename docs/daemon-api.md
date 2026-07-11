# Daemon API

The Portico daemon exposes a local HTTP API. JSON endpoints return JSON responses.
Streaming endpoints return newline-delimited JSON.

Default base URL:

```text
http://127.0.0.1:8787
```

## Authentication

If the daemon is configured with a token, every request must include:

```http
Authorization: Bearer <token>
```

Without a configured token, requests are accepted without authentication. LAN exposure is
refused unless a token is configured.

## Error Shape

JSON error responses use:

```json
{
  "error": "Human-readable message.",
  "code": "machine_code"
}
```

Streaming endpoints may either return normal JSON errors before streaming starts or emit
terminal `error` events in the NDJSON stream.

## `GET /health`

Returns daemon health and version.

```bash
curl -s http://127.0.0.1:8787/health
```

Response:

```json
{
  "ok": true,
  "name": "portico",
  "version": "0.1.0"
}
```

## `GET /agents`

Returns discovered agents.

```bash
curl -s http://127.0.0.1:8787/agents
```

Response:

```json
{
  "agents": [
    {
      "provider": "codex",
      "displayName": "Codex",
      "available": true,
      "path": "/usr/local/bin/codex",
      "version": "1.0.0",
      "versionStatus": "ok",
      "protocols": ["app-server", "json-stream", "generic-cli"],
      "source": "path"
    }
  ]
}
```

## `POST /reload`

Re-runs agent discovery and returns the new agent list.

```bash
curl -s -X POST http://127.0.0.1:8787/reload
```

Response:

```json
{
  "agents": []
}
```

## `POST /chat`

Runs one agent turn and streams `RuntimeEvent` objects as NDJSON.

```bash
curl -N http://127.0.0.1:8787/chat \
  -H 'Content-Type: application/json' \
  -d '{
    "provider": "claude",
    "messages": [
      { "role": "user", "content": "Summarize this repo" }
    ],
    "options": {
      "cwd": ".",
      "timeoutMs": 120000
    }
  }'
```

Request shape:

```ts
interface ChatRequest {
  provider: string;
  context?: ContextBundle;
  contextUrl?: string;
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>;
  options?: {
    cwd?: string;
    timeoutMs?: number;
    stream?: boolean;
    model?: string;
    maxContextChars?: number;
    maxOutputChars?: number;
    autoEdit?: boolean;
    readOnly?: boolean; // require provider-native enforcement; fails with read_only_unsupported
  };
  sessionId?: string;
}
```

Stream event examples:

```json
{"type":"start","sessionId":"...","provider":"claude"}
{"type":"content","delta":"..."}
{"type":"reasoning","delta":"..."}
{"type":"tool_call","name":"Read","input":{"file_path":"README.md"}}
{"type":"tool_result","name":"Read","output":"..."}
{"type":"done","message":"..."}
```

The response also includes:

```http
X-Portico-Session: <session_id>
```

Send that session id on a later request to continue the session when the provider supports
resume and the `cwd` matches.

## `GET /sessions`

Lists in-memory sessions.

```bash
curl -s http://127.0.0.1:8787/sessions
```

Response:

```json
{
  "sessions": [
    {
      "id": "...",
      "provider": "claude",
      "cwd": "/path/to/repo",
      "agentSessionId": "...",
      "status": "active",
      "turns": 1,
      "createdAt": 1760000000000,
      "updatedAt": 1760000000000
    }
  ]
}
```

## `DELETE /sessions/:id`

Deletes a session handle from the in-memory store.

```bash
curl -s -X DELETE http://127.0.0.1:8787/sessions/<session_id>
```

Response:

```json
{
  "ok": true
}
```

## `POST /delegate`

Starts a delegation run and streams `DelegationEvent` objects as NDJSON.

```bash
curl -N http://127.0.0.1:8787/delegate \
  -H 'Content-Type: application/json' \
  -d '{
    "to": "codex",
    "repo": ".",
    "task": "Create delegated.txt",
    "testCommands": ["test -f delegated.txt"]
  }'
```

Request shape:

```ts
interface DelegateRequest {
  from?: string;
  to: string;
  compareTargets?: string[];
  children?: ChildSpec[];
  maxParallel?: number;
  fanIn?: FanInPolicy;
  repo: string;
  task: string;
  mode?: "implement" | "review" | "compare" | "split";
  isolation?: "worktree" | "shared" | {
    workspace: "worktree" | "shared";
    baseRef?: string;
    cleanup?: "manual" | "onNoChanges" | "onSuccess" | "always";
  };
  baseRef?: string;
  cleanup?: "manual" | "onNoChanges" | "onSuccess" | "always";
  permissionProfile?: "default" | "read-only" | "auto-edit";
  testCommands?: string[];
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  timeoutMs?: number;
  expectNoChanges?: boolean;       // no-change is an acceptable outcome (suppresses the no-change warning)
  expectedChangePaths?: string[];  // paths expected to change; drives the Coverage section + gap warning
  continuationHistory?: Array<{ kind: "resume" | "continue"; instruction: string; at: string }>;
  depth?: number;
}

interface ChildSpec {
  to: string;
  task?: string;        // required in split mode (the complementary sub-task)
  permissionProfile?: "default" | "read-only" | "auto-edit";
  model?: string;
  effort?: string;
  allowedPaths?: string[];
  forbiddenPaths?: string[];
  label?: string;
}

interface FanInPolicy {
  // Patch merge strategy. Defaults by mode: compare → "none", split → "integration".
  merge?: "none" | "sequential" | "integration";
  // Optional judge: a read-only review run that evaluates the candidate / merged diffs.
  judge?: { to: string; instruction?: string };
}
```

A split request supplies `mode: "split"` and `children` with a `task` each:

```json
{
  "to": "claude",
  "repo": ".",
  "task": "Add OAuth login end-to-end",
  "mode": "split",
  "children": [
    { "to": "claude", "task": "Backend OAuth routes", "allowedPaths": ["src/server/**"] },
    { "to": "codex", "task": "Login UI", "allowedPaths": ["src/web/**"] }
  ],
  "fanIn": { "merge": "integration", "judge": { "to": "gemini" } }
}
```

Event examples:

```json
{"type":"run_start","runId":"run_...","status":"created"}
{"type":"worktree_created","runId":"run_...","path":".portico/worktrees/run_...","branch":"portico/run_..."}
{"type":"agent_start","runId":"run_...","agent":"codex"}
{"type":"agent_event","runId":"run_...","event":{"type":"content","delta":"..."}}
{"type":"idle_warning","runId":"run_...","idleForMs":120000}
{"type":"diff_ready","runId":"run_...","path":".portico/runs/run_.../diff.patch","changedFiles":["delegated.txt"]}
{"type":"verdict_update","runId":"run_...","verdict":{"status":"running","reviewDecision":"needs_attention","readiness":"not_ready","changedFiles":["delegated.txt"],"tests":{"total":0,"passed":0,"failed":0},"verify":{"total":0,"passed":0,"failed":0},"sandboxEscaped":false,"topRisks":["path policy: passed"]}}
{"type":"test_start","runId":"run_...","command":"npm test"}
{"type":"test_done","runId":"run_...","command":"npm test","status":"passed","exitCode":0}
{"type":"run_done","runId":"run_...","status":"ready","reportPath":"...","resultPath":"...","verdict":{"status":"ready","reviewDecision":"approve","readiness":"ready","changedFiles":["delegated.txt"],"tests":{"total":1,"passed":1,"failed":0},"verify":{"total":0,"passed":0,"failed":0},"sandboxEscaped":false,"topRisks":["tests: 1/1 passed"]}}
```

A single (non-group) run's terminal event — `run_done` on success, `run_error` on a crash,
timeout, or cancellation — carries this `verdict` block so a caller never has to re-derive it
from `result.json`, `report.md`, or a separate review call: `changedFiles`, `diffSummary`
(`git diff --name-status`/`--stat`/`--check`), `tests`/`verify` tallies, `pathPolicy`,
`sandboxEscaped`, `reviewDecision`, a single `readiness` readout
(`ready`/`needs_attention`/`not_ready`), and `topRisks` (flattened, human-readable risk lines).
Group-run `run_done` (below) does not carry `verdict` — aggregate the children's own verdicts
via `GET /runs/<group_id>` or `portico review <group_id>` instead.

`idle_warning` is the first stage of the two-stage idle watchdog: emitted when the agent has
produced no activity (stdout/stderr, a streamed event, or — for worktree runs — a worktree file
change) for the current idle window, carrying `idleForMs`. It is informational; the run is only
aborted with `agent_stalled` if a larger hard ceiling then elapses with still no activity.

`verdict_update` is a single-run-only mid-flight checkpoint: emitted once, right after
`diff_ready` and before any test/verify command runs, carrying the same `RunVerdict` shape as
`run_done` but necessarily `readiness: "not_ready"` (the run isn't done yet — this is an honest
in-progress snapshot, not a prediction). It exists so a caller watching a run through a
potentially long test phase has a trustworthy, Portico-authored signal (`changedFiles`,
`diffSummary`, `pathPolicy`, `sandboxEscaped`) to look at instead of only raw `agent_event`
narration. Group/child runs never emit `verdict_update`. In the CLI's default (non-`--json`)
rendering, this prints as a clearly Portico-labeled line, and the first `agent_event`
content/reasoning delta for a run is preceded by an "agent narration (unverified, not Portico's
verdict)" banner — printed once per run, not per chunk — so raw agent text is never visually
confused with Portico's own structured events.

`sandbox_escape_detected` is emitted only when a worktree-isolated run changes the
caller's main checkout. Such a run is marked `failed`; the worktree diff remains separate
from the out-of-tree changes.

```json
{"type":"sandbox_escape_detected","runId":"run_...","changes":[{"path":"docs/generated.md","status":"??","raw":"?? docs/generated.md"}]}
{"type":"run_done","runId":"run_...","status":"failed","reportPath":"...","resultPath":"...","verdict":{"status":"failed","reviewDecision":"needs_attention","readiness":"not_ready","changedFiles":["delegated.txt"],"sandboxEscaped":true,"tests":{"total":0,"passed":0,"failed":0},"verify":{"total":0,"passed":0,"failed":0},"topRisks":["sandbox escape: DETECTED"]}}
```

A run that errors, times out, or is cancelled mid-flight surfaces via `run_error` instead of
`run_done`, now carrying the same terminal fields (when the run got far enough to have a
result):

```json
{"type":"run_error","runId":"run_...","error":"Run cancelled by caller.","code":"cancelled","status":"cancelled","reportPath":"...","resultPath":"...","verdict":{"status":"cancelled","readiness":"not_ready","changedFiles":["delegated.txt"],"tests":{"total":0,"passed":0,"failed":0},"verify":{"total":0,"passed":0,"failed":0},"sandboxEscaped":false,"topRisks":["warning: Agent was cancelled but left 1 uncommitted file(s) in the worktree (partial work — review or resume)."]}}
```

Resume/continue errors use the same complete terminal shape. `run_active` means another
attempt is already running (apply/discard/integrate are also rejected while active);
`read_only_unsupported` means a shared review's provider has no declared native read-only
mode—retry with a supported provider or explicit worktree isolation.

For fan-out groups, the fan-in phase emits its own events on the group id after the
children drain and before the group's `run_done` (`runId` is the group id):

```json
{"type":"fanin_start","runId":"<group_id>","strategy":"merge"}
{"type":"merge_done","runId":"<group_id>","status":"ready"}
{"type":"fanin_start","runId":"<group_id>","strategy":"judge"}
{"type":"judge_done","runId":"<group_id>","recommendedChildId":"run_...","verdict":"approve"}
{"type":"run_done","runId":"<group_id>","status":"ready","reportPath":"...","resultPath":"..."}
```

On a merge conflict the group's `run_done` carries `status: "conflict"`:

```json
{"type":"merge_done","runId":"<group_id>","status":"conflict","conflicts":["src/auth.ts"]}
{"type":"run_done","runId":"<group_id>","status":"conflict","reportPath":"...","resultPath":"..."}
```

## `GET /runs?repo=<path>&flat=true`

Lists delegation runs for a repository. By default returns a folded view
(children nested under their group). Use `?flat=true` for the flat legacy listing.

```bash
curl -s "http://127.0.0.1:8787/runs?repo=$(pwd)"
curl -s "http://127.0.0.1:8787/runs?repo=$(pwd)&flat=true"
curl -s "http://127.0.0.1:8787/runs?repo=$(pwd)&status=failed,cancelled"
curl -s "http://127.0.0.1:8787/runs?repo=$(pwd)&since=7200000"
```

Query parameters:

| Param | Meaning |
| --- | --- |
| `repo` | Repository path (default: daemon cwd) |
| `flat` | `true` for the flat listing (no group folding) |
| `status` | Comma-separated status allow-list (server-side filter) |
| `since` | Only runs created within the last N **milliseconds** |

With `flat=true`, filters apply independently to each run. In the default folded view, a group is
kept when the group itself or any child matches; all of that group's children remain nested in the
response. This preserves accurate progress totals and the group id needed for child actions.

Response (runs with a live agent carry a transient `_active: true`):

```json
{
  "runs": []
}
```

## `GET /runs/:id?repo=<path>`

Returns run details. For group runs, includes `childRunIds` in the run object
and `childResults` / `groupSummary` in the result.

```bash
curl -s "http://127.0.0.1:8787/runs/<run_id>?repo=$(pwd)"
```

Response shape:

```ts
interface RunDetails {
  run: Run;
  artifacts: RunArtifact;
  result?: RunResult;
  // Live progress computed at query time (not persisted).
  progress?: {
    phase: RunStatus;            // mirrors run.status
    active: boolean;             // a live agent controller exists (group: any child)
    lastEvent?: { type: string; at: string };
  };
}
```

Relevant result shapes:

```ts
interface RunResult {
  run: Run;
  artifacts: RunArtifact;
  changedFiles: string[];
  tests: TestResult[];
  agentEvents: RuntimeEvent[];
  childResults?: RunResult[];      // canonical (Phase 2)
  compareResults?: RunResult[];    // legacy alias
  groupSummary?: {
    total: number;
    ready: number;
    failed: number;
    cancelled: number;
  };
  // Split groups (Phase 3) — fan-in outcome.
  merge?: {
    strategy: "sequential" | "integration";
    status: "ready" | "conflict";
    integrationWorktree?: string;
  };
  conflicts?: Array<{ file: string; child: string }>;
  // Set on each entry of a group's childResults: does this child's own patch apply to the base?
  applyCheck?: {
    applies: boolean;
    reason?: string;                                             // git apply --check error when it doesn't
    failures?: Array<{ file: string; line?: number }>;
  };
  judge?: {
    to: string;
    runId?: string;
    recommendedChildId?: string;                                 // compare
    ranking?: Array<{ childId: string; score?: number; note: string }>;
    verdict?: "approve" | "needs_attention";                     // split
  };
  sandboxEscaped?: boolean;
  outOfTreeChanges?: OutOfTreeChange[];
  agentGateMismatch?: boolean;
  gateWarnings?: string[];
  reviewDecision?: "approve" | "needs_attention";                  // Portico's own verdict from observed facts
  coverage?: {                                                     // when --expected-change was declared
    expected: string[];
    touched: string[];
    untouched: string[];                                           // gaps
    unexpected: string[];
  };
  telemetry?: RunTelemetry;
  error?: string;
}

interface TestResult {
  command: string;
  status: "passed" | "failed";
  exitCode: number | null;
  output: string;
  durationMs?: number;
}

interface OutOfTreeChange {
  path: string;
  status: string;
  raw: string;
}

interface RunTelemetry {
  totalDurationMs: number;
  worktreeSetupMs?: number;   // creating the isolated worktree (single/child runs)
  agentDurationMs?: number;
  diffMs?: number;            // generating the diff (single/child runs)
  testDurationMs: number;     // --test commands only
  verifyMs?: number;          // --verify commands, split out from testDurationMs
  fanInMs?: number;           // group runs: fan-in phase (merge + judge)
  usage: UsageTelemetry;
}

interface UsageTelemetry {
  available: boolean;
  raw?: unknown;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  unavailableReason?: string;
}
```

`usage.raw` is the provider-reported usage payload from the terminal agent event. Portico
extracts common token and cost fields when present, but it does not estimate missing
costs.

This raw `RunDetails` response has no computed `verdict` field — `portico status --json` (and
`--summary`) fetches it and derives `verdict` client-side with the same logic the `run_done` /
`run_error` events use, so a non-CLI HTTP client gets the readout by computing it from these
same `result` fields (or by replaying the run's `run_done`/`run_error` event, which already
carries it).

## `GET /runs/:id/events?repo=<path>`

Returns the stored delegation event log as NDJSON.

```bash
curl -N "http://127.0.0.1:8787/runs/<run_id>/events?repo=$(pwd)"
```

## `POST /runs/:id/apply?repo=<path>`

Applies a ready run. For a compare group, send `{ "child": "<child_id>" }` to apply one
candidate; for a split group, send `{ "all": true }` to apply the merged patch.

```bash
# Apply a single run
curl -s -X POST "http://127.0.0.1:8787/runs/<run_id>/apply?repo=$(pwd)"

# Apply a child from a compare group
curl -s -X POST "http://127.0.0.1:8787/runs/<group_id>/apply?repo=$(pwd)" \
  -H 'Content-Type: application/json' \
  -d '{"child": "<child_id>"}'

# Apply the merged patch from a split group
curl -s -X POST "http://127.0.0.1:8787/runs/<group_id>/apply?repo=$(pwd)" \
  -H 'Content-Type: application/json' \
  -d '{"all": true}'

# Land a run that only failed path policy, after confirming the out-of-scope path(s)
curl -s -X POST "http://127.0.0.1:8787/runs/<run_id>/apply?repo=$(pwd)" \
  -H 'Content-Type: application/json' \
  -d '{"allow": ["delegated.txt"]}'
```

A single run must be `implement`. A compare group apply without `child` returns an error; an
`all` apply against a compare group, or a group still in `conflict` / without a merged patch,
is refused (run `integrate` first for non-split groups).

`allow` lands a `failed` run (or, combined with `child`, a failed group child) whose only gate
failure was path policy: `result.pathPolicy.status === "failed"` with `notAllowed` paths and no
`forbidden` ones. Every path in `notAllowed` must be covered by one of the `allow` patterns, or
the apply is refused with the uncovered paths named. A `forbidden` violation is never overridable
— that run must be re-delegated. A successful override is recorded as `pathPolicyOverride: { allow,
appliedAt }` on the result for provenance; all other apply preconditions (clean main tree, diff
present) still apply.

## `POST /runs/:id/integrate?repo=<path>`

Merges a group's **ready** children into one patch on demand (implement/split groups; compare
groups are rejected). Reuses the split three-way merge into a fresh integration worktree, and
does not require every child to be ready — so a `partial` group can be combined.

```bash
curl -s -X POST "http://127.0.0.1:8787/runs/<group_id>/integrate?repo=$(pwd)"
```

Response (`IntegrateResult`):

```ts
interface IntegrateResult {
  details: RunDetails;
  status: "ready" | "conflict";
  order: Array<{ id: string; label?: string }>;   // children merged, in apply order
  conflicts?: Array<{ file: string; child: string }>;  // only on conflict
  mergedDiffPath?: string;                         // only on a clean merge
}
```

On `ready`, apply with `POST /runs/:id/apply` + `{ "all": true }`. On `conflict`, no merged
patch is produced; narrow a child via `resume` and integrate again. Errors: `not_a_group`,
`integrate_unsupported` (compare group), `no_ready_children`.

## `POST /runs/:id/discard?repo=<path>`

Removes the run worktree and keeps artifacts. For group runs, cascades to remove all
child worktrees.

```bash
curl -s -X POST "http://127.0.0.1:8787/runs/<run_id>/discard?repo=$(pwd)"
```

## `POST /runs/:id/cancel?repo=<path>`

Cancels an active run. If it had already made progress, the worktree diff is salvaged into
`result.json` / `report.md` (same shape an error or timeout produces), so a cancelled run can
still be inspected or resumed. For group runs, cascades to cancel (and salvage) all active
children.

```bash
curl -s -X POST "http://127.0.0.1:8787/runs/<run_id>/cancel?repo=$(pwd)"
```

## `POST /runs/:id/resume?repo=<path>`

Re-runs a child run in its existing worktree with a new task. Requires the child to have
a stored `agentSessionId` and the worktree to still exist. The run becomes active atomically;
another resume/continue and apply/discard/integrate fail with `run_active` until it finishes.

```bash
curl -N "http://127.0.0.1:8787/runs/<child_id>/resume?repo=$(pwd)" \
  -H 'Content-Type: application/json' \
  -d '{"task": "fix the failing test: the assertion at line 42 needs to be updated"}'
```

Streams `DelegationEvent` NDJSON. Regenerates the diff, re-runs tests, refreshes
`report.md` / `result.json`, and recomputes the parent group's status. For a split group it
also re-runs the fan-in merge, so narrowing a child can clear a prior `conflict`. It re-runs
`preLaunch`, read-only verification, and sandbox-escape detection, and appends a `resume`
record to `run.attempts`.

## `POST /runs/:id/continue?repo=<path>`

Re-runs a run in its existing worktree with a fresh agent session. Unlike `resume`, this does
not require a stored `agentSessionId` and does not pass a native resume id to the adapter; the
continuation comes from the partial files already in the worktree plus the original task and
the complete persisted continuation history. The worktree must still exist.

```bash
curl -N "http://127.0.0.1:8787/runs/<run_id>/continue?repo=$(pwd)" \
  -H 'Content-Type: application/json' \
  -d '{"task": "keep the existing partial work, but refine X"}'
```

Streams `DelegationEvent` NDJSON. Regenerates the diff, re-runs the run's stored test/verify
commands, re-runs all launch/isolation gates, appends a `continue` record to `run.attempts`,
and refreshes `report.md` / `result.json`.

## `POST /cleanup?repo=<path>`

Reclaims finished runs. By default removes only the worktree and keeps artifacts; ready /
applied and in-flight runs are never touched.

```bash
curl -s -X POST "http://127.0.0.1:8787/cleanup?repo=$(pwd)" \
  -H 'Content-Type: application/json' \
  -d '{"failed": true, "olderThanMs": 604800000, "purge": false}'
```

Request body (all optional):

```ts
interface CleanupBody {
  failed?: boolean;        // target failed + cancelled (default when no status given)
  status?: RunStatus[];    // explicit allow-list; overrides failed
  olderThanMs?: number;    // only runs finished more than this many ms ago
  purge?: boolean;         // also delete artifacts, not just the worktree
}
```

Response (`CleanupResult`):

```ts
interface CleanupResult {
  cleaned: Array<{ id: string; status: RunStatus; worktreeRemoved: boolean; purged: boolean }>;
  skipped: number;         // runs examined but left untouched
}
```

## CORS

Requests with no `Origin` header are allowed. Browser origins from `localhost`,
`127.0.0.1`, and `[::1]` are allowed by default. Additional origins come from config or
`--allow-origin`.
