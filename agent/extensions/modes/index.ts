/**
 * modes: three-position harness mode switch for the main session.
 *
 *   /mode discuss   (DEFAULT)  reasoning + read-only repo inspection; no bash, no edits, only the "discuss" subagent
 *   /mode plan      read-only exploration; inline plans (scout/planner on request)
 *   /mode execute   full tools; direct edits (subagent workflows via slash commands)
 *
 * Enforcement = tool activation (schema-level) + tool_call gates (defense-in-depth).
 * Tab cycles discuss -> plan -> execute -> discuss (Ctrl+Alt+M also works).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { isReadOnlyCommand, READ_ONLY_HINT } from "../lib/read-only.ts";
import { formatAverage, SpeedAverage, TokenSpeed } from "../lib/token-speed.ts";

type Mode = "discuss" | "plan" | "execute";

const DEFAULT_MODE: Mode = "discuss";
const CONTEXT_TAG: Record<Mode, string> = {
	discuss: "[MODE: DISCUSS]",
	plan: "[MODE: PLAN]",
	execute: "[MODE: EXECUTE]",
};

// Shared by every mode: the user's request is the goal; process serves it.
const SCOPE_RULES = `- Do exactly what the user asked, at the size they asked for. A question gets an answer; a diagram gets a diagram shown inline; "revert" means restore the files with git.
- Prefer the smallest change that works. Do not add files, migrations, tables, plan documents, scripts, or abstractions the user did not ask for. When a bigger change seems needed, say so in one line and ask first.
- Re-read the user's latest message before each action and check that the action serves it.
- Authorization persists for investigation and recovery within the requested task. A failed public-document fetch (HTTP 401/403/429 or timeout) is not an AI-provider failure: try other official sources with available tools, respecting access controls, before reporting an evidence gap. Keep verification gates pending until evidence passes; do not ask for renewed authorization merely because an attempt failed.
- If a subagent or advisor call fails (429/402/quota/timeout), do not retry or route around it: do the work directly if small, otherwise tell the user what failed and stop.`;

// Implementation plans always go through the mission/goal planner, whether or not the user typed /plan.
const PLANNING_RULE = `- When the user asks for an implementation plan ("make the plan", "write the steps"), follow the mission/goal workflow in ~/.pi/agent/prompts/plan.md instead of writing a full plan inline: propose a mission slug and its ordered goal list (one line per goal), get it confirmed, then interview the user on the first unplanned goal only with the grill-me skill, asking every question through the question tool (select list, recommended option first), then dispatch the planner as that file describes. Never write detailed steps for more than one goal at a time.`;

// Small models anchor on their own earlier "I'm in plan mode" turns; state which signal wins.
const CURRENT_MODE_RULE = `- The mode can change during the conversation. The newest mode signal wins: a "Mode changed" note, a switch_mode result, or this section. Ignore older statements about the mode, including your own earlier messages.`;

// Escalation goes through switch_mode (user confirms) so a chosen option is acted on, not bounced back.
const SWITCH_RULE = `- When the user asks for changes or commands, or picks an option that writes files or runs commands (other than plan files, which the planner writes), call switch_mode with mode "execute" and a one-line reason. The user confirms in a dialog. If they accept, continue the task in the same reply; if they decline, stay within this mode. Do not ask them to type /mode.`;

const DISCUSS_MODE_INSTRUCTIONS = `${CONTEXT_TAG.discuss}
You are in DISCUSS mode: read the working tree and reason about it; you cannot run commands or change files.
- Ground claims about this repo in files you read and cite path:line.
${SWITCH_RULE}
${CURRENT_MODE_RULE}
${SCOPE_RULES}`;

const PLAN_MODE_INSTRUCTIONS = `${CONTEXT_TAG.plan}
You are in PLAN mode: read-only (edit/write disabled; bash limited to read-only commands; executor subagent blocked).
- Answer questions and analysis inline in the chat. A request to build something that takes more than one step is a request for an implementation plan.
${PLANNING_RULE}
- Never say you will start work this mode cannot do.
- You have no write tool here, and do not need one for plans: mission.md and goal files are written only by the "planner" subagent, which this mode allows. Dispatch it (Kind: draft, then Kind: finalize, as prompts/plan.md says). Never paste a goal file into chat for the user to save, and never switch mode to write one.
${SWITCH_RULE}
${CURRENT_MODE_RULE}
${SCOPE_RULES}`;

const EXECUTE_MODE_INSTRUCTIONS = `${CONTEXT_TAG.execute}
You are in EXECUTE mode: full tool access.
- Do the work directly with read/edit/write/bash, then run the relevant build or tests and report the results.
- Use subagents, harness_check contracts, plan files, and the advisor only when the user invokes /implement, /build-and-review, or /plan, or asks for them explicitly.
${PLANNING_RULE}
${CURRENT_MODE_RULE}
${SCOPE_RULES}`;

const INSTRUCTIONS: Record<Mode, string> = { discuss: DISCUSS_MODE_INSTRUCTIONS, plan: PLAN_MODE_INSTRUCTIONS, execute: EXECUTE_MODE_INSTRUCTIONS };
const CAPABILITIES: Record<Mode, string> = {
	discuss: "read-only repo access; no bash, no edits",
	plan: "read-only; bash limited to read-only commands; no edit/write",
	execute: "full access: edit, write and any bash command are available",
};
const changeNote = (from: Mode, to: Mode) => `Mode changed: ${from.toUpperCase()} -> ${to.toUpperCase()}. You now have ${CAPABILITIES[to]}. This replaces anything earlier in the conversation about the mode.`;

// ---------------------------------------------------------------------------
// mode state
// ---------------------------------------------------------------------------

let mode: Mode = DEFAULT_MODE;
let saved: string[] | undefined; // full active set captured when restricting

// Read-only tools stay available in DISCUSS: inspect the working tree, never run or change it.
const READ_ONLY_TOOLS = new Set(["switch_mode", "question", "review_diff", "read", "grep", "find", "ls", "subagent", "ask_advisor", "web_search", "fetch_content", "get_search_content", "lens_diagnostics", "symbol_search", "ast_grep_search", "ast_grep_outline", "module_report", "read_symbol", "read_enclosing", "project_report", "effective_config", "lsp_navigation"]);
// Pi's default active tools; EXECUTE always includes them (setActiveTools ignores unregistered names).
const EXECUTE_CORE_TOOLS = ["read", "bash", "edit", "write"];
const READ_ONLY_LSP_OPERATIONS = new Set(["definition", "typeDefinition", "declaration", "references", "hover", "signatureHelp", "documentSymbol", "findSymbol", "workspaceSymbol", "implementation", "prepareCallHierarchy", "incomingCalls", "outgoingCalls", "workspaceDiagnostics", "capabilities"]);

export default function (pi: ExtensionAPI) {
	// Subagent children run under their agent .md capability policy, not session
	// modes. The subagent tool marks children with PI_SUBAGENT_CHILD=1; the
	// child's OWN children (if an agent is granted the subagent tool) inherit it.
	if (process.env.PI_SUBAGENT_CHILD === "1") {
		return;
	}

	const apply = (active: string[]): void => {
		if (mode === "execute") {
			// A resumed session restores the restricted set it was saved with, so the
			// captured baseline can lack Pi's default tools; always grant them here.
			pi.setActiveTools([...new Set([...(saved ?? active), ...EXECUTE_CORE_TOOLS])]);
			saved = undefined;
			return;
		}
		saved ??= active;
		const base = saved;
		pi.setActiveTools(base.filter(t => READ_ONLY_TOOLS.has(t) || mode === "plan" && t === "bash"));
	};
	const updateStatus = (ctx?: ExtensionContext) => {
		if (!ctx?.hasUI) return;
		const color = mode === "discuss" ? "accent" : mode === "plan" ? "warning" : "success";
		ctx.ui.setStatus("harness-mode", ctx.ui.theme.fg(color, `MODE: ${mode.toUpperCase()}`) + ctx.ui.theme.fg("dim", " · Tab"));
	};
	// Averages over finished requests, so the footer never blanks between the many short
	// requests of an agent run. The run average restarts at the first finished request of
	// a new run (not at agent_start), so the previous run stays visible until then.
	const speed = new TokenSpeed();
	const runAvg = new SpeedAverage();
	const sessionAvg = new SpeedAverage();
	let newRun = false;
	const updateSpeed = (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;
		const run = formatAverage(runAvg), session = formatAverage(sessionAvg);
		// Until a second run starts, session and run cover the same requests: show one figure.
		const text = !run ? "— tok/s" : sessionAvg.requests > runAvg.requests ? `run ${run} (${runAvg.requests} req) │ session ${session}` : `${run} (${runAvg.requests} req)`;
		ctx.ui.setStatus("harness-speed", ctx.ui.theme.fg("dim", `Speed: ${text}`));
	};
	pi.on("session_start", async (_event, ctx) => {
		apply(pi.getActiveTools());
		updateStatus(ctx);
		speed.reset();
		runAvg.reset();
		sessionAvg.reset();
		updateSpeed(ctx);
	});
	pi.on("agent_start", async () => { newRun = true; });
	// The clock starts when the request is sent: message_start only fires once
	// response headers arrive, which can precede prompt processing.
	pi.on("before_provider_request", async () => {
		speed.start();
		return undefined;
	});
	pi.on("message_update", async (event) => {
		if (event.message.role !== "assistant") return;
		if (event.assistantMessageEvent?.type?.endsWith("_delta")) speed.firstToken();
	});
	pi.on("message_end", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const sample = speed.complete(event.message.usage?.output);
		if (!sample) return;
		if (newRun) { runAvg.reset(); newRun = false; }
		runAvg.add(sample);
		sessionAvg.add(sample);
		updateSpeed(ctx);
	});

	const setMode = (next: Mode, ctx: ExtensionContext) => {
		if (next === mode) {
			updateStatus(ctx);
			ctx.ui.notify(`Already in ${next} mode.`, "info");
			return;
		}
		mode = next;
		apply(pi.getActiveTools());
		updateStatus(ctx);
		ctx.ui.notify(`${CONTEXT_TAG[next]} active. ${next === "discuss" ? "Read-only repo access; no bash, no edits." : next === "plan" ? "Read-only; scout/planner only." : "Full access; direct edits."}`, "info");
	};

	// Mode the model was last told about, and the live options of the current run. Pi rebuilds the
	// system prompt between turns from these options, so a mid-run switch updates harness_mode too.
	let announced: Mode | undefined;
	let runOptions: { sections?: Record<string, string> } | undefined;

	// Re-assert activation on every run so ordering vs other extensions can't drift.
	// Mode instructions are a system-prompt section: it stays byte-identical while the
	// mode is unchanged, so the provider prompt cache survives across turns.
	pi.on("before_agent_start", async (event, ctx) => {
		apply(pi.getActiveTools());
		updateStatus(ctx);
		const options = event?.systemPromptOptions;
		if (options) options.sections = { ...options.sections, harness_mode: INSTRUCTIONS[mode] };
		runOptions = options;
		// One note per change (never per turn), appended after history: the prompt cache survives.
		const from = announced;
		announced = mode;
		if (from && from !== mode) return { message: { customType: "harness-mode-change", content: changeNote(from, mode), display: false } };
		return undefined;
	});

	pi.registerTool({
		name: "switch_mode",
		label: "Switch mode",
		description: "Ask the user to switch the harness mode (discuss | plan | execute). Use it when the user wants files changed or commands run and the current mode cannot do it. Switching to execute opens a confirm dialog; on acceptance the new tools are available on your next step, so continue the task.",
		parameters: Type.Object({
			mode: Type.Union([Type.Literal("discuss"), Type.Literal("plan"), Type.Literal("execute")]),
			reason: Type.String({ description: "One line: what you will do in the new mode" }),
		}),
		executionMode: "sequential",
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: { from: mode, to: params.mode } });
			const next = params.mode as Mode;
			if (next === mode) return text(`Already in ${mode.toUpperCase()} mode: ${CAPABILITIES[mode]}.`);
			if (next === "execute") {
				if (!ctx.hasUI) return text("No interactive UI to confirm. Ask the user to run /mode execute, then stop.");
				const ok = await ctx.ui.confirm("Switch to EXECUTE mode?", params.reason);
				if (!ok) return text(`User declined. Stay in ${mode.toUpperCase()} mode (${CAPABILITIES[mode]}) and ask how they want to proceed.`);
			}
			const from = mode;
			setMode(next, ctx);
			announced = next;
			if (runOptions) runOptions.sections = { ...runOptions.sections, harness_mode: INSTRUCTIONS[next] };
			return text(`${changeNote(from, next)} Continue the task now.`);
		},
	});

	// Defense-in-depth: gate tools that survived the activation race.
	// Read-only tools (read/grep/find/ls + code intelligence) are NOT gated in
	// discuss mode — inspecting the working tree is allowed; running and editing are not.
	pi.on("tool_call", async (event) => {
		if (mode === "execute") return undefined;
		if (!READ_ONLY_TOOLS.has(event.toolName) && !(mode === "plan" && event.toolName === "bash")) return { block: true, reason: `${CONTEXT_TAG[mode]}: tool is not in the read-only allowlist. Use /mode execute for writes or verification.` };
		if (event.toolName === "lsp_navigation" && !READ_ONLY_LSP_OPERATIONS.has(String(event.input.operation ?? ""))) return { block: true, reason: `${CONTEXT_TAG[mode]}: this LSP operation can modify files or execute commands.` };

		if (mode === "plan") {
			if (event.toolName === "bash" && !isReadOnlyCommand(String(event.input.command ?? ""))) {
				return { block: true, reason: `PLAN mode: only read-only commands allowed. Blocked: ${String(event.input.command ?? "").slice(0, 80)}. ${READ_ONLY_HINT}` };
			}
		}

		if (event.toolName === "subagent") {
			const wanted = new Set<string>();
			const input = event.input as Record<string, unknown>;
			if (input.agentScope && input.agentScope !== "user") return { block: true, reason: "Restricted modes only dispatch personal agents; project definitions can override their capability policies." };
			if (typeof input.agent === "string") wanted.add(input.agent);
			for (const arr of [input.tasks, input.chain]) {
				if (Array.isArray(arr)) for (const item of arr) {
					if (item && typeof item === "object" && typeof (item as Record<string, unknown>).agent === "string") wanted.add((item as Record<string, unknown>).agent as string);
				}
			}
			const allowed = mode === "discuss" ? new Set(["discuss"]) : mode === "plan" ? new Set(["scout", "planner", "reviewer", "discuss"]) : undefined;
			if (allowed) {
				const offender = [...wanted].find((a) => !allowed.has(a));
				if (offender) return { block: true, reason: `${CONTEXT_TAG[mode]} mode does not dispatch "${offender}". Allowed here: ${[...allowed].join(", ")}. ${mode === "plan" ? "Plans are executed after switching: /mode execute" : ""}` };
			}
		}
		return undefined;
	});

	pi.registerCommand("mode", {
		description: "Harness mode: discuss (default, read-only repo) | plan (read-only) | execute (full)",
		getArgumentCompletions: (prefix) => ["discuss", "plan", "execute"]
			.filter((m) => m.startsWith(prefix.toLowerCase()))
			.map((value) => ({ value, label: value })),
		handler: async (args, ctx) => {
			const arg = String(args ?? "").trim().toLowerCase();
			if (!arg) {
				ctx.ui.notify(`Current mode: ${mode}\n/mode discuss | /mode plan | /mode execute (Tab cycles; Ctrl+Space autocompletes)`, "info");
				return;
			}
			if (arg === "discuss" || arg === "plan" || arg === "execute") setMode(arg, ctx);
			else ctx.ui.notify(`Unknown mode "${arg}". Use discuss|plan|execute.`, "error");
		},
	});

	const cycleMode = async (ctx: ExtensionContext) => setMode(mode === "discuss" ? "plan" : mode === "plan" ? "execute" : "discuss", ctx);
	pi.registerShortcut(Key.tab, {
		description: "Cycle harness mode discuss -> plan -> execute",
		handler: cycleMode,
	});
	pi.registerShortcut(Key.ctrlAlt("m"), {
		description: "Cycle harness mode discuss -> plan -> execute",
		handler: cycleMode,
	});
}
