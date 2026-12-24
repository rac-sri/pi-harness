import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Type } from "typebox";
import { getAgentDir, type BashOperations, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { canonicalPath, denyChecker, pathDenied } from "../creds-guard.ts";
import { repositoryRoot } from "./writer-lock.ts";
import { shellQuote as quote } from "./read-only.ts";

const git = "git -c core.fsmonitor=false -c core.untrackedCache=false";
const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export interface Check { id: string; command: string; property: string }
export interface Evidence {
	id: string; check: string; command: string; cwd: string; seed?: string;
	startedAt: string; durationMs: number; exitCode: number | null;
	before: string; after: string; passed: boolean; outputPath: string; outputHash: string;
	head: string | null; gitTree: string | null;
}
export interface RunState {
	version: 1; run: string; repo: string; contract: string; checks: Check[];
	phase: "pending" | "implemented" | "verified" | "committed";
	evidence: Evidence[]; commit?: string; verifiedTree?: string;
	/** Plan checklist ids this run ticked, and the plan file they live in. */
	ticked?: string[]; plan?: string;
}
export interface HarnessInput {
	action: string; run: string; contract?: string; checks?: Check[];
	check?: string; seed?: string; timeoutSeconds?: number; files?: string[]; message?: string; force?: boolean;
	plan?: string; tick?: string[];
}

const boxLine = (id: string) => new RegExp(`^(\\s*[-*] )\\[( |x|X)\\]( ${id.replace(/[.]/g, "\\.")})(?=[:\\s|]|$)`, "m");

/**
 * Validate a plan-tick request before any side effect: absolute markdown path outside the checkout
 * (or ignored by git, so ticking never changes the fingerprint), every id present as a checklist line.
 */
async function preparePlanTick(input: HarnessInput, repo: string, ops: BashOperations, signal?: AbortSignal) {
	if (input.plan === undefined && input.tick === undefined) return undefined;
	if (!input.plan || !input.tick?.length) throw new Error("plan and tick go together: pass the absolute plan file path and the checklist ids this run finished (e.g. [\"T3\", \"C1\"])");
	if (!path.isAbsolute(input.plan) || !input.plan.endsWith(".md")) throw new Error("plan must be an absolute path to a .md plan file");
	const plan = fs.realpathSync(input.plan);
	if (pathDenied(plan, repo)) throw new Error(`Plan file is protected: ${input.plan}`);
	if (plan.startsWith(repo + path.sep)) {
		const ignored = await execute(ops, repo, `${git} check-ignore -q -- ${quote(path.relative(repo, plan))}`, signal);
		if (ignored.exitCode !== 0) throw new Error("Plan file is inside the checkout and not ignored; ticking it would invalidate the evidence. Keep plans outside the repository or in an ignored directory.");
	}
	const text = fs.readFileSync(plan, "utf8");
	const ids = [...new Set(input.tick)];
	for (const id of ids) {
		validateName(id, "checklist id");
		if (!boxLine(id).test(text)) throw new Error(`Checklist id ${id} not found in ${input.plan}; expected a line like "- [ ] ${id}: ..."`);
	}
	return { plan, ids };
}

/** Flip each id's box to [x]; re-reads the file so concurrent edits to other lines survive. */
function applyPlanTick(tick: { plan: string; ids: string[] }) {
	let text = fs.readFileSync(tick.plan, "utf8");
	for (const id of tick.ids) text = text.replace(boxLine(id), "$1[x]$3");
	const temporary = `${tick.plan}.${process.pid}.tmp`;
	fs.writeFileSync(temporary, text);
	fs.renameSync(temporary, tick.plan);
}

/**
 * The latest passing evidence for `check` that still holds: same command and seed, recorded on
 * exactly `tree`, log intact. Re-running it on the same files proves nothing new (Fan et al. 2026:
 * strong models waste turns on redundant post-edit verification), so verify returns it instead.
 */
export function reusableEvidence(state: RunState, check: Check, tree: string, seed?: string): Evidence | undefined {
	const latest = latestEvidence(state, check.id);
	if (!latest?.passed || latest.before !== tree || latest.after !== tree || latest.command !== check.command || latest.seed !== seed || !logIntact(latest)) return undefined;
	return latest;
}

const latestEvidence = (state: RunState, check: string) => state.evidence.filter(item => item.check === check).at(-1);

function logIntact(evidence: Evidence): boolean {
	try { return digest(fs.readFileSync(evidence.outputPath)) === evidence.outputHash; } catch { return false; }
}

async function execute(ops: BashOperations, cwd: string, command: string, signal?: AbortSignal, timeout = 60) {
	const chunks: Buffer[] = [];
	const result = await ops.exec(command, cwd, { onData: chunk => chunks.push(Buffer.from(chunk)), signal, timeout });
	return { output: Buffer.concat(chunks).toString("utf8"), exitCode: result.exitCode };
}

async function gitOutput(ops: BashOperations, cwd: string, args: string, signal?: AbortSignal) {
	const result = await execute(ops, cwd, `${git} ${args}`, signal);
	if (result.exitCode !== 0) throw new Error(`Git inspection failed: ${result.output.slice(-2000)}`);
	return result.output;
}

/** Hash the current checkout, including deletions and nonignored untracked files. */
export async function fingerprint(repo: string, ops: BashOperations, signal?: AbortSignal): Promise<string> {
	repo = fs.realpathSync(repo);
	const files = (await gitOutput(ops, repo, "ls-files --cached --others --exclude-standard -z", signal)).split("\0").filter(Boolean);
	const hash = createHash("sha256");
	const denied = denyChecker(repo);
	for (const file of [...new Set(files)].sort()) {
		const target = path.resolve(repo, file);
		if (!target.startsWith(repo + path.sep)) throw new Error(`Git path escapes repository: ${file}`);
		hash.update(JSON.stringify(file));
		let stat;
		try { stat = fs.lstatSync(target); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { hash.update("deleted"); continue; } throw error; }
		if (stat.isSymbolicLink()) {
			hash.update("symlink:" + fs.readlinkSync(target));
			const resolved = canonicalPath(target, repo);
			if (!resolved.startsWith(repo + path.sep) || denied(resolved)) throw new Error(`Cannot fingerprint external or protected symlink: ${file}`);
			const linked = fs.statSync(resolved);
			if (!linked.isFile()) throw new Error(`Directory symlinks require separate verification: ${file}`);
			hash.update(String(linked.mode & 0o777));
			for await (const chunk of fs.createReadStream(resolved)) hash.update(chunk);
			continue;
		}
		if (stat.isDirectory()) {
			const subRoot = (await gitOutput(ops, target, "rev-parse --show-toplevel", signal)).trim();
			if (fs.realpathSync(subRoot) !== fs.realpathSync(target)) throw new Error(`Uninitialized submodule: ${file}`);
			hash.update("submodule:" + (await gitOutput(ops, target, "rev-parse HEAD", signal)).trim());
			hash.update(await fingerprint(target, ops, signal));
			continue;
		}
		if (!stat.isFile()) throw new Error(`Cannot fingerprint special file: ${file}`);
		if (denied(target)) throw new Error(`Cannot fingerprint protected file: ${file}`);
		hash.update(String(stat.mode & 0o777));
		for await (const chunk of fs.createReadStream(target)) hash.update(chunk);
	}
	return hash.digest("hex");
}

function validateName(value: string, label: string) {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(value)) throw new Error(`Invalid ${label}`);
}

