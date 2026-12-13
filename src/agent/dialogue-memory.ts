/**
 * DialogueMemory: three-tier travel & conversation memory for blind/low-vision navigation.
 *
 * Fixes four fundamental flaws of a naive sliding chat array:
 *   1. Pinned Goal & Watch (Tier 1): destination ("去卫生间") and watch conditions ("看到电梯告诉我")
 *      are extracted and pinned so 8 turns of obstacle Q&A can never push the destination out.
 *   2. Truthful Spoken Timeline (Tier 2): assistant/system lines enter memory *only when actually
 *      spoken* (never when dropped as stale), and safety warnings / camera-turn prompts share the
 *      same timeline as chat replies so the companion always knows what the user actually heard.
 *   3. Rolling Trip Summary & Persistence (Tier 3): evicted turns are compressed into compact trip
 *      milestones, and serialized state survives app reloads within a 30-minute session TTL.
 */
import type { UtteranceKind } from "./response-arbiter.js";

export type MemoryActor = "user" | "assistant" | "system-safety" | "system-clarify";

export interface MemoryEntry {
	actor: MemoryActor;
	text: string;
	atMs: number;
}

export interface DialogueMemoryState {
	activeGoal: string | null;
	activeWatch: string | null;
	rollingSummary: string[];
	entries: MemoryEntry[];
	updatedAtMs: number;
}

export const DEFAULT_MAX_ENTRIES = 14;
export const DEFAULT_MAX_SUMMARY_ITEMS = 6;
export const DEFAULT_SESSION_TTL_MS = 30 * 60 * 1000;

export function createDialogueMemory(nowMs = Date.now()): DialogueMemoryState {
	return {
		activeGoal: null,
		activeWatch: null,
		rollingSummary: [],
		entries: [],
		updatedAtMs: nowMs,
	};
}

const GOAL_CANCEL_RE = /(不用找了|取消导航|不去那里了|已经到了|找到了|停下导航)/;
const GOAL_SET_RE = /(?:我要去|带我去|帮我找|我想找|去找|前往|导航到|怎么去)([^，,。！？!?\s]{2,14})/;
const WATCH_SET_RE = /(?:看到|有|经过|路过)([^，,。！？!?\s]{2,12})(?:告诉我|提醒我|叫我|说一声)/;

/** Update pinned goal / watch slots from natural user speech. */
export function extractIntentSlots(
	state: DialogueMemoryState,
	userText: string,
	nowMs = Date.now(),
): DialogueMemoryState {
	const clean = (userText || "").trim();
	if (!clean) return state;

	let activeGoal = state.activeGoal;
	let activeWatch = state.activeWatch;
	const rollingSummary = [...state.rollingSummary];

	if (GOAL_CANCEL_RE.test(clean)) {
		if (activeGoal) {
			rollingSummary.push(`已完成或取消目标：${activeGoal}`);
		}
		activeGoal = null;
	} else {
		const goalMatch = clean.match(GOAL_SET_RE);
		if (goalMatch?.[1]) {
			const nextGoal = goalMatch[1].replace(/(?:怎么走|在哪儿?|在哪里|方向)$/, "").trim();
			if (nextGoal && nextGoal !== activeGoal) {
				if (activeGoal) rollingSummary.push(`切换目标：${activeGoal} -> ${nextGoal}`);
				activeGoal = nextGoal;
			}
		}
	}

	const watchMatch = clean.match(WATCH_SET_RE);
	if (watchMatch?.[1]) {
		activeWatch = watchMatch[1].trim();
	}

	return {
		...state,
		activeGoal,
		activeWatch,
		rollingSummary: rollingSummary.slice(-DEFAULT_MAX_SUMMARY_ITEMS),
		updatedAtMs: nowMs,
	};
}

function appendEntry(
	state: DialogueMemoryState,
	entry: MemoryEntry,
	maxEntries = DEFAULT_MAX_ENTRIES,
): DialogueMemoryState {
	const nextEntries = [...state.entries, entry];
	const rollingSummary = [...state.rollingSummary];

	while (nextEntries.length > maxEntries) {
		const evicted = nextEntries.shift()!;
		// Compress important milestones (hazards, clarifications, or user goals) into the rolling summary.
		if (evicted.actor === "system-safety") {
			rollingSummary.push(`曾遇危险：${evicted.text.slice(0, 18)}`);
		} else if (evicted.actor === "system-clarify") {
			rollingSummary.push(`曾引导视角：${evicted.text.slice(0, 18)}`);
		} else if (evicted.actor === "user" && evicted.text.length >= 4) {
			rollingSummary.push(`用户曾问：${evicted.text.slice(0, 16)}`);
		}
	}

	return {
		...state,
		entries: nextEntries,
		rollingSummary: rollingSummary.slice(-DEFAULT_MAX_SUMMARY_ITEMS),
		updatedAtMs: entry.atMs,
	};
}

