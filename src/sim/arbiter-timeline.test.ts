import { test } from "node:test";
import assert from "node:assert/strict";
import { POLICY_VARIANTS, simulatePolicy } from "../agent/arbiter-sim.js";
import { SCENARIOS, SCENARIO_IDS, findPolicy, findScenario, simulateTimeline } from "./arbiter-timeline.js";

/**
 * The animation must show the real schedule.
 *
 * `simulateTimeline` re-walks the same loop as `simulatePolicy` to capture the moments in between;
 * that is a second implementation, so it can drift. These tests compare every utterance's final
 * outcome and audible moment between the two, across every scenario and every policy. If the
 * visualiser ever disagrees with the metrics, this fails instead of quietly showing a nicer story.
 */
for (const scenario of SCENARIOS) {
	for (const policy of POLICY_VARIANTS) {
		test(`timeline agrees with simulatePolicy: ${scenario.id} / ${policy.name}`, () => {
			const trace = scenario.build();
			const metrics = simulatePolicy(trace, policy);
			const timeline = simulateTimeline(trace, policy);
			const recorded = new Map(metrics.records.map((record) => [record.id, record]));
			assert.equal(timeline.utterances.length, metrics.records.length, "same utterance count");
			for (const item of timeline.utterances) {
				const record = recorded.get(item.id);
				assert.ok(record, `missing record for ${item.id}`);
				assert.equal(item.outcome, record.outcome, `${item.id} outcome`);
				assert.equal(item.audibleAtMs, record.audibleAtMs, `${item.id} audible moment`);
			}
			assert.deepEqual(timeline.summary.spoken, metrics.spoken);
			assert.deepEqual(timeline.summary.neverSpoken, metrics.neverSpoken);
			assert.deepEqual(timeline.summary.interrupted, metrics.interrupted);
			assert.equal(timeline.summary.preemptions, metrics.preemptions);
			assert.equal(timeline.summary.safetyLost, metrics.safetyLost);
			assert.equal(timeline.summary.safetyLostStrict, metrics.safetyLostStrict);
			assert.equal(timeline.summary.safetyInTime, metrics.safetyInTime);
			assert.equal(timeline.summary.safetyLate, metrics.safetyLate);
			assert.equal(timeline.summary.safetyUndelivered, metrics.safetyUndelivered);
			assert.equal(timeline.summary.safetyDeadlineMs, metrics.safetyDeadlineMs);
			assert.equal(timeline.summary.safetyMaxDelayMs, metrics.maxDelayMs.safety);
		});
	}
}

test("channel segments never overlap and a cut segment stops sounding before it was due to end", () => {
	for (const scenario of SCENARIOS) {
		for (const policy of POLICY_VARIANTS) {
			const timeline = simulateTimeline(scenario.build(), policy);
			let previousEnd = -Infinity;
			for (const segment of timeline.channel) {
				assert.ok(segment.fromMs >= previousEnd, `${scenario.id}/${policy.name}: overlap at ${segment.fromMs} < ${previousEnd}`);
				assert.ok(segment.toMs >= segment.fromMs);
				assert.ok(segment.audibleToMs <= segment.toMs + 1);
				if (segment.cutShort) assert.ok(segment.audibleToMs <= segment.toMs);
				previousEnd = segment.toMs;
			}
		}
	}
});

test("a hazard interrupts a long answer under safety-first", () => {
	const scenario = findScenario("hazard-mid-answer")!;
	const policy = findPolicy("safety-first")!;
	const timeline = simulateTimeline(scenario.build(), policy);
	const hazard = timeline.utterances.find((item) => item.id === "scenario-hazard")!;
	const answer = timeline.utterances.find((item) => item.id === "scenario-answer")!;
	assert.equal(hazard.outcome, "spoken");
	// Detected at +800ms, audible after the 800ms synthesis delay.
	assert.equal(hazard.audibleAtMs, 1_000_000 + 800 + 800);
	assert.equal(answer.outcome, "spoken", "the answer is resumed after preemption");
	assert.equal(answer.reason, "resumed-after-preemption");
	assert.equal(timeline.summary.preemptions, 1);
	assert.equal(timeline.summary.safetyLost, 0);
});

test("under FIFO the same hazard waits for the answer and expires unheard", () => {
	const scenario = findScenario("hazard-mid-answer")!;
	const policy = findPolicy("fifo")!;
	const timeline = simulateTimeline(scenario.build(), policy);
	const hazard = timeline.utterances.find((item) => item.id === "scenario-hazard")!;
	assert.equal(hazard.audibleAtMs, null);
	assert.ok(["dropped-expired", "never-spoken"].includes(hazard.outcome));
	assert.equal(timeline.summary.spoken.safety, 0);
});

