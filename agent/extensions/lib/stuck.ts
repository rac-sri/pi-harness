/**
 * Stuck detection for subagents: streaks of consecutive identical tool calls
 * (same tool, same arguments). Thresholds follow Fan et al. 2026 (arXiv:2609.20804):
 * a one-time reminder after 5 identical calls, and the run is ended after 8
 * identical calls that all failed. A child extension (extensions/stuck/tool.ts)
 * appends the reminder to the tool result; the dispatcher ends the run. Both feed
 * the same events in the same order, so their counts agree.
 */

export const REMIND_AFTER = 5;
export const STOP_AFTER_FAILURES = 8;

/** Key identifying a call: tool name plus arguments with object keys sorted. */
export function callKey(toolName: string, args: unknown): string {
	const stable = (value: unknown): unknown => {
		if (Array.isArray(value)) return value.map(stable);
		if (value && typeof value === "object") return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable((value as Record<string, unknown>)[key])]));
		return value;
	};
	return `${toolName}\0${JSON.stringify(stable(args ?? {}))}`;
}

export interface StreakVerdict {
	/** Consecutive identical calls, this one included. */
	count: number;
	/** Consecutive identical calls that all failed, this one included (0 if it succeeded). */
	failing: number;
	/** True exactly once per streak, when it reaches REMIND_AFTER. */
	remind: boolean;
	/** True once the failing streak reaches STOP_AFTER_FAILURES. */
	stop: boolean;
}

export function createStreakTracker() {
	let last: string | undefined;
	let count = 0, failing = 0, reminded = false;
	return {
		record(toolName: string, args: unknown, isError: boolean): StreakVerdict {
			const key = callKey(toolName, args);
			if (key === last) count++;
			else { last = key; count = 1; failing = 0; reminded = false; }
			failing = isError ? failing + 1 : 0;
			const remind = !reminded && (count >= REMIND_AFTER || failing >= REMIND_AFTER);
			if (remind) reminded = true;
			return { count, failing, remind, stop: failing >= STOP_AFTER_FAILURES };
		},
	};
}

export function stuckReminder(toolName: string, verdict: StreakVerdict): string {
	const failed = verdict.failing ? `, the last ${verdict.failing} failed` : "";
	return `\n\n[harness] This is the same ${toolName} call, with the same arguments, ${verdict.count} times in a row${failed}. Repeating it will not change the result. Change approach: re-read the relevant code, question the assumption behind this call, or stop and report what is blocking you. ${STOP_AFTER_FAILURES} identical failing calls end the run.`;
}

/**
 * No-progress detection: calls whose arguments differ but whose output ends the same way.
 * Identical-call streaks miss a model that reruns a failing command with a different
 * filter, test name or `tail -N` each time; the result tail stays identical (and a pipe
 * can mask the exit code). Keyed on the last two non-empty output lines with numbers
 * collapsed, and only for outputs that look like a failure, so repeated green runs pass.
 */
export const SAME_RESULT_WINDOW = 8;
export const SAME_RESULT_REMIND = 4;
const FAILURE_WORDS = /fail|error|denied|panic|not permitted|exception|refused|not found/i;

export function resultKey(toolName: string, content: readonly { type: string; text?: string }[] | undefined): string | undefined {
	const text = (content ?? []).map(part => part.type === "text" ? part.text ?? "" : "").join("\n");
	// Last two non-empty lines, scanning back from the end instead of splitting the whole output.
	const last: string[] = [];
	for (let end = text.length; end > 0 && last.length < 2;) {
		const start = text.lastIndexOf("\n", end - 1);
		const line = text.slice(start + 1, end).trim();
		if (line) last.unshift(line);
		end = start;
	}
	const tail = last.join("\n");
	if (!tail || !FAILURE_WORDS.test(tail)) return undefined;
	return `${toolName}\0${tail.replace(/\d+(\.\d+)?/g, "N").replace(/\s+/g, " ")}`;
}

export function createNoProgressTracker() {
	const window: (string | undefined)[] = [];
	const reminded = new Set<string>();
	return {
		/** Times this result appears in the recent window, and whether to remind now (once per result).
		 * `repeat` marks a call identical to the previous one: it counts, but the identical-call streak owns its reminder. */
		record(toolName: string, content: readonly { type: string; text?: string }[] | undefined, repeat = false): { count: number; remind: boolean; tail?: string } {
			const key = resultKey(toolName, content);
			window.push(key);
			if (window.length > SAME_RESULT_WINDOW) window.shift();
			for (const k of reminded) if (!window.includes(k)) reminded.delete(k);
			if (!key) return { count: 0, remind: false };
			const count = window.filter(k => k === key).length;
			const remind = !repeat && count >= SAME_RESULT_REMIND && !reminded.has(key);
			if (remind) reminded.add(key);
			return { count, remind, tail: key.split("\0")[1] };
		},
	};
}

export function noProgressReminder(toolName: string, count: number, tail: string): string {
	return `\n\n[harness] ${count} of the last ${SAME_RESULT_WINDOW} calls ended with the same failure, even though the ${toolName} commands differed: "${tail.slice(0, 160)}". Changing filters, test names or output trimming is not changing the outcome. Stop rerunning: read the full error once and fix its cause, or tell the user what is blocking you.`;
}
