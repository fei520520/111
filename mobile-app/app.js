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
import { detectCorridorLooming, reflexToUtterance } from "./core/fast-reflex.js";
import {
	buildTelemetryReport,
	createTelemetryState,
	recordArbiterOutcome,
	recordChatTtft,
	recordReflexSample,
	recordVlmRtt,
} from "./core/telemetry-stats.js";

const STORAGE_KEY = "warnfirst_standalone_cfg_v1";
const MEMORY_STORAGE_KEY = "warnfirst_dialogue_mem_v1";

const POLICIES = {
	"safety-guided": {
		label: "安全优先（精修防死锁）",
		policy: createSafetyFirstPolicy({
			maxSafetyChars: 16,
			maxGuidanceChars: 12,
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
	voice: "Cherry",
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
let telemetry = createTelemetryState();
let viewGuidance = null;
let compassScanSession = null;
let currentCompassHeading = null;
let scanInterruptedByHazard = false;

let muted = false;
let cameraStream = null;
let hazardTimer = null;
let reflexTimer = null;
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
let prevReflexLuma = null;
let prevReflexAtMs = 0;
let lastReflexAlertMs = 0;
let lastHazardCheckMs = 0;
let audioCtx = null;

const CLEAR_HYSTERESIS_COUNT = 2;
const STATIC_CHECK_INTERVAL_MS = 12000;
const FRAME_DIFF_THRESHOLD = 4.5;
const REFLEX_TICK_MS = 180;
const REFLEX_COOLDOWN_MS = 4000;

const COMPANION_SYSTEM_PROMPT = `你是「先声」，一位并肩陪着盲人朋友走路的贴身出行伙伴。你的说话质感要像豆包一样自然、鲜活、亲切、有画面感，绝不能像冷冰冰的机器报幕员。
表达准则：
1. 【并肩第一视角】：永远站在他身旁说话，用“你正前方两步”“你右手边一米左右”“十一点钟方向”，严禁出现“画面中”“图片显示”“镜头里可以看到”这类机器词。
2. 【先给结论再铺画面】：第一句话先直接给最关心的结论或行动方向（比如“前面通道挺宽敞的，可以放心直走”），接着用一两句自然口语描绘周围关键细节（材质、状态、距离或店面气息），需要时顺带留一句贴心互动（比如“要不要我帮你念念门上的牌子？”）。
3. 【避障指路干脆自然】：如果刚提醒过障碍或危险，直接告诉他具体怎么绕（比如“那个吉他包就在你脚尖前两步，往左迈一大步就能轻松绕过去，左边是空的”），不要反复念叨“请停下”。
4. 【纯口语无符号】：全程用顺畅的日常口语整句表达，通常 2 到 4 句话（约 35 到 90 字，按问题复杂度自然伸缩），严禁使用 Markdown、星号、编号列表或括号注释。看不清就坦诚温和地让他把手机稍微转一点。`;

const COMBINED_SAFETY_FORECAST_PROMPT = `你是盲人朋友的贴身领航员，负责即时避障与未来 2-8 秒动态风险预测。请用自然、具体、带方位和步数的人话表达，结合连续两帧画面只输出一个 JSON 对象（不要 Markdown）：
{
  "hazard": {
    "kind": "obstacle | step | traffic | unclear | none",
    "severity": "halt | caution | clear",
    "speech": "15字以内自然口语警报（带方位/距离，如 正前方两步有吉他包），安全则为空",
    "guidance": "10字以内具体好懂的绕行动作（如 往左迈一步绕过去），无则为空",
    "confidence": 0.0
  },
  "forecast": {
    "kind": "vehicle-starting | approaching-traffic | door-closing | crowd-convergence | surface-transition | none",
    "timeHorizonSec": 3,
    "speech": "16字以内自然风险预判（如 右前方汽车亮灯准备起步），无则为空",
    "guidance": "10字以内避让建议（如 先靠路边等它开走），无则为空",
    "confidence": 0.0
  }
}
判断原则：宁可多提醒也绝不漏报危险；发现障碍时尽量同时给出自然具体的绕行 guidance。`;

// DOM refs
const $ = (id) => document.getElementById(id);
const statusDot = $("statusDot");
const policyBadge = $("policyBadge");
const btnBlindCanvas = $("btnBlindCanvas");
const blindOverlay = $("blindOverlay");
const btnExitBlind = $("btnExitBlind");
const blindSurface = $("blindSurface");
const blindLiveText = $("blindLiveText");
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

// WebAudio Accessibility Earcons (zero external audio files, instant tactile-acoustic cues)
function playEarcon(type) {
	if (muted) return;
	try {
		const Ctx = window.AudioContext || window.webkitAudioContext;
		if (!Ctx) return;
		if (!audioCtx) audioCtx = new Ctx();
		if (audioCtx.state === "suspended") void audioCtx.resume();

		const now = audioCtx.currentTime;
		const tone = (freq, startOffset, duration, wave = "sine", gainPeak = 0.14) => {
			const osc = audioCtx.createOscillator();
			const gain = audioCtx.createGain();
			osc.type = wave;
			osc.frequency.setValueAtTime(freq, now + startOffset);
			gain.gain.setValueAtTime(0.001, now + startOffset);
			gain.gain.exponentialRampToValueAtTime(gainPeak, now + startOffset + 0.012);
			gain.gain.exponentialRampToValueAtTime(0.001, now + startOffset + duration);
			osc.connect(gain);
			gain.connect(audioCtx.destination);
			osc.start(now + startOffset);
			osc.stop(now + startOffset + duration + 0.01);
		};

		if (type === "listen-on") {
			tone(520, 0, 0.055, "sine", 0.12);
			tone(780, 0.06, 0.07, "sine", 0.14);
		} else if (type === "thinking") {
			tone(440, 0, 0.05, "triangle", 0.1);
		} else if (type === "scan-ok") {
			tone(660, 0, 0.06, "sine", 0.13);
			tone(880, 0.065, 0.09, "sine", 0.15);
		} else if (type === "reflex-halt") {
			tone(1040, 0, 0.08, "sawtooth", 0.22);
			tone(1320, 0.09, 0.1, "sawtooth", 0.24);
		}
	} catch { /* ignore audio context restrictions */ }
}

function updateTelemetryUI() {
	const r = buildTelemetryReport(telemetry);
	$("teleTtft").textContent = r.streamingChatTtft.count > 0
		? `P50 ${r.streamingChatTtft.p50Ms}ms / P95 ${r.streamingChatTtft.p95Ms}ms`
		: "等待流式对话";
	$("teleVlm").textContent = r.cloudVlmRtt.count > 0
		? `P50 ${r.cloudVlmRtt.p50Ms}ms / P95 ${r.cloudVlmRtt.p95Ms}ms`
		: "等待云端巡检";
	$("teleReflex").textContent = r.fastReflexCompute.count > 0
		? `${r.fastReflexCompute.p50Ms}ms · 急停${r.reflexTriggers}次`
		: `0ms · 急停${r.reflexTriggers}次`;
	$("teleArbiter").textContent = `${r.arbiter.totalDecisions}次 / 抢占${r.arbiter.preemptionRatePct}%`;
}

function setSpokenDisplay(kindLabel, kindClass, text) {
	speechKindTag.textContent = kindLabel;
	speechKindTag.className = kindClass;
	speechText.textContent = text;
	if (blindLiveText) blindLiveText.textContent = text;
}

function persistMemory() {
	try {
		localStorage.setItem(MEMORY_STORAGE_KEY, serializeDialogueMemory(dialogueMemory));
	} catch { /* ignore */ }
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

let activeCloudAudio = null;
const pendingCloudTtsCallbacks = new Map();

/** Repair streaming WAV RIFF/data placeholder sizes (~2GB) so Android WebView decodes audio cleanly. */
function repairWavBytes(bytes) {
	if (bytes.length < 44) return bytes;
	const ascii = (off) => String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
	if (ascii(0) !== "RIFF" || ascii(8) !== "WAVE") return bytes;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		const id = ascii(offset);
		const size = view.getUint32(offset + 4, true);
		if (id === "data") {
			const actual = bytes.length - offset - 8;
			const riffSize = bytes.length - 8;
			if (size !== actual || view.getUint32(4, true) !== riffSize) {
				const copy = new Uint8Array(bytes);
				const outView = new DataView(copy.buffer);
				outView.setUint32(offset + 4, actual, true);
				outView.setUint32(4, riffSize, true);
				return copy;
			}
			return bytes;
		}
		offset += 8 + size + (size % 2);
	}
	return bytes;
}

window.onNativeCloudTts = (cbId, b64, errMsg) => {
	const handler = pendingCloudTtsCallbacks.get(cbId);
	if (!handler) return;
	pendingCloudTtsCallbacks.delete(cbId);
	handler(b64, errMsg);
};

function stopNativeOrWebTts() {
	activeNativeTtsFinish = null;
	activeNativeTtsUid = "";
	pendingCloudTtsCallbacks.clear();
	if (activeCloudAudio) {
		try {
			activeCloudAudio.pause();
			activeCloudAudio.src = "";
		} catch { /* ignore */ }
		activeCloudAudio = null;
	}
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
		try { bridge.vibrate(level); return; } catch { /* fallback */ }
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
	}, 320);
}

function playLocalTtsOnly(text, rate, token, done) {
	const bridge = androidTtsBridge();
	if (bridge) {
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

function playSpeech(text, rate, onComplete, preferFastLocal = false) {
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
	if (bridge && isListening && typeof bridge.stopListening === "function") {
		try { bridge.stopListening(); } catch { /* ignore */ }
		setListeningUI(false, "🔊 播报中…（点此结束）");
	}
	stopNativeOrWebTts();

	// Hybrid Dual-Engine TTS:
	// - Emergency `halt` / `fast-reflex` ALWAYS takes 0ms local native TTS (`preferFastLocal = true`)!
	// - Companion chat / guidance uses DashScope `qwen3-tts-flash` neural human voice (Cherry/Serena/Ethan)
	//   when configured, seamlessly falling back to local TTS on timeout or non-DashScope endpoints.
	const useNeuralVoice =
		!preferFastLocal &&
		config.voice &&
		config.voice !== "local" &&
		config.apiKey.trim() &&
		bridge &&
		typeof bridge.synthesizeCloudTts === "function";

	if (useNeuralVoice) {
		let origin = "https://dashscope.aliyuncs.com";
		try { origin = new URL(config.baseUrl).origin; } catch { /* default dashscope */ }
		const endpoint = `${origin}/api/v1/services/aigc/multimodal-generation/generation`;
		const cbId = `ctts_${token}_${Date.now()}`;

		pendingCloudTtsCallbacks.set(cbId, (b64, errMsg) => {
			if (token !== currentSpeakToken) return;
			if (!b64 || errMsg) {
				playLocalTtsOnly(text, rate, token, done);
				return;
			}
			try {
				const binStr = atob(b64);
				const rawBytes = new Uint8Array(binStr.length);
				for (let i = 0; i < binStr.length; i++) rawBytes[i] = binStr.charCodeAt(i);
				const wavBytes = repairWavBytes(rawBytes);
				const blob = new Blob([wavBytes], { type: "audio/wav" });
				const url = URL.createObjectURL(blob);
				const audio = new Audio(url);
				activeCloudAudio = audio;
				const cleanup = () => {
					URL.revokeObjectURL(url);
					if (activeCloudAudio === audio) activeCloudAudio = null;
					done();
				};
				audio.onended = cleanup;
				audio.onerror = () => {
					URL.revokeObjectURL(url);
					if (activeCloudAudio === audio) activeCloudAudio = null;
					playLocalTtsOnly(text, rate, token, done);
				};
				audio.play().catch(() => {
					URL.revokeObjectURL(url);
					playLocalTtsOnly(text, rate, token, done);
				});
			} catch {
				playLocalTtsOnly(text, rate, token, done);
			}
		});

		bridge.synthesizeCloudTts(endpoint, config.apiKey.trim(), text.slice(0, 550), config.voice, cbId);
		return;
	}

	playLocalTtsOnly(text, rate, token, done);
}

function afterChannelFreed(lastUtterance) {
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
	} else if (preemptedTaskNeedsCue && lastUtterance && lastUtterance.kind === "safety") {
		preemptedTaskNeedsCue = false;
		const cueText = "已停下，可问我怎么走";
		setSpokenDisplay("引导", "tag", cueText);
		addLog(`自然过渡提示：${cueText}`);
		playSpeech(cueText, 1.0, () => {
			scheduleHandsFreeListen();
		});
	} else {
		scheduleHandsFreeListen();
	}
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

	dialogueMemory = recordSpokenToUser(dialogueMemory, utterance.kind, text, nowMs);
	persistMemory();

	const kindLabels = { safety: "安全预警", clarify: "视角引导", task: "出行伙伴", ambient: "环境" };
	const label = utterance.source === "fast-reflex"
		? "30ms快反射"
		: utterance.kind === "safety" && utterance.severity === "caution"
			? "前瞻留意"
			: (kindLabels[utterance.kind] || utterance.kind);
	setSpokenDisplay(label, `tag ${utterance.kind}`, text);

	if (utterance.kind === "safety") {
		showBanner(text);
		if (utterance.source === "fast-reflex") playEarcon("reflex-halt");
		triggerHaptic(utterance.severity === "caution" ? "caution" : "halt");
	}

	const isUrgentHalt = utterance.kind === "safety" && utterance.severity !== "caution";
	playSpeech(
		text,
		isUrgentHalt ? 1.14 : 1.0,
		() => {
			afterChannelFreed(utterance);
		},
		isUrgentHalt,
	);
}

function submitCandidate(candidate) {
	if (!shouldAllowByMode(candidate, config.travelMode)) {
		addLog(`MODE-SKIP [${candidate.kind}] 当前模式过滤 · ${spokenText(candidate)}`, "drop");
		return;
	}

	const nowMs = Date.now();
	const policy = activePolicyEntry().policy;
	const decision = decideUtterance(candidate, { ...arbiterState, userSpeaking: isListening }, nowMs, policy);
	arbiterState = decision.nextState;
	telemetry = recordArbiterOutcome(telemetry, decision.action);
	updateTelemetryUI();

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

// Compass / Gyroscope listener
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
			playEarcon("scan-ok");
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
			playEarcon("scan-ok");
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
			addLog(`🧭 罗盘转角追踪启动（${dir === "right" ? "右转" : "左转"} ≥25° 自动抓拍）`);
		}
	}
}

// 30ms Fast Reflex Loop (180ms cadence, 64x48 corridor looming TTC, zero network!)
function sampleLumaGrid(w, h) {
	if (!cameraStream || !cameraVideo.videoWidth) return null;
	captureCanvas.width = w;
	captureCanvas.height = h;
	const ctx = captureCanvas.getContext("2d", { willReadFrequently: true });
	ctx.drawImage(cameraVideo, 0, 0, w, h);
	const pixels = ctx.getImageData(0, 0, w, h).data;
	const luma = new Uint8Array(w * h);
	for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
		luma[i] = (pixels[p] * 77 + pixels[p + 1] * 150 + pixels[p + 2] * 29) >> 8;
	}
	return luma;
}

