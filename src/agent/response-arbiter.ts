/**
 * ResponseArbiter (decision layer): decides *which* utterance owns the single
 * speech channel. It does not play anything.
 *
 * The phone has exactly one voice channel and several competing producers:
 *   - safety  : hazard warnings (hard constraint: must not wait in a queue)
 *   - clarify : asking the user to change the view so evidence can be re-collected
 *   - task    : the answer to the user's explicit request
 *   - ambient : low-value environment notes
 *
 * Playback (queue, preemption, barge-in, device-side cooldown) already lives in
 * `web/app.js`. This module owns only the *decision*, so it can be unit tested,
 * recorded to `events.jsonl`, and swapped between policies.
 *
 * Research note: the rule set is pluggable on purpose. `fifoPolicy` exists as a
 * baseline so a safety-first schedule can be compared with it on identical input;
 * every decision carries a machine-readable `reason` for offline analysis.
 */

export type UtteranceKind = "safety" | "clarify" | "task" | "ambient";
export type SafetySeverity = "halt" | "caution";

export interface Utterance {
	id: string;
	kind: UtteranceKind;
	/** Optional severity tier for `safety` utterances: "halt" outranks and may preempt "caution". */
	severity?: SafetySeverity;
	/** Optional short routing/detour hint fused with a safety alert to avoid two-step delay. */
	guidance?: string;
	text: string;
	createdAtMs: number;
	/** After `createdAtMs + ttlMs` the utterance is worthless: it must never be spoken. */
	ttlMs: number;
	/** Producer of the utterance, e.g. "hazard", "clarify", "request", "scene". */
	source: string;
	/** Evidence ids (frame ids / detector output) so a decision stays auditable. */
	evidence?: string[];
	confidence?: number;
	/**
	 * Identity of a persistent danger, e.g. "hazard:hallway-step".
	 *
	 * The duty of this system is to keep the user safe, so staying quiet while they keep walking
	 * toward the same obstacle is the failure mode to avoid: a keyed danger may be repeated after
	 * `HAZARD_REMINDER_MS`, and it is exempt from the generic per-kind cooldown.
	 */
	latchKey?: string;
}

export interface SpokenRecord {
	utterance: Utterance;
	atMs: number;
}

export interface ArbiterState {
	/** Waiting utterances; highest priority first when read through `sortPending`. */
	pending: Utterance[];
	/** What is being spoken right now, if anything. */
	speaking: SpokenRecord | null;
	/** Recently spoken utterances, kept for cooldown and de-duplication. */
	recent: SpokenRecord[];
	/** Optional: true while the user is actively speaking into the microphone. */
	userSpeaking?: boolean;
}

export type ArbiterAction = "speak" | "queue" | "replace" | "drop";

export interface ArbiterRecord {
	candidateId: string;
	kind: UtteranceKind;
	priority: number;
	action: ArbiterAction;
	reason: string;
	/**
	 * Which repeat rule fired, when `reason` is "cooldown-or-duplicate".
	 *
	 * "the same sentence was just said" and "this kind has spoken too recently" are different
	 * failures: the first is duplicate control, the second can swallow a new question. Keeping them
	 * as one string made both uncountable in the logs, so every drop now carries the specific rule.
	 */
	reasonDetail: string | null;
	preemptedId: string | null;
	evictedId: string | null;
	queueDepth: number;
	nowMs: number;
}

export interface ArbiterDecision {
	action: ArbiterAction;
	reason: string;
	/** Specific rule behind a "cooldown-or-duplicate" drop; null otherwise. */
	reasonDetail: string | null;
	/** Utterance the client should speak now (null = say nothing). */
	speak: Utterance | null;
	/** Id of the utterance that gets interrupted, when the action is "replace". */
	preemptedId: string | null;
	/** Interrupted utterance that should return to the queue (null when expired). */
	resume: Utterance | null;
	nextState: ArbiterState;
	record: ArbiterRecord;
}

export interface ArbiterLimits {
	maxPending: number;
	/** How long a spoken utterance stays in `recent` for cooldown purposes. */
	recentWindowMs: number;
	/** Identical text is never repeated inside this window. */
	duplicateTextWindowMs: number;
}

