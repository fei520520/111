/**
 * TelemetryStats: on-device real-time engineering metrics (P50 / P95 TTFT, VLM RTT, FastReflex
 * latency, and Arbiter preemption rates) with one-click JSON report export for reproducible audits.
 */
import type { ArbiterAction } from "./response-arbiter.js";

export interface TelemetryState {
	startedAtIso: string;
	chatTtftMs: number[];
	vlmRttMs: number[];
	reflexComputeMs: number[];
	reflexTriggers: number;
	arbiterTotal: number;
	arbiterPreemptions: number;
	arbiterDrops: number;
}

export interface DistributionSummary {
	count: number;
	p50Ms: number | null;
	p95Ms: number | null;
	maxMs: number | null;
}

export interface TelemetryReport {
	startedAtIso: string;
	exportedAtIso: string;
	streamingChatTtft: DistributionSummary;
	cloudVlmRtt: DistributionSummary;
	fastReflexCompute: DistributionSummary;
	reflexTriggers: number;
	arbiter: {
		totalDecisions: number;
		preemptions: number;
		drops: number;
		preemptionRatePct: number;
	};
}

const MAX_SAMPLES = 200;

export function createTelemetryState(nowIso = new Date().toISOString()): TelemetryState {
	return {
		startedAtIso: nowIso,
		chatTtftMs: [],
		vlmRttMs: [],
		reflexComputeMs: [],
		reflexTriggers: 0,
		arbiterTotal: 0,
		arbiterPreemptions: 0,
		arbiterDrops: 0,
	};
}

function pushSample(arr: number[], valueMs: number): number[] {
	if (!Number.isFinite(valueMs) || valueMs < 0) return arr;
	const next = [...arr, Math.round(valueMs * 10) / 10];
	return next.length > MAX_SAMPLES ? next.slice(next.length - MAX_SAMPLES) : next;
}

export function percentile(samples: readonly number[], p: number): number | null {
	if (samples.length === 0) return null;
	const sorted = [...samples].sort((a, b) => a - b);
	const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
	return sorted[idx]!;
}

export function summarizeDistribution(samples: readonly number[]): DistributionSummary {
	if (samples.length === 0) return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
	return {
		count: samples.length,
		p50Ms: percentile(samples, 50),
		p95Ms: percentile(samples, 95),
		maxMs: Math.max(...samples),
	};
}

export function recordChatTtft(state: TelemetryState, ttftMs: number): TelemetryState {
	return { ...state, chatTtftMs: pushSample(state.chatTtftMs, ttftMs) };
}

export function recordVlmRtt(state: TelemetryState, rttMs: number): TelemetryState {
	return { ...state, vlmRttMs: pushSample(state.vlmRttMs, rttMs) };
}

export function recordReflexSample(state: TelemetryState, computeMs: number, triggered: boolean): TelemetryState {
	return {
		...state,
		reflexComputeMs: pushSample(state.reflexComputeMs, computeMs),
		reflexTriggers: state.reflexTriggers + (triggered ? 1 : 0),
	};
}

export function recordArbiterOutcome(state: TelemetryState, action: ArbiterAction): TelemetryState {
	return {
		...state,
		arbiterTotal: state.arbiterTotal + 1,
		arbiterPreemptions: state.arbiterPreemptions + (action === "replace" ? 1 : 0),
		arbiterDrops: state.arbiterDrops + (action === "drop" ? 1 : 0),
	};
}

export function buildTelemetryReport(state: TelemetryState, nowIso = new Date().toISOString()): TelemetryReport {
	const rate = state.arbiterTotal > 0 ? Math.round((state.arbiterPreemptions / state.arbiterTotal) * 1000) / 10 : 0;
	return {
		startedAtIso: state.startedAtIso,
		exportedAtIso: nowIso,
		streamingChatTtft: summarizeDistribution(state.chatTtftMs),
		cloudVlmRtt: summarizeDistribution(state.vlmRttMs),
		fastReflexCompute: summarizeDistribution(state.reflexComputeMs),
		reflexTriggers: state.reflexTriggers,
		arbiter: {
			totalDecisions: state.arbiterTotal,
			preemptions: state.arbiterPreemptions,
			drops: state.arbiterDrops,
			preemptionRatePct: rate,
		},
	};
}