function runFastReflexTick() {
	if (!cameraStream || !cameraVideo.videoWidth) return;
	const now = Date.now();
	const t0 = performance.now();
	const curr = sampleLumaGrid(64, 48);
	if (!curr) return;

	if (prevReflexLuma && prevReflexAtMs > 0) {
		const dtMs = now - prevReflexAtMs;
		const res = detectCorridorLooming(prevReflexLuma, curr, 64, 48, dtMs);
		const elapsed = performance.now() - t0;
		const fire = res.triggered && (now - lastReflexAlertMs >= REFLEX_COOLDOWN_MS);
		telemetry = recordReflexSample(telemetry, elapsed, fire);
		if (fire) {
			lastReflexAlertMs = now;
			updateTelemetryUI();
			addLog(`⚡ [30ms快反射] TTC=${res.ttcSec}s 膨胀率=${res.expansionRatePerSec}/s 耗时=${elapsed.toFixed(1)}ms`, "safety");
			const u = reflexToUtterance(res, now);
			if (u) submitCandidate(u);
		}
	}
	prevReflexLuma = curr;
	prevReflexAtMs = now;
}

function startFastReflexLoop() {
	stopFastReflexLoop();
	prevReflexLuma = null;
	prevReflexAtMs = 0;
	reflexTimer = setInterval(runFastReflexTick, REFLEX_TICK_MS);
}