export interface ArbiterPolicy {
	name: string;
	/** May `candidate` interrupt what is being spoken? */
	shouldPreempt(candidate: Utterance, speaking: SpokenRecord, recent?: SpokenRecord[], nowMs?: number, limits?: ArbiterLimits): boolean;
	/** May `candidate` be spoken given what was recently spoken? */
	repeatAllowed(candidate: Utterance, recent: SpokenRecord[], nowMs: number, limits: ArbiterLimits): boolean;
	/**
	 * Optional: whether an interrupted utterance should be put back into the pending queue.
	 * Defaults to true when omitted (preserving legacy resume behaviour).
	 */
	shouldResumePreempted?(interrupted: Utterance, preemptor: Utterance): boolean;
	/**
	 * Optional: name the rule that blocked a repeat. Called only after `repeatAllowed` returned
	 * false, so implementing it cannot change any decision — it only makes the log specific.
	 */
	explainRepeat?(candidate: Utterance, recent: SpokenRecord[], nowMs: number, limits: ArbiterLimits): string | null;
	/**
	 * Optional: rewrite spoken text before playback (e.g. compressing safety warnings under flood).
	 * Kept on the policy so both the simulator and timeline use the exact same duration model.
	 */
	formatSpokenText?(utterance: Utterance): string;
	/**
	 * Optional: when true, multiple queued `safety` utterances waiting at the head of the queue are
	 * merged into one compound spoken alert instead of paying repeated start delays and dropping tails.
	 */
	mergeSafetyFlood?: boolean;
}

/** Smaller number = more urgent. */
export const PRIORITY: Record<UtteranceKind, number> = { safety: 0, clarify: 1, task: 2, ambient: 3 };

/** Kinds allowed to interrupt a strictly lower-priority utterance. */
export const PREEMPTIVE: Record<UtteranceKind, boolean> = { safety: true, clarify: true, task: false, ambient: false };

/** Minimum gap before the same kind may speak again (alarm-fatigue control). */
export const COOLDOWN_MS: Record<UtteranceKind, number> = { safety: 1500, clarify: 8000, task: 3000, ambient: 20000 };

export const DEFAULT_LIMITS: ArbiterLimits = { maxPending: 6, recentWindowMs: 30000, duplicateTextWindowMs: 15000 };

/** How often the same persistent danger may be repeated while it is still there. */
export const HAZARD_REMINDER_MS = 3000;

export interface SafetyFirstOptions {
	/**
	 * Whether the generic per-kind cooldown also applies to safety lines.
	 *
	 * Off (the default, since 2026-10-29): two *different* hazards arriving within 1.5s of each other
	 * both speak. Leaving the cooldown on discarded the second one as a repeat even though its text
	 * differed — measured on 27 workload cells, that swallowed up to 4.9% of hazard warnings while
	 * saving 0.33 interruptions per 288 answers. Duplicate control for hazards comes from the
	 * same-text window below and from `latchKey` reminders, not from a blanket silence on the kind.
	 *
	 * On: the pre-2026-10-29 behaviour, kept so the ablation stays measurable.
	 */
	safetyKindCooldown?: boolean;
	/**
	 * Whether the generic per-kind cooldown also applies to explicit user requests (`source === "request"`).
	 *
	 * Off (the default): a user's follow-up question arriving within 3s of the previous answer is queued
	 * instead of silently dropped as `kind-cooldown`. Identical text is still deduplicated.
	 */
	userRequestKindCooldown?: boolean;
	/**
	 * Optional character cap for `safety` utterances (e.g. 6 chars) to cut channel occupancy during
	 * hazard floods and reduce tail TTL expiry / late delivery.
	 */
	maxSafetyChars?: number;
	/** Optional character cap for fused `guidance` detour phrases (defaults to 6). */
	maxGuidanceChars?: number;
	/**
	 * When true, a repeated warning for the *same* `latchKey` that was already spoken inside
	 * `recentWindowMs` is demoted to non-preemptive: it will not interrupt a routing answer ("how do I walk?").
	 * A *new* hazard (different `latchKey`) still preempts immediately.
	 */
	demoteRepeatedHazard?: boolean;
	/**
	 * When true, a `task` utterance interrupted by `safety` is dropped instead of re-queued,
	 * breaking the "interrupt -> replay stale answer -> interrupt again" loop.
	 */
	dropPreemptedTask?: boolean;
	/** Override the reminder interval for keyed persistent dangers (defaults to `HAZARD_REMINDER_MS`). */
	hazardReminderMs?: number;
	/**
	 * When true, `safety` utterances are tiered by `severity` ("halt" vs "caution"):
	 * - "halt" may preempt an ongoing "caution" or lower-priority utterance immediately;
	 * - "caution" does not interrupt an ongoing "halt" or an active `task` routing answer.
	 */
	severityTiering?: boolean;
	/** When true, queued `safety` utterances are merged into one compound alert under hazard floods. */
	mergeSafetyFlood?: boolean;
	/** Name used in reports and logs. Defaults to "safety-first". */
	name?: string;
}

