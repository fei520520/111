const DEFAULT_SCAN_SEQUENCE = ["turn-right", "turn-left", "tilt-up"];
const INSTRUCTION_TEXT = {
    "turn-right": (target) => `已到${target}大致区域，请原地慢慢把手机向右转一点，帮我确认入口`,
    "turn-left": (target) => `右侧没看到，请慢慢把手机向左转一点，我继续帮您找${target}`,
    "tilt-up": (target) => `请把手机稍微抬高一点，让我扫一下上方门牌确认${target}`,
    "tilt-down": (target) => `请把手机稍微放低一点，让我确认${target}门口地面情况`,
    "hold-steady": (target) => `好像看到${target}了，请先稳住手机别动，我确认一下`,
};
export function createViewGuidance(target, maxScans = 3) {
    return { target: target.trim() || "目标位置", phase: "approaching", scanIndex: 0, maxScans, lastInstruction: null };
}
/**
 * Advance the blind-friendly active-scan state machine and emit the next `clarify` utterance.
 * Caps scanning at `maxScans` so a blind user is never asked to spin in circles endlessly.
 */
export function nextScanPrompt(state, nowMs, overrideInstruction) {
    if (!overrideInstruction && state.scanIndex >= state.maxScans) {
        return {
            utterance: {
                id: `scan-exhausted-${nowMs}`,
                kind: "task",
                text: `周围扫了一圈没看到${state.target}标识，建议向前走几步或问一下路人`,
                createdAtMs: nowMs,
                ttlMs: 15000,
                source: "view-guidance",
            },
            nextState: { ...state, phase: "exhausted" },
        };
    }
    const instruction = overrideInstruction ?? DEFAULT_SCAN_SEQUENCE[state.scanIndex % DEFAULT_SCAN_SEQUENCE.length];
    const nextPhase = instruction === "hold-steady" ? "confirming" : "arrived-scan";
    const utterance = {
        id: `scan-${instruction}-${nowMs}`,
        kind: "clarify",
        text: INSTRUCTION_TEXT[instruction](state.target),
        createdAtMs: nowMs,
        ttlMs: 12000,
        source: "view-guidance",
    };
    return {
        utterance,
        nextState: {
            ...state,
            phase: nextPhase,
            scanIndex: overrideInstruction ? state.scanIndex : state.scanIndex + 1,
            lastInstruction: instruction,
        },
    };
}
/** Resume scanning naturally after an emergency hazard interrupted the turn instruction. */
export function resumeScanAfterHazard(state, nowMs) {
    const dirLabel = {
        "turn-right": "向右转一点",
        "turn-left": "向左转一点",
        "tilt-up": "稍微抬高手机",
        "tilt-down": "稍微放低手机",
        "hold-steady": "稳住手机",
    };
    const dir = state.lastInstruction ? dirLabel[state.lastInstruction] : "慢慢转动手机";
    return {
        utterance: {
            id: `scan-resume-${nowMs}`,
            kind: "clarify",
            text: `刚才已避开危险，我们继续${dir}找${state.target}`,
            createdAtMs: nowMs,
            ttlMs: 12000,
            source: "view-guidance",
        },
        nextState: state,
    };
}
/** Emit the final confirmation once the target entrance/sign is visually verified. */
export function confirmTargetFound(state, directionHint, nowMs) {
    return {
        utterance: {
            id: `confirmed-${nowMs}`,
            kind: "task",
            text: `确认到了，${state.target}${directionHint}`,
            createdAtMs: nowMs,
            ttlMs: 15000,
            source: "request",
        },
        nextState: { ...state, phase: "confirmed" },
    };
}
