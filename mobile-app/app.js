import {
	createArbiterState,
	createSafetyFirstPolicy,
	decideUtterance,
	fifoPolicy,
	markFinished,
	markSpoken,
	safetyFirstPolicy,
	takeNextBatch,
} from "./core/response-arbiter.js";
import { hazardToUtterance, parseHazardReply } from "./core/hazard-watch.js";
import { forecastToUtterance, parseRiskForecastReply } from "./core/risk-forecast.js";
import {
	confirmTargetFound,
	createViewGuidance,
	nextScanPrompt,
	resumeScanAfterHazard,
} from "./core/view-guidance.js";
import {
	assessFrameHealth,
	createNetworkGuard,
	frameHealthToUtterance,
	recordCloudFailure,
	recordCloudSuccess,
} from "./core/local-safety-guard.js";
import { startCompassScan, updateCompassScan } from "./core/compass-scan-tracker.js";
import { buildSosUtterance, isSosTrigger, shouldAllowByMode } from "./core/travel-mode.js";
import {
	buildPromptMessages,
	createDialogueMemory,
	recordSpokenToUser,
	recordUserUtterance,
	restoreDialogueMemory,
	serializeDialogueMemory,
} from "./core/dialogue-memory.js";

const STORAGE_KEY = "warnfirst_standalone_cfg_v1";
const MEMORY_STORAGE_KEY = "warnfirst_dialogue_mem_v1";

const POLICIES = {
	"safety-guided": {
		label: "安全优先（精修防死锁）",
		policy: createSafetyFirstPolicy({
			maxSafetyChars: 6,
			demoteRepeatedHazard: true,
			dropPreemptedTask: true,
			hazardReminderMs: 10000,
			severityTiering: true,
			mergeSafetyFlood: true,
			name: "safety-guided",
		}),
	},
	"safety-first": { label: "安全优先（旧版）", policy: safetyFirstPolicy },
	fifo: { label: "FIFO 基线（不抢占）", policy: fifoPolicy },
};

const defaultConfig = {
	baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
	apiKey: "",
	model: "qwen3-vl-plus",
	intervalSec: 4,
	policyId: "safety-guided",
	travelMode: "standard",
};

function loadConfig() {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		return raw ? { ...defaultConfig, ...JSON.parse(raw) } : { ...defaultConfig };
	} catch {
		return { ...defaultConfig };
	}
}

function saveConfig(cfg) {
	localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
}

const config = loadConfig();
let arbiterState = createArbiterState();
let dialogueMemory = restoreDialogueMemory(localStorage.getItem(MEMORY_STORAGE_KEY));
let networkGuard = createNetworkGuard();
let viewGuidance = null;
let compassScanSession = null;
let currentCompassHeading = null;
let scanInterruptedByHazard = false;

let muted = false;
let cameraStream = null;
let hazardTimer = null;
let hazardBusy = false;
let drillTimers = [];
let currentSpeakToken = 0;
let lastActiveHazardText = "";
let lastHaltAtMs = 0;
let consecutiveClearCount = 0;
let preemptedTaskNeedsCue = false;
let handsFreeMode = false;
let isListening = false;
let activeNativeTtsFinish = null;
let activeNativeTtsUid = "";
let prevThumbLuma = null;
let lastHazardCheckMs = 0;

const CLEAR_HYSTERESIS_COUNT = 2;
const STATIC_CHECK_INTERVAL_MS = 12000;
const FRAME_DIFF_THRESHOLD = 4.5;

const COMPANION_SYSTEM_PROMPT = `你是「先声」，一位陪伴盲人朋友出行的贴身智能语音伙伴，说话像豆包一样自然、温暖、口语化、反应快。
规则：
1. 用自然口语直接回答，控制在 25 到 50 字以内，不要用 Markdown、不要编号列表、不要念标点符号。
2. 描述方位优先用时钟方向和步数（如“十点钟方向两步远”或“你左手边一米处”），绝不说“画面左上角”。
3. 如果系统刚提醒过危险，请直接结合画面给出清晰安全的绕行方向，不要只重复说停下。
4. 如果用户到了目标大致区域但画面里还没看到门牌或入口，请主动建议他点「转头确认」或慢慢向左右转一点镜头。
5. 看不清或画面里没有就坦诚直说，绝不编造。`;

/** Unified single-call prompt: checks both immediate hazard + detour guidance AND 2-8s dynamic risk forecast. */
const COMBINED_SAFETY_FORECAST_PROMPT = `你是盲人用户的“眼睛”，负责即时避障与未来 2-8 秒动态风险预测。请结合连续两帧画面输出一个 JSON 对象（不要 Markdown）：
{
  "hazard": {
    "kind": "obstacle | step | traffic | unclear | none",
    "severity": "halt | caution | clear",
    "speech": "12字以内核心危险短句，安全则为空字符串",
    "guidance": "6字以内绕行或动作建议（如 向左绕两步），无则为空",
    "confidence": 0.0
  },
  "forecast": {
    "kind": "vehicle-starting | approaching-traffic | door-closing | crowd-convergence | surface-transition | none",
    "timeHorizonSec": 3,
    "speech": "16字以内动态风险预测（如 前方汽车约3秒后起步），无则为空",
    "guidance": "6字以内避让建议（如 路边稍等），无则为空",
    "confidence": 0.0
  }
}
判断原则：宁可多提醒也绝不漏报危险；有障碍时尽量同时给出简短绕行建议 guidance。`;

