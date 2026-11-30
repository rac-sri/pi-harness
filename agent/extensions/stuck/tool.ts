/**
 * Stuck reminders (see extensions/lib/stuck.ts). Subagents load this file explicitly; the
 * main session loads it through index.ts. Appends a one-time "change approach" note to the
 * result of a repeated identical call, or of differing calls that keep ending in the same
 * failure. Ending a subagent run is the dispatcher's job.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createNoProgressTracker, createStreakTracker, noProgressReminder, stuckReminder } from "../lib/stuck.ts";

export default function stuck(pi: ExtensionAPI) {
	const tracker = createStreakTracker();
	const results = createNoProgressTracker();
	pi.on("tool_result", async event => {
		const verdict = tracker.record(event.toolName, event.input, event.isError);
		const same = results.record(event.toolName, event.content, verdict.count > 1);
		const note = verdict.remind ? stuckReminder(event.toolName, verdict) : same.remind ? noProgressReminder(event.toolName, same.count, same.tail ?? "") : undefined;
		if (!note) return;
		return { content: [...event.content, { type: "text", text: note }] };
	});
}
