import assert from "node:assert/strict";
import path from "node:path";
import { root, jiti } from "./lib/loader.mjs";

const { callKey, createStreakTracker, createNoProgressTracker, resultKey, REMIND_AFTER, STOP_AFTER_FAILURES, SAME_RESULT_REMIND } = await jiti.import(path.join(root, "extensions/lib/stuck.ts"));
const { default: register } = await jiti.import(path.join(root, "extensions/stuck/tool.ts"));
let checks = 0;
const check = (condition, label) => { assert.ok(condition, label); checks++; };

check(callKey("bash", { a: 1, b: { c: 2, d: 3 } }) === callKey("bash", { b: { d: 3, c: 2 }, a: 1 }), "argument key order does not matter");
check(callKey("bash", { a: 1 }) !== callKey("read", { a: 1 }), "tool name is part of the key");

{
  const t = createStreakTracker();
  const verdicts = Array.from({ length: STOP_AFTER_FAILURES }, () => t.record("bash", { command: "make" }, true));
  check(verdicts.filter(v => v.remind).length === 1 && verdicts[REMIND_AFTER - 1].remind, "one reminder, at the 5th identical call");
  check(verdicts.slice(0, -1).every(v => !v.stop) && verdicts.at(-1).stop, "stop only at the 8th identical failure");
}
{
  const t = createStreakTracker();
  for (let i = 0; i < 7; i++) t.record("bash", { command: "make" }, true);
  check(!t.record("bash", { command: "make" }, false).stop, "a success breaks the failing streak");
  check(t.record("bash", { command: "make" }, true).failing === 1, "failing count restarts after a success");
}
{
  const t = createStreakTracker();
  for (let i = 0; i < 20; i++) t.record(i % 2 ? "read" : "bash", { n: 1 }, true);
  check(!t.record("bash", { n: 1 }, true).stop, "alternating calls are not a streak");
}
{
  const t = createStreakTracker();
  const ok = Array.from({ length: 20 }, () => t.record("bash", { command: "git status" }, false));
  check(ok.filter(v => v.remind).length === 1 && ok.every(v => !v.stop), "identical successes remind once and never stop");
}
{
  let handler;
  register({ on: (_event, fn) => { handler = fn; } });
  const event = isError => ({ toolName: "bash", input: { command: "cargo test" }, isError, content: [{ type: "text", text: "error[E0308]" }] });
  const results = [];
  for (let i = 0; i < REMIND_AFTER; i++) results.push(await handler(event(true)));
  check(results.slice(0, -1).every(r => r === undefined), "earlier results pass through unchanged");
  const last = results.at(-1).content;
  check(last[0].text === "error[E0308]" && /same bash call.*5 times in a row, the last 5 failed/.test(last[1].text), "the 5th result keeps the output and adds the reminder");
}
{
  // Replay of a real loop: every call differs (test name, tail -N), every output ends the same way, exit code masked by `| tail`.
  const tail = (p, f) => [{ type: "text", text: `failures:\n    partners::tests::t${p}\n\ntest result: FAILED. ${p} passed; ${f} failed; 0 ignored; 0 measured; ${370 + f} filtered out; finished in 0.0${f}s\n\nerror: test failed, to rerun pass \`--lib\`` }];
  const t = createNoProgressTracker(); const s = createStreakTracker();
  const runs = Array.from({ length: 20 }, (_, i) => ({ same: t.record("bash", tail(i, i % 3 + 1)), streak: s.record("bash", { command: `cargo test -- t${i} | tail -${10 + i}` }, false) }));
  check(runs.every(r => !r.streak.remind), "identical-call streaks never fire when every command differs");
  check(runs.findIndex(r => r.same.remind) === SAME_RESULT_REMIND - 1 && runs.filter(r => r.same.remind).length === 1, "same failing result fires once, at the 4th differing call");
  check(resultKey("bash", [{ type: "text", text: "test result: ok. 12 passed; 0 failed\n" }]) !== undefined, "a tail mentioning failures counts");
  check(resultKey("bash", [{ type: "text", text: "Compiling x\nFinished dev profile in 2.1s" }]) === undefined, "successful output is never a no-progress result");
  const g = createNoProgressTracker();
  check(Array.from({ length: 10 }, () => g.record("bash", [{ type: "text", text: "Finished in 1s" }])).every(r => !r.remind), "repeated green runs are not flagged");
  const w = createNoProgressTracker();
  for (let i = 0; i < 3; i++) w.record("bash", tail(1, 1));
  w.record("bash", [{ type: "text", text: "thread panicked at src/x.rs:1:1" }]);
  check(w.record("bash", tail(2, 2)).remind, "an unrelated call in between does not hide the repeated failure");
}
{
  let handler;
  register({ on: (_event, fn) => { handler = fn; } });
  const out = i => ({ toolName: "bash", input: { command: `cargo test t${i}` }, isError: false, content: [{ type: "text", text: `t${i}\ntest result: FAILED. 0 passed; 1 failed\nerror: test failed` }] });
  const r = []; for (let i = 0; i < SAME_RESULT_REMIND; i++) r.push(await handler(out(i)));
  check(r.slice(0, -1).every(x => x === undefined) && /same failure, even though the bash commands differed/.test(r.at(-1).content.at(-1).text), "tool appends the no-progress note to the 4th differing failure");
}
const { sandboxDenialNote } = await jiti.import(path.join(root, "extensions/sandbox/index.ts"));
check(/OS sandbox denied/.test(sandboxDenialNote([{ type: "text", text: "called `Result::unwrap()` on an `Err` value: Os { code: 1, kind: PermissionDenied, message: \"Operation not permitted\" }" }])), "sandbox denial gets a do-not-retry note");
check(sandboxDenialNote([{ type: "text", text: "test result: FAILED. 0 passed; 1 failed" }]) === undefined, "ordinary failures get no sandbox note");
console.log(`Passed ${checks} stuck-detection checks.`);
