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
import { HAZARD_PROMPT, hazardToUtterance, parseHazardReply } from "./core/hazard-watch.js";

const STORAGE_KEY = "warnfirst_standalone_cfg_v1";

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
let muted = false;
let cameraStream = null;
let hazardTimer = null;
let hazardBusy = false;
let drillTimers = [];
let currentSpeakToken = 0;
// Track recently alerted hazards so the same persistent obstacle doesn't deadlock the user's "how do I walk?" question.
const acknowledgedHazards = new Map();
let lastActiveHazardText = "";
let lastHaltAtMs = 0;
let consecutiveClearCount = 0;
let preemptedTaskNeedsCue = false;
let handsFreeMode = false;
let isListening = false;
let activeNativeTtsFinish = null;
let activeNativeTtsUid = "";
const conversationHistory = [];
const MAX_HISTORY_TURNS = 8;
const SAME_HAZARD_SILENCE_MS = 15000;
const CLEAR_HYSTERESIS_COUNT = 2;

const COMPANION_SYSTEM_PROMPT = `你是「先声」，一位陪伴视障朋友出行的贴身智能语音伙伴，说话风格像豆包一样自然、温暖、口语化、反应快。
规则：
1. 用自然口语直接回答，控制在 25 到 50 字以内，不要用 Markdown、不要用编号列表、不要念奇怪的符号。
2. 描述方向时优先用时钟方位和步数（比如“十点钟方向两步远”或“你左手边一米处”），不要说“画面左上角”。
3. 如果你刚才提醒过危险，用户停下后问怎么走，请直接结合眼前画面给出清晰、安全的绕行方向，不要反复只说停下。
4. 看不清或画面里没有就坦诚直说，不要编造。`;

// DOM refs
const $ = (id) => document.getElementById(id);
const statusDot = $("statusDot");
const policyBadge = $("policyBadge");
const btnMute = $("btnMute");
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
const btnClearLog = $("btnClearLog");

function activePolicyEntry() {
	return POLICIES[config.policyId] || POLICIES["safety-first"];
}

function updateHeader() {
	policyBadge.textContent = activePolicyEntry().label;
	queueInfo.textContent = `队列 ${arbiterState.pending.length}`;
}

function addLog(text, cssClass = "") {
	const li = document.createElement("li");
	const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
	li.textContent = `[${time}] ${text}`;
	if (cssClass) li.className = cssClass;
	logList.prepend(li);
	while (logList.children.length > 40) logList.lastElementChild.remove();
}