// DOM refs
const $ = (id) => document.getElementById(id);
const statusDot = $("statusDot");
const policyBadge = $("policyBadge");
const btnSos = $("btnSos");
const btnMute = $("btnMute");
const goalChip = $("goalChip");
const btnActiveScan = $("btnActiveScan");
const cameraVideo = $("cameraVideo");
const captureCanvas = $("captureCanvas");
const cameraPlaceholder = $("cameraPlaceholder");
const hazardBanner = $("hazardBanner");
const speechKindTag = $("speechKindTag");
const queueInfo = $("queueInfo");
const speechText = $("speechText");
const btnCamera = $("btnCamera");
const btnHazardLoop = $("btnHazardLoop");
const btnVoiceCall = $("btnVoiceCall");
const btnReadText = $("btnReadText");
const askInput = $("askInput");
const btnVoiceAsk = $("btnVoiceAsk");
const btnSendAsk = $("btnSendAsk");
const logList = $("logList");
const btnResetMemory = $("btnResetMemory");
const btnClearLog = $("btnClearLog");

function persistMemory() {
	try {
		localStorage.setItem(MEMORY_STORAGE_KEY, serializeDialogueMemory(dialogueMemory));
	} catch { /* ignore storage quota */ }
	updateMemoryBar();
}

function updateMemoryBar() {
	const parts = [];
	if (dialogueMemory.activeGoal) parts.push(`🎯 目标：${dialogueMemory.activeGoal}`);
	if (dialogueMemory.activeWatch) parts.push(`👀 留意：${dialogueMemory.activeWatch}`);
	goalChip.textContent = parts.length > 0 ? parts.join(" · ") : "🎯 目标：未设置（可说“我要去卫生间”）";
}

function activePolicyEntry() {
	return POLICIES[config.policyId] || POLICIES["safety-guided"];
}

function updateHeader() {
	const modeLabels = { minimal: "极简", standard: "标准", explore: "探索" };
	policyBadge.textContent = `${activePolicyEntry().label} · ${modeLabels[config.travelMode] || "标准"}`;
	queueInfo.textContent = `队列 ${arbiterState.pending.length}`;
}

function addLog(text, cssClass = "") {
	const li = document.createElement("li");
	const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
	li.textContent = `[${time}] ${text}`;
	if (cssClass) li.className = cssClass;
	logList.prepend(li);
	while (logList.children.length > 45) logList.lastElementChild.remove();
}

function showBanner(text) {
	hazardBanner.textContent = `⚠️ ${text}`;
	hazardBanner.classList.remove("hidden");
	statusDot.className = "dot danger";
	setTimeout(() => {
		hazardBanner.classList.add("hidden");
		statusDot.className = cameraStream ? "dot online" : "dot";
	}, 3400);
}

function spokenText(utterance) {
	const policy = activePolicyEntry().policy;
	return policy.formatSpokenText ? policy.formatSpokenText(utterance) : utterance.text;
}

function androidTtsBridge() {
	return window.AndroidTTS || null;
}

function stopNativeOrWebTts() {
	activeNativeTtsFinish = null;
	activeNativeTtsUid = "";
	const bridge = androidTtsBridge();
	if (bridge) {
		try { bridge.stop(); } catch { /* ignore */ }
	}
	if (typeof window.speechSynthesis !== "undefined") {
		try { window.speechSynthesis.cancel(); } catch { /* ignore */ }
	}
}

window.onNativeTtsDone = (uid) => {
	if (activeNativeTtsFinish && (!uid || uid === activeNativeTtsUid)) {
		const cb = activeNativeTtsFinish;
		activeNativeTtsFinish = null;
		activeNativeTtsUid = "";
		cb();
	}
};

function triggerHaptic(level) {
	const bridge = androidTtsBridge();
	if (bridge && typeof bridge.vibrate === "function") {
		try { bridge.vibrate(level); return; } catch { /* fallback to web */ }
	}
	if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
		if (level === "halt") navigator.vibrate([220, 90, 260]);
		else if (level === "caution") navigator.vibrate(120);
		else navigator.vibrate(45);
	}
}

function scheduleHandsFreeListen() {
	if (!handsFreeMode || isListening) return;
	setTimeout(() => {
		if (handsFreeMode && !arbiterState.speaking && !isListening) {
			startListeningOnce();
		}
	}, 350);
}

