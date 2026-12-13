/**
 * Turns the arbiter's decisions into an animated timeline.
 *
 * Why this file exists: `simulatePolicy` already answers "how many lines were lost", but a count is
 * hard to argue with and harder to explain. The visualiser needs the same run broken into moments —
 * who arrived, who took the channel, who got cut, who expired — so a viewer can watch a hazard lose
 * to a long answer instead of reading a table.
 *
 * The loop below mirrors `simulatePolicy` step for step on purpose, and
 * `arbiter-timeline.test.ts` asserts that both produce the same outcome for every utterance in every
 * scenario under every policy. If they ever diverge, that test fails; the animation is therefore
 * showing the real schedule, not a look-alike.
 */
import {
	DEFAULT_SPEECH_RATE,
	DEFAULT_TTL_MS,
	POLICY_VARIANTS,
	SAFETY_DELIVERY_DEADLINE_MS,
	SPEECH_RATES,
	START_DELAY_MS,
	estimateSpeechMs,
	spokenTextForPolicy,
	hazardMidAnswerScenario,
	simulatePolicy,
	type Outcome,
	type SimulateOptions,
} from "../agent/arbiter-sim.js";
import {
	COOLDOWN_MS,
	HAZARD_REMINDER_MS,
	PRIORITY,
	createArbiterState,
	decideUtterance,
	isExpired,
	markFinished,
	markSpoken,
	takeNext,
	takeNextBatch,
	type ArbiterPolicy,
	type ArbiterState,
	type Utterance,
	type UtteranceKind,
} from "../agent/response-arbiter.js";

export type TimelineEventType = "speak" | "queue" | "drop" | "preempt" | "end";

export interface TimelineEvent {
	atMs: number;
	type: TimelineEventType;
	id: string;
	kind: UtteranceKind;
	text: string;
	/** Machine-readable reason, translated for display in the browser. */
	detail: string;
	queueDepth: number;
}

export interface TimelineChannelSegment {
	id: string;
	kind: UtteranceKind;
	/** Moment the channel was won (before synthesis delay). */
	fromMs: number;
	/** Moment the channel was released or taken away. */
	toMs: number;
	audibleFromMs: number;
	audibleToMs: number;
	cutShort: boolean;
	resumed: boolean;
}

export interface TimelineUtterance {
	id: string;
	kind: UtteranceKind;
	text: string;
	source: string;
	arrivalMs: number;
	ttlEndMs: number;
	audibleAtMs: number | null;
	endMs: number | null;
	outcome: Outcome;
	reason: string;
	/** Specific rule behind a cooldown drop, e.g. "kind-cooldown" or "duplicate-text". */
	reasonDetail: string | null;
}

export interface SimSummary {
	arrivals: Record<UtteranceKind, number>;
	spoken: Record<UtteranceKind, number>;
	neverSpoken: Record<UtteranceKind, number>;
	interrupted: Record<UtteranceKind, number>;
	preemptions: number;
	safetyNeverSpoken: number;
	safetyLost: number;
	safetyLostStrict: number;
	safetyInTime: number;
	safetyLate: number;
	safetyUndelivered: number;
	safetyDeadlineMs: number;
	safetyMeanDelayMs: number | null;
	safetyMaxDelayMs: number | null;
}

export interface PolicyTimeline {
	policy: string;
	startDelayMs: number;
	speechRate: number;
	utterances: TimelineUtterance[];
	channel: TimelineChannelSegment[];
	events: TimelineEvent[];
	summary: SimSummary;
	endsAtMs: number;
}

interface Acc extends TimelineUtterance {
	/** How many times this line won the channel (a preempted line can win twice). */
	starts: number;
}

function accReason(utterance: Utterance): Acc {
	return {
		id: utterance.id,
		kind: utterance.kind,
		text: utterance.text,
		source: utterance.source,
		arrivalMs: utterance.createdAtMs,
		ttlEndMs: utterance.createdAtMs + utterance.ttlMs,
		audibleAtMs: null,
		endMs: null,
		outcome: "never-spoken",
		reason: "",
		reasonDetail: null,
		starts: 0,
	};
}