function showBanner(text) {
	hazardBanner.textContent = `⚠️ ${text}`;
	hazardBanner.classList.remove("hidden");
	statusDot.className = "dot danger";
	setTimeout(() => {
		hazardBanner.classList.add("hidden");
		statusDot.className = cameraStream ? "dot online" : "dot";
	}, 3200);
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

	const kindLabels = { safety: "安全预警", clarify: "澄清", task: "回答", ambient: "环境" };
	speechKindTag.textContent = utterance.kind === "safety" && utterance.severity === "caution" ? "轻度留意" : (kindLabels[utterance.kind] || utterance.kind);
	speechKindTag.className = `tag ${utterance.kind}`;
	speechText.textContent = text;
	if (utterance.kind === "safety") {
		showBanner(text);
		triggerHaptic(utterance.severity === "caution" ? "caution" : "halt");
	}

	const token = ++currentSpeakToken;
	const finish = () => {
		if (token !== currentSpeakToken) return;
		arbiterState = markFinished(arbiterState);
		const policy = activePolicyEntry().policy;
		const next = takeNextBatch(arbiterState, Date.now(), Boolean(policy.mergeSafetyFlood));
		arbiterState = next.nextState;
		updateHeader();
		if (next.head) {
			const mergedTag = next.merged.length > 0 ? ` (合并${next.merged.length + 1}条)` : "";
			addLog(`续播队列 [${next.head.kind}]${mergedTag}：${[next.head, ...next.merged].map(spokenText).join("，")}`, next.head.kind);
			speakUtterance(next.head, next.merged);
		} else if (preemptedTaskNeedsCue && utterance.kind === "safety") {
			preemptedTaskNeedsCue = false;
			const cueText = "已停下，可问我怎么走";
			speechKindTag.textContent = "引导";
			speechKindTag.className = "tag";
			speechText.textContent = cueText;
			addLog(`自然过渡提示：${cueText}`);
			const bridge = androidTtsBridge();
			if (!muted) {
				if (bridge) {
					try { bridge.speak(cueText, 1.0); } catch { /* ignore */ }
				} else if (typeof window.speechSynthesis !== "undefined") {
					const cueMsg = new SpeechSynthesisUtterance(cueText);
					cueMsg.lang = "zh-CN";
					window.speechSynthesis.speak(cueMsg);
				}
			}
		} else if (handsFreeMode && !isListening) {
			// Continuous hands-free dialogue: automatically resume listening right after finishing speech.
			setTimeout(() => {
				if (handsFreeMode && !arbiterState.speaking && !isListening) {
					startListeningOnce();
				}
			}, 350);
		}
	};

	if (muted) {
		const fakeMs = Math.max(900, 400 + text.length * 140);
		setTimeout(finish, fakeMs);
		return;
	}

	const bridge = androidTtsBridge();
	if (bridge) {
		// Pause microphone while speaking to prevent echo self-triggering.
		if (isListening && typeof bridge.stopListening === "function") {
			try { bridge.stopListening(); } catch { /* ignore */ }
			setListeningUI(false, "🔊 播报中…（点此结束）");
		}
		stopNativeOrWebTts();
		const uid = `wf_${token}`;
		activeNativeTtsUid = uid;
		activeNativeTtsFinish = finish;
		try {
			bridge.speak(text, utterance.kind === "safety" ? 1.15 : 1.0, uid);
		} catch (err) {
			addLog(`原生语音播报异常：${err?.message || err}`, "drop");
			finish();
			return;
		}
		// Fallback watchdog in case the device TTS engine never fires onDone.
		const fallbackMs = Math.max(4000, 1500 + text.length * 320);
		setTimeout(finish, fallbackMs);
		return;
	}

	if (typeof window.speechSynthesis === "undefined") {
		const fakeMs = Math.max(900, 400 + text.length * 140);
		setTimeout(finish, fakeMs);
		return;
	}

	window.speechSynthesis.cancel();
	const msg = new SpeechSynthesisUtterance(text);
	msg.lang = "zh-CN";
	msg.rate = utterance.kind === "safety" ? 1.15 : 1.0;
	msg.onend = finish;
	msg.onerror = finish;
	window.speechSynthesis.speak(msg);
}

function submitCandidate(candidate) {
	const nowMs = Date.now();

	// 1. Prevent safety deadlock: if the exact same hazard (latchKey) was already alerted within 15s,
	// do NOT repeatedly yell "stop" or interrupt the user's "how should I walk?" answer.
	if (candidate.kind === "safety" && candidate.latchKey) {
		const lastAlertMs = acknowledgedHazards.get(candidate.latchKey);
		if (lastAlertMs && nowMs - lastAlertMs < SAME_HAZARD_SILENCE_MS) {
			addLog(`SKIP [safety] 已告警同一危险，避免打断绕行指导 · ${spokenText(candidate)}`, "drop");
			return;
		}
	}

	// 1.5 Protect user while speaking: only "halt" may interrupt the microphone; "caution"/"ambient" wait in queue.
	if (isListening && !(candidate.kind === "safety" && candidate.severity !== "caution")) {
		arbiterState = { ...arbiterState, pending: [...arbiterState.pending, candidate] };
		updateHeader();
		addLog(`QUEUE [${candidate.kind}] 用户正在说话，延后播报 · ${spokenText(candidate)}`, "drop");
		return;
	}

	const policy = activePolicyEntry().policy;
	const decision = decideUtterance(candidate, arbiterState, nowMs, policy);
	arbiterState = decision.nextState;

	// 2. Break interrupt-replay loop: when safety preempts an old task answer, drop the stale answer
	// instead of endlessly re-queueing and repeating it after the warning.
	if (decision.action === "replace" && candidate.kind === "safety" && decision.preemptedId) {
		preemptedTaskNeedsCue = true;
		arbiterState = {
			...arbiterState,
			pending: arbiterState.pending.filter((u) => u.id !== decision.preemptedId),
		};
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
			if (candidate.latchKey) acknowledgedHazards.set(candidate.latchKey, nowMs);
			lastActiveHazardText = candidate.text;
			if (candidate.severity !== "caution") lastHaltAtMs = nowMs;
		}
		if (decision.action === "replace") stopNativeOrWebTts();
		if (decision.speak) speakUtterance(decision.speak);
	}
}