function playSpeech(text, rate, onComplete) {
	const token = ++currentSpeakToken;
	let doneCalled = false;
	const done = () => {
		if (doneCalled || token !== currentSpeakToken) return;
		doneCalled = true;
		onComplete();
	};

	if (muted) {
		setTimeout(done, Math.max(900, 400 + text.length * 140));
		return;
	}

	const bridge = androidTtsBridge();
	if (bridge) {
		if (isListening && typeof bridge.stopListening === "function") {
			try { bridge.stopListening(); } catch { /* ignore */ }
			setListeningUI(false, "🔊 播报中…（点此结束）");
		}
		stopNativeOrWebTts();
		const uid = `wf_${token}`;
		activeNativeTtsUid = uid;
		activeNativeTtsFinish = done;
		try {
			bridge.speak(text, rate, uid);
		} catch (err) {
			addLog(`原生语音播报异常：${err?.message || err}`, "drop");
			done();
			return;
		}
		setTimeout(done, Math.max(4000, 1500 + text.length * 320));
		return;
	}

	if (typeof window.speechSynthesis === "undefined") {
		setTimeout(done, Math.max(900, 400 + text.length * 140));
		return;
	}

	window.speechSynthesis.cancel();
	const msg = new SpeechSynthesisUtterance(text);
	msg.lang = "zh-CN";
	msg.rate = rate;
	msg.onend = done;
	msg.onerror = done;
	window.speechSynthesis.speak(msg);
}

function speakUtterance(utterance, merged = []) {
	const parts = [utterance, ...merged].map((u) => spokenText(u));
	const text = parts.join("，");
	const nowMs = Date.now();
	arbiterState = markSpoken(arbiterState, utterance, nowMs);
	for (const extra of merged) {
		arbiterState = markSpoken(arbiterState, extra, nowMs);
		arbiterState = { ...arbiterState, speaking: { utterance, atMs: nowMs } };
	}
	updateHeader();

	// Truthful Spoken Memory: record ONLY what the blind user actually hears!
	dialogueMemory = recordSpokenToUser(dialogueMemory, utterance.kind, text, nowMs);
	persistMemory();

	const kindLabels = { safety: "安全预警", clarify: "视角引导", task: "出行伙伴", ambient: "环境" };
	speechKindTag.textContent =
		utterance.kind === "safety" && utterance.severity === "caution"
			? "前瞻留意"
			: (kindLabels[utterance.kind] || utterance.kind);
	speechKindTag.className = `tag ${utterance.kind}`;
	speechText.textContent = text;
	if (utterance.kind === "safety") {
		showBanner(text);
		triggerHaptic(utterance.severity === "caution" ? "caution" : "halt");
	}

	playSpeech(text, utterance.kind === "safety" ? 1.15 : 1.0, () => {
		arbiterState = markFinished(arbiterState);
		const policy = activePolicyEntry().policy;
		const next = takeNextBatch(arbiterState, Date.now(), Boolean(policy.mergeSafetyFlood));
		arbiterState = next.nextState;
		updateHeader();
		if (next.head) {
			const mergedTag = next.merged.length > 0 ? ` (合并${next.merged.length + 1}条)` : "";
			addLog(`续播队列 [${next.head.kind}]${mergedTag}：${[next.head, ...next.merged].map(spokenText).join("，")}`, next.head.kind);
			speakUtterance(next.head, next.merged);
		} else if (scanInterruptedByHazard && viewGuidance && viewGuidance.phase === "arrived-scan") {
			scanInterruptedByHazard = false;
			const resumed = resumeScanAfterHazard(viewGuidance, Date.now());
			viewGuidance = resumed.nextState;
			submitCandidate(resumed.utterance);
		} else if (preemptedTaskNeedsCue && utterance.kind === "safety") {
			preemptedTaskNeedsCue = false;
			const cueText = "已停下，可问我怎么走";
			speechKindTag.textContent = "引导";
			speechKindTag.className = "tag";
			speechText.textContent = cueText;
			addLog(`自然过渡提示：${cueText}`);
			playSpeech(cueText, 1.0, () => {
				scheduleHandsFreeListen();
			});
		} else {
			scheduleHandsFreeListen();
		}
	});
}

function submitCandidate(candidate) {
	if (!shouldAllowByMode(candidate, config.travelMode)) {
		addLog(`MODE-SKIP [${candidate.kind}] 当前「${config.travelMode}」模式已过滤 · ${spokenText(candidate)}`, "drop");
		return;
	}

	const nowMs = Date.now();
	const policy = activePolicyEntry().policy;
	const decision = decideUtterance(candidate, { ...arbiterState, userSpeaking: isListening }, nowMs, policy);
	arbiterState = decision.nextState;

	if (decision.action === "replace" && candidate.kind === "safety" && decision.preemptedId) {
		if (viewGuidance && viewGuidance.phase === "arrived-scan") {
			scanInterruptedByHazard = true;
		} else {
			preemptedTaskNeedsCue = true;
		}
	}
	if (candidate.kind === "task") {
		preemptedTaskNeedsCue = false;
	}

	updateHeader();

	const detail = decision.reasonDetail ? ` (${decision.reasonDetail})` : "";
	addLog(
		`${decision.action.toUpperCase()} [${candidate.kind}] ${decision.reason}${detail} · ${spokenText(candidate)}`,
		decision.action === "replace" ? "replace" : decision.action === "drop" ? "drop" : candidate.kind,
	);

	if (decision.action === "speak" || decision.action === "replace") {
		if (candidate.kind === "safety") {
			lastActiveHazardText = spokenText(candidate);
			if (candidate.severity !== "caution") lastHaltAtMs = nowMs;
		}
		if (decision.action === "replace") stopNativeOrWebTts();
		if (decision.speak) speakUtterance(decision.speak);
	}
}

