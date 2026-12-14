import test from "node:test";
import assert from "node:assert/strict";
import { detectVoiceControlIntent, inferSpatialPan } from "./spatial-interaction.js";

test("inferSpatialPan localises hazard origin clause to left (-0.85), right (+0.85), or center (0)", () => {
	assert.equal(inferSpatialPan("右侧有电动车靠近，往左迈一步"), 0.85);
	assert.equal(inferSpatialPan("十点钟方向有施工护栏"), -0.85);
	assert.equal(inferSpatialPan("正前方两步有台阶"), 0);
});

test("detectVoiceControlIntent supports zero-mode natural voice switching and progressive detail request", () => {
	const quiet = detectVoiceControlIntent("安静一点");
	assert.equal(quiet.kind, "set-mode");
	if (quiet.kind === "set-mode") assert.equal(quiet.mode, "minimal");

	const stop = detectVoiceControlIntent("知道了");
	assert.equal(stop.kind, "stop-speaking");

	const expand = detectVoiceControlIntent("详细说说前面有什么店");
	assert.equal(expand.kind, "expand-detail");

	assert.equal(detectVoiceControlIntent("卫生间怎么走").kind, "none");
});
