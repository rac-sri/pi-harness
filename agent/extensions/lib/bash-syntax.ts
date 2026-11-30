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
import { syntaxErrors } from "./syntax-check.ts";

const CHECKED = new Set([".rs", ".go", ".py", ".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);
const MAX_FILES = 10;
const GIT_TIMEOUT_MS = 3000;

function changedSince(cwd: string, since: number): Promise<string[]> {
	return new Promise(resolve => {
		execFile("git", ["-C", cwd, "ls-files", "-m", "-o", "--exclude-standard", "--full-name", "-z"], { timeout: GIT_TIMEOUT_MS, maxBuffer: 8 << 20 }, async (error, stdout) => {
			if (error) return resolve([]);
			const root = await new Promise<string | undefined>(r => execFile("git", ["-C", cwd, "rev-parse", "--show-toplevel"], { timeout: GIT_TIMEOUT_MS }, (e, out) => r(e ? undefined : out.trim())));
			if (!root) return resolve([]);
			const files = [...new Set(stdout.split("\0").filter(f => f && CHECKED.has(path.extname(f).toLowerCase())))].map(f => path.join(root, f));
			const recent: string[] = [];
			for (const file of files) {
				try { if ((await fs.stat(file)).mtimeMs >= since) recent.push(file); } catch {}
				if (recent.length >= MAX_FILES) break;
			}
			resolve(recent);
		});
	});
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
		if (event.toolName === "bash") started.set(event.toolCallId, Date.now() - 1000);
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