// Compass / Gyroscope listener for real-time blind camera-turn feedback
window.addEventListener("deviceorientation", (event) => {
	const alpha = typeof event.webkitCompassHeading === "number"
		? event.webkitCompassHeading
		: (typeof event.alpha === "number" ? (360 - event.alpha) % 360 : null);
	if (alpha === null) return;
	currentCompassHeading = alpha;

	if (compassScanSession && viewGuidance && viewGuidance.phase === "arrived-scan") {
		const progress = updateCompassScan(compassScanSession, alpha);
		if (progress.status === "reached") {
			compassScanSession = null;
			triggerHaptic("tap");
			addLog(`🧭 罗盘检测已转到位 (${progress.turnedDeg}°)，自动抓拍确认目标`);
			void verifyScannedTarget();
		} else if (progress.status === "overshot") {
			compassScanSession = null;
			triggerHaptic("caution");
			submitCandidate({
				id: `overshot-${Date.now()}`,
				kind: "clarify",
				text: "稍微转过一点了，请往回慢转一点点稳住",
				createdAtMs: Date.now(),
				ttlMs: 8000,
				source: "view-guidance",
			});
		}
	}
});

async function verifyScannedTarget() {
	if (!viewGuidance) return;
	const target = viewGuidance.target;
	const b64 = captureFrameBase64();
	if (!b64 || !config.apiKey.trim()) return;
	try {
		const prompt = `盲人用户正在寻找「${target}」，并刚按提示转动了摄像头。请看画面里是否能看到「${target}」或它的门牌/入口？只输出 JSON：{"found": true或false, "directionHint": "如果看到，用时钟方向和步数描述位置（如 就在十一点钟方向三步处）；没看到则为空"}`;
		const raw = await callQwenVision(prompt, [b64]);
		const match = raw.match(/\{[\s\S]*\}/);
		const parsed = JSON.parse(match ? match[0] : raw);
		if (parsed.found) {
			const done = confirmTargetFound(viewGuidance, parsed.directionHint || "就在正前方", Date.now());
			viewGuidance = done.nextState;
			submitCandidate(done.utterance);
		} else {
			triggerNextActiveScan();
		}
	} catch (err) {
		addLog(`转头确认请求失败：${err.message}`, "drop");
	}
}

function triggerNextActiveScan() {
	const target = dialogueMemory.activeGoal || "目标入口";
	if (!viewGuidance || viewGuidance.target !== target || viewGuidance.phase === "confirmed" || viewGuidance.phase === "exhausted") {
		viewGuidance = createViewGuidance(target, 3);
	}
	const step = nextScanPrompt(viewGuidance, Date.now());
	viewGuidance = step.nextState;
	submitCandidate(step.utterance);

	if (viewGuidance.phase === "arrived-scan" && currentCompassHeading !== null) {
		const dir = viewGuidance.lastInstruction === "turn-left" ? "left" : viewGuidance.lastInstruction === "turn-right" ? "right" : null;
		if (dir) {
			compassScanSession = startCompassScan(dir, currentCompassHeading, 25, 65);
			addLog(`🧭 已开启罗盘转角追踪（目标方向：${dir === "right" ? "右转" : "左转"} ≥25° 自动抓拍）`);
		}
	}
}

// Camera & Local Zero-Latency Safety Guard
async function toggleCamera() {
	if (cameraStream) {
		stopHazardLoop();
		cameraStream.getTracks().forEach((t) => t.stop());
		cameraStream = null;
		cameraVideo.srcObject = null;
		cameraPlaceholder.classList.remove("hidden");
		btnCamera.textContent = "开启摄像头";
		btnHazardLoop.disabled = true;
		statusDot.className = "dot";
		addLog("摄像头已关闭");
		return;
	}
	try {
		cameraStream = await navigator.mediaDevices.getUserMedia({
			video: { facingMode: { ideal: "environment" }, width: { ideal: 640 }, height: { ideal: 480 } },
			audio: false,
		});
		cameraVideo.srcObject = cameraStream;
		cameraPlaceholder.classList.add("hidden");
		btnCamera.textContent = "关闭摄像头";
		btnHazardLoop.disabled = false;
		statusDot.className = "dot online";
		addLog("后置摄像头已开启（8大端侧引擎在线）");
		if (config.apiKey.trim() && !hazardTimer) {
			toggleHazardLoop();
		}
	} catch (err) {
		addLog(`无法开启摄像头：${err.message}`, "drop");
	}
}

function captureFrameBase64() {
	if (!cameraStream || !cameraVideo.videoWidth) return null;
	const w = Math.min(640, cameraVideo.videoWidth);
	const h = Math.round((cameraVideo.videoHeight / cameraVideo.videoWidth) * w);
	captureCanvas.width = w;
	captureCanvas.height = h;
	const ctx = captureCanvas.getContext("2d");
	ctx.drawImage(cameraVideo, 0, 0, w, h);
	return captureCanvas.toDataURL("image/jpeg", 0.72).split(",")[1];
}

