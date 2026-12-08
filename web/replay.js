/**
 * Read-only session replay.
 *
 * Everything shown here was already recorded by the trial server. The page never
 * posts to /api/*, so reviewing a session cannot change the recording that the
 * hazard and arbiter numbers are computed from.
 */
const TOKEN_KEY = "vlm-token";
const FRAME_CACHE_LIMIT = 60;
/** Largest delay between two frames during playback, so a 30s gap is not a 30s wait. */
const PLAYBACK_MAX_DELAY_MS = 1500;
const PLAYBACK_MIN_DELAY_MS = 80;

const EVENT_LABELS = {
  task_started: "任务开始",
  task_stopped: "任务结束",
  watch_started: "关注开始",
  watch_stopped: "关注结束",
  scene_recorded: "场景记录",
  scene_changed: "场景变化",
  hazard_checked: "危险检测",
  hazard_detected: "危险检出",
  arbiter_decision: "仲裁决策",
  answer: "回答",
  speech_skipped: "未播报",
  activity_recording_started: "录制开始",
  activity_recording_completed: "录制结束",
  activity_recording_analyzed: "录制分析",
  feedback_saved: "人工标注",
};

const state = {
  token: sessionStorage.getItem(TOKEN_KEY),
  sessions: [],
  sessionId: null,
  events: [],
  frames: [],
  startMs: 0,
  frameIndex: 0,
  playing: false,
  timer: null,
  frameCache: new Map(),
  currentFramePath: null,
};

const $ = (id) => document.getElementById(id);

function setStatus(element, text, error = false) {
  element.textContent = text;
  element.classList.toggle("error", Boolean(error));
}

function signOut(message) {
  state.token = null;
  sessionStorage.removeItem(TOKEN_KEY);
  $("replay-app").hidden = true;
  $("replay-login").hidden = false;
  setStatus($("login-status"), message || "请重新输入口令", true);
}