export function assertVerified(state: RunState, tree: string) {
	if (!state.checks.length) throw new Error("No required checks defined");
	for (const check of state.checks) {
		const evidence = latestEvidence(state, check.id);
		if (!evidence?.passed || evidence.after !== tree || evidence.before !== tree) throw new Error(`Missing, failed, or stale evidence for ${check.id}; rerun against the current checkout`);
		if (!logIntact(evidence)) throw new Error(`Evidence output missing or changed for ${check.id}`);
	}
}

export async function runHarnessAction(input: HarnessInput, cwd: string, ops: BashOperations, signal?: AbortSignal, store = path.join(getAgentDir(), "harness", "runs"), onProgress?: (text: string) => void) {
	validateName(input.run, "run id");
	const repo = repositoryRoot(cwd);
	const directory = path.join(store, digest(repo), input.run);
	const stateFile = path.join(directory, "state.json");
	const load = (): RunState => JSON.parse(fs.readFileSync(stateFile, "utf8"));
	if (input.action === "status") {
		const state = load();
		let evidenceFresh = false;
		try { assertVerified(state, await fingerprint(repo, ops, signal)); evidenceFresh = true; } catch { /* Show stale state explicitly. */ }
		return { ...state, stateFile, evidenceFresh };
	}
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	const lockFile = path.join(directory, ".lock");
	let lock;
	try { lock = fs.openSync(lockFile, "wx", 0o600); }
	catch { throw new Error(`Run ${input.run} is busy or has an interrupted operation; inspect ${lockFile} before removing it`); }
	const save = (state: RunState) => {
		const temporary = stateFile + ".tmp";
		fs.writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
		fs.renameSync(temporary, stateFile);
	};
	/** Mark the run verified when every check now holds on `tree`; otherwise leave it as is. */
	const promoteIfVerified = (state: RunState, tree: string) => {
		try { assertVerified(state, tree); } catch { return; }
		state.phase = "verified"; state.verifiedTree = tree; save(state);
	};
	try {
		fs.writeSync(lock, JSON.stringify({ pid: process.pid, action: input.action, at: new Date().toISOString() }));
		if (input.action === "define") {
			if (fs.existsSync(stateFile)) throw new Error("Run already exists; use a new run id for a revised contract");
			if (!input.contract?.trim() || !input.checks?.length) throw new Error("A correctness contract and required checks are mandatory");
			const seen = new Set<string>();
			for (const check of input.checks) {
				validateName(check.id, "check id");
				if (seen.has(check.id) || !check.command?.trim() || !check.property?.trim()) throw new Error("Checks need unique ids, commands, and properties");
				seen.add(check.id);
			}
			await gitOutput(ops, repo, "rev-parse --show-toplevel", signal);
			const state: RunState = { version: 1, run: input.run, repo, contract: input.contract, checks: input.checks, phase: "pending", evidence: [] };
			save(state);
			return { ...state, stateFile };
		}
		const state = load();
		if (state.repo !== repo) throw new Error("Run belongs to another repository");
		if (state.phase === "committed" && input.action !== "complete") throw new Error("Checkpoint already committed; start a new run for further changes");
		if (input.action === "implemented") {
			state.phase = "implemented";
			state.verifiedTree = undefined;
			save(state);
		} else if (input.action === "verify") {
			if (state.phase === "pending") throw new Error("Mark implementation complete before verification");
			const check = state.checks.find(check => check.id === input.check);
			if (!check) throw new Error("Unknown required check");
			const timeout = input.timeoutSeconds ?? 300;
			if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3600) throw new Error("Verification timeout must be 1–3600 seconds");
			const before = await fingerprint(repo, ops, signal);
			const reused = input.force ? undefined : reusableEvidence(state, check, before, input.seed);
			if (reused) {
				promoteIfVerified(state, before);
				return { evidence: reused, phase: state.phase, stateFile, failure: undefined as string | undefined, reused: true };
			}
			const [head, gitTree] = await Promise.all([
				execute(ops, repo, `${git} rev-parse --verify HEAD`, signal),
				execute(ops, repo, `${git} rev-parse --verify 'HEAD^{tree}'`, signal),
			]);
			const id = randomUUID();
			const outputPath = path.join(directory, id + ".log");
			const outputFd = fs.openSync(outputPath, "wx", 0o600);
			const outputHash = createHash("sha256");
			const started = Date.now();
			let exitCode: number | null = null;
			let failure: string | undefined;
			const command = input.seed === undefined ? check.command : `export HARNESS_SEED=${quote(input.seed)};\n${check.command}`;
			try {
				const result = await ops.exec(command, repo, { signal, timeout, onData: chunk => {
					const data = Buffer.from(chunk); fs.writeSync(outputFd, data); outputHash.update(data); onProgress?.(data.toString("utf8"));
				} });
				exitCode = result.exitCode;
			} catch (error) { failure = String(error); }
			finally { fs.fsyncSync(outputFd); fs.closeSync(outputFd); }
			let after = "unavailable";
			try { after = await fingerprint(repo, ops, signal); } catch (error) { failure ??= String(error); }
			const evidence: Evidence = { id, check: check.id, command: check.command, cwd: repo, seed: input.seed, startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, exitCode, before, after, head: head.exitCode === 0 ? head.output.trim() : null, gitTree: gitTree.exitCode === 0 ? gitTree.output.trim() : null, passed: exitCode === 0 && before === after && !failure, outputPath, outputHash: outputHash.digest("hex") };
			state.evidence.push(evidence);
			state.phase = "implemented";
			state.verifiedTree = undefined;
			save(state);
			promoteIfVerified(state, after);
			return { evidence, phase: state.phase, stateFile, failure, reused: false };
		} else if (input.action === "complete" || input.action === "checkpoint") {
			const tick = await preparePlanTick(input, repo, ops, signal);
			const tree = await fingerprint(repo, ops, signal);
			assertVerified(state, tree);
			if (state.phase !== "committed") state.phase = "verified";
			state.verifiedTree = tree;
			save(state);
			if (input.action === "checkpoint") {
				if (!input.files?.length || !input.message?.trim()) throw new Error("Checkpoint needs explicit files and a commit message");
				if ((await gitOutput(ops, repo, "diff --cached --name-only -z", signal)).length) throw new Error("Index already contains staged work; checkpoint refused");
				const changed = (await gitOutput(ops, repo, "ls-files --modified --deleted --others --exclude-standard -z", signal)).split("\0").filter(Boolean);
				const files = [...new Set(input.files)];
				for (const file of files) {
					const target = path.resolve(repo, file);
					if (!target.startsWith(repo + path.sep) || file.startsWith("-") || pathDenied(target, repo) || !changed.includes(file)) throw new Error(`Invalid or unchanged checkpoint file: ${file}`);
				}
				if (changed.some(file => !files.includes(file))) throw new Error("Checkout includes changes outside checkpoint files; isolate or resolve them first");
				await gitOutput(ops, repo, "add -- " + files.map(quote).join(" "), signal);
				if (await fingerprint(repo, ops, signal) !== tree) throw new Error("Checkout changed while staging; checkpoint refused");
				await gitOutput(ops, repo, "commit -m " + quote(input.message), signal);
				if (await fingerprint(repo, ops, signal) !== tree) throw new Error("Commit hooks changed the checkout; rerun verification");
				if ((await gitOutput(ops, repo, "status --porcelain", signal)).trim()) throw new Error("Checkout is dirty after commit; checkpoint remains uncommitted in harness state");
				state.commit = (await gitOutput(ops, repo, "rev-parse HEAD", signal)).trim();
				state.phase = "committed";
				save(state);
			}
			if (tick) {
				applyPlanTick(tick);
				state.ticked = [...new Set([...(state.ticked ?? []), ...tick.ids])];
				state.plan = tick.plan;
				save(state);
			}
		} else throw new Error("Unknown harness action");
		return { ...state, stateFile };
	} finally { fs.closeSync(lock); fs.unlinkSync(lockFile); }
}