function inspectLocalFrameAndDiff() {
	if (!cameraStream || !cameraVideo.videoWidth) return { diff: 999, health: null };
	const w = 32;
	const h = 24;
	captureCanvas.width = w;
	captureCanvas.height = h;
	const ctx = captureCanvas.getContext("2d", { willReadFrequently: true });
	ctx.drawImage(cameraVideo, 0, 0, w, h);
	const pixels = ctx.getImageData(0, 0, w, h).data;
	const luma = new Uint8Array(w * h);
	for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
		luma[i] = (pixels[p] * 77 + pixels[p + 1] * 150 + pixels[p + 2] * 29) >> 8;
	}
	const health = assessFrameHealth(luma, w, h);
	if (!prevThumbLuma) {
		prevThumbLuma = luma;
		return { diff: 999, health };
	}
	let sum = 0;
	for (let i = 0; i < luma.length; i++) sum += Math.abs(luma[i] - prevThumbLuma[i]);
	prevThumbLuma = luma;
	return { diff: sum / luma.length, health };
}

async function callQwenVision(promptText, base64Frames) {
	if (!config.apiKey.trim()) {
		throw new Error("请先在「设置」页填写 Qwen API Key");
	}
	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const content = [{ type: "text", text: promptText }];
	const frames = Array.isArray(base64Frames) ? base64Frames : (base64Frames ? [base64Frames] : []);
	for (const b64 of frames) {
		content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } });
	}
	const resp = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey.trim()}`,
		},
		body: JSON.stringify({
			model: config.model.trim() || "qwen3-vl-plus",
			messages: [{ role: "user", content }],
			temperature: 0,
			max_tokens: 300,
		}),
		signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8500) : undefined,
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		throw new Error(data?.error?.message || `HTTP ${resp.status}`);
	}
	return data?.choices?.[0]?.message?.content || "";
}

async function runHazardOnce() {
	if (hazardBusy || !cameraStream) return;
	const now = Date.now();
	const { diff, health } = inspectLocalFrameAndDiff();

	// Zero-latency local safety guard: covered/dark/blurry lens warns in <1ms without waiting for network!
	if (health && health.status !== "ok") {
		const localAlert = frameHealthToUtterance(health, now);
		if (localAlert) submitCandidate(localAlert);
		return;
	}

	if (diff < FRAME_DIFF_THRESHOLD && now - lastHazardCheckMs < STATIC_CHECK_INTERVAL_MS) {
		return;
	}
	const frame1 = captureFrameBase64();
	if (!frame1) return;
	hazardBusy = true;
	lastHazardCheckMs = now;
	try {
		await new Promise((r) => setTimeout(r, 600));
		const frame2 = captureFrameBase64();
		const frames = frame2 ? [frame1, frame2] : [frame1];
		const goalHint = dialogueMemory.activeGoal
			? `\n（用户当前正在前往「${dialogueMemory.activeGoal}」，若发现障碍物请在 guidance 中直接给绕行方向。）`
			: "";
		const raw = await callQwenVision(COMBINED_SAFETY_FORECAST_PROMPT + goalHint, frames);

		// Cloud succeeded: clear network circuit breaker if it was tripped.
		const rec = recordCloudSuccess(networkGuard, Date.now());
		networkGuard = rec.nextState;
		if (rec.utterance) submitCandidate(rec.utterance);

		const jsonMatch = raw.match(/\{[\s\S]*\}/);
		const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : raw);
		const fids = frames.map((_, i) => `frame-${Date.now()}-${i}`);

		let emitted = false;
		if (parsed.hazard && typeof parsed.hazard === "object") {
			const assessment = parseHazardReply(JSON.stringify(parsed.hazard), fids);
			const u = hazardToUtterance(assessment, Date.now());
			if (u) {
				if (typeof parsed.hazard.guidance === "string" && parsed.hazard.guidance.trim()) {
					u.guidance = parsed.hazard.guidance.trim();
				}
				submitCandidate(u);
				emitted = true;
			}
		}
		if (parsed.forecast && typeof parsed.forecast === "object") {
			const fc = parseRiskForecastReply(JSON.stringify(parsed.forecast), fids);
			const fu = forecastToUtterance(fc, Date.now());
			if (fu) {
				submitCandidate(fu);
				emitted = true;
			}
		}

		if (emitted) {
			consecutiveClearCount = 0;
		} else {
			consecutiveClearCount += 1;
			if (consecutiveClearCount >= CLEAR_HYSTERESIS_COUNT) {
				lastActiveHazardText = "";
			}
			addLog(`安全+风险预测：前方畅通 (clear ×${consecutiveClearCount})`);
		}
	} catch (err) {
		addLog(`巡检请求异常：${err.message}`, "drop");
		const fail = recordCloudFailure(networkGuard, Date.now(), 2);
		networkGuard = fail.nextState;
		if (fail.utterance) submitCandidate(fail.utterance);
	} finally {
		hazardBusy = false;
	}
}

function stopHazardLoop() {
	if (hazardTimer) {
		clearInterval(hazardTimer);
		hazardTimer = null;
	}
	btnHazardLoop.textContent = "开启安全+预测巡检";
	btnHazardLoop.className = "btn-secondary";
}

function toggleHazardLoop() {
	if (hazardTimer) {
		stopHazardLoop();
		addLog("已停止定时安全与风险预测巡检");
		return;
	}
	if (!config.apiKey.trim()) {
		addLog("请先在「设置」页填写 API Key 再开启巡检", "drop");
		return;
	}
	const sec = Math.max(2, Number(config.intervalSec) || 4);
	btnHazardLoop.textContent = `巡检中 (${sec}s)`;
	btnHazardLoop.className = "btn-danger";
	addLog(`开启双帧安全+风险预测巡检，每 ${sec} 秒一次`);
	void runHazardOnce();
	hazardTimer = setInterval(runHazardOnce, sec * 1000);
}

async function callQwenChat(userText, base64Jpeg) {
	if (!config.apiKey.trim()) {
		throw new Error("请先在「设置」页填写 Qwen API Key");
	}
	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const extraCtx = [
		lastActiveHazardText ? `[当前状态：刚提醒过危险「${lastActiveHazardText}」，请结合画面优先给安全绕行建议。]` : "",
		base64Jpeg ? "" : "[注意：当前未开启摄像头，看不到实时画面，如用户问眼前情况请温和提醒他先开摄像头。]",
	].filter(Boolean).join("\n");

	// Build structured multi-turn messages from Three-Tier DialogueMemory (before appending current user turn)
	const historyMsgs = buildPromptMessages(dialogueMemory, COMPANION_SYSTEM_PROMPT, extraCtx);
	const userContent = [{ type: "text", text: userText }];
	if (base64Jpeg) {
		userContent.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } });
	}
	const messages = [...historyMsgs, { role: "user", content: userContent }];

	const resp = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey.trim()}`,
		},
		body: JSON.stringify({
			model: config.model.trim() || "qwen3-vl-plus",
			messages,
			temperature: 0.4,
			max_tokens: 220,
		}),
		signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		throw new Error(data?.error?.message || `HTTP ${resp.status}`);
	}
	return (data?.choices?.[0]?.message?.content || "").trim();
}