function summarize(metrics: ReturnType<typeof simulatePolicy>): SimSummary {
	return {
		arrivals: metrics.arrivals,
		spoken: metrics.spoken,
		neverSpoken: metrics.neverSpoken,
		interrupted: metrics.interrupted,
		preemptions: metrics.preemptions,
		safetyNeverSpoken: metrics.safetyNeverSpoken,
		safetyLost: metrics.safetyLost,
		safetyLostStrict: metrics.safetyLostStrict,
		safetyInTime: metrics.safetyInTime,
		safetyLate: metrics.safetyLate,
		safetyUndelivered: metrics.safetyUndelivered,
		safetyDeadlineMs: metrics.safetyDeadlineMs,
		safetyMeanDelayMs: metrics.meanDelayMs.safety,
		safetyMaxDelayMs: metrics.maxDelayMs.safety,
	};
}

export function simulateTimeline(trace: Utterance[], policy: ArbiterPolicy, options: SimulateOptions = {}): PolicyTimeline {
	const startDelayMs = options.startDelayMs ?? START_DELAY_MS;
	const speechRate = options.speechRate ?? DEFAULT_SPEECH_RATE;
	const ordered = [...trace].sort((a, b) => a.createdAtMs - b.createdAtMs);
	let state: ArbiterState = createArbiterState();
	let busyUntil = -Infinity;
	let index = 0;

	const accs = new Map<string, Acc>();
	const order: string[] = [];
	const events: TimelineEvent[] = [];
	const channel: TimelineChannelSegment[] = [];
	let openSegment: TimelineChannelSegment | null = null;

	const acc = (utterance: Utterance): Acc => {
		const existing = accs.get(utterance.id);
		if (existing) return existing;
		const created = accReason(utterance);
		accs.set(utterance.id, created);
		order.push(utterance.id);
		return created;
	};

	const log = (atMs: number, type: TimelineEventType, entry: Acc, detail: string): void => {
		events.push({ atMs, type, id: entry.id, kind: entry.kind, text: entry.text, detail, queueDepth: state.pending.length });
	};

	const startSpeaking = (utterance: Utterance, at: number, detail: string, merged: Utterance[] = []): void => {
		state = markSpoken(state, utterance, at);
		const audibleAt = at + startDelayMs;
		const spokenParts = [utterance, ...merged].map((item) => spokenTextForPolicy(item, policy));
		busyUntil = audibleAt + estimateSpeechMs(spokenParts.join("，"), speechRate);
		const entry = acc(utterance);
		entry.outcome = "spoken";
		entry.audibleAtMs ??= audibleAt;
		entry.endMs = busyUntil;
		entry.starts += 1;
		entry.reason = entry.starts > 1 ? "resumed-after-preemption" : detail;
		const segment: TimelineChannelSegment = {
			id: utterance.id,
			kind: utterance.kind,
			fromMs: at,
			toMs: busyUntil,
			audibleFromMs: audibleAt,
			audibleToMs: busyUntil,
			cutShort: false,
			resumed: entry.starts > 1,
		};
		channel.push(segment);
		openSegment = segment;
		log(at, "speak", entry, entry.reason);
		for (const extra of merged) {
			state = markSpoken(state, extra, at);
			state = { ...state, speaking: { utterance, atMs: at } };
			const extraEntry = acc(extra);
			extraEntry.outcome = "spoken";
			extraEntry.audibleAtMs ??= audibleAt;
			extraEntry.endMs = busyUntil;
			extraEntry.starts += 1;
			extraEntry.reason = "merged-safety-flood";
			log(at, "speak", extraEntry, extraEntry.reason);
		}
	};

	const reapExpired = (at: number): void => {
		const survivors: Utterance[] = [];
		for (const pending of state.pending) {
			if (!isExpired(pending, at)) { survivors.push(pending); continue; }
			const entry = acc(pending);
			if (entry.outcome !== "spoken") {
				entry.outcome = "dropped-expired";
				entry.reason = "expired-in-queue";
				entry.endMs = at;
				log(at, "drop", entry, entry.reason);
			}
		}
		state = { ...state, pending: survivors };
	};

	const pump = (at: number): void => {
		reapExpired(at);
		while (!state.speaking) {
			const next = takeNextBatch(state, at, Boolean(policy.mergeSafetyFlood));
			state = next.nextState;
			if (!next.head) return;
			startSpeaking(next.head, at, "channel-freed", next.merged);
		}
	};

	const finishCurrent = (at: number): void => {
		const speaking = state.speaking;
		state = markFinished(state);
		busyUntil = -Infinity;
		openSegment = null;
		if (speaking) {
			const entry = accs.get(speaking.utterance.id);
			if (entry) log(at, "end", entry, "finished");
		}
	};

	const cutCurrent = (at: number, reason: string): void => {
		const speaking = state.speaking;
		if (!speaking) return;
		const entry = accs.get(speaking.utterance.id);
		if (entry) {
			entry.outcome = "interrupted";
			entry.reason = reason;
			entry.endMs = at;
		}
		if (openSegment && openSegment.id === speaking.utterance.id) {
			openSegment.toMs = at;
			openSegment.audibleFromMs = Math.min(openSegment.audibleFromMs, at);
			openSegment.audibleToMs = Math.min(openSegment.audibleToMs, at);
			openSegment.cutShort = true;
		}
		openSegment = null;
		if (entry) log(at, "preempt", entry, reason);
	};

	while (index < ordered.length || state.speaking) {
		const arriveAt = index < ordered.length ? ordered[index]!.createdAtMs : Infinity;
		const releaseAt = state.speaking ? busyUntil : Infinity;
		if (arriveAt === Infinity && releaseAt === Infinity) break;
		const now = Math.min(arriveAt, releaseAt);

		if (state.speaking && busyUntil <= now) finishCurrent(now);
		pump(now);

		if (arriveAt !== Infinity && arriveAt === now) {
			const candidate = ordered[index]!;
			index += 1;
			const entry = acc(candidate);
			const decision = decideUtterance(candidate, state, now, policy);
			state = decision.nextState;
			if (decision.action === "drop") {
				entry.outcome = decision.reason === "expired" ? "dropped-expired" : "dropped-cooldown";
				entry.reason = decision.reason;
				entry.reasonDetail = decision.reasonDetail;
				log(now, "drop", entry, decision.reasonDetail ?? decision.reason);
			} else if (decision.action === "queue") {
				entry.reason = decision.reason;
				log(now, "queue", entry, decision.reason);
			} else if (decision.action === "replace") {
				cutCurrent(now, decision.reason);
				state = markFinished(state);
				busyUntil = -Infinity;
				startSpeaking(candidate, now, decision.reason);
			} else {
				startSpeaking(candidate, now, decision.reason);
			}
		}
	}

	const utterances: TimelineUtterance[] = order.map((id) => {
		const entry = accs.get(id)!;
		if (entry.outcome === "never-spoken" && !entry.reason) entry.reason = "trace-ended";
		return {
			id: entry.id,
			kind: entry.kind,
			text: entry.text,
			source: entry.source,
			arrivalMs: entry.arrivalMs,
			ttlEndMs: entry.ttlEndMs,
			audibleAtMs: entry.audibleAtMs,
			endMs: entry.endMs,
			outcome: entry.outcome,
			reason: entry.reason,
			reasonDetail: entry.reasonDetail,
		};
	});

	const endsAtMs = Math.max(
		0,
		...channel.map((segment) => segment.audibleToMs),
		...utterances.map((item) => item.arrivalMs + 500),
	);

	return {
		policy: policy.name,
		startDelayMs,
		speechRate,
		utterances,
		channel,
		events: events.sort((a, b) => a.atMs - b.atMs),
		summary: summarize(simulatePolicy(trace, policy, options)),
		endsAtMs,
	};
}

