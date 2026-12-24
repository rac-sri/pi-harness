import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { root, jiti } from "./lib/loader.mjs";

// Every tool that must invalidate a recorded completion: file edits plus the debugger.
const { FILE_MUTATING_TOOLS } = await jiti.import(path.join(root, "extensions/lib/tools.ts"));
const INVALIDATING = [...FILE_MUTATING_TOOLS, "debug"];

if (process.argv.includes("--mode")) {
  const task = process.argv.find(arg => arg.startsWith("Task: "))?.slice(6);
  const emit = value => console.log(JSON.stringify(value));
  // Real pi events: args only on tool_execution_start; the end event has toolCallId but no args.
  let callId = 0;
  const harness = (action, run, phase, extra = {}) => { const toolCallId = `h${++callId}`; emit({ type: "tool_execution_start", toolCallId, toolName: "harness_check", args: { action, run, ...extra } }); emit({ type: "tool_execution_end", toolCallId, toolName: "harness_check", result: { details: { phase } }, isError: false }); };
  if (task === "WAIT") { setInterval(() => {}, 1000); }
  else if (task === "STUCK") {
    // The same failing call over and over, then hang: only stuck detection can end it before the deadline.
    for (let i = 0; i < 8; i++) {
      emit({ type: "tool_execution_start", toolCallId: `s${i}`, toolName: "bash", args: { command: "cargo test", timeout: 60 } });
      emit({ type: "tool_execution_end", toolCallId: `s${i}`, toolName: "bash", isError: true });
    }
    setInterval(() => {}, 1000);
  }
  else {
    emit({ type: "message_start", message: { role: "assistant" } });
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta" }, message: { role: "assistant", content: [{ type: "thinking", thinking: "Checking recovery invariant" }] } });
    await new Promise(resolve => setTimeout(resolve, 30));
    // Real pi updates carry the whole message so far, so the text update still holds the thinking part.
    emit({ type: "message_update", assistantMessageEvent: { type: "text_delta" }, message: { role: "assistant", content: [{ type: "thinking", thinking: "Checking recovery invariant" }, { type: "text", text: "Live response" }] } });
    emit({ type: "tool_execution_start", toolName: "read", args: { path: "src/state.ts" } });
    emit({ type: "tool_execution_end", toolName: "read", args: {}, isError: false });
    // An executor that changes the checkout: the dispatcher must attach the unreviewed diff.
    if (task === "REVIEW") fs.writeFileSync(path.join(process.cwd(), "review.rs"), "fn reviewed() {}\n");
    if (["EVIDENCE", "MULTI", "STALE", "REVIEW", ...INVALIDATING].includes(task)) {
      for (const action of ["define", "complete"]) harness(action, "C1", action === "complete" ? "verified" : "pending");
    }
    if (task.startsWith("PLAN")) {
      harness("define", "C1", "pending");
      harness("complete", "C1", "verified", task === "PLAN_TICKED\n## Plan File\n/tmp/goal.md" ? { plan: "/tmp/goal.md", tick: ["T1"] } : {});
    }
    if (task === "MULTI") {
      harness("define", "C2", "pending");
      emit({ type: "tool_execution_start", toolName: "write", args: { path: "new-source" } });
      harness("complete", "C2", "verified");
    }
    if (INVALIDATING.includes(task)) emit({ type: "tool_execution_start", toolName: task, args: {} });
    if (task === "STALE") emit({ type: "tool_execution_start", toolName: "bash", args: { command: "touch source" } });
    emit({ type: "message_end", message: { role: "assistant", content: [{ type: "thinking", thinking: "Provider reasoning completed" }, { type: "text", text: "Done" }], usage: { output: task === "TOKENS" ? 50 : 20 }, stopReason: "stop" } });
  }
} else {
  const subagent = await jiti.import(path.join(root, "extensions/subagent/index.ts"));
  let tool; subagent.default({ on() {}, registerShortcut() {}, registerCommand() {}, registerTool: definition => { tool = definition; } });
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "pi-progress-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = fixture;
  fs.mkdirSync(path.join(fixture, "agents"));
  const config = value => fs.writeFileSync(path.join(fixture, "agents/runtime.json"), JSON.stringify(value));
  const agent = { name: "test", source: "user", systemPrompt: "", tools: [] };
  const details = results => ({ mode: "single", agentScope: "user", projectAgentsDir: null, results });
  let checks = 0;
  const check = (condition, label) => { assert.ok(condition, label); checks++; };
  try {
    const failedResult = { agent: "executor", exitCode: 1, stopReason: "error", stderr: "", messages: [] };
    for (const output of ["Public-document fetch returned HTTP 403", "Source API rate limit: 429", "Investigating quota handling at line 401"]) {
      const result = { ...failedResult, messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: output }] }] };
      assert.equal(subagent.getResultOutput(result), output); checks++;
      assert.equal(subagent.getResultOutput({ ...failedResult, stderr: output }), output); checks++;
    }
    for (const errorMessage of ["HTTP 403: authentication failed", "429 rate limit", "402 insufficient account funds", "401 unauthorized", "usage limit exceeded"]) {
      const result = { ...failedResult, errorMessage, messages: [{ role: "assistant", stopReason: "error", errorMessage, content: [] }] };
      assert.match(subagent.getResultOutput(result), /PROVIDER UNAVAILABLE for executor/); checks++;
    }
    const rejectedFetch = { ...failedResult, errorMessage: "Executor completion rejected: missing evidence.", messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Public-document fetch returned HTTP 403" }] }] };
    assert.doesNotMatch(subagent.getResultOutput(rejectedFetch), /PROVIDER UNAVAILABLE/); checks++;
    // Single and chain results are capped like parallel ones, on UTF-8 bytes, so a long report can't flood the main context.
    assert.equal(subagent.truncateOutput("short"), "short"); checks++;
    const capped = subagent.truncateOutput("é".repeat(40 * 1024));
    assert.match(capped, /\[Output truncated: 30720 bytes omitted\. Full output preserved in tool details\.\]$/); checks++;
    assert.ok(Buffer.byteLength(capped.split("\n\n[Output truncated")[0], "utf8") <= 50 * 1024); checks++;
    config({ updateIntervalMs: 1 });
    const updates = [];
    const result = await subagent.runSingleAgent(fixture, {}, [agent], "test", "STREAM", undefined, undefined, undefined, partial => {
      const state = partial.details.results[0];
      const theme = { fg: (_color, text) => text, bold: text => text };
      const rendered = tool.renderResult(partial, { expanded: false, isPartial: true }, theme, {}).render(120).join("\n");
      updates.push({ phase: state.phase, thinking: state.liveThinking, text: state.liveText, tool: state.liveTool, rendered, exitCode: state.exitCode });
    }, details);
    assert.equal(result.exitCode, 0); checks++;
    assert.ok(result.usage.outputRate > 0); checks++;
    const finalTheme = { fg: (_color, text) => text, bold: text => text };
    const finalRendered = tool.renderResult({ content: [{ type: "text", text: "Done" }], details: details([result]) }, { expanded: true, isPartial: false }, finalTheme, {}).render(120).join("\n");
    assert.ok(finalRendered.includes("Recent provider thinking") && finalRendered.includes("Provider reasoning completed")); checks++;
    assert.ok(finalRendered.includes("tok/s avg")); checks++;
    assert.ok(updates.some(value => value.thinking?.includes("recovery") && value.rendered.includes("Thinking"))); checks++;
    assert.ok(updates.some(value => value.text === "Live response")); checks++;
    assert.ok(updates.some(value => value.tool?.name === "read" && value.rendered.includes("src/state.ts"))); checks++;
    assert.ok(updates.filter(value => value.phase !== "completed").every(value => value.exitCode === -1 && !value.rendered.includes("✓"))); checks++;
    config({ timeoutSeconds: 1 });
    const deadline = await subagent.runSingleAgent(fixture, {}, [agent], "test", "WAIT", undefined, undefined, undefined, undefined, details);
    assert.equal(deadline.stopReason, "error"); assert.match(deadline.errorMessage, /deadline/); checks++;
    config({ maxOutputTokens: 10 });
    const limited = await subagent.runSingleAgent(fixture, {}, [agent], "test", "TOKENS", undefined, undefined, undefined, undefined, details);
    assert.equal(limited.stopReason, "error"); assert.match(limited.errorMessage, /output tokens/); checks++;
    config({});
    const executor = { ...agent, name: "executor", tools: [] };
    const rejected = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "STREAM", undefined, undefined, undefined, undefined, details);
    assert.match(rejected.errorMessage, /completion rejected/); checks++;
    const accepted = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "EVIDENCE", undefined, undefined, undefined, undefined, details);
    assert.equal(accepted.stopReason, "stop"); checks++;
    const multi = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "MULTI", undefined, undefined, undefined, undefined, details);
    assert.equal(multi.stopReason, "stop"); checks++;
    const stale = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "STALE", undefined, undefined, undefined, undefined, details);
    assert.match(stale.errorMessage, /completion rejected/); checks++;
    const untickedPlan = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "PLAN_UNTICKED\n## Plan File\n/tmp/goal.md", undefined, undefined, undefined, undefined, details);
    assert.match(untickedPlan.errorMessage, /completion rejected: the task has a ## Plan File/); checks++;
    const tickedPlan = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "PLAN_TICKED\n## Plan File\n/tmp/goal.md", undefined, undefined, undefined, undefined, details);
    assert.equal(tickedPlan.stopReason, "stop"); checks++;
    const readOnlyGoal = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "PLAN_PARALLEL\n## Goal (read-only)\n/tmp/goal.md", undefined, undefined, undefined, undefined, details);
    assert.equal(readOnlyGoal.stopReason, "stop"); checks++;
    for (const task of INVALIDATING) {
      const changed = await subagent.runSingleAgent(fixture, {}, [executor], "executor", task, undefined, undefined, undefined, undefined, details);
      assert.match(changed.errorMessage, /completion rejected/); checks++;
    }
    {
      const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-")));
      const git = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
      git("init", "-q"); git("config", "user.email", "t@t"); git("config", "user.name", "t"); git("commit", "-q", "--allow-empty", "-m", "base");
      const reviewed = await subagent.runSingleAgent(fixture, {}, [executor], "executor", "REVIEW", repo, undefined, undefined, undefined, details);
      assert.match(reviewed.review ?? "", /review\.rs  \+1 −0  L1/, "executor result carries the unreviewed diff"); checks++;
      const shown = tool.renderResult({ content: [], details: details([reviewed]) }, { expanded: false, isPartial: false }, { fg: (_c, t) => t, bold: t => t }, {}).render(120).join("\n");
      assert.match(shown, /Changes for review · \/diff to open[\s\S]*review\.rs/, "collapsed result shows the diff summary"); checks++;
      fs.rmSync(repo, { recursive: true, force: true });
    }
    const stuck = await subagent.runSingleAgent(fixture, {}, [agent], "test", "STUCK", undefined, undefined, undefined, undefined, details);
    assert.equal(stuck.stopReason, "error"); assert.match(stuck.errorMessage, /STUCK: 8 identical failing bash calls/); checks++;
    config({ maxTurns: 1 });
    const turns = await subagent.runSingleAgent(fixture, {}, [agent], "test", "STREAM", undefined, undefined, undefined, undefined, details);
    assert.match(turns.errorMessage, /turns/); checks++;
    const records = fs.readFileSync(path.join(fixture, "harness/metrics/dispatches.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    const stuckRecord = records.find(r => r.stop === "stuck");
    check(stuckRecord && stuckRecord.outcome === "failed" && stuckRecord.toolCalls === 8 && stuckRecord.failedToolCalls === 8 && stuckRecord.tools.bash === 8, "a stuck dispatch is logged with its tool calls");
    check(records.some(r => r.outcome === "ok" && r.role === "test" && r.turns === 1 && r.tools.read === 1) && records.every(r => !("task" in r)), "successful dispatches are logged without task text");
    check(records.some(r => r.stop === "deadline") && records.some(r => r.stop === "max-output") && records.some(r => r.stop === "max-turns") && records.some(r => r.stop === "completion-rejected"), "early stops are classified");
    console.log(`Passed ${checks} streaming, rendering, budget, and completion checks.`);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}