// Camera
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
		addLog("后置摄像头已开启（纯端侧模式）");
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

async function callQwenVision(promptText, base64Jpeg) {
	if (!config.apiKey.trim()) {
		throw new Error("请先在「设置」页填写 Qwen API Key");
	}
	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const content = [{ type: "text", text: promptText }];
	if (base64Jpeg) {
		content.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } });
	}
	const resp = await fetch(url, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey.trim()}`,
		},
		body: JSON.stringify({
			model: config.model.trim() || "qwen-vl-plus",
			messages: [{ role: "user", content }],
			temperature: 0,
			max_tokens: 260,
		}),
		signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(8000) : undefined,
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		throw new Error(data?.error?.message || `HTTP ${resp.status}`);
	}
	return data?.choices?.[0]?.message?.content || "";
}

async function runHazardOnce() {
	if (hazardBusy || !cameraStream) return;
	const b64 = captureFrameBase64();
	if (!b64) return;
	hazardBusy = true;
	try {
		const raw = await callQwenVision(HAZARD_PROMPT, b64);
		const jsonMatch = raw.match(/\{[\s\S]*\}/);
		const assessment = parseHazardReply(jsonMatch ? jsonMatch[0] : raw, [`frame-${Date.now()}`]);
		const utterance = hazardToUtterance(assessment, Date.now());
		if (utterance) {
			consecutiveClearCount = 0;
			submitCandidate(utterance);
		} else {
			// Hysteresis: require 2 consecutive "clear" verdicts before resetting acknowledged hazards.
			consecutiveClearCount += 1;
			if (consecutiveClearCount >= CLEAR_HYSTERESIS_COUNT) {
				acknowledgedHazards.clear();
				lastActiveHazardText = "";
			}
			addLog(`危险巡检：前方安全 (clear ×${consecutiveClearCount})`);
		}
	} catch (err) {
		addLog(`危险巡检失败：${err.message}`, "drop");
	} finally {
		hazardBusy = false;
	}
}

function stopHazardLoop() {
	if (hazardTimer) {
		clearInterval(hazardTimer);
		hazardTimer = null;
	}
	btnHazardLoop.textContent = "开启危险巡检";
	btnHazardLoop.className = "btn-secondary";
}

function toggleHazardLoop() {
	if (hazardTimer) {
		stopHazardLoop();
		addLog("已停止定时危险巡检");
		return;
	}
	if (!config.apiKey.trim()) {
		addLog("请先在「设置」页填写 API Key 再开启巡检", "drop");
		return;
	}
	const sec = Math.max(2, Number(config.intervalSec) || 4);
	btnHazardLoop.textContent = `巡检中 (${sec}s)`;
	btnHazardLoop.className = "btn-danger";
	addLog(`开启危险巡检，每 ${sec} 秒检查一次`);
	void runHazardOnce();
	hazardTimer = setInterval(runHazardOnce, sec * 1000);
}

async function callQwenChat(userText, base64Jpeg) {
	if (!config.apiKey.trim()) {
		throw new Error("请先在「设置」页填写 Qwen API Key");
	}
	const url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
	const hazardCtx = lastActiveHazardText
		? `\n[当前状态：系统刚刚提醒过危险「${lastActiveHazardText}」，用户已停下，请结合画面优先给出安全绕行建议。]`
		: "";
	const camCtx = base64Jpeg ? "" : "\n[注意：当前未开启摄像头，你看不到实时画面，如用户问眼前有什么请提醒他先开启摄像头。]";
	const messages = [
		{ role: "system", content: COMPANION_SYSTEM_PROMPT + hazardCtx + camCtx },
		...conversationHistory.slice(-(MAX_HISTORY_TURNS * 2)),
	];
	const userContent = [{ type: "text", text: userText }];
	if (base64Jpeg) {
		userContent.push({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${base64Jpeg}` } });
	}
	messages.push({ role: "user", content: userContent });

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
	const reply = (data?.choices?.[0]?.message?.content || "").trim();
	if (reply) {
		conversationHistory.push({ role: "user", content: userText });
		conversationHistory.push({ role: "assistant", content: reply });
		while (conversationHistory.length > MAX_HISTORY_TURNS * 2) conversationHistory.shift();
	}
	return reply;
}