test("two different hazards within 1s both speak now, but the old cooldown silenced the second", () => {
	const scenario = findScenario("two-hazards")!;
	const current = simulateTimeline(scenario.build(), findPolicy("safety-first")!);
	const old = simulateTimeline(scenario.build(), findPolicy("safety-first-oldcooldown")!);
	assert.equal(current.summary.spoken.safety, 2);
	const second = current.utterances.find((item) => item.id === "h2")!;
	assert.ok(second.audibleAtMs !== null, "the second hazard is delayed, not lost");
	const oldSecond = old.utterances.find((item) => item.id === "h2")!;
	assert.equal(oldSecond.reason, "cooldown-or-duplicate");
	assert.equal(old.summary.spoken.safety, 1);
	// The lenient figure says "nothing was lost"; the strict one catches the unjustified suppression.
	assert.equal(old.summary.safetyLost, 0);
	assert.equal(old.summary.safetyLostStrict, 1);
});

test("a persistent hazard is re-announced on its reminder interval, not blocked by cooldown", () => {
	const timeline = simulateTimeline(findScenario("latch-reminder")!.build(), findPolicy("safety-first")!);
	assert.equal(timeline.summary.spoken.safety, 3);
	const spokenAt = timeline.utterances.filter((item) => item.outcome === "spoken").map((item) => item.audibleAtMs);
	assert.equal(spokenAt.length, 3);
	// The claim is the spacing, not the absolute offsets: same danger, reminder every 3s.
	assert.equal(spokenAt[1]! - spokenAt[0]!, 3_000);
	assert.equal(spokenAt[2]! - spokenAt[1]!, 3_000);
});

test("a hazard flood loses the tail of the burst to expiry", () => {
	const timeline = simulateTimeline(findScenario("hazard-flood")!.build(), findPolicy("safety-first")!);
	assert.equal(timeline.summary.arrivals.safety, 5);
	assert.equal(timeline.summary.spoken.safety, 3);
	assert.equal(timeline.summary.safetyLost, 2);
	assert.equal(timeline.summary.preemptions, 0, "same-priority safety lines queue instead of cutting each other");
});

test("a queued answer that outlives its ttl is dropped, not spoken late", () => {
	const timeline = simulateTimeline(findScenario("expired-answer")!.build(), findPolicy("safety-first")!);
	const q1 = timeline.utterances.find((item) => item.id === "q1")!;
	const q2 = timeline.utterances.find((item) => item.id === "q2")!;
	assert.equal(q1.outcome, "dropped-expired");
	assert.equal(q2.outcome, "dropped-expired");
	assert.equal(q1.audibleAtMs, null);
	assert.equal(q2.audibleAtMs, null);
});

test("a follow-up user request is no longer swallowed by the per-kind cooldown, while old cooldown drops it", () => {
	const current = simulateTimeline(findScenario("follow-up-cooldown")!.build(), findPolicy("safety-first")!);
	const currentFollowUp = current.utterances.find((item) => item.id === "q1")!;
	assert.equal(currentFollowUp.outcome, "spoken");
	assert.equal(current.summary.spoken.task, 2);

	const old = simulateTimeline(findScenario("follow-up-cooldown")!.build(), findPolicy("safety-first-oldcooldown")!);
	const oldFollowUp = old.utterances.find((item) => item.id === "q1")!;
	assert.equal(oldFollowUp.outcome, "dropped-cooldown");
	assert.equal(oldFollowUp.reason, "cooldown-or-duplicate");
	assert.equal(oldFollowUp.reasonDetail, "kind-cooldown");
	assert.equal(old.summary.spoken.task, 1);
});

test("a full queue evicts the lowest priority candidate", () => {
	const timeline = simulateTimeline(findScenario("queue-overflow")!.build(), findPolicy("safety-first")!);
	const dropped = timeline.utterances.filter((item) => item.reason === "queue-full-lowest-priority");
	assert.ok(dropped.length >= 1, "at least one ambient note is dropped by the queue cap");
});

