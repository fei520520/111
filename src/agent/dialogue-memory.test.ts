import test from "node:test";
import assert from "node:assert/strict";
import {
	buildPromptMessages,
	createDialogueMemory,
	recordSpokenToUser,
	recordUserUtterance,
	restoreDialogueMemory,
	serializeDialogueMemory,
} from "./dialogue-memory.js";

test("pinned goal survives even after many turns evict the initial utterance", () => {
	let mem = createDialogueMemory(1000);
	mem = recordUserUtterance(mem, "我要去卫生间", 1000, 4);
	assert.equal(mem.activeGoal, "卫生间");

	for (let i = 0; i < 6; i++) {
		mem = recordUserUtterance(mem, `路上第${i}个问题`, 2000 + i * 100, 4);
		mem = recordSpokenToUser(mem, "task", `回答${i}`, 2050 + i * 100, 4);
	}
	// Initial turn was evicted from `entries`, but `activeGoal` stays pinned!
	assert.equal(mem.entries.length, 4);
	assert.equal(mem.activeGoal, "卫生间");

	const msgs = buildPromptMessages(mem, "基础提示词");
	assert.match(msgs[0]!.content, /【当前钉住目的地】：卫生间/);
	assert.match(msgs[0]!.content, /【此前行程摘要】/);
});

test("safety alerts and camera-turn prompts enter the unified spoken timeline; cancel clears goal", () => {
	let mem = createDialogueMemory(1000);
	mem = recordUserUtterance(mem, "带我去电梯口，看到饮水机提醒我", 1000);
	assert.equal(mem.activeGoal, "电梯口");
	assert.equal(mem.activeWatch, "饮水机");

	mem = recordSpokenToUser(mem, "safety", "前方有台阶，向左绕两步", 1500);
	mem = recordSpokenToUser(mem, "clarify", "请向右转一点帮我确认入口", 3000);

	const msgs = buildPromptMessages(mem, "基础");
	assert.ok(msgs.some((m) => m.content.includes("刚才系统已播报安全预警：前方有台阶")));
	assert.ok(msgs.some((m) => m.content.includes("刚才系统已引导用户调整镜头：请向右转一点")));

	mem = recordUserUtterance(mem, "已经到了，谢谢", 5000);
	assert.equal(mem.activeGoal, null);
});

test("serialization restores active trip within 30min TTL and resets expired sessions", () => {
	let mem = createDialogueMemory(1000);
	mem = recordUserUtterance(mem, "帮我找药店", 1000);
	const raw = serializeDialogueMemory(mem);

	const restored = restoreDialogueMemory(raw, 1000 + 5 * 60 * 1000);
	assert.equal(restored.activeGoal, "药店");

	const expired = restoreDialogueMemory(raw, 1000 + 45 * 60 * 1000);
	assert.equal(expired.activeGoal, null);
	assert.equal(expired.entries.length, 0);
});