async function handleUserAsk(overrideText = "") {
	const q = (overrideText || askInput.value).trim();
	if (!q) return;
	if (!overrideText) askInput.value = "";
	const askStartedAtMs = Date.now();
	const b64 = captureFrameBase64();
	addLog(`我说：${q}`);
	try {
		const answer = await callQwenChat(q, b64);
		// Discard stale answers if a new "halt" danger was alerted while the model was thinking.
		if (lastHaltAtMs > askStartedAtMs) {
			addLog(`DROP [task] 丢弃危险发生前的过时回答，避免误导`, "drop");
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

function startVoiceAsk() {
	startListeningOnce();
}

function handleReadText() {
	triggerHaptic("tap");
	void handleUserAsk("请帮我念一下眼前画面里最重要的文字、牌子或标识，如果没有文字就直说没有。");
}

// Offline Drills
function stopAllPlayback() {
	drillTimers.forEach(clearTimeout);
	drillTimers = [];
	currentSpeakToken++;
	stopNativeOrWebTts();
	arbiterState = createArbiterState();
	acknowledgedHazards.clear();
	lastActiveHazardText = "";
	preemptedTaskNeedsCue = false;
	speechKindTag.textContent = "待机";
	speechKindTag.className = "tag";
	speechText.textContent = "已停止播报并清空队列";
	updateHeader();
}

function drillPreempt() {
	stopAllPlayback();
	addLog("▶ 启动演练：长回答中途来危险");
	submitCandidate({
		id: `drill-a1-${Date.now()}`,
		kind: "task",
		text: "你面前是一条宽敞的走廊，左侧有三扇办公室门，右侧是落地玻璃窗，尽头有一台饮水机。",
		createdAtMs: Date.now(),
		ttlMs: 25000,
		source: "request",
	});
	drillTimers.push(setTimeout(() => {
		submitCandidate({
			id: `drill-h1-${Date.now()}`,
			kind: "safety",
			text: "停下，前面有向下台阶！",
			createdAtMs: Date.now(),
			ttlMs: 6000,
			source: "hazard",
			latchKey: "hazard:step",
		});
	}, 1800));
}

function drillFlood() {
	stopAllPlayback();
	addLog("▶ 启动演练：2 秒内 5 条危险洪峰");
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
				text: item.text,
				createdAtMs: Date.now(),
				ttlMs: 4000,
				source: "hazard",
				latchKey: item.key,
			});
		}, item.t));
	});
}

function drillFollowUp() {
	stopAllPlayback();
	addLog("▶ 启动演练：用户 2 秒内连续追问");
	submitCandidate({
		id: `fu-1-${Date.now()}`,
		kind: "task",
		text: "你面前是客厅，左边是沙发和茶几。",
		createdAtMs: Date.now(),
		ttlMs: 15000,
		source: "request",
	});
	drillTimers.push(setTimeout(() => {
		submitCandidate({
			id: `fu-2-${Date.now()}`,
			kind: "task",
			text: "茶几上放着一个白色水杯和一副眼镜。",
			createdAtMs: Date.now(),
			ttlMs: 15000,
			source: "request",
		});
	}, 1500));
}

// Tabs & Settings
document.querySelectorAll(".tab-btn").forEach((btn) => {
	btn.addEventListener("click", () => {
		document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
		document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
		btn.classList.add("active");
		$(btn.dataset.tab).classList.add("active");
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

btnMute.addEventListener("click", () => {
	muted = !muted;
	btnMute.textContent = muted ? "🔇 已静音" : "🔊 语音开";
	if (muted) stopNativeOrWebTts();
});

btnCamera.addEventListener("click", toggleCamera);
btnHazardLoop.addEventListener("click", toggleHazardLoop);
btnVoiceCall.addEventListener("click", toggleVoiceCall);
btnReadText.addEventListener("click", handleReadText);
btnSendAsk.addEventListener("click", () => void handleUserAsk());
askInput.addEventListener("keydown", (e) => { if (e.key === "Enter") void handleUserAsk(); });
btnVoiceAsk.addEventListener("click", startVoiceAsk);
btnClearLog.addEventListener("click", () => { logList.innerHTML = ""; });

$("btnDrillPreempt").addEventListener("click", drillPreempt);
$("btnDrillFlood").addEventListener("click", drillFlood);
$("btnDrillFollowUp").addEventListener("click", drillFollowUp);
$("btnDrillStop").addEventListener("click", stopAllPlayback);

updateHeader();
addLog("先声 Warnfirst 独立端侧 App 已就绪");

if ("serviceWorker" in navigator) {
	navigator.serviceWorker.register("./sw.js").catch(() => {});
}
