/**
 * LocalSafetyGuard: zero-latency on-device safety fallback (no network required).
 *
 * Solves the two most dangerous blind spots of cloud-VLM navigation:
 *   1. Occluded / pitch-dark / severely blurred lens -> detected locally in <1ms from a 32x24 luma grid,
 *      alerting the blind user immediately instead of waiting 3s for a cloud round-trip.
 *   2. Network outage / repeated timeouts -> trips a fail-safe alert telling the user that visual
 *      obstacle avoidance is paused, so silence is never mistaken for "all clear".
 */
import type { Utterance } from "./response-arbiter.js";

export type FrameHealthStatus = "ok" | "occluded" | "too-blurry";

export interface FrameHealthResult {
	status: FrameHealthStatus;
	meanLuma: number;
	edgeEnergy: number;
}

/**
 * Assess a grayscale luma buffer (0..255) in <1ms without external dependencies.
 * `edgeEnergy` is the mean absolute horizontal+vertical neighbor difference.
 */
export function assessFrameHealth(luma: Uint8Array, width: number, height: number): FrameHealthResult {
	if (luma.length === 0 || width < 2 || height < 2) {
		return { status: "occluded", meanLuma: 0, edgeEnergy: 0 };
	}
	let lumaSum = 0;
	for (let i = 0; i < luma.length; i++) lumaSum += luma[i]!;
	const meanLuma = lumaSum / luma.length;

	let edgeSum = 0;
	let edgeCount = 0;
	for (let y = 0; y < height - 1; y++) {
		const row = y * width;
		for (let x = 0; x < width - 1; x++) {
			const c = luma[row + x]!;
			edgeSum += Math.abs(c - luma[row + x + 1]!) + Math.abs(c - luma[row + width + x]!);
			edgeCount += 2;
		}
	}
	const edgeEnergy = edgeCount > 0 ? edgeSum / edgeCount : 0;

	if (meanLuma < 18 && edgeEnergy < 3.5) {
		return { status: "occluded", meanLuma, edgeEnergy };
	}
	if (edgeEnergy < 2.2) {
		return { status: "too-blurry", meanLuma, edgeEnergy };
	}
	return { status: "ok", meanLuma, edgeEnergy };
}

export function frameHealthToUtterance(health: FrameHealthResult, nowMs: number): Utterance | null {
	if (health.status === "ok") return null;
	if (health.status === "occluded") {
		return {
			id: `local-occluded-${nowMs}`,
			kind: "safety",
			severity: "halt",
			guidance: "停下检查镜头",
			text: "镜头被挡住或太暗看不清",
			createdAtMs: nowMs,
			ttlMs: 5000,
			source: "local-safety-guard",
			latchKey: "local:occluded",
		};
	}
	return {
		id: `local-blurry-${nowMs}`,
		kind: "safety",
		severity: "caution",
		guidance: "稳住手机",
		text: "画面太模糊看不清前方",
		createdAtMs: nowMs,
		ttlMs: 6000,
		source: "local-safety-guard",
		latchKey: "local:blurry",
	};
}

export interface NetworkGuardState {
	consecutiveFailures: number;
	offlineAlerted: boolean;
}

export function createNetworkGuard(): NetworkGuardState {
	return { consecutiveFailures: 0, offlineAlerted: false };
}

/** Record a cloud VLM timeout/failure; trips an offline safety alert after `threshold` failures. */
export function recordCloudFailure(
	state: NetworkGuardState,
	nowMs: number,
	threshold = 2,
): { utterance: Utterance | null; nextState: NetworkGuardState } {
	const consecutiveFailures = state.consecutiveFailures + 1;
	if (consecutiveFailures >= threshold && !state.offlineAlerted) {
		return {
			utterance: {
				id: `local-offline-${nowMs}`,
				kind: "safety",
				severity: "halt",
				guidance: "请谨慎慢行",
				text: "网络中断，视觉避障已暂停",
				createdAtMs: nowMs,
				ttlMs: 8000,
				source: "local-safety-guard",
				latchKey: "local:offline",
			},
			nextState: { consecutiveFailures, offlineAlerted: true },
		};
	}
	return { utterance: null, nextState: { ...state, consecutiveFailures } };
}

/** Record a successful cloud VLM response; announces recovery if the guard was tripped. */
export function recordCloudSuccess(
	state: NetworkGuardState,
	nowMs: number,
): { utterance: Utterance | null; nextState: NetworkGuardState } {
	if (state.offlineAlerted) {
		return {
			utterance: {
				id: `local-online-${nowMs}`,
				kind: "task",
				text: "网络已恢复，视觉避障继续工作",
				createdAtMs: nowMs,
				ttlMs: 8000,
				source: "local-safety-guard",
			},
			nextState: { consecutiveFailures: 0, offlineAlerted: false },
		};
	}
	return { utterance: null, nextState: { consecutiveFailures: 0, offlineAlerted: false } };
}
