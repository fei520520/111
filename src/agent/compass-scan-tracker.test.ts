import test from "node:test";
import assert from "node:assert/strict";
import { shortestAngleDeltaDeg, startCompassScan, updateCompassScan } from "./compass-scan-tracker.js";

test("shortestAngleDeltaDeg handles 0/360 wraparound cleanly", () => {
	assert.equal(shortestAngleDeltaDeg(350, 20), 30);
	assert.equal(shortestAngleDeltaDeg(10, 340), -30);
});

test("compass scan tracker detects turning, reached, and overshot across 0/360 seam", () => {
	const session = startCompassScan("right", 350);
	assert.equal(updateCompassScan(session, 5).status, "turning");
	const hit = updateCompassScan(session, 20);
	assert.equal(hit.status, "reached");
	assert.equal(hit.turnedDeg, 30);

	const over = updateCompassScan(session, 60);
	assert.equal(over.status, "overshot");
	assert.equal(over.turnedDeg, 70);
});
