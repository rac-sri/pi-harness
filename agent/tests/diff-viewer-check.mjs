import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { root, jiti } from "./lib/loader.mjs";
const { commonDir, createDiffViewer, parseDiffArgs } = await jiti.import(path.join(root, "extensions/diff-viewer.ts"));
const { diffText, parseDiff, summary } = await jiti.import(path.join(root, "extensions/lib/review-diff.ts"));

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "diff-viewer-"));
const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
git("init", "-q"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
fs.mkdirSync(path.join(repo, "src"));
fs.writeFileSync(path.join(repo, "src/a.rs"), Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n") + "\n");
git("add", "."); git("commit", "-qm", "base");
const lines = fs.readFileSync(path.join(repo, "src/a.rs"), "utf8").split("\n");
lines[2] = "changed 3"; lines.splice(15, 1);
fs.writeFileSync(path.join(repo, "src/a.rs"), lines.join("\n"));
fs.writeFileSync(path.join(repo, "src/new.rs"), "fn main() {}\n");
fs.writeFileSync(path.join(repo, "src/admin.pem"), "SECRET\n");
fs.writeFileSync(path.join(repo, "scratch.txt"), "unrelated\n");

const source = parseDiffArgs("-- src", repo, repo);
assert.equal(source.worktree, true, "dirty checkout defaults to uncommitted changes");
const files = parseDiff(diffText(source, 0));
const names = files.map(f => f.file).sort();
assert.deepEqual(names, ["src/a.rs", "src/new.rs"], "untracked files under PATHs are included; secrets and other paths are not");
const a = files.find(f => f.file === "src/a.rs");
assert.equal(a.added, 1); assert.equal(a.removed, 2);
assert.match(summary(files, source), /src\/a\.rs  \+1 −2  L3, L15 \(deletion\)/, "summary lists changed line ranges, deletions at the line before");
assert.equal(commonDir(["x/y/a.rs", "x/y/z/b.rs"]), "x/y/");
assert.equal(commonDir(["a.rs", "x/b.rs"]), "");

const theme = { fg: (_c, t) => t, bold: t => t };
let closed = false;
const viewer = createDiffViewer(parseDiff(diffText(source, 3)), "uncommitted changes", theme, () => { closed = true; }, () => 14);
assert.match(viewer.render(80).join("\n"), /files in src\/[\s\S]*› a\.rs/, "list shows paths relative to the shared directory");
viewer.handleInput("\r");
const opened = viewer.render(80);
assert.ok(opened.length <= 14, "diff fits the terminal height");
assert.match(opened.join("\n"), / 3 +│-line 3/); assert.match(opened.join("\n"), / +3 │\+changed 3/);
viewer.handleInput("n");
assert.match(viewer.render(80).join("\n"), /new\.rs[\s\S]*1 │\+fn main/, "n moves to the next file");
viewer.handleInput("\x1b"); viewer.handleInput("\x1b");
assert.ok(closed, "Esc goes back, then closes");
fs.rmSync(repo, { recursive: true });
console.log("Passed 12 diff viewer checks.");

// Vim motions: counts, Ctrl+D/U, gg/G, {/} between hunks.
{
	const { createVimKeys, applyMotion } = await jiti.import(path.join(root, "extensions/lib/vim-keys.ts"));
	const vim = createVimKeys();
	assert.equal(vim.feed("5"), "pending"); assert.deepEqual(vim.feed("j"), { kind: "line", by: 5 }, "count prefix");
	assert.deepEqual(vim.feed("\x04"), { kind: "halfPage", by: 1 }, "Ctrl+D"); assert.deepEqual(vim.feed("\x15"), { kind: "halfPage", by: -1 }, "Ctrl+U");
	assert.deepEqual(vim.feed("\x06"), { kind: "page", by: 1 }, "Ctrl+F"); assert.deepEqual(vim.feed("\x02"), { kind: "page", by: -1 }, "Ctrl+B");
	assert.equal(vim.feed("g"), "pending"); assert.deepEqual(vim.feed("g"), { kind: "top" }, "gg");
	assert.deepEqual(vim.feed("G"), { kind: "bottom" }); vim.feed("4"); vim.feed("2"); assert.deepEqual(vim.feed("G"), { kind: "goto", line: 42 }, "42G");
	assert.deepEqual(vim.feed("0"), { kind: "panStart" }, "0 without a count pans to column 0");
	assert.equal(applyMotion({ kind: "halfPage", by: 1 }, 0, 20, 100), 10);
	assert.equal(applyMotion({ kind: "section", by: 1 }, 0, 10, 100, [5, 30, 60]), 5);
	assert.equal(applyMotion({ kind: "section", by: 2 }, 0, 10, 100, [5, 30, 60]), 30);
	assert.equal(applyMotion({ kind: "section", by: -1 }, 30, 10, 100, [5, 30, 60]), 5);
	assert.equal(applyMotion({ kind: "bottom" }, 0, 10, 100), 90);
	console.log("Passed 14 vim motion checks.");
}

// Unreviewed changes: the base is set by the first executor run and kept by later ones; the
// summary covers commits, uncommitted edits and new untracked files; closing the viewer clears it.
{
	const { noteRunStart, unreviewedSource, unreviewedSummary, markReviewed } = await jiti.import(path.join(root, "extensions/lib/review-diff.ts"));
	const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unreviewed-")));
	const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
	git("init", "-q"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
	fs.writeFileSync(path.join(repo, "a.rs"), "one\n");
	git("add", "."); git("commit", "-qm", "base");
	fs.writeFileSync(path.join(repo, "old-scratch.txt"), "already here\n");
	assert.equal(unreviewedSummary(repo), undefined, "nothing recorded, nothing to review");
	noteRunStart(repo);
	assert.equal(unreviewedSummary(repo), undefined, "no changes since the start");
	fs.writeFileSync(path.join(repo, "a.rs"), "one\ntwo\n");
	git("commit", "-qam", "task 1");
	noteRunStart(repo); // a later run must not move the base past task 1
	fs.writeFileSync(path.join(repo, "b.rs"), "new\n");
	fs.writeFileSync(path.join(repo, "a.rs"), "one\ntwo\nthree\n");
	const text = unreviewedSummary(repo);
	assert.match(text, /2 files changed, \+3 −0 \(unreviewed changes since [0-9a-f]{7}/, "cumulative across runs");
	assert.match(text, /a\.rs  \+2 −0  L2-3/); assert.match(text, /b\.rs  \+1 −0/, "new untracked files are included");
	assert.doesNotMatch(text, /old-scratch/, "untracked files from before the run stay out");
	// A linked worktree marks its main checkout too, so cherry-picked work is covered.
	const main = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "unreviewed-main-")));
	const mgit = (...args) => execFileSync("git", ["-C", main, ...args], { encoding: "utf8" });
	mgit("init", "-q"); mgit("config", "user.email", "t@t"); mgit("config", "user.name", "t");
	fs.writeFileSync(path.join(main, "m.rs"), "m\n"); mgit("add", "."); mgit("commit", "-qm", "base");
	const wt = path.join(main, "..", path.basename(main) + "-wt");
	mgit("worktree", "add", "-q", wt, "-b", "wt/t1");
	noteRunStart(wt);
	assert.ok(unreviewedSource(main), "worktree run marks the main checkout");
	markReviewed(repo); markReviewed(main); markReviewed(fs.realpathSync(wt));
	assert.equal(unreviewedSource(repo), undefined, "closing the viewer clears it");
	for (const dir of [repo, main, wt]) fs.rmSync(dir, { recursive: true, force: true });
	console.log("Passed 9 unreviewed-changes checks.");
}