function triggerEmergencySos() {
	triggerHaptic("halt");
	const emit = (locHint = "") => {
		submitCandidate(buildSosUtterance(Date.now(), locHint));
	};
	if (typeof navigator !== "undefined" && navigator.geolocation) {
		navigator.geolocation.getCurrentPosition(
			(pos) => emit(`北纬${pos.coords.latitude.toFixed(4)}度，东经${pos.coords.longitude.toFixed(4)}度`),
			() => emit(""),
			{ timeout: 2500 },
		);
	} else {
		emit("");
	}
}

async function handleUserAsk(overrideText = "") {
	const q = (overrideText || askInput.value).trim();
	if (!q) return;
	if (!overrideText) askInput.value = "";

	// Voice SOS check: highest priority zero-network emergency broadcast!
	if (isSosTrigger(q)) {
		addLog(`🆘 触发语音紧急求助：${q}`, "safety");
		triggerEmergencySos();
		return;
	}

	const askStartedAtMs = Date.now();
	// Record user turn & update pinned Goal/Watch immediately in Tier-1/Tier-2 memory
	dialogueMemory = recordUserUtterance(dialogueMemory, q, askStartedAtMs);
	persistMemory();

	const b64 = captureFrameBase64();
	addLog(`我说：${q}`);
	try {
		// Note: `recordUserUtterance` already put `q` at the tail of `dialogueMemory.entries`;
		// pass a view without the tail entry to `callQwenChat` so `q` + image isn't duplicated.
		const memBeforeCurrent = { ...dialogueMemory, entries: dialogueMemory.entries.slice(0, -1) };
		const prevMem = dialogueMemory;
		dialogueMemory = memBeforeCurrent;
		let answer = "";
		try {
			answer = await callQwenChat(q, b64);
		} finally {
			dialogueMemory = prevMem;
		}

		// Stale answer protection: if a "halt" danger happened while waiting, discard & DO NOT pollute spoken memory!
		if (lastHaltAtMs > askStartedAtMs) {
			addLog(`DROP [task] 丢弃危险发生前的过时回答（未写入已播记忆）`, "drop");
			return;
		}
		submitCandidate({
			id: `req-${Date.now()}`,
			kind: "task",
			text: answer || "我没太看清，能把镜头稍微挪一下吗？",
			createdAtMs: Date.now(),
			ttlMs: 18000,
			source: "request",
		});
	} catch (err) {
		addLog(`对话失败：${err.message}`, "drop");
		if (handsFreeMode) {
			setTimeout(() => { if (handsFreeMode && !isListening) startListeningOnce(); }, 1500);
		}
	}
}

function setListeningUI(active, label = "") {
	isListening = active;
	btnVoiceAsk.textContent = active ? "⏺" : "🎤";
	if (handsFreeMode) {
		btnVoiceCall.classList.add("active");
		btnVoiceCall.textContent = active ? "🎙️ 正在听你说话…（点此结束）" : (label || "🎙️ 对话中…（点此结束）");
	} else {
		btnVoiceCall.classList.remove("active");
		btnVoiceCall.textContent = "🎙️ 开始连续语音对话（像豆包一样聊）";
	}
}

window.onNativeSpeechState = (state) => {
	if (state === "listening") setListeningUI(true);
	else if (state === "processing") setListeningUI(false, "💭 正在思考…（点此结束）");
};

window.onNativeSpeechResult = (text) => {
	setListeningUI(false, "💭 正在回答…（点此结束）");
	const clean = (text || "").trim();
	if (clean) {
		void handleUserAsk(clean);
	} else if (handsFreeMode) {
		setTimeout(() => { if (handsFreeMode && !isListening && !arbiterState.speaking) startListeningOnce(); }, 600);
	}
};