test("a drop names the specific rule instead of the combined 'cooldown-or-duplicate'", () => {
	const oldCooldown = simulateTimeline(findScenario("two-hazards")!.build(), findPolicy("safety-first-oldcooldown")!);
	const second = oldCooldown.utterances.find((item) => item.id === "h2")!;
	assert.equal(second.reason, "cooldown-or-duplicate");
	assert.equal(second.reasonDetail, "kind-cooldown");

	const repeated = simulateTimeline(
		[
			{ id: "a", kind: "task", text: "前方有一扇门", createdAtMs: 0, ttlMs: 15000, source: "test" },
			{ id: "b", kind: "clarify", text: "前方有一扇门", createdAtMs: 1000, ttlMs: 20000, source: "test" },
		],
		findPolicy("safety-first")!,
	);
	assert.equal(repeated.utterances.find((item) => item.id === "b")!.reasonDetail, "duplicate-text");

	const latch = simulateTimeline(findScenario("latch-reminder")!.build(), findPolicy("safety-first")!);
	const dropped = latch.utterances.filter((item) => item.outcome === "dropped-cooldown");
	assert.ok(dropped.length > 0);
	for (const item of dropped) assert.equal(item.reasonDetail, "latch-reminder-interval");
});

test("a slower voice cannot make a lost warning reappear", () => {
	const scenario = findScenario("hazard-flood")!;
	const policy = findPolicy("safety-first")!;
	const normal = simulateTimeline(scenario.build(), policy, { startDelayMs: 800, speechRate: 1 });
	const slow = simulateTimeline(scenario.build(), policy, { startDelayMs: 800, speechRate: 1.3 });
	assert.ok(slow.summary.safetyLost >= normal.summary.safetyLost);
	assert.equal(slow.speechRate, 1.3);
});

/**
 * A warning that sounds 4.7s after detection is not a delivered warning. `safetyLost` alone hides
 * that, so every spoken hazard is split by whether it made the delivery deadline. These tests pin
 * the bookkeeping itself: a tighter deadline may only move lines from "in time" to "late", never
 * between "spoken" and "lost", and the three buckets must always add up to the arrivals.
 */
test("a tighter delivery deadline reclassifies spoken hazards as late, not as lost", () => {
	for (const scenario of SCENARIOS) {
		for (const policy of POLICY_VARIANTS) {
			const trace = scenario.build();
			const relaxed = simulatePolicy(trace, policy, { safetyDeadlineMs: 6_000 });
			const tight = simulatePolicy(trace, policy, { safetyDeadlineMs: 500 });
			const where = `${scenario.id} / ${policy.name}`;
			for (const metrics of [relaxed, tight]) {
				assert.equal(metrics.safetyInTime + metrics.safetyLate + metrics.safetyNeverSpoken, metrics.arrivals.safety, `${where}: 三桶必须等于到达数`);
				assert.equal(metrics.safetyUndelivered, metrics.safetyLostStrict + metrics.safetyLate, `${where}: 未送达 = 严格未播 + 迟到`);
			}
			assert.equal(tight.safetyDeadlineMs, 500);
			assert.equal(relaxed.safetyDeadlineMs, 6_000);
			assert.equal(tight.safetyLost, relaxed.safetyLost, `${where}: 上限不影响是否播报`);
			assert.equal(tight.spoken.safety, relaxed.spoken.safety, `${where}: 上限不影响播报计数`);
			assert.ok(tight.safetyLate >= relaxed.safetyLate, `${where}: 更紧的上限只会让迟到变多`);
			assert.ok(tight.safetyInTime <= relaxed.safetyInTime, `${where}: 更紧的上限只会让按时变少`);
		}
	}
});

test("a deadline short enough catches a warning that was technically spoken in time", () => {
	const scenario = findScenario("hazard-mid-answer")!;
	const policy = findPolicy("safety-first")!;
	const relaxed = simulateTimeline(scenario.build(), policy, { startDelayMs: 800, safetyDeadlineMs: 6_000 });
	const tight = simulateTimeline(scenario.build(), policy, { startDelayMs: 800, safetyDeadlineMs: 500 });
	// The measured start delay alone (0.7-1.2s of synthesis) already exceeds a 500ms deadline, so a
	// spoken warning has to land in the late bucket here. This is the case the old metric called a win.
	assert.ok(tight.summary.safetyLate >= 1, `500ms 上限下应有迟到，实际 ${tight.summary.safetyLate}`);
	assert.ok(relaxed.summary.safetyLate < tight.summary.safetyLate, "6s 上限下同一句不该算迟到");
	assert.equal(tight.summary.safetyInTime + tight.summary.safetyLate + tight.summary.safetyNeverSpoken, tight.summary.arrivals.safety);
});

test("scenario and policy ids are unique and resolvable", () => {
	assert.equal(new Set(SCENARIO_IDS).size, SCENARIO_IDS.length);
	for (const id of SCENARIO_IDS) assert.ok(findScenario(id));
	assert.equal(findScenario("nope"), null);
	assert.equal(findPolicy("nope"), null);
	for (const policy of POLICY_VARIANTS) assert.ok(findPolicy(policy.name));
});
