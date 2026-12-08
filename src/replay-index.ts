/**
 * Pure helpers behind the read-only replay page (`/replay`).
 *
 * The page only shows what the server already recorded under
 * `run/experiments/<sessionId>/`. Everything here is side-effect free so the file
 * system layer (trial-server.ts) and the unit tests can share the exact same
 * parsing rules: a malformed line is counted as invalid instead of being
 * silently dropped, because a replay that quietly loses events would make the
 * safety numbers look better than the recording really was.
 */

export interface ReplayEvent {
	type: string;
	timestamp?: string;
	goal?: string | null;
	details?: Record<string, unknown>;
}

export interface ReplayFrame {
	timestampMs: number;
	path: string;
}

export interface SessionIndex {
	sessionId: string;
	profile: string | null;
	model: string | null;
	createdAt: string | null;
	lastEventAt: string | null;
	lastActivity: string | null;
	eventCount: number;
	frameCount: number;
}

export interface ParsedJsonl<T> {
	rows: T[];
	invalid: number;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const FRAME_NAME = /^frame-\d{1,16}\.jpg$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Session ids double as directory names, so anything that can escape the root is rejected. */
export function isSafeSessionId(value: string): boolean {
	return value !== "." && value !== ".." && SESSION_ID.test(value);
}

/** Only the exact names written by handleLiveBatch are served. */
export function isSafeFrameName(value: string): boolean {
	return FRAME_NAME.test(value);
}

/**
 * Parses JSON Lines. Blank lines are skipped; unparsable or rejected lines are
 * counted so the replay page can say "N 行无法解析" instead of hiding them.
 */
export function parseJsonl<T>(raw: string, parse: (value: unknown) => T | null): ParsedJsonl<T> {
	const rows: T[] = [];
	let invalid = 0;
	for (const line of raw.split(/\r?\n/)) {
		const text = line.trim();
		if (!text) continue;
		let value: unknown;
		try {
			value = JSON.parse(text);
		} catch {
			invalid++;
			continue;
		}
		const row = parse(value);
		if (row === null) invalid++;
		else rows.push(row);
	}
	return { rows, invalid };
}

export function parseEvent(value: unknown): ReplayEvent | null {
	if (!isRecord(value) || typeof value.type !== "string" || value.type.length === 0) return null;
	return {
		type: value.type,
		...(typeof value.timestamp === "string" ? { timestamp: value.timestamp } : {}),
		...(typeof value.goal === "string" || value.goal === null ? { goal: value.goal } : {}),
		...(isRecord(value.details) ? { details: value.details } : {}),
	};
}

export function parseFrame(value: unknown): ReplayFrame | null {
	if (!isRecord(value)) return null;
	if (typeof value.timestampMs !== "number" || !Number.isFinite(value.timestampMs)) return null;
	if (typeof value.path !== "string" || !isSafeFrameName(value.path)) return null;
	return { timestampMs: Math.round(value.timestampMs), path: value.path };
}

function stringField(source: Record<string, unknown> | null, key: string): string | null {
	const value = source?.[key];
	return typeof value === "string" && value.length > 0 ? value : null;
}

function latestTimestamp(events: ReplayEvent[]): string | null {
	let latest: string | null = null;
	for (const event of events) {
		if (!event.timestamp) continue;
		if (latest === null || event.timestamp > latest) latest = event.timestamp;
	}
	return latest;
}

export function buildSessionIndex(input: {
	sessionId: string;
	manifest: Record<string, unknown> | null;
	events: ReplayEvent[];
	frames: ReplayFrame[];
}): SessionIndex {
	const createdAt = stringField(input.manifest, "createdAt");
	const lastEventAt = latestTimestamp(input.events);
	const candidates = [createdAt, lastEventAt].filter((value): value is string => value !== null);
	return {
		sessionId: input.sessionId,
		profile: stringField(input.manifest, "profile"),
		model: stringField(input.manifest, "model"),
		createdAt,
		lastEventAt,
		lastActivity: candidates.length ? candidates.reduce((a, b) => (a > b ? a : b)) : null,
		eventCount: input.events.length,
		frameCount: input.frames.length,
	};
}

/** Frame closest to `atMs`; ties keep the earlier frame. */
export function nearestFrame(frames: ReplayFrame[], atMs: number): ReplayFrame | null {
	let best: ReplayFrame | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const frame of frames) {
		const distance = Math.abs(frame.timestampMs - atMs);
		if (distance < bestDistance) {
			best = frame;
			bestDistance = distance;
		}
	}
	return best;
}