type HarnessResult = Awaited<ReturnType<typeof runHarnessAction>>;
type VerifyResult = Extract<HarnessResult, { reused: boolean }>;
/** verify returns one evidence record; every other action returns the run state (evidence array). */
const isVerifyResult = (result: HarnessResult): result is VerifyResult => "evidence" in result && !Array.isArray(result.evidence);

export function formatHarnessResult(input: HarnessInput, result: HarnessResult, preview = "") {
	if (input.action === "status") return JSON.stringify(result, null, 2);
	if (isVerifyResult(result)) {
		const evidence = result.evidence;
		if (result.reused) return `${input.check}: passed (files unchanged since the passing run at ${evidence.startedAt}; evidence reused, not rerun). Pass force: true only to rerun deliberately.`;
		if (evidence.passed) return `${input.check}: passed (${(evidence.durationMs / 1000).toFixed(1)}s).`;
		const reason = result.failure ?? (evidence.before !== evidence.after
			? "Checkout changed during verification."
			: `Exit code: ${evidence.exitCode ?? "unavailable"}.`);
		return `${input.check}: failed. ${reason}\nLog: ${evidence.outputPath}${preview ? "\n" + preview.slice(-2000) : ""}`;
	}
	if ("checks" in result) {
		const ticked = input.tick?.length ? ` Ticked ${[...new Set(input.tick)].join(", ")} in the plan.` : "";
		if (input.action === "complete") return `${result.run}: ${result.phase}. All ${result.checks.length} checks passed.${ticked}`;
		if (input.action === "checkpoint") return `${result.run}: committed ${result.commit?.slice(0, 12)}. All ${result.checks.length} checks passed.${ticked}`;
		if (input.action === "define") return `${result.run}: defined ${result.checks.length} required checks.`;
	}
	return `${input.run}: ${result.phase}.`;
}