async function api(path) {
  const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
  const response = await fetch(path, { headers });
  if (response.status === 401) {
    signOut("会话已过期，请重新输入口令");
    throw new Error("会话已过期，请重新输入口令");
  }
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `请求失败 (${response.status})`);
  return result;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function formatClock(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "--";
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatOffset(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  return `+${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

function formatTimestamp(value) {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? "时间未知" : `${formatClock(ms)}（${formatOffset(ms - state.startMs)}）`;
}

function eventLabel(type) {
  return EVENT_LABELS[type] || type;
}

function eventTone(event) {
  const severity = event.details && typeof event.details.severity === "string" ? event.details.severity : null;
  if (severity === "halt" || event.type.includes("hazard")) return "safety";
  if (severity === "caution") return "caution";
  if (event.type.includes("stopped") || event.type.includes("completed") || event.type === "answer") return "status";
  return "info";
}

function summarizeDetails(event) {
  const details = event.details || {};
  for (const key of ["text", "answer", "response", "summary", "label", "decision", "reason", "severity", "kind", "status"]) {
    const value = details[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const json = JSON.stringify(details);
  return json && json !== "{}" ? json.slice(0, 180) : "";
}

// --- login and session list ---

async function login() {
  const button = $("login-button");
  button.disabled = true;
  setStatus($("login-status"), "正在验证…");
  try {
    const response = await fetch("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ passcode: $("passcode").value }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || `登录失败 (${response.status})`);
    state.token = result.token;
    sessionStorage.setItem(TOKEN_KEY, state.token);
    // Keep the live page resumable: /vlm needs both keys to skip its login panel.
    if (result.sessionId) sessionStorage.setItem("vlm-session", result.sessionId);
    $("passcode").value = "";
    showApp();
    await loadSessions();
  } catch (error) {
    setStatus($("login-status"), error.message, true);
  } finally { button.disabled = false; }
}

function showApp() {
  $("replay-login").hidden = true;
  $("replay-app").hidden = false;
}

function renderSessions() {
  const list = $("session-list");
  list.textContent = "";
  if (!state.sessions.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "还没有录制的会话。";
    list.append(item);
    return;
  }
  for (const session of state.sessions) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.sessionId = session.sessionId;
    button.setAttribute("aria-current", String(session.sessionId === state.sessionId));
    const id = document.createElement("span");
    id.className = "sid";
    id.textContent = session.sessionId;
    const meta = document.createElement("span");
    meta.className = "smeta";
    const when = session.lastActivity ? new Date(session.lastActivity).toLocaleString() : "时间未知";
    meta.textContent = `${when} · ${session.eventCount} 事件 · ${session.frameCount} 帧`;
    button.append(id, meta);
    button.addEventListener("click", () => void openSession(session.sessionId));
    item.append(button);
    list.append(item);
  }
}

async function loadSessions() {
  setStatus($("session-list-status"), "正在读取会话列表…");
  try {
    const result = await api("/api/sessions");
    state.sessions = Array.isArray(result.sessions) ? result.sessions : [];
    renderSessions();
    setStatus($("session-list-status"), state.sessions.length ? "" : "尚未录制任何会话。");
  } catch (error) {
    setStatus($("session-list-status"), error.message, true);
  }
}

// --- session viewer ---

function releaseFrameCache() {
  for (const url of state.frameCache.values()) URL.revokeObjectURL(url);
  state.frameCache.clear();
  state.currentFramePath = null;
  $("frame-image").removeAttribute("src");
}

async function openSession(sessionId) {
  stopPlayback();
  if (state.sessionId !== sessionId) releaseFrameCache();
  state.sessionId = sessionId;
  $("viewer-empty").hidden = true;
  $("viewer").hidden = false;
  $("session-title").textContent = sessionId;
  $("session-meta").textContent = "正在读取…";
  try {
    const result = await api(`/api/sessions/${encodeURIComponent(sessionId)}/events`);
    const session = result.session || {};
    state.events = Array.isArray(result.events) ? result.events : [];
    state.frames = Array.isArray(result.frames) ? result.frames : [];
    state.startMs = computeStartMs(session, state.events, state.frames);

    const model = session.model || "未知模型";
    const profile = session.profile || "未知配置";
    $("session-meta").textContent = `${profile} · ${model} · ${state.events.length} 事件 · ${state.frames.length} 帧`;
    const warnings = [];
    if (result.truncated && (result.truncated.events || result.truncated.frames)) warnings.push("记录较长，只显示最后 3000 条");
    if (result.invalid && (result.invalid.events || result.invalid.frames)) warnings.push(`有 ${result.invalid.events + result.invalid.frames} 行无法解析（已跳过，未静默丢弃）`);
    setStatus($("viewer-warnings"), warnings.join(" · "));

    renderTimeline();
    renderFrames();
    renderSessions();
  } catch (error) {
    setStatus($("viewer-warnings"), error.message, true);
  }
}

function computeStartMs(session, events, frames) {
  const candidates = [];
  if (session.createdAt) candidates.push(Date.parse(session.createdAt));
  if (events[0] && events[0].timestamp) candidates.push(Date.parse(events[0].timestamp));
  if (frames.length) candidates.push(frames[0].timestampMs);
  const valid = candidates.filter((value) => Number.isFinite(value));
  return valid.length ? Math.min(...valid) : 0;
}

function renderFrames() {
  const scrubber = $("scrubber");
  const image = $("frame-image");
  const placeholder = $("frame-placeholder");
  scrubber.max = String(Math.max(0, state.frames.length - 1));
  scrubber.value = "0";
  $("play-button").disabled = state.frames.length < 2;
  if (!state.frames.length) {
    image.hidden = true;
    placeholder.hidden = false;
    placeholder.textContent = "该会话没有连续帧（只有事件）。";
    $("frame-clock").textContent = "--";
    $("frame-counter").textContent = "0 / 0";
    state.frameIndex = 0;
    return;
  }
  placeholder.hidden = false;
  placeholder.textContent = "正在载入第一帧…";
  showFrame(0);
}

function renderTimeline() {
  const timeline = $("timeline");
  timeline.textContent = "";
  if (!state.events.length) {
    const item = document.createElement("li");
    item.className = "empty";
    item.textContent = "该会话没有事件记录。";
    timeline.append(item);
    return;
  }
  for (const event of state.events) {
    const item = document.createElement("li");
    item.dataset.tone = eventTone(event);
    item.tabIndex = 0;
    const stamp = document.createElement("span");
    stamp.className = "tstamp";
    const ms = event.timestamp ? Date.parse(event.timestamp) : NaN;
    stamp.textContent = event.timestamp ? formatTimestamp(event.timestamp) : "无时间戳";
    const dot = document.createElement("span");
    dot.className = "dot";
    const body = document.createElement("div");
    body.className = "body";
    const label = document.createElement("div");
    label.className = "label";
    label.textContent = eventLabel(event.type);
    const detail = document.createElement("div");
    detail.className = "detail";
    detail.textContent = summarizeDetails(event);
    body.append(label);
    if (detail.textContent) body.append(detail);
    if (event.goal) {
      const goal = document.createElement("div");
      goal.className = "goal";
      goal.textContent = `目标：${event.goal}`;
      body.append(goal);
    }
    item.append(stamp, dot, body);
    const jump = () => {
      if (!Number.isFinite(ms)) return;
      stopPlayback();
      showFrame(nearestFrameIndex(ms));
    };
    item.addEventListener("click", jump);
    item.addEventListener("keydown", (keyboardEvent) => {
      if (keyboardEvent.key === "Enter" || keyboardEvent.key === " ") { keyboardEvent.preventDefault(); jump(); }
    });
    timeline.append(item);
  }
}

function nearestFrameIndex(atMs) {
  let best = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  state.frames.forEach((frame, index) => {
    const distance = Math.abs(frame.timestampMs - atMs);
    if (distance < bestDistance) { best = index; bestDistance = distance; }
  });
  return best;
}

async function loadFrame(frame) {
  const image = $("frame-image");
  const placeholder = $("frame-placeholder");
  const cached = state.frameCache.get(frame.path);
  if (cached) {
    if (state.currentFramePath !== frame.path) image.src = cached;
    state.currentFramePath = frame.path;
    image.hidden = false;
    placeholder.hidden = true;
    return;
  }
  try {
    const response = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/frame/${encodeURIComponent(frame.path)}`, {
      headers: { Authorization: `Bearer ${state.token}` },
    });
    if (response.status === 401) { signOut("会话已过期，请重新输入口令"); return; }
    if (!response.ok) throw new Error(`帧读取失败 (${response.status})`);
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    state.frameCache.set(frame.path, url);
    if (state.frameCache.size > FRAME_CACHE_LIMIT) {
      const oldest = state.frameCache.keys().next().value;
      if (oldest) { URL.revokeObjectURL(state.frameCache.get(oldest)); state.frameCache.delete(oldest); }
    }
    image.src = url;
    state.currentFramePath = frame.path;
    image.hidden = false;
    placeholder.hidden = true;
  } catch (error) {
    placeholder.hidden = false;
    placeholder.textContent = error.message;
  }
}