// --- Scenarios ---------------------------------------------------------------
// Constructed situations, because the recorded logs cannot provide an arbitrary
// case on demand. Every text is written the way the product would say it.

const BASE = 1_000_000;

function u(id: string, kind: UtteranceKind, text: string, atMs: number, source: string, latchKey?: string): Utterance {
	return {
		id,
		kind,
		text,
		createdAtMs: BASE + atMs,
		ttlMs: DEFAULT_TTL_MS[kind],
		source,
		...(latchKey ? { latchKey } : {}),
	};
}

export interface SimScenario {
	id: string;
	label: string;
	description: string;
	build: () => Utterance[];
}

export const SCENARIOS: SimScenario[] = [
	{
		id: "hazard-mid-answer",
		label: "长回答播到一半，检出危险",
		description: "用户刚问完，模型正在念一段较长的场景描述；0.8 秒后危险检测返回。安全优先应立即打断，FIFO 会等回答念完——而危险候选 4 秒后就过期了。",
		build: () => hazardMidAnswerScenario(),
	},
	{
		id: "two-hazards",
		label: "两条不同危险相隔 1 秒",
		description: "两条措辞不同的危险候选接连到达。旧策略里安全类也受 1.5 秒同类冷却约束，第二条会被当成重复静默丢弃；现策略让它排队，代价是延迟。",
		build: () => [
			u("h1", "safety", "小心，前面有台阶，请停下", 0, "hazard", "hazard:step"),
			u("h2", "safety", "小心，左前方有人经过", 1000, "hazard", "hazard:person"),
		],
	},
	{
		id: "latch-reminder",
		label: "同一个台阶持续存在",
		description: "同一处危险每秒被重新检出。latchKey 让它每 3 秒可以再提醒一次，而不是被冷却永久封住——用户可能还在朝它走。",
		build: () => Array.from({ length: 8 }, (_, i) => u(`h${i}`, "safety", "小心，前面还是那个台阶，请停下", i * 1000, "hazard", "hazard:step")),
	},
	{
		id: "hazard-flood",
		label: "两秒内五条不同的危险",
		description: "危险检测抖动时会连续产出不同措辞的候选。它们同优先级、互不抢占，于是一个接一个播；播到后两条时它们的 TTL 已经过了，直接丢弃——五条危险只播出三条，这是另一种伤害。",
		build: () => [
			u("f1", "safety", "小心，前面有障碍物", 0, "hazard", "hazard:a"),
			u("f2", "safety", "注意，右前方有人", 400, "hazard", "hazard:b"),
			u("f3", "safety", "小心脚下，地面不平", 800, "hazard", "hazard:c"),
			u("f4", "safety", "前面有辆停放的车", 1200, "hazard", "hazard:d"),
			u("f5", "safety", "注意，左侧有台阶", 1600, "hazard", "hazard:e"),
		],
	},
	{
		id: "expired-answer",
		label: "排队太久，回答过期",
		description: "一条长回答占着声道，用户随后又问了两个问题。它们排到超过 15 秒 TTL 就被丢弃——宁可不说，也不说一句已经过时的方位。",
		build: () => [
			u("a1", "task", "你现在正对着一张长桌，桌面上从左到右依次是白色水杯、灰色笔记本、黑色充电器、一叠纸、一个浅色收纳盒、一盆小绿植和一副眼镜，桌子后面是窗户，窗帘拉着，窗台上摆着三个瓶子和一台旧收音机，桌下有一个纸箱和一个垃圾桶，左边的墙上挂着一块白板，右边地上放着一个伞架和一把拖把，桌上散着几支笔和一副耳机，窗帘边上还挂着一串风铃和一个旧日历，门框边上贴着一张便签。", 0, "request"),
			// Both arrive after the 3s per-kind cooldown, so this shows expiry rather than cooldown.
			u("q1", "task", "那我左手边是什么？", 4000, "request"),
			u("q2", "task", "前面还能走吗？", 6000, "request"),
		],
	},
	{
		id: "follow-up-cooldown",
		label: "追问被同类冷却吃掉",
		description: "用户听完回答马上追问一句。任务类有 3 秒同类冷却，第二问在到达时就被判为「同类太快」，连队列都没进。这是现策略的一个真实代价：冷却本意是防话多，却可能吞掉用户的主动提问。",
		build: () => [
			u("a1", "task", "你面前是客厅，左边是沙发和茶几，右边是电视柜，正前方两米处有一张餐桌。", 0, "request"),
			u("q1", "task", "茶几上有什么？", 2000, "request"),
		],
	},
	{
		id: "queue-overflow",
		label: "队列满了",
		description: "声道被长回答占住，环境提示不断进来。队列上限 6 条，多出来的按优先级淘汰；排太久的还会单独过期。",
		build: () => [
			u("t1", "task", "你面前是一条走廊，左侧有三扇门，右侧是玻璃隔断，尽头有一台饮水机，地面是浅灰色地砖，光线偏暗。", 0, "request"),
			...Array.from({ length: 8 }, (_, i) => u(`m${i}`, "ambient", `环境提示 ${i + 1}：走廊尽头有人走过`, 1000 + i * 700, "scene")),
		],
	},
	{
		id: "clarify-preempts-answer",
		label: "澄清请求打断回答",
		description: "模型不确定用户在问哪扇门，先要求用户转一下手机。澄清优先级高于任务回答，被打断的回答回到队列，稍后重播。",
		build: () => [
			u("a1", "task", "你前面有两扇门，左边那扇是深色木门，右边那扇是带玻璃的防火门，两扇门之间墙上有一个红色消防栓。", 0, "request"),
			u("c1", "clarify", "你说的是左边那扇门吗？请把手机向左转一点。", 1500, "request"),
		],
	},
	{
		id: "hazard-while-safety",
		label: "危险播报中又来一条危险",
		description: "只有一条声道时，同级危险不能互相抢占。第二条必须等第一条播完——这就是「安全行不丢失」背后真实的延迟代价。",
		build: () => [
			u("h1", "safety", "小心，前面有台阶，请停下", 0, "hazard", "hazard:step"),
			u("h2", "safety", "注意，右侧有人经过", 300, "hazard", "hazard:person"),
		],
	},
	{
		id: "safety-deadlock",
		label: "安全死锁：危险喊停后用户问怎么走",
		description: "旧回答被台阶危险打断；用户停下后追问怎么绕行，同一台阶反复触发。旧策略会不断打断绕行回答并复读旧话，防死锁策略让绕行回答顺利播完，同时仍对新危险立刻抢占。",
		build: () => [
			u("a1", "task", "你面前是一条长走廊，左侧有三扇办公室门，右侧是玻璃隔断，尽头有一台饮水机。", 0, "request"),
			u("h1", "safety", "停下，前面有向下台阶", 1500, "hazard", "hazard:step"),
			u("q1", "task", "请向左转两步，沿着墙边绕过前方台阶再往前走。", 4200, "request"),
			u("h2", "safety", "停下，前面有向下台阶", 5500, "hazard", "hazard:step"),
			u("h3", "safety", "停下，前面有向下台阶", 9000, "hazard", "hazard:step"),
			u("h4", "safety", "注意，右侧有电动车经过", 10000, "hazard", "hazard:traffic"),
		],
	},
	{
		id: "ambient-noise-storm",
		label: "环境播报风暴中突发危险",
		description: "连续的场景/变化播报（ambient）涌入，中途用户提问，紧接着突发危险。验证低优先级环境提示不会阻塞用户问答与安全预警。",
		build: () => [
			u("e1", "ambient", "已进入大厅，左侧有休息区", 0, "scene"),
			u("e2", "ambient", "前方有人走过", 800, "scene-change"),
			u("q1", "task", "电梯在哪个方向？", 1200, "request"),
			u("h1", "safety", "小心，前方有防滑地垫翘起", 2000, "hazard", "hazard:step"),
			u("e3", "ambient", "右侧灯光变亮了", 2600, "scene-change"),
		],
	},
	{
		id: "clarify-then-hazard",
		label: "澄清提示中途突发危险",
		description: "画面逆光模糊时系统正在请求用户调整视角（clarify），中途突然出现移动车辆（safety）。安全必须压倒一切，连澄清也要立刻让路。",
		build: () => [
			u("c1", "clarify", "前方画面太暗看不清，请稍微抬高手机并向右转一点。", 0, "clarify"),
			u("h1", "safety", "停下，正前方有车辆靠近！", 1200, "hazard", "hazard:traffic"),
		],
	},
	{
		id: "multi-obstacle-detour",
		label: "绕行途中连遇新障碍与二次追问",
		description: "台阶喊停后用户问怎么绕，绕行途中又遇到头顶低矮横梁（新 latchKey），随后二次追问。验证同源不死锁、新源必抢占、追问不丢失。",
		build: () => [
			u("h1", "safety", "停下，前面有向下台阶", 0, "hazard", "hazard:step"),
			u("q1", "task", "请向左绕行两步避开台阶。", 1800, "request"),
			u("h2", "safety", "停下，前面有向下台阶", 2600, "hazard", "hazard:step"),
			u("h3", "safety", "小心，头顶有低矮横梁！", 3200, "hazard", "hazard:obstacle-top"),
			u("q2", "task", "低头通过后前方通道畅通，可以直行。", 4800, "request"),
		],
	},
	{
		id: "halt-preempts-caution",
		label: "致命危险抢占轻度提醒",
		description: "正在播报轻度提醒（caution：地面微湿）时，突然冲出致命危险（halt：高速电动车）；随后绕行回答期间出现轻度提醒。验证 halt 立刻抢占 caution，而 caution 不打断绕行回答。",
		build: () => [
			{ ...u("c1", "safety", "注意，前方地面有水渍有点滑，请留意脚下", 0, "hazard", "hazard:wet"), severity: "caution" },
			{ ...u("h1", "safety", "停下，右侧有电动车高速驶来！", 600, "hazard", "hazard:traffic"), severity: "halt" },
			u("q1", "task", "等电动车过去后，向右前方直走即可。", 2800, "request"),
			{ ...u("c2", "safety", "注意，左侧路边有一个垃圾桶", 3400, "hazard", "hazard:bin"), severity: "caution" },
		],
	},
	{
		id: "hazard-with-guidance",
		label: "危险与绕行同句融合（去卫生间遇障碍）",
		description: "盲人用户说要去卫生间，前方突然出现障碍物。融合策略把危险警告与绕行方向合成一句输出，避免“先喊停再等追问”的双倍延迟。",
		build: () => [
			u("q1", "task", "卫生间在走廊尽头右侧，请沿着当前通道向前走。", 0, "request"),
			{ ...u("h1", "safety", "小心，前方有障碍物", 1200, "hazard", "hazard:obstacle"), severity: "halt", guidance: "向左绕两步再去卫生间" },
		],
	},
	{
		id: "risk-forecast-road",
		label: "多场景动态风险预测（汽车起步/门闭合/来车）",
		description: "覆盖路边汽车即将起步（3秒内 imminent -> halt）、商场门即将闭合（5秒 emerging -> caution）与电动车逼近（2秒 -> halt）的混合分级调度。",
		build: () => [
			{ ...u("f1", "safety", "前方旋转门约5秒后闭合", 0, "risk-forecast", "forecast:door-closing"), severity: "caution", guidance: "放慢脚步等下一格" },
			{ ...u("f2", "safety", "前方汽车正在启动，约3秒后可能起步", 700, "risk-forecast", "forecast:vehicle-starting"), severity: "halt", guidance: "先在路边等一下" },
			u("q1", "task", "等这辆车开走后，再从斑马线过马路。", 2900, "request"),
			{ ...u("f3", "safety", "右侧电动车2秒后靠近", 3500, "risk-forecast", "forecast:approaching-traffic"), severity: "halt", guidance: "原地停一下" },
		],
	},
	{
		id: "active-camera-scan",
		label: "主动引导盲人转头确认目标",
		description: "走到卫生间大致区域后，系统主动发 clarify 引导盲人向右转镜头确认门牌；转头中途突发危险立刻抢占；危险过后完成入口确认。",
		build: () => [
			u("s1", "clarify", "已到卫生间大致区域，请原地慢慢把手机向右转一点，帮我确认入口", 0, "view-guidance"),
			{ ...u("h1", "safety", "停下，右侧有人推餐车经过", 1400, "hazard", "hazard:cart"), severity: "halt", guidance: "靠墙站稳" },
			u("c1", "task", "确认到了，卫生间入口就在你正前方两步处。", 4800, "request"),
		],
	},
];

