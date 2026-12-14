/**
 * SpatialInteraction: CHI/ASSETS & Project Astra inspired blind interaction primitives.
 *
 *   1. Binaural Spatial Audio Panning (`inferSpatialPan`): maps directional cues in Chinese alerts
 *      ("左侧", "九点钟", "右前方", "两点钟") to WebAudio StereoPanner [-0.85, +0.85] so the user's
 *      auditory cortex localises danger in <100ms before decoding words.
 *   2. Zero-Mode Fluid Intent Routing (`detectVoiceControlIntent`): lets the blind user control
 *      verbosity and progressive disclosure purely by natural speech ("安静一点", "详细说说").
 */
import type { TravelMode } from "./travel-mode.js";

const LEFT_CUE_RE = /(左侧|左边|左前方|左手边|往左|向左|[八九十]点钟|十一点钟)/;
const RIGHT_CUE_RE = /(右侧|右边|右前方|右手边|往右|向右|[一二两三四]点钟)/;

/**
 * Infer stereo pan in [-0.85, +0.85] from directional language.
 *Note: warning origin takes precedence over detour target by inspecting the first clause first.
 */
export function inferSpatialPan(text: string): number {
	const firstClause = (text || "").split(/[，,。！？!；;]/)[0] || "";
	const probe = firstClause || text || "";
	const hasLeft = LEFT_CUE_RE.test(probe);
	const hasRight = RIGHT_CUE_RE.test(probe);
	if (hasLeft && !hasRight) return -0.85;
	if (hasRight && !hasLeft) return 0.85;
	return 0;
}

export type VoiceControlIntent =
	| { kind: "set-mode"; mode: TravelMode; reply: string }
	| { kind: "expand-detail" }
	| { kind: "stop-speaking"; reply: string }
	| { kind: "none" };

const MODE_MINIMAL_RE = /^(安静一点|少说点|别吵|极简模式|静音巡检|只报危险)[。！!]?$/;
const MODE_STANDARD_RE = /^(标准模式|正常模式|恢复正常)[。！!]?$/;
const MODE_EXPLORE_RE = /^(探索模式|多说说周围|边走边介绍)[。！!]?$/;
const STOP_SPEAKING_RE = /^(停|别说了|闭嘴|知道了|好我知道了)[。！!]?$/;
const EXPAND_DETAIL_RE = /(详细说说|仔细说说|展开说说|具体点|还有什么|多说一点|仔细看看)/;

export function detectVoiceControlIntent(userText: string): VoiceControlIntent {
	const clean = (userText || "").trim();
	if (!clean) return { kind: "none" };
	if (STOP_SPEAKING_RE.test(clean)) {
		return { kind: "stop-speaking", reply: "好" };
	}
	if (MODE_MINIMAL_RE.test(clean)) {
		return { kind: "set-mode", mode: "minimal", reply: "好，已切到极简避障，只提醒紧急危险" };
	}
	if (MODE_STANDARD_RE.test(clean)) {
		return { kind: "set-mode", mode: "standard", reply: "好，已恢复标准出行模式" };
	}
	if (MODE_EXPLORE_RE.test(clean)) {
		return { kind: "set-mode", mode: "explore", reply: "好，已开启详细探索模式" };
	}
	if (EXPAND_DETAIL_RE.test(clean)) {
		return { kind: "expand-detail" };
	}
	return { kind: "none" };
}
