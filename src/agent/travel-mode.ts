/**
 * TravelMode & Voice SOS: blind-friendly verbosity control and emergency help trigger.
 *
 *   - minimal  : only `safety/halt` + explicit user requests (ideal for familiar routes)
 *   - standard : all `safety` (halt + caution + risk-forecast) + `clarify` + `task` (default)
 *   - explore  : everything including proactive `ambient` environment descriptions
 */
import type { Utterance } from "./response-arbiter.js";

export type TravelMode = "minimal" | "standard" | "explore";

export function shouldAllowByMode(utterance: Utterance, mode: TravelMode): boolean {
	if (utterance.kind === "safety" && utterance.severity !== "caution") return true;
	if (utterance.kind === "task" && utterance.source === "request") return true;
	if (mode === "minimal") return false;
	if (mode === "standard") return utterance.kind !== "ambient";
	return true;
}

const SOS_PATTERN = /(救命|紧急求助|帮我求助|帮我报警|我摔倒了|摔倒了|打120|打110|sos)/i;

export function isSosTrigger(userText: string): boolean {
	return SOS_PATTERN.test((userText || "").trim());
}

export function buildSosUtterance(nowMs: number, locationHint?: string): Utterance {
	const loc = locationHint?.trim() ? `，当前位置：${locationHint.trim()}` : "";
	return {
		id: `sos-${nowMs}`,
		kind: "safety",
		severity: "halt",
		text: `紧急求助！我是视障人士，需要帮助${loc}，请附近的好心人协助我！`,
		createdAtMs: nowMs,
		ttlMs: 15000,
		source: "sos",
		latchKey: "sos:emergency",
	};
}