function safetySeverityOf(utterance: Utterance): SafetySeverity {
	return utterance.severity === "caution" ? "caution" : "halt";
}

/** Default schedule: a more urgent kind may interrupt a less urgent one. */
export function createSafetyFirstPolicy(options: SafetyFirstOptions = {}): ArbiterPolicy {
	const safetyKindCooldown = options.safetyKindCooldown ?? false;
	const userRequestKindCooldown = options.userRequestKindCooldown ?? false;
	const maxSafetyChars = typeof options.maxSafetyChars === "number" && options.maxSafetyChars > 0 ? Math.floor(options.maxSafetyChars) : null;
	const maxGuidanceChars = typeof options.maxGuidanceChars === "number" && options.maxGuidanceChars > 0 ? Math.floor(options.maxGuidanceChars) : 6;
	const demoteRepeatedHazard = options.demoteRepeatedHazard ?? false;
	const dropPreemptedTask = options.dropPreemptedTask ?? false;
	const hazardReminderMs = typeof options.hazardReminderMs === "number" && options.hazardReminderMs > 0 ? options.hazardReminderMs : HAZARD_REMINDER_MS;
	const severityTiering = options.severityTiering ?? false;
	const mergeSafetyFlood = options.mergeSafetyFlood ?? false;
	/**
	 * One implementation for both "may this speak" and "why not", so the explanation cannot drift
	 * from the decision. Returns the blocking rule, or null when the candidate is allowed.
	 */
	const blockingRule = (candidate: Utterance, recent: SpokenRecord[], nowMs: number, limits: ArbiterLimits): string | null => {
		// A keyed danger is throttled by its own reminder interval instead of the generic cooldown:
		// silence while the user keeps walking toward the same step is exactly what must not happen.
		if (candidate.latchKey) {
			let newest = -1;
			for (const record of recent) {
				if (record.utterance.latchKey !== candidate.latchKey) continue;
				if (nowMs - record.atMs >= limits.recentWindowMs) continue;
				if (record.atMs > newest) newest = record.atMs;
			}
			if (newest >= 0) return nowMs - newest >= hazardReminderMs ? null : "latch-reminder-interval";
		}
		const cooldown = COOLDOWN_MS[candidate.kind];
		const isUserRequest = candidate.kind === "task" && candidate.source === "request";
		const kindCooldownApplies =
			(safetyKindCooldown || candidate.kind !== "safety") &&
			(userRequestKindCooldown || !isUserRequest);
		const text = candidate.text.trim();
		for (const record of recent) {
			const age = nowMs - record.atMs;
			if (age >= limits.recentWindowMs) continue;
			if (kindCooldownApplies && record.utterance.kind === candidate.kind && age < cooldown) return "kind-cooldown";
			if (age < limits.duplicateTextWindowMs && record.utterance.text.trim() === text) return "duplicate-text";
		}
		return null;
	};
	return {
		name: options.name ?? "safety-first",
		shouldPreempt: (candidate, speaking, recent = [], nowMs = candidate.createdAtMs, limits = DEFAULT_LIMITS) => {
			if (!PREEMPTIVE[candidate.kind]) return false;
			if (demoteRepeatedHazard && candidate.kind === "safety" && candidate.latchKey) {
				const alreadyAlerted = recent.some(
					(record) => record.utterance.latchKey === candidate.latchKey && nowMs - record.atMs < limits.recentWindowMs,
				);
				if (alreadyAlerted) return false;
			}
			if (severityTiering && candidate.kind === "safety") {
				const candSev = safetySeverityOf(candidate);
				if (speaking.utterance.kind === "safety") {
					return candSev === "halt" && safetySeverityOf(speaking.utterance) === "caution";
				}
				if (candSev === "caution" && speaking.utterance.kind === "task") {
					return false;
				}
			}
			return PRIORITY[candidate.kind] < PRIORITY[speaking.utterance.kind];
		},
		repeatAllowed: (candidate, recent, nowMs, limits) => blockingRule(candidate, recent, nowMs, limits) === null,
		...(dropPreemptedTask
			? { shouldResumePreempted: (interrupted: Utterance, preemptor: Utterance) => !(preemptor.kind === "safety" && interrupted.kind === "task") }
			: {}),
		explainRepeat: blockingRule,
		...(mergeSafetyFlood ? { mergeSafetyFlood: true } : {}),
		...(maxSafetyChars === null
			? {}
			: {
					formatSpokenText: (utterance: Utterance) => {
						if (utterance.kind !== "safety") return utterance.text;
						const stripped = utterance.text.trim().replace(/^(?:小心|注意|请)[，,、\s]*/, "");
						const base = stripped || utterance.text.trim();
						// Prefer the first natural clause before punctuation when it fits closely.
						const firstClause = base.split(/[，,。！!；;]/)[0]?.trim() || base;
						const candidate = firstClause.length <= maxSafetyChars + 2 ? firstClause : base.slice(0, maxSafetyChars);
						const cleaned = candidate.replace(/[和与及跟的了在有请要会能，,、]+$/, "");
						const core = cleaned || candidate;
						const rawDetour = utterance.guidance?.trim().replace(/^(?:请|先|可以)[，,、\s]*/, "") || "";
						const detour = rawDetour.slice(0, maxGuidanceChars).replace(/[和与及跟的了在有请要会能，,、]+$/, "");
						return detour ? `${core}，${detour}` : core;
					},
				}),
	};
}

