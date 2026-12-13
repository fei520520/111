/**
 * ViewGuidance: proactive camera-turning guidance for blind/low-vision users.
 *
 * When a user walks to the approximate area of a destination (e.g. restroom, elevator, room door),
 * a single narrow-FOV phone camera often misses the exact doorway or sign. Instead of guessing or
 * staying silent, this module proactively emits blind-friendly `clarify` utterances asking the user
 * to turn or tilt the phone slowly so the assistant can visually confirm the exact entrance.
 */
import type { Utterance } from "./response-arbiter.js";

export type ViewGuidancePhase = "approaching" | "arrived-scan" | "confirming" | "confirmed" | "exhausted";
export type TurnInstruction = "turn-left" | "turn-right" | "tilt-up" | "tilt-down" | "hold-steady";

export interface ViewGuidanceState {
	target: string;
	phase: ViewGuidancePhase;
	scanIndex: number;
	maxScans: number;
	lastInstruction: TurnInstruction | null;
}

const DEFAULT_SCAN_SEQUENCE: readonly TurnInstruction[] = ["turn-right", "turn-left", "tilt-up"];

const INSTRUCTION_TEXT: Record<TurnInstruction, (target: string) => string> = {
	"turn-right": (target) => `已到${target}大致区域，请原地慢慢把手机向右转一点，帮我确认入口`,
	"turn-left": (target) => `右侧没看到，请慢慢把手机向左转一点，我继续帮您找${target}`,
	"tilt-up": (target) => `请把手机稍微抬高一点，让我扫一下上方门牌确认${target}`,
	"tilt-down": (target) => `请把手机稍微放低一点，让我确认${target}门口地面情况`,
	"hold-steady": (target) => `好像看到${target}了，请先稳住手机别动，我确认一下`,
};

export function createViewGuidance(target: string, maxScans = 3): ViewGuidanceState {
	return { target: target.trim() || "目标位置", phase: "approaching", scanIndex: 0, maxScans, lastInstruction: null };
}

/**
 * Advance the blind-friendly active-scan state machine and emit the next `clarify` utterance.
 * Caps scanning at `maxScans` so a blind user is never asked to spin in circles endlessly.
 */
export function nextScanPrompt(
	state: ViewGuidanceState,
	nowMs: number,
	overrideInstruction?: TurnInstruction,
): { utterance: Utterance; nextState: ViewGuidanceState } {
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
	const instruction = overrideInstruction ?? DEFAULT_SCAN_SEQUENCE[state.scanIndex % DEFAULT_SCAN_SEQUENCE.length]!;
	const nextPhase: ViewGuidancePhase = instruction === "hold-steady" ? "confirming" : "arrived-scan";
	const utterance: Utterance = {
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
export function resumeScanAfterHazard(
	state: ViewGuidanceState,
	nowMs: number,
): { utterance: Utterance; nextState: ViewGuidanceState } {
	const dirLabel: Record<TurnInstruction, string> = {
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
export function confirmTargetFound(
	state: ViewGuidanceState,
	directionHint: string,
	nowMs: number,
): { utterance: Utterance; nextState: ViewGuidanceState } {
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