/** Expanded view: one line per check plus file paths; the full record stays in state.json. */
function expandedDetails(details: HarnessResult, theme: { fg: (color: any, text: string) => string }) {
	const lines: string[] = [];
	const latest = (check: string) => "checks" in details ? details.evidence.filter(e => e.check === check).at(-1) : undefined;
	if ("checks" in details) for (const check of details.checks) {
		const e = latest(check.id);
		const mark = !e ? theme.fg("dim", "·") : e.passed ? theme.fg("success", "✓") : theme.fg("error", "✗");
		lines.push(`${mark} ${check.id}${e ? theme.fg("dim", ` ${(e.durationMs / 1000).toFixed(1)}s`) : ""} ${theme.fg("muted", check.property)}`);
	}
	else if (isVerifyResult(details)) lines.push(theme.fg("dim", `log: ${details.evidence.outputPath}`));
	if ("stateFile" in details && details.stateFile) lines.push(theme.fg("dim", `state: ${details.stateFile}`));
	return lines.join("\n");
}

export function registerVerification(pi: ExtensionAPI, getOperations: () => BashOperations) {
	pi.registerTool({
		name: "harness_check", label: "Verification checkpoint",
		description: "Define an immutable correctness contract and required checks, mark implemented, run sandboxed verification with durable evidence, inspect status, validate completion, or commit explicitly scoped files. Use one run per checkpoint. With `plan` and `tick`, a successful complete/checkpoint also marks those checklist ids [x] in the plan file, so no separate plan edit is needed. Evidence must match the current checkout; failed/stale checks block completion. Routine results are concise; status returns full evidence and log paths for review.",
		parameters: Type.Object({
			action: Type.Union(["define", "implemented", "verify", "status", "complete", "checkpoint"].map(value => Type.Literal(value))),
			run: Type.String(), contract: Type.Optional(Type.String()),
			checks: Type.Optional(Type.Array(Type.Object({ id: Type.String(), command: Type.String(), property: Type.String() }))),
			check: Type.Optional(Type.String()), seed: Type.Optional(Type.String()), timeoutSeconds: Type.Optional(Type.Number()),
			files: Type.Optional(Type.Array(Type.String())), message: Type.Optional(Type.String()),
			force: Type.Optional(Type.Boolean({ description: "verify only: rerun even when passing evidence for these exact files, command and seed already exists" })),
			plan: Type.Optional(Type.String({ description: "complete/checkpoint only: absolute path of the plan file whose checklist this run advances" })),
			tick: Type.Optional(Type.Array(Type.String(), { description: "complete/checkpoint only: checklist ids (e.g. T3, C1) to mark [x] in `plan` once all checks pass (and after the commit, for checkpoint)" })),
		}),
		renderCall(args, theme) {
			const label = args.action === "verify" ? `CHECK ${args.check ?? "…"}` : `CHECK ${args.action ?? "…"}`;
			return new Text(theme.fg("toolTitle", theme.bold(label)) + theme.fg("dim", ` · ${args.run ?? "…"}`), 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme, context) {
			const text = result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
			if (isPartial) return new Text(theme.fg("dim", text || "Running…"), 0, 0);
			const details = result.details as HarnessResult | undefined;
			let summary = text;
			if (details?.phase) {
				if (context.args.action === "status" && "checks" in details) {
					summary = `${details.run}: ${details.phase} · ${details.checks.length} required checks · evidence ${"evidenceFresh" in details && details.evidenceFresh ? "fresh" : "stale or incomplete"}`;
				} else {
					summary = formatHarnessResult(context.args, details);
				}
			}
			if (expanded) return new Text(summary + (details ? "\n" + expandedDetails(details, theme) : ""), 0, 0);
			return new Text(theme.fg(context.isError ? "error" : "toolOutput", summary.split("\n")[0]) + (context.isError && summary.includes("\n") ? "\n" + summary.split("\n").slice(1, 4).join("\n") : ""), 0, 0);
		},
		async execute(_id, input, signal, onUpdate, ctx) {
			let preview = "";
			if (input.action === "verify") onUpdate?.({ content: [{ type: "text", text: `Running ${input.check}…` }], details: {} });
			const result = await runHarnessAction(input, ctx.cwd, getOperations(), signal, undefined, text => {
				preview = (preview + text).slice(-4000);
			});
			// Full evidence remains on disk and in details for independent review.
			return { content: [{ type: "text", text: formatHarnessResult(input, result, preview) }], details: result, isError: isVerifyResult(result) && !result.evidence.passed };
		},
	});
}
