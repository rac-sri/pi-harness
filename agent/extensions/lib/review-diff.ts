/**
 * Git diff loading and parsing shared by scripts/review-diff.mjs (summary + HTML) and the
 * in-pi diff viewer (extensions/diff-viewer.ts).
 */
import { execFileSync } from "node:child_process";
import * as path from "node:path";

export interface DiffSource {
	repo: string;
	/** Anything `git diff` takes; ignored when worktree is set. */
	range?: string;
	/** Uncommitted work against HEAD. Untracked files are included only under `paths`. */
	worktree?: boolean;
	/** Pathspecs relative to the repo root. */
	paths?: string[];
	/** Untracked files (repo-relative) to show as added, in any mode. */
	untracked?: string[];
	/** Display name; default: the range, or "uncommitted changes". */
	label?: string;
}
/** A hunk row's `new` is the new-side line its changes follow (git's "+start,count" made 0-based for count>0). */
export interface DiffRow { kind: "add" | "del" | "ctx" | "hunk" | "meta"; old?: number; new?: number; text: string }
export interface DiffFile { file: string; added: number | "bin"; removed: number | "bin"; ranges: LineRange[]; rows: DiffRow[] }
export interface LineRange { start: number; end: number; deleted?: boolean }

// Same secret patterns the bash sandbox denies.
const secret = (file: string) => /(^|\/)\.env(\.|$)|\.(pem|key|p12|pfx)$/.test(file);

export const sourceLabel = (source: DiffSource) => source.label ?? (source.worktree ? "uncommitted changes" : source.range ?? "HEAD~1..HEAD");

/** Pathspecs given relative to `cwd`, made relative to the repo root for git. */
export const repoPaths = (repo: string, cwd: string, paths: string[]) => paths.map(p => path.relative(repo, path.resolve(cwd, p)) || ".");

/** Unified diff text, with untracked files under `paths` in worktree mode and secret files removed. */
export function diffText(source: DiffSource, context: number): string {
	const git = (...args: string[]) => execFileSync("git", ["-C", source.repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
	const paths = source.paths ?? [];
	const range = source.worktree ? "HEAD" : source.range ?? "HEAD~1..HEAD";
	const parts = [git("diff", "--no-color", `-U${context}`, "-M", range, "--", ...paths)];
	const untracked = new Set(source.untracked);
	if (source.worktree && paths.length) for (const file of git("ls-files", "--others", "--exclude-standard", "-z", "--", ...paths).split("\0").filter(Boolean)) untracked.add(file);
	for (const file of untracked) {
		// --no-index exits 1 when the files differ, which is always the case here.
		try { parts.push(git("diff", "--no-color", "--no-index", `-U${context}`, "--", "/dev/null", file)); }
		catch (error: any) { parts.push(String(error.stdout ?? "")); }
	}
	return parts.filter(Boolean).map(part => part.endsWith("\n") ? part : part + "\n").join("")
		.split(/(?=^diff --git )/m).filter(section => !secret(/^diff --git a\/.* b\/(.*)$/m.exec(section)?.[1] ?? "")).join("");
}

/** Per-file rows with old/new line numbers, counts, and changed new-side line ranges. */
export function parseDiff(diff: string): DiffFile[] {
	const files: DiffFile[] = [];
	let current: DiffFile | undefined;
	let oldLine = 0, newLine = 0, inHunk = false;
	for (const line of diff.split("\n")) {
		if (line.startsWith("diff --git ")) {
			current = { file: /^diff --git a\/.* b\/(.*)$/.exec(line)?.[1] ?? line, added: 0, removed: 0, ranges: [], rows: [] };
			files.push(current);
			inHunk = false;
			continue;
		}
		if (!current) continue;
		const target = /^\+\+\+ b\/(.*)$/.exec(line);
		if (target && !inHunk) { current.file = target[1]; continue; }
		const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]); newLine = Number(hunk[2]); inHunk = true;
			current.rows.push({ kind: "hunk", new: hunk[3] === "0" ? newLine : newLine - 1, text: line });
			continue;
		}
		if (!inHunk) {
			if (/^Binary files /.test(line)) { current.added = current.removed = "bin"; current.rows.push({ kind: "meta", text: line }); }
			else if (/^(rename|new file|deleted file)/.test(line)) current.rows.push({ kind: "meta", text: line });
			continue;
		}
		if (line.startsWith("+")) { current.rows.push({ kind: "add", new: newLine++, text: line.slice(1) }); if (typeof current.added === "number") current.added++; }
		else if (line.startsWith("-")) { current.rows.push({ kind: "del", old: oldLine++, text: line.slice(1) }); if (typeof current.removed === "number") current.removed++; }
		else if (line.startsWith(" ")) current.rows.push({ kind: "ctx", old: oldLine++, new: newLine++, text: line.slice(1) });
	}
	for (const file of files) file.ranges = changedRanges(file.rows);
	return files;
}