export const safetyFirstPolicy: ArbiterPolicy = createSafetyFirstPolicy();

/** Baseline that never interrupts and never suppresses repeats; only for comparison runs. */
export const fifoPolicy: ArbiterPolicy = {
	name: "fifo",
	shouldPreempt: () => false,
	repeatAllowed: () => true,
};

export function createArbiterState(): ArbiterState {
	return { pending: [], speaking: null, recent: [] };
}

export function isExpired(utterance: Utterance, nowMs: number): boolean {
	return nowMs > utterance.createdAtMs + utterance.ttlMs;
}

/** Highest priority first; within `safety`, "halt" outranks "caution"; ties broken by creation time. */
export function sortPending(pending: Utterance[]): Utterance[] {
	const severityRank = (u: Utterance): number => (u.kind === "safety" && u.severity === "caution" ? 1 : 0);
	return [...pending].sort(
		(a, b) => (PRIORITY[a.kind] - PRIORITY[b.kind]) || (severityRank(a) - severityRank(b)) || (a.createdAtMs - b.createdAtMs),
	);
}

/**
 * Decide what happens to one candidate utterance.
 *
 * The returned `nextState` already reflects expired-entry pruning and queue
 * changes; `speaking` / `recent` are updated by `markSpoken` once playback is
 * confirmed, so the arbiter never assumes a client actually spoke.
 */
