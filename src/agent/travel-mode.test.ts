import test from "node:test";
import assert from "node:assert/strict";
import { buildSosUtterance, isSosTrigger, shouldAllowByMode } from "./travel-mode.js";
import type { Utterance } from "./response-arbiter.js";

const mk = (kind: Utterance["kind"], extra: Partial<Utterance> = {}): Utterance => ({
	id: "u1",
	kind,
	text: "测试",
	createdAtMs: 0,
	ttlMs: 5000,
	source: kind,
	...extra,
});

test("minimal mode only passes halt safety and explicit user requests", () => {
	assert.equal(shouldAllowByMode(mk("safety", { severity: "halt" }), "minimal"), true);
	assert.equal(shouldAllowByMode(mk("task", { source: "request" }), "minimal"), true);
	assert.equal(shouldAllowByMode(mk("safety", { severity: "caution" }), "minimal"), false);
	assert.equal(shouldAllowByMode(mk("ambient"), "minimal"), false);
});

test("standard mode passes caution and clarify but filters ambient; explore passes all", () => {
	assert.equal(shouldAllowByMode(mk("safety", { severity: "caution" }), "standard"), true);
	assert.equal(shouldAllowByMode(mk("clarify"), "standard"), true);
	assert.equal(shouldAllowByMode(mk("ambient"), "standard"), false);
	assert.equal(shouldAllowByMode(mk("ambient"), "explore"), true);
});

test("SOS trigger detects emergency phrases and emits halt safety utterance", () => {
	assert.equal(isSosTrigger("我摔倒了，帮我求助"), true);
	assert.equal(isSosTrigger("前面有什么"), false);
	const u = buildSosUtterance(1000, "教学楼东门");
	assert.equal(u.kind, "safety");
	assert.equal(u.severity, "halt");
	assert.match(u.text, /教学楼东门/);
});
