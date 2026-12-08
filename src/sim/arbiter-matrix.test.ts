import { test } from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS } from "./arbiter-timeline.js";
import {
	DEFAULT_MATRIX_DELAYS,
	MATRIX_MAX_DELAYS,
	MATRIX_MAX_POLICIES,
	buildMatrix,
	matrixToCsv,
} from "./arbiter-matrix.js";

test("the default grid covers every scenario, both policies and the delay ladder", () => {
	const matrix = buildMatrix();
	assert.equal(matrix.scenarios.length, SCENARIOS.length);
	assert.equal(matrix.policies.length, 2);
	assert.deepEqual(matrix.delays, [...DEFAULT_MATRIX_DELAYS].sort((a, b) => a - b));
	assert.equal(matrix.cells.length, SCENARIOS.length * 2 * DEFAULT_MATRIX_DELAYS.length);
	for (const cell of matrix.cells) {
		assert.equal(cell.safetyLostStrict >= cell.safetyLost, true, "strict figure must include the lenient one");
		assert.ok(cell.safetySpoken + cell.safetyLost <= cell.safetyArrivals, "no warning may be counted twice");
	}
});

test("requesting absurd sizes is capped instead of freezing the server", () => {
	const delays = Array.from({ length: 40 }, (_, index) => index * 100);
	const policies = ["safety-first", "fifo", "safety-first-oldcooldown", "fifo", "safety-first"];
	const matrix = buildMatrix({ delays, policies });
	assert.equal(matrix.delays.length, MATRIX_MAX_DELAYS);
	assert.equal(matrix.policies.length, MATRIX_MAX_POLICIES);
	assert.equal(matrix.cells.length, SCENARIOS.length * matrix.policies.length * matrix.delays.length);
});

test("unknown ids fall back instead of returning an empty grid", () => {
	const matrix = buildMatrix({ policies: ["nope"], scenarioIds: ["nope"], delays: [] });
	assert.ok(matrix.scenarios.length > 0);
	assert.ok(matrix.policies.length > 0);
	assert.ok(matrix.delays.length > 0);
});

test("the same request produces the same grid", () => {
	const options = { policies: ["safety-first", "fifo"], delays: [0, 800], speechRate: 1.2 };
	assert.deepEqual(buildMatrix(options), buildMatrix(options));
});

test("a slower voice cannot reduce the number of lost warnings", () => {
	const base = buildMatrix({ policies: ["safety-first"], delays: [800], scenarioIds: ["hazard-flood"], speechRate: 1 });
	const slow = buildMatrix({ policies: ["safety-first"], delays: [800], scenarioIds: ["hazard-flood"], speechRate: 1.3 });
	assert.ok(slow.cells[0]!.safetyLost >= base.cells[0]!.safetyLost);
	assert.equal(base.cells[0]!.speechRate, 1);
	assert.equal(slow.cells[0]!.speechRate, 1.3);
});

test("the delay ladder reproduces the burst-loss growth that motivated it", () => {
	const matrix = buildMatrix({ policies: ["safety-first"], delays: [0, 1600], scenarioIds: ["hazard-flood"] });
	const early = matrix.cells.find((cell) => cell.startDelayMs === 0)!;
	const late = matrix.cells.find((cell) => cell.startDelayMs === 1600)!;
	assert.equal(early.safetyLost, 1);
	assert.equal(early.safetySpoken, 4);
	assert.equal(late.safetyLost, 3);
	assert.equal(late.safetySpoken, 2);
});

test("CSV export has one header and one row per cell", () => {
	const matrix = buildMatrix({ policies: ["safety-first"], delays: [0], scenarioIds: ["hazard-mid-answer"] });
	const lines = matrixToCsv(matrix).split("\n");
	assert.equal(lines.length, 1 + matrix.cells.length);
	assert.ok(lines[0]!.startsWith("scenario,policy,startDelayMs"));
	assert.ok(lines[1]!.startsWith("hazard-mid-answer,safety-first,"));
});

test("aggregates sum the cells they claim to summarise", () => {
	const matrix = buildMatrix({ policies: ["safety-first", "fifo"], delays: [0, 800] });
	for (const item of matrix.aggregate) {
		const own = matrix.cells.filter((cell) => cell.policy === item.policy);
		assert.equal(item.cellCount, own.length);
		assert.equal(item.safetyLost, own.reduce((total, cell) => total + cell.safetyLost, 0));
		assert.equal(item.preemptions, own.reduce((total, cell) => total + cell.preemptions, 0));
	}
});