window.onNativeSpeechError = (err) => {
	setListeningUI(false);
	if (err === "err_7" || err === "err_6") {
		if (handsFreeMode) {
			setTimeout(() => { if (handsFreeMode && !isListening && !arbiterState.speaking) startListeningOnce(); }, 700);
		}
		return;
	}
	addLog(`语音识别提示：${err}`, "drop");
};

function startListeningOnce() {
	if (isListening) return;
	stopNativeOrWebTts();
	triggerHaptic("tap");
	const bridge = androidTtsBridge();
	if (bridge && typeof bridge.startListening === "function") {
		setListeningUI(true);
		bridge.startListening();
		return;
	}
	const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
	if (!SR) {
		addLog("当前环境不支持语音识别，请直接输入文字", "drop");
		handsFreeMode = false;
		setListeningUI(false);
		return;
	}
	const rec = new SR();
	rec.lang = "zh-CN";
	rec.interimResults = false;
	setListeningUI(true);
	rec.onresult = (e) => {
		const text = e.results?.[0]?.[0]?.transcript || "";
		window.onNativeSpeechResult(text);
	};
	rec.onend = () => {
		if (isListening) setListeningUI(false);
	};
	rec.onerror = (e) => {
		window.onNativeSpeechError(e?.error || "error");
	};
	rec.start();
}

function toggleVoiceCall() {
	handsFreeMode = !handsFreeMode;
	if (handsFreeMode) {
		addLog("🎙️ 已开启连续语音对话模式（说完自动续听）");
		startListeningOnce();
	} else {
		const bridge = androidTtsBridge();
		if (bridge && typeof bridge.stopListening === "function") {
			try { bridge.stopListening(); } catch { /* ignore */ }
		}
		setListeningUI(false);
		addLog("已结束连续语音对话");
	}
}

function handleReadText() {
	triggerHaptic("tap");
	void handleUserAsk("请帮我念一下眼前画面里最重要的文字、门牌或标识，如果没有文字就直说没有。");
}

// Offline Drills covering all 8 core engines
function stopAllPlayback() {
	drillTimers.forEach(clearTimeout);
	drillTimers = [];
	currentSpeakToken++;
	stopNativeOrWebTts();
	arbiterState = createArbiterState();
	lastActiveHazardText = "";
	preemptedTaskNeedsCue = false;
	scanInterruptedByHazard = false;
	speechKindTag.textContent = "待机";
	speechKindTag.className = "tag";
	speechText.textContent = "已停止播报并清空队列";
	updateHeader();
}

function drillPreempt() {
	stopAllPlayback();
	addLog("▶ 演练：去卫生间途中遇障碍（危险+绕行同句融合）");
	dialogueMemory = recordUserUtterance(dialogueMemory, "我要去卫生间", Date.now());
	persistMemory();
	submitCandidate({
		id: `drill-a1-${Date.now()}`,
		kind: "task",
		text: "好的，卫生间在走廊尽头右侧，请沿着当前通道向前直走。",
		createdAtMs: Date.now(),
		ttlMs: 25000,
		source: "request",
	});
	drillTimers.push(setTimeout(() => {
		submitCandidate({
			id: `drill-h1-${Date.now()}`,
			kind: "safety",
			severity: "halt",
			guidance: "向左绕两步",
			text: "小心，前方有障碍物",
			createdAtMs: Date.now(),
			ttlMs: 6000,
			source: "hazard",
			latchKey: "hazard:obstacle",
		});
	}, 1800));
}

function drillForecast() {
	stopAllPlayback();
	addLog("▶ 演练：多场景动态风险预测（门5秒闭合 caution -> 汽车3秒起步 halt 抢占）");
	submitCandidate({
		id: `drill-f1-${Date.now()}`,
		kind: "safety",
		severity: "caution",
		guidance: "放慢脚步",
		text: "前方旋转门约5秒后闭合",
		createdAtMs: Date.now(),
		ttlMs: 8000,
		source: "risk-forecast",
		latchKey: "forecast:door-closing",
	});
	drillTimers.push(setTimeout(() => {
		submitCandidate({
			id: `drill-f2-${Date.now()}`,
			kind: "safety",
			severity: "halt",
			guidance: "路边稍等",
			text: "前方汽车约3秒后起步",
			createdAtMs: Date.now(),
			ttlMs: 5000,
			source: "risk-forecast",
			latchKey: "forecast:vehicle-starting",
		});
	}, 1100));
}

function drillScan() {
	stopAllPlayback();
	addLog("▶ 演练：盲人主动转头找门牌 -> 中途遇餐车抢占 -> 自动续接转头引导");
	viewGuidance = createViewGuidance("卫生间", 3);
	const step1 = nextScanPrompt(viewGuidance, Date.now());
	viewGuidance = step1.nextState;
	submitCandidate(step1.utterance);

	drillTimers.push(setTimeout(() => {
		submitCandidate({
			id: `drill-cart-${Date.now()}`,
			kind: "safety",
			severity: "halt",
			guidance: "靠墙站稳",
			text: "右侧有人推餐车经过",
			createdAtMs: Date.now(),
			ttlMs: 5000,
			source: "hazard",
			latchKey: "hazard:cart",
		});
	}, 1700));
}

