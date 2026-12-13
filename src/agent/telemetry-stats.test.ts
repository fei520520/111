import test from "node:test";
import assert from "node:assert/strict";
import {
	buildTelemetryReport,
	createTelemetryState,
	recordArbiterOutcome,
	recordChatTtft,
	recordReflexSample,
	recordVlmRtt,
} from "./telemetry-stats.js";

test("telemetry computes accurate P50/P95 distributions and preemption rates", () => {
	let st = createTelemetryState("2026-12-13T00:00:00Z");
	for (const ms of [380, 420, 460, 510, 920]) st = recordChatTtft(st, ms);
	for (const ms of [1200, 1500, 2100]) st = recordVlmRtt(st, ms);
	st = recordReflexSample(st, 1.2, false);
	st = recordReflexSample(st, 1.5, true);
	st = recordArbiterOutcome(st, "speak");
	st = recordArbiterOutcome(st, "replace");
	st = recordArbiterOutcome(st, "drop");
	st = recordArbiterOutcome(st, "queue");

	const report = buildTelemetryReport(st, "2026-12-13T00:10:00Z");
	assert.equal(report.streamingChatTtft.count, 5);
	assert.equal(report.streamingChatTtft.p50Ms, 460);
	assert.equal(report.streamingChatTtft.p95Ms, 920);
	assert.equal(report.reflexTriggers, 1);
	assert.equal(report.arbiter.totalDecisions, 4);
	assert.equal(report.arbiter.preemptionRatePct, 25);
});
