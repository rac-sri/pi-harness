/**
 * Standard LLM speed pair: time to first token (prompt processing + queueing)
 * and generation speed (output tokens over first-token-to-last-token time).
 */
export class TokenSpeed {
	private startedAt: number | undefined;
	private firstAt: number | undefined;
	ttft: number | undefined;
	rate: number | undefined;
	start(now = performance.now()) {
		this.startedAt = now;
		this.firstAt = undefined;
		this.ttft = undefined;
		this.rate = undefined;
	}
	firstToken(now = performance.now()) {
		if (this.startedAt === undefined || this.firstAt !== undefined) return;
		this.firstAt = now;
		this.ttft = (now - this.startedAt) / 1000;
	}
	update(outputTokens: number | undefined, now = performance.now()) {
		if (this.firstAt === undefined || !Number.isFinite(outputTokens) || !outputTokens || outputTokens < 2) return this.rate;
		const seconds = (now - this.firstAt) / 1000;
		// The first token is emitted at firstAt; the rest are generated over `seconds`.
		if (seconds > 0) this.rate = (outputTokens - 1) / seconds;
		return this.rate;
	}
	reset() { this.startedAt = undefined; this.firstAt = undefined; this.ttft = undefined; this.rate = undefined; }
	/** The finished request as a sample, or undefined if no token arrived. Call once, at message end. */
	complete(outputTokens: number | undefined, now = performance.now()): SpeedSample | undefined {
		if (this.firstAt === undefined || this.ttft === undefined) return undefined;
		const tokens = Number.isFinite(outputTokens) && outputTokens && outputTokens > 1 ? outputTokens - 1 : 0;
		const sample = { ttft: this.ttft, tokens, seconds: (now - this.firstAt) / 1000 };
		this.startedAt = undefined; this.firstAt = undefined;
		return sample;
	}
}

/** One finished request: its TTFT and its generation tokens/time (first token excluded). */
export interface SpeedSample { ttft: number; tokens: number; seconds: number }

/**
 * Running average over finished requests. tok/s is total tokens over total generation time
 * (token-weighted, so a 5-token tool call can't swing it); TTFT is the mean per request.
 */
export class SpeedAverage {
	requests = 0;
	private tokens = 0;
	private seconds = 0;
	private ttftSum = 0;
	add(sample: SpeedSample) {
		this.requests++;
		this.ttftSum += sample.ttft;
		if (sample.tokens > 0 && sample.seconds > 0) { this.tokens += sample.tokens; this.seconds += sample.seconds; }
	}
	get rate(): number | undefined { return this.seconds > 0 ? this.tokens / this.seconds : undefined; }
	get ttft(): number | undefined { return this.requests ? this.ttftSum / this.requests : undefined; }
	reset() { this.requests = 0; this.tokens = 0; this.seconds = 0; this.ttftSum = 0; }
}

/** "48.7 tok/s · TTFT 3.2s", or undefined before any finished request. */
export function formatAverage(avg: SpeedAverage): string | undefined {
	if (!avg.requests) return undefined;
	const rate = avg.rate === undefined ? "— tok/s" : `${avg.rate.toFixed(1)} tok/s`;
	return `${rate} · TTFT ${avg.ttft!.toFixed(1)}s`;
}
