/**
 * Syntax check for files a bash command changed. Small bash-trained models (Inkling 2 Mini
 * was benchmarked bash-only) edit with sed/heredocs/python even when edit is available, which
 * skipped the post-edit syntax check. After each bash call, git lists modified and untracked
 * files; those whose mtime is at or after the call's start go through syntaxErrors. Parse
 * only, never blocks; outside a git repo, on git errors or timeouts it stays silent.
 */
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isReadOnlyCommand } from "./read-only.ts";
import { syntaxErrors } from "./syntax-check.ts";

const CHECKED = new Set([".rs", ".go", ".py", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const MAX_FILES = 10;
const GIT_TIMEOUT_MS = 3000;

/** git stdout, or undefined on any error or timeout. */
const git = (cwd: string, args: string[]) => new Promise<string | undefined>(resolve =>
	execFile("git", ["-C", cwd, ...args], { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 << 20 }, (error, stdout) => resolve(error ? undefined : stdout)));

async function changedSince(cwd: string, since: number): Promise<string[]> {
	const [listed, root] = await Promise.all([git(cwd, ["ls-files", "-m", "-o", "--exclude-standard", "--full-name", "-z"]), git(cwd, ["rev-parse", "--show-toplevel"])]);
	if (listed === undefined || !root) return [];
	const files = [...new Set(listed.split("\0").filter(f => f && CHECKED.has(path.extname(f).toLowerCase())))].map(f => path.join(root.trim(), f));
	const mtimes = await Promise.all(files.map(file => fs.stat(file).then(stat => stat.mtimeMs, () => -1)));
	return files.filter((_, i) => mtimes[i] >= since).slice(0, MAX_FILES);
}

/** Notes for files changed since `since` that fail to parse; empty if none. */
export async function bashSyntaxNotes(cwd: string, since: number): Promise<string[]> {
	const notes: string[] = [];
	// git reports real paths; resolve cwd too so symlinked dirs (macOS /var -> /private/var) display relative.
	const base = await fs.realpath(cwd).catch(() => cwd);
	for (const file of await changedSince(cwd, since)) {
		let text: string;
		try { text = await fs.readFile(file, "utf8"); } catch { continue; }
		const shown = path.relative(base, file) || file;
		const found = await syntaxErrors(file, text, shown);
		if (found) notes.push(`\n\nSyntax check (${found.checker}) failed for ${shown}, which this command changed. Fix it before running checks:\n${found.message}`);
	}
	return notes;
}

export function registerBashSyntax(pi: ExtensionAPI): void {
	const started = new Map<string, number>();
	pi.on("tool_call", async event => {
		// Filesystem mtimes can trail the wall clock slightly; a small margin avoids missing a fast write.
		// Read-only commands cannot change files, so they skip the git scan.
		if (event.toolName === "bash" && !isReadOnlyCommand(String((event.input as { command?: unknown })?.command ?? ""))) started.set(event.toolCallId, Date.now() - 1000);
		return undefined;
	});
	pi.on("tool_result", async (event, ctx) => {
		if (event.toolName !== "bash") return;
		const since = started.get(event.toolCallId);
		started.delete(event.toolCallId);
		if (since === undefined) return;
		const notes = await bashSyntaxNotes(ctx.cwd, since);
		if (notes.length) return { content: [...event.content, ...notes.map(text => ({ type: "text" as const, text }))] };
	});
}
