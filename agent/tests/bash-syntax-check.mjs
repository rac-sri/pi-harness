import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { root, jiti } from "./lib/loader.mjs";

const { registerBashSyntax } = await jiti.import(path.join(root, "extensions/lib/bash-syntax.ts"));
let checks = 0;
const check = (condition, label) => { assert.ok(condition, label); checks++; console.log("ok   " + label); };

const repo = fs.mkdtempSync(path.join(os.tmpdir(), "bash-syntax-"));
execFileSync("git", ["init", "-q", repo]);
fs.writeFileSync(path.join(repo, "ok.py"), "x = 1\n");
fs.writeFileSync(path.join(repo, "old.py"), "def broken(:\n");
execFileSync("git", ["-C", repo, "add", "."]);
execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]);
// A pre-existing broken file that this command does not touch must not be reported.
fs.writeFileSync(path.join(repo, "old.py"), "def still_broken(:\n");
const past = new Date(Date.now() - 60_000); fs.utimesSync(path.join(repo, "old.py"), past, past);

const hooks = new Map();
registerBashSyntax({ on: (name, fn) => hooks.set(name, fn) });
const ctx = { cwd: repo };
const run = async (id, mutate, content = [{ type: "text", text: "done" }]) => {
  await hooks.get("tool_call")({ toolName: "bash", toolCallId: id, input: { command: "x" } });
  mutate();
  return hooks.get("tool_result")({ toolName: "bash", toolCallId: id, input: {}, content, isError: false }, ctx);
};

const broken = await run("1", () => fs.writeFileSync(path.join(repo, "ok.py"), "def f(:\n    pass\n"));
check(broken && broken.content[0].text === "done" && /Syntax check \(python ast\) failed for ok\.py/.test(broken.content[1].text), "a tracked file broken by bash gets a syntax note, output kept");
check(!broken.content.some(p => /old\.py/.test(p.text)), "files changed before the command are not reported");
const fresh = await run("2", () => fs.writeFileSync(path.join(repo, "new.py"), "print(\n"));
check(fresh && fresh.content.some(p => /new\.py/.test(p.text)), "a new untracked file written by bash is checked");
fs.writeFileSync(path.join(repo, "ok.py"), "x = 2\n"); fs.rmSync(path.join(repo, "new.py"));
const clean = await run("3", () => fs.writeFileSync(path.join(repo, "ok.py"), "x = 3\n"));
check(clean === undefined, "valid edits add nothing");
check(await run("4", () => fs.writeFileSync(path.join(repo, "notes.md"), "# (")) === undefined, "unsupported extensions are ignored");
check(await hooks.get("tool_result")({ toolName: "bash", toolCallId: "never-started", content: [] }, ctx) === undefined, "a result without a recorded start is ignored");
const outside = fs.mkdtempSync(path.join(os.tmpdir(), "bash-syntax-nogit-"));
await hooks.get("tool_call")({ toolName: "bash", toolCallId: "5", input: {} });
fs.writeFileSync(path.join(outside, "bad.py"), "def f(:\n");
check(await hooks.get("tool_result")({ toolName: "bash", toolCallId: "5", content: [] }, { cwd: outside }) === undefined, "outside a git repo it stays silent");
fs.rmSync(repo, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true });
console.log(`\nPassed ${checks} bash syntax checks.`);