function stopFastReflexLoop() {
	if (reflexTimer) {
		clearInterval(reflexTimer);
		reflexTimer = null;
	}
	prevReflexLuma = null;
}

// Camera
async function toggleCamera() {
	if (cameraStream) {
		stopHazardLoop();
		stopFastReflexLoop();
		cameraStream.getTracks().forEach((t) => t.stop());
		cameraStream = null;
		cameraVideo.srcObject = null;
		cameraPlaceholder.classList.remove("hidden");
		btnCamera.textContent = "开启摄像头";
		btnHazardLoop.disabled = true;
		statusDot.className = "dot";
		addLog("摄像头与快反射层已关闭");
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
		startFastReflexLoop();
		addLog("摄像头已开启 · 端侧 30ms 几何 TTC 快反射已激活");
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
	const luma = sampleLumaGrid(32, 24);
	if (!luma) return { diff: 999, health: null };
	const health = assessFrameHealth(luma, 32, 24);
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
		throw new Error("请先在「遥测与设置」页填写 API Key");
	}
	const t0 = performance.now();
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
	telemetry = recordVlmRtt(telemetry, performance.now() - t0);
	updateTelemetryUI();
	return data?.choices?.[0]?.message?.content || "";
}

async function runHazardOnce() {
	if (hazardBusy || !cameraStream) return;
	const now = Date.now();
	const { diff, health } = inspectLocalFrameAndDiff();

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
			? `\n（用户正在前往「${dialogueMemory.activeGoal}」，若发现障碍物请在 guidance 中直接给绕行方向。）`
			: "";
		const raw = await callQwenVision(COMBINED_SAFETY_FORECAST_PROMPT + goalHint, frames);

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
			addLog(`云端皮层：前方畅通 (clear ×${consecutiveClearCount})`);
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
	btnHazardLoop.textContent = "开启双层安全巡检";
	btnHazardLoop.className = "btn-secondary";
}