export function decideUtterance(
	candidate: Utterance,
	state: ArbiterState,
	nowMs: number,
	policy: ArbiterPolicy = safetyFirstPolicy,
	limits: ArbiterLimits = DEFAULT_LIMITS,
): ArbiterDecision {
	// Expired waiting utterances are worthless: never let them occupy the queue.
	const pending = state.pending.filter((utterance) => !isExpired(utterance, nowMs));
	const priority = PRIORITY[candidate.kind];

	const decision = (
		action: ArbiterAction,
		reason: string,
		speak: Utterance | null,
		nextPending: Utterance[],
		preemptedId: string | null = null,
		resume: Utterance | null = null,
		evictedId: string | null = null,
		reasonDetail: string | null = null,
	): ArbiterDecision => ({
		action,
		reason,
		reasonDetail,
		speak,
		preemptedId,
		resume,
		nextState: { ...state, pending: nextPending },
		record: { candidateId: candidate.id, kind: candidate.kind, priority, action, reason, reasonDetail, preemptedId, evictedId, queueDepth: nextPending.length, nowMs },
	});

	if (isExpired(candidate, nowMs)) return decision("drop", "expired", null, pending);
	if (!policy.repeatAllowed(candidate, state.recent, nowMs, limits)) {
		const detail = policy.explainRepeat?.(candidate, state.recent, nowMs, limits) ?? null;
		return decision("drop", "cooldown-or-duplicate", null, pending, null, null, null, detail);
	}

	// While the user is actively speaking, only a "halt" safety warning may interrupt the microphone;
	// everything else (including "caution") queues cleanly through the standard priority & cap rules.
	if (state.userSpeaking && !(candidate.kind === "safety" && safetySeverityOf(candidate) === "halt")) {
		if (pending.length < limits.maxPending) {
			return decision("queue", "queued-while-user-speaking", null, sortPending([...pending, candidate]));
		}
		const sorted = sortPending([...pending, candidate]);
		const worst = sorted[sorted.length - 1]!;
		if (worst.id === candidate.id) return decision("drop", "queue-full-lowest-priority", null, pending);
		const evicted = sorted.filter((utterance) => utterance.id !== worst.id);
		return decision("queue", "queue-full-evicted-lower-priority", null, evicted, null, null, worst.id);
	}

	// Nothing is being spoken: take the channel.
	if (!state.speaking) return decision("speak", "channel-idle", candidate, pending);

	if (policy.shouldPreempt(candidate, state.speaking, state.recent, nowMs, limits)) {
		const interrupted = state.speaking.utterance;
		const allowResume = policy.shouldResumePreempted ? policy.shouldResumePreempted(interrupted, candidate) : true;
		const resume = !allowResume || isExpired(interrupted, nowMs) ? null : interrupted;
		const nextPending = resume ? sortPending([...pending, resume]) : pending;
		return decision("replace", "preempted-by-higher-priority", candidate, nextPending, interrupted.id, resume);
	}

	if (pending.length < limits.maxPending) {
		return decision("queue", "queued-behind-higher-priority", null, sortPending([...pending, candidate]));
	}

	// Queue is full: keep the better set of utterances.
	const sorted = sortPending([...pending, candidate]);
	const worst = sorted[sorted.length - 1]!;
	if (worst.id === candidate.id) return decision("drop", "queue-full-lowest-priority", null, pending);
	const evicted = sorted.filter((utterance) => utterance.id !== worst.id);
	return decision("queue", "queue-full-evicted-lower-priority", null, evicted, null, null, worst.id);
}

/** Record that an utterance was actually spoken, refreshing cooldown/de-duplication memory. */
export function markSpoken(state: ArbiterState, utterance: Utterance, nowMs: number, limits: ArbiterLimits = DEFAULT_LIMITS): ArbiterState {
	const recent = [{ utterance, atMs: nowMs }, ...state.recent].filter((record) => nowMs - record.atMs < limits.recentWindowMs);
	return { pending: state.pending, speaking: { utterance, atMs: nowMs }, recent };
}

/** Record that playback ended (or was stopped) and the channel is free. */
export function markFinished(state: ArbiterState): ArbiterState {
	return { ...state, speaking: null };
}

/** Pull the next utterance to speak once the channel is free, dropping expired heads. */
export function takeNext(state: ArbiterState, nowMs: number): { utterance: Utterance | null; nextState: ArbiterState } {
	const pending = sortPending(state.pending).filter((utterance) => !isExpired(utterance, nowMs));
	const head = pending[0] ?? null;
	return { utterance: head, nextState: { ...state, pending: head ? pending.slice(1) : pending } };
}

/**
 * Pull the next utterance, optionally batching up to 2 additional queued `safety` utterances into
 * the same spoken alert so a hazard flood does not lose its tail to repeated TTS startup delays.
 */
export function takeNextBatch(
	state: ArbiterState,
	nowMs: number,
	mergeSafety: boolean,
	maxBatch = 3,
): { head: Utterance | null; merged: Utterance[]; nextState: ArbiterState } {
	const pending = sortPending(state.pending).filter((utterance) => !isExpired(utterance, nowMs));
	const head = pending[0] ?? null;
	if (!head) return { head: null, merged: [], nextState: { ...state, pending } };
	if (!mergeSafety || head.kind !== "safety") {
		return { head, merged: [], nextState: { ...state, pending: pending.slice(1) } };
	}
	const merged: Utterance[] = [];
	const rest: Utterance[] = [];
	for (const item of pending.slice(1)) {
		if (item.kind === "safety" && merged.length + 1 < maxBatch) merged.push(item);
		else rest.push(item);
	}
	return { head, merged, nextState: { ...state, pending: rest } };
}
