import { test } from "node:test";
import assert from "node:assert/strict";
import {
	buildSessionIndex,
	isSafeFrameName,
	isSafeSessionId,
	nearestFrame,
	parseEvent,
	parseFrame,
	parseJsonl,
	type ReplayEvent,
	type ReplayFrame,
} from "./replay-index.js";

test("session ids cannot escape the experiment root", () => {
	assert.equal(isSafeSessionId("2026-11-02T10-00-00"), true);
	assert.equal(isSafeSessionId("abc_1.2"), true);
	assert.equal(isSafeSessionId(".."), false);
	assert.equal(isSafeSessionId("."), false);
	assert.equal(isSafeSessionId("../run"), false);
	assert.equal(isSafeSessionId("a/b"), false);
	assert.equal(isSafeSessionId(""), false);
	assert.equal(isSafeSessionId("-leading-dash"), false);
});

test("only the frame names written by handleLiveBatch are served", () => {
	assert.equal(isSafeFrameName("frame-1700000000000.jpg"), true);
	assert.equal(isSafeFrameName("frame-1.png"), false);
	assert.equal(isSafeFrameName("../frame-1.jpg"), false);
	assert.equal(isSafeFrameName("frame-.jpg"), false);
});

test("parseJsonl keeps good lines and counts the bad ones", () => {
	const parsed = parseJsonl<number>("1\n\nnot-json\n2\nnull\n", (value) => {
		return typeof value === "number" ? value : null;
	});
	assert.deepEqual(parsed.rows, [1, 2]);
	assert.equal(parsed.invalid, 2);
});

test("events without a type are rejected instead of shown as blank rows", () => {
	assert.equal(parseEvent({ type: "" }), null);
	assert.equal(parseEvent({ timestamp: "2026-11-02T10:00:00.000Z" }), null);
	assert.deepEqual(parseEvent({ type: "hazard_detected", timestamp: "2026-11-02T10:00:00.000Z", details: { severity: "halt" } }), {
		type: "hazard_detected",
		timestamp: "2026-11-02T10:00:00.000Z",
		details: { severity: "halt" },
	});
});

test("frames pointing outside live/ are dropped", () => {
	assert.deepEqual(parseFrame({ timestampMs: 1700000000000, path: "frame-1700000000000.jpg" }), { timestampMs: 1700000000000, path: "frame-1700000000000.jpg" });
	assert.equal(parseFrame({ timestampMs: 1700000000000, path: "../../secrets.jpg" }), null);
	assert.equal(parseFrame({ timestampMs: "soon", path: "frame-1.jpg" }), null);
});

test("session index reports counts and the newer of manifest/event time", () => {
	const events: ReplayEvent[] = [
		{ type: "task_started", timestamp: "2026-11-02T10:00:05.000Z" },
		{ type: "scene_recorded", timestamp: "2026-11-02T10:00:42.000Z" },
		{ type: "task_stopped" },
	];
	const frames: ReplayFrame[] = [{ timestampMs: 1, path: "frame-1.jpg" }];
	const index = buildSessionIndex({
		sessionId: "s1",
		manifest: { profile: "mobile-trial", model: "qwen3-vl-plus", createdAt: "2026-11-02T09:59:00.000Z" },
		events,
		frames,
	});
	assert.equal(index.eventCount, 3);
	assert.equal(index.frameCount, 1);
	assert.equal(index.profile, "mobile-trial");
	assert.equal(index.model, "qwen3-vl-plus");
	assert.equal(index.createdAt, "2026-11-02T09:59:00.000Z");
	assert.equal(index.lastEventAt, "2026-11-02T10:00:42.000Z");
	assert.equal(index.lastActivity, "2026-11-02T10:00:42.000Z");
});

test("session index tolerates a session with events but no manifest", () => {
	const index = buildSessionIndex({ sessionId: "s2", manifest: null, events: [], frames: [] });
	assert.equal(index.createdAt, null);
	assert.equal(index.lastActivity, null);
	assert.equal(index.model, null);
});

test("nearestFrame picks the closest frame and returns null for none", () => {
	const frames: ReplayFrame[] = [
		{ timestampMs: 1000, path: "frame-1000.jpg" },
		{ timestampMs: 5000, path: "frame-5000.jpg" },
		{ timestampMs: 9000, path: "frame-9000.jpg" },
	];
	assert.equal(nearestFrame(frames, 4200)?.path, "frame-5000.jpg");
	assert.equal(nearestFrame(frames, 1000)?.path, "frame-1000.jpg");
	// A tie keeps the earlier frame so the replay never jumps forward in time.
	assert.equal(nearestFrame(frames, 3000)?.path, "frame-1000.jpg");
	assert.equal(nearestFrame([], 3000), null);
});