function drillLocalGuard() {
	stopAllPlayback();
	addLog("▶ 演练：端侧 <1ms 镜头遮挡/极暗零延迟本地报警");
	const darkFrame = new Uint8Array(32 * 24).fill(4);
	const health = assessFrameHealth(darkFrame, 32, 24);
	const alert = frameHealthToUtterance(health, Date.now());
	if (alert) submitCandidate(alert);
}

function drillFlood() {
	stopAllPlayback();
	addLog("▶ 演练：2 秒内 5 条危险洪峰合并播报");
	const items = [
		{ t: 0, text: "小心，前面有向下台阶！", key: "hazard:step" },
		{ t: 400, text: "注意，右侧有电动车经过！", key: "hazard:traffic" },
		{ t: 900, text: "小心，头顶有低矮横梁！", key: "hazard:obstacle-top" },
		{ t: 1400, text: "注意，左侧有施工护栏！", key: "hazard:obstacle-left" },
		{ t: 1900, text: "小心，地面有积水打滑！", key: "hazard:wet" },
	];
	items.forEach((item, idx) => {
		drillTimers.push(setTimeout(() => {
			submitCandidate({
				id: `flood-${idx}-${Date.now()}`,
				kind: "safety",
				severity: "halt",
				text: item.text,
				createdAtMs: Date.now(),
				ttlMs: 4000,
				source: "hazard",
				latchKey: item.key,
			});
		}, item.t));
	});
}

// Tabs, Mode Pills & Settings
document.querySelectorAll(".tab-btn").forEach((btn) => {
	btn.addEventListener("click", () => {
		document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
		document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
		btn.classList.add("active");
		$(btn.dataset.tab).classList.add("active");
	});
});

document.querySelectorAll(".pill-btn").forEach((pill) => {
	pill.classList.toggle("active", pill.dataset.mode === config.travelMode);
	pill.addEventListener("click", () => {
		config.travelMode = pill.dataset.mode;
		saveConfig(config);
		document.querySelectorAll(".pill-btn").forEach((p) => p.classList.toggle("active", p === pill));
		updateHeader();
		addLog(`切换出行模式：${pill.textContent}`);
	});
});

$("cfgBaseUrl").value = config.baseUrl;
$("cfgApiKey").value = config.apiKey;
$("cfgModel").value = config.model;
$("cfgInterval").value = String(config.intervalSec);

document.querySelectorAll('input[name="drillPolicy"]').forEach((radio) => {
	radio.checked = radio.value === config.policyId;
	radio.addEventListener("change", () => {
		if (!radio.checked) return;
		config.policyId = radio.value;
		saveConfig(config);
		updateHeader();
		addLog(`切换调度策略：${activePolicyEntry().label}`);
	});
});

$("btnSaveConfig").addEventListener("click", () => {
	config.baseUrl = $("cfgBaseUrl").value.trim() || defaultConfig.baseUrl;
	config.apiKey = $("cfgApiKey").value.trim();
	config.model = $("cfgModel").value.trim() || defaultConfig.model;
	config.intervalSec = Math.max(2, Number($("cfgInterval").value) || 4);
	saveConfig(config);
	$("saveHint").textContent = "已保存到本机！";
	setTimeout(() => { $("saveHint").textContent = ""; }, 2000);
});

btnSos.addEventListener("click", () => {
	addLog("🆘 手动触发紧急求助！", "safety");
	triggerEmergencySos();
});

btnMute.addEventListener("click", () => {
	muted = !muted;
	btnMute.textContent = muted ? "🔇 已静音" : "🔊 语音开";
	if (muted) stopNativeOrWebTts();
});

btnActiveScan.addEventListener("click", () => {
	triggerHaptic("tap");
	triggerNextActiveScan();
});

btnResetMemory.addEventListener("click", () => {
	dialogueMemory = createDialogueMemory();
	viewGuidance = null;
	compassScanSession = null;
	persistMemory();
	addLog("已清空三层对话与目的地记忆");
});

btnCamera.addEventListener("click", toggleCamera);
btnHazardLoop.addEventListener("click", toggleHazardLoop);
btnVoiceCall.addEventListener("click", toggleVoiceCall);
btnReadText.addEventListener("click", handleReadText);
btnSendAsk.addEventListener("click", () => void handleUserAsk());
askInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void handleUserAsk(); });
btnVoiceAsk.addEventListener("click", startListeningOnce);
btnClearLog.addEventListener("click", () => { logList.innerHTML = ""; });

$("btnDrillPreempt").addEventListener("click", drillPreempt);
$("btnDrillForecast").addEventListener("click", drillForecast);
$("btnDrillScan").addEventListener("click", drillScan);
$("btnDrillLocalGuard").addEventListener("click", drillLocalGuard);
$("btnDrillFlood").addEventListener("click", drillFlood);
$("btnDrillStop").addEventListener("click", stopAllPlayback);

updateHeader();
updateMemoryBar();
addLog("先声 Warnfirst v1.2 独立端侧系统已就绪（8大引擎在线）");

if ("serviceWorker" in navigator) {
	navigator.serviceWorker.register("./sw.js").catch(() => {});
}
