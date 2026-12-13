const MAX_SAMPLES = 200;
export function createTelemetryState(nowIso = new Date().toISOString()) {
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
function pushSample(arr, valueMs) {
    if (!Number.isFinite(valueMs) || valueMs < 0)
        return arr;
    const next = [...arr, Math.round(valueMs * 10) / 10];
    return next.length > MAX_SAMPLES ? next.slice(next.length - MAX_SAMPLES) : next;
}
export function percentile(samples, p) {
    if (samples.length === 0)
        return null;
    const sorted = [...samples].sort((a, b) => a - b);
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx];
}
export function summarizeDistribution(samples) {
    if (samples.length === 0)
        return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
    return {
        count: samples.length,
        p50Ms: percentile(samples, 50),
        p95Ms: percentile(samples, 95),
        maxMs: Math.max(...samples),
    };
}
export function recordChatTtft(state, ttftMs) {
    return { ...state, chatTtftMs: pushSample(state.chatTtftMs, ttftMs) };
}
export function recordVlmRtt(state, rttMs) {
    return { ...state, vlmRttMs: pushSample(state.vlmRttMs, rttMs) };
}
export function recordReflexSample(state, computeMs, triggered) {
    return {
        ...state,
        reflexComputeMs: pushSample(state.reflexComputeMs, computeMs),
        reflexTriggers: state.reflexTriggers + (triggered ? 1 : 0),
    };
}
export function recordArbiterOutcome(state, action) {
    return {
        ...state,
        arbiterTotal: state.arbiterTotal + 1,
        arbiterPreemptions: state.arbiterPreemptions + (action === "replace" ? 1 : 0),
        arbiterDrops: state.arbiterDrops + (action === "drop" ? 1 : 0),
    };
}
export function buildTelemetryReport(state, nowIso = new Date().toISOString()) {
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