export const SCENARIO_IDS = SCENARIOS.map((scenario) => scenario.id);

export function findScenario(id: string): SimScenario | null {
	return SCENARIOS.find((scenario) => scenario.id === id) ?? null;
}

const POLICY_LABELS: Record<string, string> = {
	"safety-first": "安全优先（现行）",
	"safety-guided": "安全优先（防死锁·绕行保护）",
	"safety-compact": "安全优先（短句压缩 ≤6 字）",
	"safety-first-oldcooldown": "安全优先（旧冷却，2026-10-29 前）",
	fifo: "FIFO 基线（不抢占、不去重）",
};

export interface SimPolicyOption {
	id: string;
	label: string;
}

export const SIM_POLICIES: SimPolicyOption[] = POLICY_VARIANTS.map((policy) => ({
	id: policy.name,
	label: POLICY_LABELS[policy.name] ?? policy.name,
}));

export function findPolicy(id: string): ArbiterPolicy | null {
	return POLICY_VARIANTS.find((policy) => policy.name === id) ?? null;
}

/** Constants the page prints next to the animation so the numbers are not folklore. */
export const SIM_CONSTANTS = {
	priority: PRIORITY,
	cooldownMs: COOLDOWN_MS,
	hazardReminderMs: HAZARD_REMINDER_MS,
	defaultTtlMs: DEFAULT_TTL_MS,
	defaultStartDelayMs: START_DELAY_MS,
	speechRates: SPEECH_RATES,
	defaultSpeechRate: DEFAULT_SPEECH_RATE,
	safetyDeadlineMs: SAFETY_DELIVERY_DEADLINE_MS,
};