/** Record what the blind user said and automatically update pinned Goal / Watch slots. */
export function recordUserUtterance(
	state: DialogueMemoryState,
	userText: string,
	nowMs = Date.now(),
	maxEntries = DEFAULT_MAX_ENTRIES,
): DialogueMemoryState {
	const clean = (userText || "").trim();
	if (!clean) return state;
	const withSlots = extractIntentSlots(state, clean, nowMs);
	return appendEntry(withSlots, { actor: "user", text: clean, atMs: nowMs }, maxEntries);
}

/**
 * Record an utterance *only after it is actually spoken* to the user.
 * Unifies chat answers, safety alerts, and camera-turn clarifications into one truthful timeline.
 */
export function recordSpokenToUser(
	state: DialogueMemoryState,
	kind: UtteranceKind,
	spokenText: string,
	nowMs = Date.now(),
	maxEntries = DEFAULT_MAX_ENTRIES,
): DialogueMemoryState {
	const clean = (spokenText || "").trim();
	if (!clean || kind === "ambient") return state;
	const actor: MemoryActor =
		kind === "safety" ? "system-safety" : kind === "clarify" ? "system-clarify" : "assistant";
	return appendEntry(state, { actor, text: clean, atMs: nowMs }, maxEntries);
}

/** Build structured OpenAI-compatible history messages plus pinned context block. */
export function buildPromptMessages(
	state: DialogueMemoryState,
	baseSystemPrompt: string,
	extraContext = "",
): Array<{ role: "system" | "user" | "assistant"; content: string }> {
	const memoryNotes: string[] = [];
	if (state.activeGoal) memoryNotes.push(`【当前钉住目的地】：${state.activeGoal}（持续引导，勿遗忘）`);
	if (state.activeWatch) memoryNotes.push(`【当前持续留意项】：看到「${state.activeWatch}」请主动提醒用户`);
	if (state.rollingSummary.length > 0) {
		memoryNotes.push(`【此前行程摘要】：${state.rollingSummary.join("；")}`);
	}

	const systemContent = [baseSystemPrompt.trim(), ...memoryNotes, extraContext.trim()]
		.filter(Boolean)
		.join("\n");

	const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
		{ role: "system", content: systemContent },
	];

	for (const entry of state.entries) {
		if (entry.actor === "user") {
			messages.push({ role: "user", content: entry.text });
		} else if (entry.actor === "assistant") {
			messages.push({ role: "assistant", content: entry.text });
		} else if (entry.actor === "system-safety") {
			messages.push({ role: "assistant", content: `[刚才系统已播报安全预警：${entry.text}]` });
		} else if (entry.actor === "system-clarify") {
			messages.push({ role: "assistant", content: `[刚才系统已引导用户调整镜头：${entry.text}]` });
		}
	}

	return messages;
}

export function serializeDialogueMemory(state: DialogueMemoryState): string {
	return JSON.stringify(state);
}

export function restoreDialogueMemory(
	rawJson: string | null | undefined,
	nowMs = Date.now(),
	sessionTtlMs = DEFAULT_SESSION_TTL_MS,
): DialogueMemoryState {
	if (!rawJson) return createDialogueMemory(nowMs);
	try {
		const parsed = JSON.parse(rawJson) as Partial<DialogueMemoryState>;
		if (
			typeof parsed.updatedAtMs !== "number" ||
			nowMs - parsed.updatedAtMs > sessionTtlMs ||
			!Array.isArray(parsed.entries)
		) {
			return createDialogueMemory(nowMs);
		}
		return {
			activeGoal: typeof parsed.activeGoal === "string" ? parsed.activeGoal : null,
			activeWatch: typeof parsed.activeWatch === "string" ? parsed.activeWatch : null,
			rollingSummary: Array.isArray(parsed.rollingSummary)
				? parsed.rollingSummary.filter((s): s is string => typeof s === "string").slice(-DEFAULT_MAX_SUMMARY_ITEMS)
				: [],
			entries: parsed.entries
				.filter((e): e is MemoryEntry => Boolean(e && typeof e.text === "string" && typeof e.atMs === "number"))
				.slice(-DEFAULT_MAX_ENTRIES),
			updatedAtMs: parsed.updatedAtMs,
		};
	} catch {
		return createDialogueMemory(nowMs);
	}
}
