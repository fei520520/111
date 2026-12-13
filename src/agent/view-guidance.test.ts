import test from "node:test";
import assert from "node:assert/strict";
import { confirmTargetFound, createViewGuidance, nextScanPrompt, resumeScanAfterHazard } from "./view-guidance.js";

test("active view guidance cycles blind-friendly camera scan instructions as clarify", () => {
	let state = createViewGuidance("卫生间");
	const step1 = nextScanPrompt(state, 1000);
	assert.equal(step1.utterance.kind, "clarify");
	assert.match(step1.utterance.text, /向右转一点/);
	assert.equal(step1.nextState.phase, "arrived-scan");

	const resumed = resumeScanAfterHazard(step1.nextState, 5000);
	assert.match(resumed.utterance.text, /刚才已避开危险，我们继续向右转一点找卫生间/);

	const step2 = nextScanPrompt(step1.nextState, 10000);
	assert.equal(step2.utterance.kind, "clarify");
	assert.match(step2.utterance.text, /向左转一点/);

	const step3 = nextScanPrompt(step2.nextState, 15000);
	assert.match(step3.utterance.text, /抬高一点/);

	const exhausted = nextScanPrompt(step3.nextState, 20000);
	assert.equal(exhausted.nextState.phase, "exhausted");
	assert.match(exhausted.utterance.text, /没看到卫生间标识/);

	const done = confirmTargetFound(step2.nextState, "就在你正前方两步处", 14000);
	assert.equal(done.utterance.kind, "task");
	assert.equal(done.nextState.phase, "confirmed");
	assert.match(done.utterance.text, /确认到了，卫生间就在你正前方两步处/);
});