function showFrame(index) {
  if (!state.frames.length) return;
  const clamped = Math.max(0, Math.min(state.frames.length - 1, index));
  state.frameIndex = clamped;
  const frame = state.frames[clamped];
  $("scrubber").value = String(clamped);
  $("frame-clock").textContent = `${formatClock(frame.timestampMs)}（${formatOffset(frame.timestampMs - state.startMs)}）`;
  $("frame-counter").textContent = `${clamped + 1} / ${state.frames.length}`;
  void loadFrame(frame);
  highlightNearestEvent(frame.timestampMs);
}

function highlightNearestEvent(atMs) {
  const items = $("timeline").querySelectorAll("li[data-tone]");
  items.forEach((item) => item.removeAttribute("aria-current"));
  if (!state.events.length) return;
  let best = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  state.events.forEach((event, index) => {
    if (!event.timestamp) return;
    const distance = Math.abs(Date.parse(event.timestamp) - atMs);
    if (distance < bestDistance) { best = index; bestDistance = distance; }
  });
  const target = items[best];
  if (target) target.setAttribute("aria-current", "true");
}

// --- playback ---

function updatePlayButton() {
  $("play-button").textContent = state.playing ? "⏸ 暂停" : "▶ 播放";
}

function play() {
  if (state.frames.length < 2 || state.playing) return;
  if (state.frameIndex >= state.frames.length - 1) showFrame(0);
  state.playing = true;
  updatePlayButton();
  const step = () => {
    if (!state.playing) return;
    if (state.frameIndex >= state.frames.length - 1) { stopPlayback(); return; }
    const current = state.frames[state.frameIndex];
    const next = state.frames[state.frameIndex + 1];
    const delay = Math.min(PLAYBACK_MAX_DELAY_MS, Math.max(PLAYBACK_MIN_DELAY_MS, next.timestampMs - current.timestampMs));
    state.timer = window.setTimeout(() => {
      showFrame(state.frameIndex + 1);
      step();
    }, delay);
  };
  step();
}

function stopPlayback() {
  state.playing = false;
  if (state.timer) { window.clearTimeout(state.timer); state.timer = null; }
  updatePlayButton();
}

// --- wiring ---

$("login-button").addEventListener("click", () => void login());
$("passcode").addEventListener("keydown", (event) => { if (event.key === "Enter") void login(); });
$("refresh-button").addEventListener("click", () => void loadSessions());
$("play-button").addEventListener("click", () => { if (state.playing) stopPlayback(); else play(); });
$("scrubber").addEventListener("input", () => { stopPlayback(); showFrame(Number($("scrubber").value)); });
window.addEventListener("keydown", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLButtonElement || target instanceof HTMLTextAreaElement) return;
  if (event.key === "ArrowLeft") { stopPlayback(); showFrame(state.frameIndex - 1); }
  else if (event.key === "ArrowRight") { stopPlayback(); showFrame(state.frameIndex + 1); }
  else if (event.key === " ") { event.preventDefault(); if (state.playing) stopPlayback(); else play(); }
});
window.addEventListener("pagehide", () => { stopPlayback(); releaseFrameCache(); });

if (state.token) {
  showApp();
  void loadSessions();
} else {
  $("replay-login").hidden = false;
}