function toggleHazardLoop() {
	if (hazardTimer) {
		stopHazardLoop();
		addLog("已停止云端皮层巡检");
		return;
	}
	if (!config.apiKey.trim()) {
		addLog("请先在「遥测与设置」页填写 API Key", "drop");
		return;
	}
	const sec = Math.max(2, Number(config.intervalSec) || 4);
	btnHazardLoop.textContent = `双层巡检中 (${sec}s)`;
	btnHazardLoop.className = "btn-danger";
	addLog(`开启双层巡检（30ms本地快反射 + ${sec}s云端风险预测）`);
	void runHazardOnce();
	hazardTimer = setInterval(runHazardOnce, sec * 1000);
}

/**
 * SSE Sentence-Chunk Streaming Chat:
 * Speaks the very first clause (~0.5s TTFT) via QUEUE_FLUSH and queues subsequent clauses
 * via QUEUE_ADD, delivering Doubao-like zero-wait full-duplex conversation!
 * Automatically falls back to non-streaming JSON if the endpoint does not return text/event-stream.
 */
async function streamOrFetchQwenChat(userText, base64Jpeg, memSnapshot, onFirstClause, onMoreClause) {
	if (!config.apiKey.trim()) {
		throw new Error("请先在「遥测与设置」页填写 API Key");
	}
	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const extraCtx = [
		lastActiveHazardText ? `[当前状态：刚提醒过危险「${lastActiveHazardText}」，请结合画面优先给安全绕行建议。]` : "",
		base64Jpeg ? "" : "[注意：当前未开启摄像头，看不到实时画面，如用户问眼前情况请温和提醒他先开摄像头。]",
	].filter(Boolean).join("\n");

	const historyMsgs = buildPromptMessages(memSnapshot, COMPANION_SYSTEM_PROMPT, extraCtx);
	const userContent = [{ type: "text", text: userText }];
	if (base64Jpeg) {
		userContent.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } });
	}
	const messages = [...historyMsgs, { role: "user", content: userContent }];

	const t0 = performance.now();
	const resp = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey.trim()}`,
		},
		body: JSON.stringify({
			model: config.model.trim() || "qwen3-vl-plus",
			messages,
			temperature: 0.55,
			max_tokens: 320,
			stream: true,
		}),
		signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(14000) : undefined,
	});

	if (!resp.ok) {
		const errData = await resp.json().catch(() => ({}));
		throw new Error(errData?.error?.message || `HTTP ${resp.status}`);
	}

	const ctype = resp.headers.get("content-type") || "";
	if (!ctype.includes("text/event-stream") || !resp.body) {
		const data = await resp.json().catch(() => ({}));
		telemetry = recordChatTtft(telemetry, performance.now() - t0);
		updateTelemetryUI();
		const full = (data?.choices?.[0]?.message?.content || "").trim();
		if (full) onFirstClause(full, true);
		return full;
	}

	const reader = resp.body.getReader();
	const decoder = new TextDecoder("utf-8");
	let sseBuf = "";
	let pendingClause = "";
	let fullReply = "";
	let firstEmitted = false;

	const flushClause = (clause, isFinal = false) => {
		const clean = clause.trim();
		if (!clean) return;
		if (!firstEmitted) {
			firstEmitted = true;
			telemetry = recordChatTtft(telemetry, performance.now() - t0);
			updateTelemetryUI();
			onFirstClause(clean, isFinal);
		} else {
			onMoreClause(clean, isFinal);
		}
	};

	while (true) {
		const { value, done } = await reader.read();
		if (done) break;
		sseBuf += decoder.decode(value, { stream: true });
		const lines = sseBuf.split("\n");
		sseBuf = lines.pop() || "";
		for (const rawLine of lines) {
			const line = rawLine.trim();
			if (!line.startsWith("data:")) continue;
			const payload = line.slice(5).trim();
			if (!payload || payload === "[DONE]") continue;
			try {
				const chunk = JSON.parse(payload);
				const delta = chunk?.choices?.[0]?.delta?.content || "";
				if (!delta) continue;
				fullReply += delta;
				pendingClause += delta;

				// Natural prosody chunking: first clause at >=12 chars on any pause; later chunks on full sentence endings (or >=24 chars comma) so TTS never stutters.
				const pattern = !firstEmitted
					? /^([\s\S]{12,}?[，,。！？!？；;])([\s\S]*)$/
					: /^([\s\S]{10,}?[。！？!？；;]|[\s\S]{24,}?[，,])([\s\S]*)$/;
				const punctMatch = pendingClause.match(pattern);
				if (punctMatch) {
					const head = punctMatch[1];
					pendingClause = punctMatch[2] || "";
					flushClause(head, false);
				}
			} catch { /* ignore malformed SSE line */ }
		}
	}

	if (pendingClause.trim()) {
		flushClause(pendingClause, true);
	} else if (firstEmitted) {
		onMoreClause("", true);
	}
	return fullReply.trim();
}

function triggerEmergencySos() {
	playEarcon("reflex-halt");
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

	if (isSosTrigger(q)) {
		addLog(`🆘 触发语音紧急求助：${q}`, "safety");
		triggerEmergencySos();
		return;
	}

	playEarcon("thinking");
	const askStartedAtMs = Date.now();
	const memBeforeCurrent = dialogueMemory;
	dialogueMemory = recordUserUtterance(dialogueMemory, q, askStartedAtMs);
	persistMemory();

	const b64 = captureFrameBase64();
	addLog(`我说：${q}`);

	const bridge = androidTtsBridge();
	// Use local chunk streaming when user selects ultra-fast local voice; when neural human voice (Cherry/Serena/Ethan)
	// is selected, synthesize the full expressive reply with `qwen3-tts-flash` for human-grade naturalness!
	const canNativeChunkStream = Boolean(
		config.voice === "local" &&
		bridge &&
		typeof bridge.speakChunk === "function" &&
		!arbiterState.speaking,
	);

	if (!canNativeChunkStream) {
		// Standard path (web browser or channel currently busy -> arbitrate whole reply cleanly)
		try {
			let full = "";
			await streamOrFetchQwenChat(q, b64, memBeforeCurrent, (c) => { full += c; }, (c) => { full += c; });
			if (lastHaltAtMs > askStartedAtMs) {
				addLog(`DROP [task] 丢弃危险发生前的过时回答`, "drop");
				return;
			}
			submitCandidate({
				id: `req-${Date.now()}`,
				kind: "task",
				text: full.trim() || "我没太看清，能把镜头稍微挪一下吗？",
				createdAtMs: Date.now(),
				ttlMs: 18000,
				source: "request",
			});
		} catch (err) {
			addLog(`对话失败：${err.message}`, "drop");
			scheduleHandsFreeListen();
		}
		return;
	}

	// Native Android Streaming Sentence-Chunk TTS Path (~0.5s TTFT!)
	let streamToken = 0;
	let streamAborted = false;
	let accumulatedSpoken = "";
	let chunkSeq = 0;

	try {
		const full = await streamOrFetchQwenChat(
			q,
			b64,
			memBeforeCurrent,
			(firstClause, isFinal) => {
				if (lastHaltAtMs > askStartedAtMs) {
					streamAborted = true;
					addLog(`DROP [task] 流式首句到达前已发生危险，放弃播报`, "drop");
					return;
				}
				const headUtterance = {
					id: `req-stream-${Date.now()}`,
					kind: "task",
					text: firstClause,
					createdAtMs: Date.now(),
					ttlMs: 20000,
					source: "request",
				};
				const decision = decideUtterance(headUtterance, { ...arbiterState, userSpeaking: isListening }, Date.now(), activePolicyEntry().policy);
				arbiterState = decision.nextState;
				telemetry = recordArbiterOutcome(telemetry, decision.action);
				updateTelemetryUI();

				if (decision.action !== "speak" && decision.action !== "replace") {
					streamAborted = true;
					return;
				}
				arbiterState = markSpoken(arbiterState, headUtterance, Date.now());
				updateHeader();

				streamToken = ++currentSpeakToken;
				accumulatedSpoken = firstClause;
				setSpokenDisplay("流式伙伴", "tag task", accumulatedSpoken);
				addLog(`⚡ STREAM-SPEAK [TTFT首句]：${firstClause}`, "task");

				if (isListening && typeof bridge.stopListening === "function") {
					try { bridge.stopListening(); } catch { /* ignore */ }
					setListeningUI(false, "🔊 流式回答中…");
				}
				const uid = `wf_${streamToken}_${++chunkSeq}`;
				if (isFinal) {
					activeNativeTtsUid = uid;
					activeNativeTtsFinish = () => {
						dialogueMemory = recordSpokenToUser(dialogueMemory, "task", accumulatedSpoken, Date.now());
						persistMemory();
						afterChannelFreed(headUtterance);
					};
				}
				if (!muted) bridge.speakChunk(firstClause, 1.03, uid, true);
			},
			(nextClause, isFinal) => {
				if (streamAborted || streamToken !== currentSpeakToken) return;
				if (lastHaltAtMs > askStartedAtMs) {
					streamAborted = true;
					return;
				}
				if (nextClause) {
					accumulatedSpoken += nextClause;
					setSpokenDisplay("流式伙伴", "tag task", accumulatedSpoken);
				}
				const uid = `wf_${streamToken}_${++chunkSeq}`;
				if (isFinal) {
					activeNativeTtsUid = uid;
					activeNativeTtsFinish = () => {
						dialogueMemory = recordSpokenToUser(dialogueMemory, "task", accumulatedSpoken, Date.now());
						persistMemory();
						afterChannelFreed({ id: `req-stream-end`, kind: "task", text: accumulatedSpoken, createdAtMs: Date.now(), ttlMs: 1000, source: "request" });
					};
					setTimeout(() => {
						if (streamToken === currentSpeakToken && activeNativeTtsFinish) {
							const cb = activeNativeTtsFinish;
							activeNativeTtsFinish = null;
							cb();
						}
					}, Math.max(4500, 1500 + accumulatedSpoken.length * 280));
				}
				if (!muted && (nextClause || isFinal)) {
					bridge.speakChunk(nextClause || " ", 1.03, uid, false);
				}
			},
		);

		if (!accumulatedSpoken && !streamAborted && full) {
			submitCandidate({
				id: `req-${Date.now()}`,
				kind: "task",
				text: full,
				createdAtMs: Date.now(),
				ttlMs: 18000,
				source: "request",
			});
		}
	} catch (err) {
		addLog(`流式对话失败：${err.message}`, "drop");
		scheduleHandsFreeListen();
	}
}

function setListeningUI(active, label = "") {
	isListening = active;
	btnVoiceAsk.textContent = active ? "⏺" : "🎤";
	if (active && blindLiveText) blindLiveText.textContent = "正在听您说话，请讲…";
	if (handsFreeMode) {
		btnVoiceCall.classList.add("active");
		btnVoiceCall.textContent = active ? "🎙️ 正在听你说话…（点此结束）" : (label || "🎙️ 流式对话中…（点此结束）");
	} else {
		btnVoiceCall.classList.remove("active");
		btnVoiceCall.textContent = "🎙️ 连续流式语音对话（首句秒回）";
	}
}

window.onNativeSpeechState = (state) => {
	if (state === "listening") setListeningUI(true);
	else if (state === "processing") setListeningUI(false, "💭 正在思考…（点此结束）");
};

window.onNativeSpeechResult = (text) => {
	setListeningUI(false, "💭 流式生成中…（点此结束）");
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
	playEarcon("listen-on");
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
		addLog("🎙️ 已开启连续流式语音对话模式");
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

// Blind-First Full-Screen Gesture Canvas
function initBlindGestureCanvas() {
	let touchStartX = 0;
	let touchStartY = 0;
	let longPressTimer = null;
	let longPressFired = false;
	let lastTapMs = 0;
	let singleTapTimer = null;

	btnBlindCanvas.addEventListener("click", () => {
		blindOverlay.classList.remove("hidden");
		triggerHaptic("tap");
		playEarcon("scan-ok");
		if (!cameraStream) void toggleCamera();
		setSpokenDisplay("盲操就绪", "tag task", "全屏盲操已开启，单击任意处说话，双击读文字，长按求助");
		playSpeech("全屏盲操已开启，轻点屏幕说话，双击读文字，长按求助", 1.05, () => {});
	});

	btnExitBlind.addEventListener("click", () => {
		blindOverlay.classList.add("hidden");
		triggerHaptic("tap");
	});

	blindSurface.addEventListener("pointerdown", (e) => {
		touchStartX = e.clientX;
		touchStartY = e.clientY;
		longPressFired = false;
		clearTimeout(longPressTimer);
		longPressTimer = setTimeout(() => {
			longPressFired = true;
			addLog("🆘 盲操长按触发紧急求助！", "safety");
			triggerEmergencySos();
		}, 1150);
	});

	blindSurface.addEventListener("pointerup", (e) => {
		clearTimeout(longPressTimer);
		if (longPressFired) return;

		const dx = e.clientX - touchStartX;
		const dy = e.clientY - touchStartY;
		if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy)) {
			triggerHaptic("tap");
			triggerNextActiveScan();
			return;
		}

		const now = Date.now();
		if (now - lastTapMs < 320) {
			clearTimeout(singleTapTimer);
			lastTapMs = 0;
			handleReadText();
		} else {
			lastTapMs = now;
			singleTapTimer = setTimeout(() => {
				startListeningOnce();
			}, 330);
		}
	});

	blindSurface.addEventListener("pointercancel", () => clearTimeout(longPressTimer));
}

// Offline Drills covering all 10 engines
function stopAllPlayback() {
	drillTimers.forEach(clearTimeout);
	drillTimers = [];
	currentSpeakToken++;
	stopNativeOrWebTts();
	arbiterState = createArbiterState();
	lastActiveHazardText = "";
	preemptedTaskNeedsCue = false;
	scanInterruptedByHazard = false;
	setSpokenDisplay("待机", "tag", "已停止播报并清空队列");
	updateHeader();
}

function drillReflex() {
	stopAllPlayback();
	addLog("▶ 演练：端侧 30ms 几何光流膨胀 TTC 快反射（合成逼近障碍帧）");
	const w = 64;
	const h = 48;
	const mkBlob = (r) => {
		const buf = new Uint8Array(w * h);
		for (let y = 0; y < h; y++) {
			for (let x = 0; x < w; x++) {
				const d2 = (x - 32) * (x - 32) + (y - 29) * (y - 29);
				buf[y * w + x] = 30 + Math.round(200 * Math.exp(-d2 / (2 * r * r)));
			}
		}
		return buf;
	};
	const t0 = performance.now();
	const res = detectCorridorLooming(mkBlob(8), mkBlob(11), w, h, 200);
	const elapsed = performance.now() - t0;
	telemetry = recordReflexSample(telemetry, elapsed, res.triggered);
	updateTelemetryUI();
	addLog(`⚡ 几何计算完成：TTC=${res.ttcSec}s · 端侧耗时=${elapsed.toFixed(2)}ms（0网络依赖）`, "safety");
	const u = reflexToUtterance(res, Date.now());
	if (u) submitCandidate(u);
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

// Tabs, Mode Pills, Telemetry Export & Settings
document.querySelectorAll(".tab-btn").forEach((btn) => {
	btn.addEventListener("click", () => {
		document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
		document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
		btn.classList.add("active");
		$(btn.dataset.tab).classList.add("active");
		if (btn.dataset.tab === "tab-settings") updateTelemetryUI();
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

$("btnExportTelemetry").addEventListener("click", async () => {
	const reportJson = JSON.stringify(buildTelemetryReport(telemetry), null, 2);
	try {
		await navigator.clipboard.writeText(reportJson);
		$("teleExportHint").textContent = "已复制真机遥测 JSON 到剪贴板！";
	} catch {
		$("teleExportHint").textContent = "已输出到日志面板！";
		addLog(`遥测报告：${reportJson}`);
	}
	setTimeout(() => { $("teleExportHint").textContent = ""; }, 2500);
});

$("cfgBaseUrl").value = config.baseUrl;
$("cfgApiKey").value = config.apiKey;
$("cfgModel").value = config.model;
if ($("cfgVoice")) $("cfgVoice").value = config.voice || "Cherry";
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
	if ($("cfgVoice")) config.voice = $("cfgVoice").value || "Cherry";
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
	btnMute.textContent = muted ? "🔇" : "🔊";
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

$("btnDrillReflex").addEventListener("click", drillReflex);
$("btnDrillPreempt").addEventListener("click", drillPreempt);
$("btnDrillForecast").addEventListener("click", drillForecast);
$("btnDrillScan").addEventListener("click", drillScan);
$("btnDrillLocalGuard").addEventListener("click", drillLocalGuard);
$("btnDrillFlood").addEventListener("click", drillFlood);
$("btnDrillStop").addEventListener("click", stopAllPlayback);

initBlindGestureCanvas();
updateHeader();
updateMemoryBar();
updateTelemetryUI();
addLog("先声 Warnfirst v2.0 双层反射+流式全双工系统已就绪");

if ("serviceWorker" in navigator) {
	if (window.Capacitor || location.hostname === "localhost") {
		// Inside native APK WebView, assets are already local: unregister any stale SW so APK updates take effect immediately!
		navigator.serviceWorker.getRegistrations().then((regs) => regs.forEach((r) => r.unregister())).catch(() => {});
		if (typeof caches !== "undefined") {
			caches.keys().then((keys) => keys.forEach((k) => caches.delete(k))).catch(() => {});
		}
	} else {
		navigator.serviceWorker.register("./sw.js").catch(() => {});
	}
}
