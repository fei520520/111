import test from "node:test";
import assert from "node:assert/strict";
import {
	assessFrameHealth,
	createNetworkGuard,
	frameHealthToUtterance,
	recordCloudFailure,
	recordCloudSuccess,
} from "./local-safety-guard.js";

test("pitch-dark or covered lens triggers immediate local halt alert", () => {
	const dark = new Uint8Array(32 * 24).fill(5);
	const health = assessFrameHealth(dark, 32, 24);
	assert.equal(health.status, "occluded");
	const u = frameHealthToUtterance(health, 1000);
	assert.ok(u);
	assert.equal(u.kind, "safety");
	assert.equal(u.severity, "halt");
});

test("flat bright blurry frame triggers local caution alert", () => {
	const flat = new Uint8Array(32 * 24).fill(140);
	const health = assessFrameHealth(flat, 32, 24);
	assert.equal(health.status, "too-blurry");
	const u = frameHealthToUtterance(health, 2000);
	assert.ok(u);
	assert.equal(u.severity, "caution");
});

test("textured normal frame passes health check", () => {
	const textured = new Uint8Array(32 * 24);
	for (let i = 0; i < textured.length; i++) textured[i] = (i % 2 === 0) ? 80 : 160;
	const health = assessFrameHealth(textured, 32, 24);
	assert.equal(health.status, "ok");
	assert.equal(frameHealthToUtterance(health, 3000), null);
});

test("network guard trips after 2 consecutive failures and announces recovery", () => {
	let state = createNetworkGuard();
	const f1 = recordCloudFailure(state, 1000);
	assert.equal(f1.utterance, null);
	state = f1.nextState;

	const f2 = recordCloudFailure(state, 5000);
	assert.ok(f2.utterance);
	assert.equal(f2.utterance.severity, "halt");
	assert.match(f2.utterance.text, /网络中断/);
	state = f2.nextState;

	const ok = recordCloudSuccess(state, 12000);
	assert.ok(ok.utterance);
	assert.match(ok.utterance.text, /网络已恢复/);
});
