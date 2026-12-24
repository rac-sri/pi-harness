# pi-harness

A personal agent harness for the [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding agent, tuned for distributed systems, cryptography and low-latency backend work.

It turns Pi into a small team of single-purpose agents run by one orchestrator (your main session). Behaviour is enforced by code where possible: subagents get only the tools they need, bash runs inside the macOS sandbox, credentials are blocked at the tool level, and an executor can't report a task done unless the checks it registered up front have passed on the current files.

> This is the `~/.pi` directory of one machine, published as-is. Paths such as the Obsidian vault under ProtonDrive are personal; change them before reusing anything (see [Configuration](#configuration)).

## Philosophy

Coding agents are fast and confident, and both traits hurt in systems where a missed race or a reused nonce costs real money. This harness doesn't try to make the model smarter. It makes the model's mistakes cheap to catch, and it keeps you in charge of what gets built. Each principle below is backed by code, not just a prompt.

1. **Enforce in code, not in prompts.** A prompt is a suggestion the model can forget under pressure. Tool allowlists, the bash sandbox, the credentials guard, mode gates and verification gates are code paths the model can't talk its way around. Prompts describe the workflow; code decides what is allowed.
2. **Evidence over claims.** "Tests pass" means nothing on its own. An executor registers its checks before it writes code, runs them through `harness_check`, and the result is tied to a fingerprint of the exact files it ran against. Change a file afterwards and the evidence goes stale, so "done" can't drift from the code.
3. **Fail closed.** If the sandbox can't start, bash is blocked rather than run unsandboxed. An empty tool list means zero tools, not all of them. Missing or stale evidence blocks completion. When something is uncertain, the harness stops and says so.
4. **Small steps, one at a time.** Plans cover one goal of a mission at a time, split into tasks of about one to three files each. The smallest change that moves the goal forward wins; known gaps are written down under `## Deferred` instead of being built speculatively.
5. **You draw the review lines.** You choose where checkpoints go and who reviews each one: you, an independent reviewer agent, or both. At a manual checkpoint you get a per-file summary with line numbers and can open the diff right in the terminal, so reviewing takes minutes, not an archaeology session.
6. **Fresh, narrow context per agent.** Every subagent is a new process with only the context it's handed and only the tools its role needs. A planner gets no bash and no edit tool, only `write` for its plan files; a reviewer never sees the executor's own conclusions, so it can't just agree with them.
7. **Orchestration stays visible.** Only the main session dispatches agents, so every fan-out happens where you can see it and abort it. Any subagent's full transcript, live or finished, is one keystroke away.
8. **Quiet by default, detail on demand.** Routine results are one line. Full evidence, transcripts and diffs are kept, and shown when you ask (Ctrl+O, `/agents`, `/diff`, `harness_check status`).
9. **Cost is your call.** The harness asks before it runs tasks in parallel, since that trades tokens for wall-clock time. It stops on provider quota or auth errors instead of retrying into a bill.

The planning flow puts these principles into practice by following the process a careful engineering team already uses; see [The planner flow](#the-planner-flow-a-software-teams-workflow-replayed).

## What you get

| Feature | What it does |
|---|---|
| Modes | The main session is always in `discuss`, `plan` or `execute`. Each mode changes which tools exist and blocks the rest. Press Tab to cycle; the footer shows the current mode. |
| Subagents | `scout`, `planner`, `executor`, `reviewer` and `discuss`, each a fresh Pi process with its own context window, toolset and model. |
| Mission/goal planner | `/plan` interviews you about one feature at a time, splits it into small verifiable tasks, and lets you place checkpoints, each with manual, automatic or combined review. |
| Verification gates | `harness_check` records which checks must pass, runs them, and fingerprints the files they ran against. Changing a file afterwards invalidates the result. Re-verifying unchanged files reuses the passing evidence instead of rerunning. |
| Checkpoint commits | The executor commits only the files it names, and only after every check passes. |
| Sandbox and credentials guard | Bash runs under macOS Seatbelt. A separate guard blocks file tools from reading `.env`, SSH keys, `auth.json` and personal notes, and `url-guard` blocks web fetches whose URL carries a credential. `scripts/guard-replay.mjs` replays saved sessions through the guards to catch false positives after a rule change. |
| Dispatch metrics | Every subagent run appends turns, tool calls, failures, re-edits, peak context, cost and why it stopped to `harness/metrics/dispatches.jsonl`; `scripts/dispatch-stats.mjs` summarises them per role and model. |
| Live progress | Subagent panels stream thinking, text, tool calls, elapsed time and tokens per second. |
| `question` tool | Every interview question appears as a keyboard list: radio buttons for one answer, checkboxes (`multiSelect`) when several apply. The recommended answer comes first, and the last row is always "type your own answer". Available in all modes. |
| Advisor | `pi-advisor-flow` pairs the main model with a stronger reviewer that steps in after repeated failures. |
| Code intelligence and debugging | The executor has Lens (diagnostics, symbols, LSP, AST search/replace) and a batch LLDB `debug` tool. |
| Edit approval | Executors ask before editing: apply, skip, or edit without asking for this session. Asking is the default. |
| Stuck detection | A subagent repeating the same tool call with the same arguments gets a one-time "change approach" note on the 5th repeat; 8 identical failing calls end the run as `STUCK` instead of burning the turn budget. |
| Syntax check after edits | Every executor `hashline_edit` or `write` to a Rust, Go, Python or TS/JS file is parsed straight away, and a syntax error is appended to that edit's result, before any test run. |
| Tagged line edits | The executor edits through `hashline_edit`: `read` tags each file's exact content, and an edit applies only if the cited lines are unchanged, so it can't silently overwrite a file that moved underneath it. |
| Parallel batches | Between two checkpoints, `/implement` groups tasks that don't depend on each other and touch different files, then asks before running them as parallel executors in separate git worktrees. |
| Checkpoint review | A manual checkpoint shows every changed file with `+/−` counts and changed line ranges, the commits and the check results. From there you can open the diff in pi or as an HTML page. |
| Subagent viewer | Ctrl+Alt+A or `/agents`: every subagent run in the session, live ones included, with full transcripts (thinking, tool calls with their output, final report). |
| Diff viewer | `/diff`: a full-screen, coloured diff with old/new line numbers, file by file, without leaving pi. |
| Quiet results | `harness_check` results are one line each (`unit: passed (2.1s)`); expanded views list checks, not raw JSON. A failed `edit` shows the file's current nearest lines so the model fixes the edit instead of redoing the task. |

## How it fits together

```mermaid
flowchart LR
    U([You]) --> M[Main session<br/>discuss / plan / execute]
    M -->|/plan| S[scout]
    M -->|/plan| P[planner]
    M -->|/implement| E[executor]
    M -->|review| R[reviewer]
    M -->|/discuss| D[discuss<br/>no tools, no context]
    P --> V[(Plan vault<br/>mission.md, NN-goal.md)]
    E --> H[(harness_check<br/>state + evidence)]
    E --> G[(git checkpoint commits)]
    R --> H
```

- The main session is the only orchestrator. Subagents can't spawn other agents, so every fan-out is visible to you and can be aborted.
- Every subagent is amnesiac. Each one is a `pi --mode json -p --no-session` process. Context reaches it only through its task text, `{previous}` in a chain, or the files it reads.
- One writer per checkout. A cross-process lock stops two mutating subagents from editing the same repository at once. Read-only scouts and reviewers can run in parallel.

## Status

- Covered by tests: modes, sandbox policy, credential guard, verification evidence, checkpoint commits, writer lock, subagent streaming and budgets, the `question` tool.
- Measured once: on four small domain bugs with tests hidden, the harness and a plain agent on the same model both solved 8/8. The harness took about 1.5× the time and cost, and the only thing it added was recorded evidence. The eval now has three harder tasks (Raft log append, an anti-replay window, RFC 6962 Merkle proofs), validates every task with mutation testing before use, and compares arms with paired McNemar tests over repeated runs (`agent/tests/domain-eval.mjs`). It has not been run live since.
- Run end to end: `/implement` on a goal file through sequential tasks, an automatic review and a manual checkpoint.
- Parallel worktrees: a sandboxed commit from a worktree and the cherry-pick back are tested (`worktree-sandbox-check.mjs`). A full parallel `/implement` batch has not been run yet, nor has the new manual-review flow (line summary, in-pi diff, HTML diff).

## Install

Requirements:

- macOS (the bash sandbox uses Seatbelt; Linux is partly supported)
- Node.js 22.19 or newer
- Git, plus `lldb` if you want the debugger
- Optional: TypeScript (`npm i -g typescript`) for the strict typecheck

Steps:

```sh
# 1. Put the repo where Pi expects its config
git clone --recurse-submodules git@github.com:rac-sri/pi-harness.git ~/.pi
cd ~/.pi/agent

# 2. Install Pi itself so agent/install/current-version and
#    agent/install/releases/<version>/ exist (not tracked in git).

# 3. Install extension dependencies (also applies the advisor patch)
(cd npm && npm install)
(cd extensions/sandbox && npm install)

# 4. Use the managed launcher, which picks the model from agents/models.json
ln -s ~/.pi/agent/bin/pi /usr/local/bin/pi   # or add agent/bin to PATH

# 5. Log in to your model providers
pi auth
```

Then edit the [configuration](#configuration) files, at least the models and the plan directory, and run the [tests](#tests).

## Daily use

### Modes

| Mode | Can do | Use it for |
|---|---|---|
| `discuss` (default) | Read files only; no bash, no edits. Can dispatch only the `discuss` agent. | Thinking about a design before touching anything |
| `plan` | Read files, read-only bash, scout/planner/reviewer. Executor blocked. | Investigating and writing plans |
| `execute` | Everything | Making changes |

Switch with `/mode discuss|plan|execute`, Tab, or Ctrl+Alt+M. Autocomplete moves to Ctrl+Space. Each mode's instructions are a fixed system-prompt section, so the provider's prompt cache survives across turns.

### Slash commands

| Command | Flow | Changes code? |
|---|---|---|
| `/discuss <topic>` | One `discuss` agent with no tools or project context. Paste in anything it should know. | No |
| `/plan <mission>` | Plans one goal: interview, planner draft, your checkpoints, planner finalize. See [below](#micro-managed-planning-missions-and-goals). | No |
| `/implement <request>` | Path A: one executor for a small, clear task. Path B: scout, planner, executor, reviewer for multi-component or sensitive changes. | Yes |
| `/implement` | Opens a picker of up to 4 of this repo's goals, next goal first, then runs the chosen one (Path G) checkpoint by checkpoint, stopping for review where you asked. `/implement <mission>` limits the list to one mission. | Yes |
| `/agents` | Subagent runs and their full transcripts (also Ctrl+Alt+A) | No |
| `/diff [RANGE \| --worktree] [-- PATH...]` | Full-screen diff viewer | No |
| `/build-and-review <request>` | Scout, executor, adversarial reviewer, then an executor fix run only if the reviewer found problems. | Yes |

Any command stops and reports `PROVIDER UNAVAILABLE` on structured AI-provider quota or auth errors (429/402/401/403) instead of retrying the provider. Public-document fetch errors are source-access failures: continue investigating the authorized task using alternate official sources. Failed gates block dependent tasks and checkpoint approval while recovery proceeds within scope.

## The planner flow: a software team's workflow, replayed

The planner isn't a prompt that says "think step by step". It replays the process a good engineering team already uses to ship risky backend changes, with each role filled by an agent or by you. Teams settled on these steps because each one catches a different kind of mistake early, when it's cheap. Agents make the same mistakes as people, only faster, so they need the same steps.

| A real team does | The harness does | What it catches |
|---|---|---|
| Roadmap: break an initiative into milestones | **Mission**: an ordered list of goals in `mission.md`, each with a status | Building features in the wrong order, or all at once |
| Onboarding and code reading before designing | **Scout** reads the code this goal touches, plus the `## Deferred` notes earlier goals left | Designs that ignore how the code actually works |
| Design review: a senior engineer grills the proposal | **Grill interview**: the main session asks one decision at a time through the `question` tool, answers from the code where it can, and keeps a decision ledger so nothing is asked twice | Unstated assumptions and hand-waved edge cases (retries, ordering, key lifecycle) |
| Design doc with decisions and open questions | **Goal file**: every decision written down; anything unresolved goes under `## Open questions` with a recommended default | Decisions made silently by whoever wrote the code |
| Ticket breakdown: small, reviewable tickets with acceptance criteria | **Tasks**: about 1-3 files each, with `Files`, `Change`, `Verify` (the acceptance test), `Depends` | Large changes nobody can review properly |
| Test plan agreed before coding | **`harness_check define`**: the contract and checks are fixed before the executor writes code and can't be weakened later | Tests rewritten to pass after the fact |
| Sprint planning: who works on what in parallel | **Parallel batches**: tasks with no dependency between them and no shared files can run at once, each in its own worktree, but only after you agree to the token cost | Merge conflicts from overlapping work, and spending that wasn't approved |
| Pull requests with CI | **Executor + verification gates**: a task is done only when its registered checks pass on the exact files; `checkpoint` commits only the named files | "Works on my machine", and unrelated changes slipping into a commit |
| Code review before merge | **Checkpoints**: you decide where review happens and who does it. The `reviewer` agent gets the contract and the commits but not the executor's own conclusions; a manual review gives you per-file line ranges and the diff in pi | Reviews that rubber-stamp the author's story instead of reading the code |
| Tech-debt backlog | **`## Deferred`**: known gaps are recorded and revisited when a later goal needs them, not built speculatively now | Gold-plating, and gaps that get forgotten |
| Milestone sign-off | **Goal `done`**, and `/plan <mission>` moves on to the next goal | Starting the next feature on an unfinished one |
| Whiteboard session, no laptops | **`/discuss`**: an agent with no tools and no project context, for thinking out loud | Jumping into code before the idea holds up |

Two things differ from a human team, on purpose:

- **Every agent starts fresh.** A human engineer remembers yesterday's shortcuts and assumptions. Here each subagent gets only its task and the files it reads, so anything a later step depends on has to be written into the goal file. The plan becomes the team's shared memory, and it can be audited.
- **The rules are enforced, not just agreed.** A team trusts people to follow the process. Here the tool allowlists, the sandbox and the verification gates make skipping a step impossible rather than merely discouraged: a planner has no bash, an executor can't claim done without evidence, and a reviewer never sees the author's own justification.

The result is slower than letting one agent edit freely; the measured cost was about 1.5× on small bugs (see [Status](#status)). That's the same trade a team makes with design review and CI: you pay up front so that mistakes in money-moving or cryptographic code turn up in review, not in production.

## Micro-managed planning: missions and goals

The planner is built to keep a human in the loop and keep code churn low. It never plans more than one feature at a time.

#### Terms

- Mission: the whole product or initiative, e.g. `payments-v1`.
- Goal: one feature or module of the mission. Goals are planned and built in order, one at a time.
- Task: one small step inside a goal, about 1-3 files and one behaviour, with its own verify command.
- Checkpoint: a line you draw between tasks. Each has a review mode:
  - `manual`: you review
  - `auto`: the reviewer agent reviews
  - `both`: the reviewer first, then you

#### Files

All plans live outside your repository, under the configured plan root:

```text
<plan root>/<project>/
└── payments-v1/                # mission
    ├── mission.md              # ordered goal list + status of each
    ├── 01-ledger.md            # goal file (planned, being built, or done)
    └── 02-settlement.md        # written only when goal 02 is planned
```

Goal status in `mission.md` moves `pending → planning → planned → executing → done`.

You don't have to type `/plan`. Asking for an implementation plan in plan or execute mode ("make the plan", "write the steps") starts the same flow.

#### `/plan payments-v1`, step by step

1. Mission. For a new mission, agree the ordered list of goals (one line each). For an existing one, pick the next `pending` goal.
2. Context. A scout reads the code relevant to this goal and the `## Deferred` notes left by earlier goals.
3. Grill. The main session interviews you using the `grill-me` skill. One question at a time, shown by the `question` tool as radio buttons, or checkboxes when several answers apply (↑↓ move, Space toggle, 1-9 shortcut, Enter submit). The recommended answer comes first and the last row is "type your own answer", and a running decision ledger stops it from asking a settled question twice, until every decision is settled. It answers from the code itself where it can and pushes back on anything this goal doesn't need.
4. Draft. The planner writes the goal file with numbered tasks, each with files, change, verify command, dependencies and an optional parallel group.
5. Checkpoints. You give the lines (`after T4, after T10`) and a review mode for each. You can edit tasks here too.
6. Finalize. The planner fills in the checkpoints and checklist, and marks the goal `planned`.

#### Running it: `/implement`

Type `/implement` with no arguments. It offers up to 4 goals from every mission whose `repo:` contains your current directory: goals being executed first, then planned ones, then the next unplanned ones, newest mission first. Choosing an unplanned goal starts `/plan` for that goal instead. Each mission's full goal list is shown above the choices, and the last option lets you type a request.

For each checkpoint segment:

1. Plan parallelism. The main session groups the segment's tasks into batches from each task's `Depends` and `Files`: tasks in a batch don't depend on each other and touch different files. If a batch has two or more tasks, it asks you first, showing the batches (e.g. `[T2, T3] → T4 → [T5, T6]`), because parallel runs cost more tokens. You can choose parallel, parallel for the rest of the goal, or sequential.
2. Run the tasks. A parallel batch runs as parallel executors, each in its own git worktree under `/tmp/pi-worktrees/`. The sandbox opens just the git folders a worktree commit needs (in the main repo's `.git`: the worktree's admin folder, `objects`, `refs`, `logs`), never its config or hooks. They leave the goal file alone; the main session cherry-picks their commits back in task order and ticks their boxes. A cherry-pick conflict means the files overlapped, so that task reruns on its own.
3. Run the checkpoint's regression checks on the merged result and record a checkpoint commit.
4. Review using the checkpoint's mode. The next segment starts only after the review passes.

A `manual` review looks like this:

```text
14 files changed, +5387 −289 (uncommitted changes, /path/to/repo)

src/config.rs              +102 −4    L87-94, L131-132, L139, L163-254
src/providers/privy.rs     +595 −2    L5-6, L17-24, L76, L110-121, L196-341, L666-1022
src/providers/arbitrum.rs  +1662 −0   L1-1662
...
```

followed by the commits and each check's result, then a choice: approve, request changes, review the diff in pi, or open it as HTML. Line ranges point into the current checkout, so `src/config.rs:163` is where to start reading.

The main session also re-reads the goal file right before each edit, because executors tick its checklist while they work. If an edit can't find its text, it re-reads and retries the edit instead of re-running the task.

When the last checkpoint passes, the goal is marked `done` and the next `/plan payments-v1` moves on.

#### Ground rules the planner follows

- Smallest change that moves the goal forward. No speculative abstractions, config knobs or refactors.
- A goal doesn't have to be fully compatible with later goals. Known gaps go under `## Deferred` and get revisited when they matter.
- Every interview decision is written into the file. Anything left open goes under `## Open questions` with a recommended default, never decided silently.

## Seeing what happened

| Key / command | Shows |
|---|---|
| Ctrl+O | Expands every tool result in the chat |
| Ctrl+Alt+A or `/agents` | A full-screen list of this session's subagent runs; live ones update in place. Enter opens a run's whole transcript: task, thinking, assistant text, every tool call with its output, the final report. While a run is live, the transcript follows its newest output until you scroll up. |
| `/diff [RANGE \| --worktree] [-- PATH...]` | A full-screen diff. With no range it shows what executors changed since you last reviewed (the same list each executor result ends with, under *Changes for review*), else uncommitted changes, else the last commit. Closing it marks those changes reviewed. The file list has `+/−` and changed line ranges; Enter shows a file's coloured diff with old and new line numbers. |
| `node agent/scripts/review-diff.mjs [--html] …` | The same summary in a normal shell, and with `--html` a self-contained diff page in `/tmp/pi-review/` |
| `node agent/scripts/dispatch-stats.mjs [--since DATE]` | Per role and model: runs, successes, turn and peak-context percentiles, tool calls per success, re-edits, early stops (stuck, max turns, deadline, …) |
| `node agent/scripts/guard-replay.mjs [--accept]` | Every tool call in saved sessions replayed through today's guards; reports calls whose verdict changed. `--accept` records reviewed changes so later runs show only new ones. |
| `node agent/scripts/mine-sessions.mjs` | Repair episodes in saved sessions (a check fails, files change, the same check passes), redacted, as eval-task candidates in `harness/evals/candidates.jsonl` |

Both viewers take vim motions: j/k with counts (`5j`), Ctrl+D/U half page, Ctrl+F/B page, Ctrl+E/Y line, `gg`/`G`/`42G`, and `{`/`}` to jump between hunks (diff) or sections and tool calls (transcript). Arrows, PgUp/PgDn and Home/End work too, and Esc goes back. The diff viewer adds h/l to pan wide lines, `0` back to column 0, and n/p for the next or previous file. Both open as full-screen overlays, because in pi's fullscreen mode PgUp/PgDn would otherwise scroll the chat behind them.

For uncommitted work, name the paths: `/diff --worktree -- src migrations`. Untracked files are included only under the paths you give, so scratch files stay out, and key and env files (`*.pem`, `*.key`, `.env*`) are never shown.

Long question lists, like the `/implement` goal picker, scroll when they're taller than the terminal: the options stay in view and Ctrl+U/D (or PgUp/PgDn outside fullscreen mode) scroll the context above them.

## Agents

Defined in `agent/agents/*.md`. The frontmatter is the capability policy.

| Agent | Tools | Purpose |
|---|---|---|
| `scout` | read, grep, find, ls, read-only bash | Finds relevant code and returns compressed context |
| `planner` | read, grep, find, ls, write | Writes mission and goal files; never touches code |
| `executor` | tagged read, `hashline_edit`, write, bash, grep, find, ls, `harness_check`, `debug`, Lens tools | Implements plans verbatim with recorded verification |
| `reviewer` | read, grep, find, ls, read-only bash, `harness_check` (status) | Adversarial review: races, nonce reuse, hot-path cost, unsupported checkmarks |
| `discuss` | none | Pure reasoning. No project context, runs in a throwaway temp directory |

- Delegation: no agent has the `subagent` tool. To let one delegate, add `subagent` to its `tools:` list, though keeping orchestration in the main session is recommended.
- Project agents: put a `.md` in `<repo>/.pi/agents/` and call the tool with `agentScope: "both"`. Pi asks before running project-local agents, because a repository's prompts can run bash.

The `subagent` tool has three modes: single `{agent, task}`, parallel `{tasks: [...]}` (up to 8, 4 at a time), and chain `{chain: [...]}`, which passes `{previous}` along and stops at the first failure.

## Verification gates

The executor can't get away with just saying the tests passed. Every implementation task goes through `harness_check`:

```text
define       →  implemented  →  verify (per check)  →  complete | checkpoint
contract +      code written     runs the registered     all evidence matches
fixed checks                     command, records        current files; checkpoint
                                 exit, output, hashes    also commits named files
```

- Fixed up front. The contract and the `{id, command, property}` checks can't change once defined. A changed check means a new run.
- Bound to the files. Evidence records HEAD, tree, a fingerprint of the source files and an output hash. Any later edit (including `hashline_edit`), write, bash call, debug session or LSP operation invalidates completion, so the checks must be rerun.
- Enforced by the dispatcher. An executor that finishes without a successful `complete` or `checkpoint` after its last change is reported as rejected.
- Scoped commits. `checkpoint` commits only the files it names. It refuses if anything is already staged or other files have changed, and it never resets or discards work.
- No redundant reruns. `verify` on a check whose latest evidence passed on these exact files, with the same command and seed, returns that evidence instead of running again, and says so. `force: true` reruns deliberately.
- Stored out of reach. Run state lives in `~/.pi/agent/harness/runs/<repo-hash>/<run>/`, which agents can't write to directly.

Plan checkboxes are a summary. The `harness_check` state is the record of truth.

## Safety layers

1. Capability scoping. Each subagent gets an explicit `--tools` allowlist. An empty or invalid list means zero tools, never all tools.
2. OS sandbox for bash. macOS Seatbelt via `@anthropic-ai/sandbox-runtime`, configured in `agent/extensions/sandbox.json`. Credential paths and the vault are denied. If the sandbox fails to start, bash is blocked rather than run unsandboxed.
3. Credentials guard. `agent/extensions/creds-guard.ts` blocks read, write, edit, grep, find, ls and bash on `.env*` (except examples), `~/.ssh`, `auth.json`, keys, and the vault outside `Agents/`. It resolves `..` and symlinks before matching.
4. URL guard. Web tools run outside the bash sandbox, so `agent/extensions/url-guard.ts` blocks any `url`/`urls` argument carrying a known credential format (AWS, GitHub, OpenAI, Anthropic, Stripe, Slack, Google keys, private keys, JWTs), URL-decoded too.
5. Mode gates. Unknown plugin tools are blocked in discuss and plan modes. LSP rename, code actions and AST replace are blocked outside execute.
6. Read-only children. Scout and reviewer bash calls go through the same read-only command policy as plan mode.

Escape hatches you have to choose explicitly: `pi --no-sandbox`, and `pi --debug-unsandboxed`, which lets only `debug` calls run outside Seatbelt so LLDB can control processes.

## Configuration

All files live in `agent/` and are re-read on every launch or dispatch unless noted.

| File | Controls |
|---|---|
| `agents/models.json` | The source of truth for models. `default` plus one entry per role, `provider/model[:thinking]`. `null` means use `default`. Keys starting with `_` are comments. |
| `agents/runtime.json` | Per-role thinking level, deadline (seconds), max turns, max output tokens, UI update interval. Optional `roles.<agent>` and `models.<provider/model>` tables override `timeoutSeconds`, `maxTurns` and `maxOutputTokens`; a model entry wins over its role's, so a slower or weaker model can get a longer budget. |
| `agents/planner.json` | Plan root, e.g. `{"directory": "~/plans/{project}"}`. `{project}` expands to the repo name. |
| `advisor.json` | `pi-advisor-flow`: executor and advisor models (they must differ) and which gates are on |
| `settings.json` | Pi packages, skill include/exclude globs, Pi's fallback default provider/model |
| `extensions/sandbox.json` | Sandbox filesystem and network allow/deny lists |
| `keybindings.json` | Moves autocomplete to Ctrl+Space so Tab can cycle modes |
| `models.json` | Custom providers, e.g. a local LM Studio endpoint |

Example `agents/models.json`:

```json
{
  "default": "openai/gpt-6.1-sol",
  "scout": "openai/gpt-6-luna",
  "planner": null,
  "executor": null,
  "reviewer": null,
  "discuss": "lmstudio/qwen3.8-27b-splash"
}
```

Restart Pi or run `/reload` after changing extensions or `settings.json`.

## Repository layout

```text
.
├── README.md                 # this file
└── agent/
    ├── HARNESS.md            # detailed reference: every rule and the reason for it
    ├── agents/               # agent definitions + models/runtime/planner config
    ├── prompts/              # slash commands: plan, implement, build-and-review, discuss
    ├── extensions/
    │   ├── subagent/         # subagent tool: dispatch, streaming, budgets, plan storage, run viewer
    │   ├── sandbox/          # Seatbelt bash, harness_check, debug
    │   ├── modes/            # discuss / plan / execute switch + footer speed
    │   ├── creds-guard.ts    # tool-level credentials and vault guard
    │   ├── compact-read.ts   # compact display for read results
    │   ├── question.ts       # radio/checkbox questions with a type-your-own row
    │   ├── implement-picker.ts # bare /implement opens a goal picker
    │   ├── diff-viewer.ts    # /diff and the review_diff tool
    │   ├── edit-mismatch.ts  # nearest current lines when an edit's text is gone
    │   ├── hashline/         # executor-only tagged read + hashline_edit (loaded by the dispatcher)
    │   ├── advisor-patch-guard.ts
    │   └── lib/              # verification, writer lock, read-only policy, debugger, token speed, hashline, diff parsing
    ├── scripts/              # review-diff (checkpoint review), dispatch-stats, guard-replay, mine-sessions
    ├── patches/              # local fix for pi-advisor-flow's missing session id
    ├── npm/                  # Pi packages: pi-advisor-flow, pi-lens, pi-web-access
    ├── skills/ethskills/     # git submodule (excluded from prompts by default)
    ├── tests/                # regression checks, see below
    └── bin/pi                # managed launcher (Node version + default model)
```

Not tracked: `auth.json`, `install/`, `sessions/`, `harness/` (run state), caches and `node_modules`.

## Tests

Run from `~/.pi` in a normal shell. Inside Pi's sandboxed shell, the full harness suite stops with `EPERM` on `auth.json`.

```sh
for t in harness.test modes-check verification-check subagent-progress-check hashline-check implement-picker-check \
         subagent-viewer-check diff-viewer-check edit-mismatch-check worktree-sandbox-check \
         debugger-check edit-approval-check advisor-config-check advisor-patch-guard \
         advisor-session-header stuck-check syntax-check bash-syntax-check guard-check mine-sessions-check domain-eval typecheck; do
  node agent/tests/$t.mjs || echo "FAILED: $t"
done
```

| Test | Covers |
|---|---|
| `harness.test.mjs` | Command policy, path guards, mode gates, zero-tool dispatch, sandbox policy, plan storage, extension loading |
| `modes-check.mjs` | Mode switching, tool gates, prompt-section stability, keybindings |
| `verification-check.mjs` | Evidence freshness, failure evidence, evidence reuse on unchanged files, scoped checkpoint commits, plan checklist ticking, writer lock, role/model runtime limits, concise result rendering |
| `subagent-progress-check.mjs` | Live streaming and rendering, tok/s, deadlines, token/turn budgets, completion rejection, the unreviewed diff on executor results, a stuck child ended as `STUCK`, dispatch metrics and stop classification |
| `hashline-check.mjs` | Tagged read/edit: stale and ambiguous edits rejected, shift recovery, served-line checks, line endings, tool wrapper on real files, syntax notes on broken edits and writes |
| `implement-picker-check.mjs` | Goal discovery by repo path across projects, next-goal ordering with one slot per mission first, header-based columns and free-text statuses, input rewrite, pass-through of normal requests |
| `subagent-viewer-check.mjs` | Transcript contents (tool output included), live runs, list/transcript navigation and height limits |
| `diff-viewer-check.mjs` | Worktree diffs with untracked files only under given paths, secret files excluded, line ranges, viewer navigation, unreviewed-change tracking across runs and worktrees |
| `worktree-sandbox-check.mjs` | A sandboxed executor can commit from a git worktree; the main repo's config and hooks stay protected; the commit cherry-picks back |
| `edit-mismatch-check.mjs` | A failed edit shows the right current line and other errors pass through |
| `edit-approval-check.mjs` | Default prompts, denial/cancellation, session opt-out/reset, and executor approval before writing |
| `debugger-check.mjs` | `debug` input validation: workspace-only binaries, no newline injection, valid breakpoints |
| `advisor-*.mjs` | Advisor config validation and the session-id patch |
| `stuck-check.mjs` | Identical-call streaks: argument order ignored, one reminder at 5, stop at 8 failures, resets on success or a different call; same-failure note when differing calls keep ending the same way; sandbox-denial note |
| `syntax-check.mjs` | Post-edit parse checks per language: errors cite path and line, valid strip-unsupported TS and `mod` declarations pass, long output clipped |
| `bash-syntax-check.mjs` | Files a bash command changed (tracked or new) are parse-checked; earlier changes, valid edits, other extensions and non-git directories add nothing |
| `guard-check.mjs` | URL guard: credential formats found (encoded too), ordinary URLs allowed, search queries ignored; session replay reports only changed verdicts |
| `mine-sessions-check.mjs` | Repair episodes need an edit between failure and success; guard blocks ignored; home directory, emails and credentials redacted |
| `typecheck.mjs` | Strict TypeScript over all extensions. Prints `SKIPPED` if `tsc` isn't installed. |
| `domain-eval.mjs` | Offline: validates 7 tasks (lost ack, double apply, nonce reuse, bad signature, Raft append, anti-replay window, Merkle proofs): reference passes twice, broken/stub/missing source fail, ≥80% of mutants killed (~25 s). `--agent` runs them live and costs provider usage: `--arms baseline,harness,lean,full`, `--runs N`, `--hidden-tests`. Reports pass rate, cost, tool calls per solve, re-edits, peak context, difficulty per task and McNemar p-values between arms. |

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Cannot load model default: default must be provider/model` | `agents/models.json` is missing or its `default` isn't in `provider/model` form. |
| `PROVIDER UNAVAILABLE` | Quota or auth failure. Switch the role's model in `agents/models.json`, or run `pi auth`. |
| `Repository already has an active writer` | Another mutating subagent is running in this checkout. Wait for it to finish. |
| `Interrupted writer lock: …` | A writer crashed. Inspect the repository, then delete the lock file named in the message. |
| `completion rejected` | The executor changed something after its last `complete`. Rerun the checks and complete again. |
| `debug` fails on macOS | Start Pi with `pi --debug-unsandboxed`, and grant Developer Tools permission if asked. |
| Advisor calls fail with `MissingSessionID` | The patch was lost after `pi update`. Run `node agent/patches/advisor-session-header.mjs`, then `/reload`. |
| Typecheck says `SKIPPED` | `npm i -g typescript` |
| `Could not find edits[N]` on a goal file | The file changed since the model last read it, usually because an executor ticked a box. The error now lists the current nearest lines; the model should re-read and retry the edit, not redo the task. |
| A question list runs off the screen | It scrolls: Ctrl+U/D move the context, ↑↓ the options. `/reload` if it doesn't. |
| Can't see what a subagent did | Ctrl+Alt+A (or `/agents`), then Enter on the run. |
| `/diff` misses new files | Untracked files need paths: `/diff --worktree -- <dir>`. |

## Versioning

- Releases are git tags (`v0.1.0` onward). Commit harness changes like any other code so they can be reviewed and reverted.
- `agent/HARNESS.md` is the long-form reference and should change in the same commit as the behaviour it describes.
- Pi itself is pinned by `agent/install/current-version`. After `pi update`, rerun the tests: the advisor patch and the test loader depend on Pi's installed layout.