/**
 * New-side ranges of changed lines. A run of consecutive changes covers its added lines; a run
 * with only deletions sits at the line before it. Ranges at most 5 lines apart merge.
 */
function changedRanges(rows: DiffRow[]): LineRange[] {
	const ranges: LineRange[] = [];
	const push = (range: LineRange) => {
		const last = ranges.at(-1);
		if (last && range.start - last.end <= 5) { last.end = Math.max(last.end, range.end); last.deleted = last.deleted && range.deleted; }
		else ranges.push({ ...range, start: Math.max(1, range.start), end: Math.max(1, range.end) });
	};
	let lastNew = 0;
	let run: DiffRow[] = [];
	const flush = () => {
		const added = run.filter(row => row.kind === "add");
		if (added.length) push({ start: added[0].new!, end: added.at(-1)!.new! });
		else if (run.length) push({ start: lastNew, end: lastNew, deleted: true });
		run = [];
	};
	for (const row of rows) {
		if (row.kind === "add" || row.kind === "del") { run.push(row); continue; }
		flush();
		if (row.new !== undefined) lastNew = row.new;
	}
	flush();
	return ranges;
}

export const formatRanges = (ranges: LineRange[]) => ranges.map(r => `L${r.start}${r.end > r.start ? `-${r.end}` : ""}${r.deleted ? " (deletion)" : ""}`);

export function summary(files: DiffFile[], source: DiffSource): string {
	const total = (key: "added" | "removed") => files.reduce((sum, f) => sum + (typeof f[key] === "number" ? f[key] as number : 0), 0);
	return [
		`${files.length} file${files.length === 1 ? "" : "s"} changed, +${total("added")} −${total("removed")} (${sourceLabel(source)}, ${source.repo})`,
		"",
		...files.map(f => `${f.file}  +${f.added} −${f.removed}  ${f.ranges.length ? formatRanges(f.ranges).join(", ") : "(removed or binary)"}`),
	].join("\n");
}

/**
 * Unreviewed changes per repository: the HEAD and untracked files from before the first executor
 * run since the user last opened the diff viewer. The dispatcher records a run's start and shows
 * what changed since, so every checkpoint and final result carries the cumulative diff even when
 * the run itself added no commit; `/diff` and `review_diff` default to it and clear it on close.
 * Kept on globalThis because the dispatcher and the viewer are separate extensions, each
 * loaded as its own module instance.
 */
interface Unreviewed { base: string; untracked: Set<string> }
const UNREVIEWED_KEY = Symbol.for("pi.harness.unreviewed");
const unreviewed: Map<string, Unreviewed> = ((globalThis as any)[UNREVIEWED_KEY] ??= new Map());

const gitOut = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }).trim();
const untrackedFiles = (repo: string) => new Set(gitOut(repo, "ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean));

/** Repository root for `cwd`, or undefined outside a repository. */
export function repoRootOf(cwd: string): string | undefined {
	try { return gitOut(cwd, "rev-parse", "--show-toplevel"); } catch { return undefined; }
}

/**
 * Records where unreviewed changes start, unless an earlier run already did. A linked worktree
 * also marks its main checkout, so work cherry-picked back from parallel worktrees is covered.
 */
export function noteRunStart(cwd: string): void {
	try {
		const repo = gitOut(cwd, "rev-parse", "--show-toplevel");
		const base = gitOut(repo, "rev-parse", "HEAD");
		if (!unreviewed.has(repo)) unreviewed.set(repo, { base, untracked: untrackedFiles(repo) });
		const common = gitOut(repo, "rev-parse", "--path-format=absolute", "--git-common-dir");
		const main = path.basename(common) === ".git" ? path.dirname(common) : undefined;
		if (main && main !== repo && !unreviewed.has(main)) unreviewed.set(main, { base, untracked: untrackedFiles(main) });
	} catch { /* not a repository, or no commit yet */ }
}

/** Committed and uncommitted changes since the recorded start, including new untracked files. */
export function unreviewedSource(repo: string): DiffSource | undefined {
	const entry = unreviewed.get(repo);
	if (!entry) return undefined;
	try {
		const untracked = [...untrackedFiles(repo)].filter(file => !entry.untracked.has(file));
		return { repo, range: entry.base, untracked, label: `unreviewed changes since ${entry.base.slice(0, 7)}` };
	} catch { return undefined; }
}

export const markReviewed = (repo: string) => { unreviewed.delete(repo); };

/** Summary of unreviewed changes for a result, capped at `max` files; undefined when nothing changed. */
export function unreviewedSummary(cwd: string, max = 30): string | undefined {
	const repo = repoRootOf(cwd);
	const source = repo ? unreviewedSource(repo) : undefined;
	if (!source) return undefined;
	try {
		const files = parseDiff(diffText(source, 0));
		if (!files.length) return undefined;
		const lines = summary(files, source).split("\n");
		const shown = lines.slice(0, max + 2);
		if (lines.length > shown.length) shown.push(`… ${lines.length - shown.length} more files`);
		return shown.join("\n");
	} catch { return undefined; }
}
