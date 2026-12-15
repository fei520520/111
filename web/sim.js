/**
 * Scheduling simulator.
 *
 * The server decides (it runs the same arbiter module the phone talks to) and this page only draws
 * the returned moments. That split is deliberate: a visualiser with its own copy of the rules would
 * eventually tell a nicer story than the code does.
 */
const TOKEN_KEY = "vlm-token";
const KIND_LABEL = { safety: "安全", clarify: "澄清", task: "任务", ambient: "环境" };
const EVENT_LABEL = { speak: "开始播", queue: "排队", drop: "丢弃", preempt: "打断", end: "播完" };
const STATE_BADGE = {
  future: "未到",
  waiting: "排队",
  speaking: "播报中",
  done: "已播完",
  interrupted: "被打断",
  expired: "过期丢弃",
  dropped: "冷却丢弃",
  never: "未播",
  late: "迟到",
};
const REASON_LABEL = {
  "channel-idle": "声道空闲，立即播",
  "channel-freed": "上一句播完，接上",
  "preempted-by-higher-priority": "抢占：优先级更高",
  "queued-behind-higher-priority": "排队：正在播更急的",
  "queue-full-evicted-lower-priority": "排队并挤掉更低优先级",
  "queue-full-lowest-priority": "丢弃：队列满且自己优先级最低",
  expired: "丢弃：到达时已过期",
  "cooldown-or-duplicate": "丢弃：冷却或重复",
  // The arbiter now names the rule, so "同一个台阶还在" and "同类说得太快" are countable apart.
  "kind-cooldown": "丢弃：同类冷却（这一类刚说过）",
  "duplicate-text": "丢弃：同一句刚说过",
  "latch-reminder-interval": "丢弃：同一处危险，提醒间隔未到",
  "expired-in-queue": "丢弃：排到过期",
  "resumed-after-preemption": "被打断后重播",
  "merged-safety-flood": "洪峰合并：同句复合预警",
  "queued-while-user-speaking": "排队：用户正在说话",
  "trace-ended": "模拟结束时仍未播出",
  finished: "播完",
};

const state = {
  token: sessionStorage.getItem(TOKEN_KEY),
  meta: null,
  scenario: null,
  timelines: [],
  startMs: 0,
  endMs: 0,
  duration: 1,
  now: 0,
  playing: false,
  speed: 1,
  raf: 0,
  lastTs: 0,
  scrubbing: false,
  rows: [],
  segments: [],
  logs: [],
  nowLines: [],
  matrix: null,
  matrixView: "delay",
};

const $ = (id) => document.getElementById(id);

function setStatus(text, error = false) {
  const el = $("sim-status");
  el.textContent = text;
  el.classList.toggle("error", Boolean(error));
}

async function api(path, init = {}) {
  const headers = { ...(init.headers ?? {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const response = await fetch(path, { ...init, headers });
  const result = await response.json().catch(() => ({}));
  if (response.status === 401) {
    sessionStorage.removeItem(TOKEN_KEY);
    state.token = null;
    $("sim-login").hidden = false;
    throw new Error("会话已过期，请重新输入口令");
  }
  if (!response.ok) throw new Error(result.error || `请求失败 (${response.status})`);
  return result;
}

async function login() {
  const button = $("login-button");
  button.disabled = true;
  $("login-status").textContent = "正在验证…";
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
    if (result.sessionId) sessionStorage.setItem("vlm-session", result.sessionId);
    $("passcode").value = "";
    $("login-status").textContent = "";
    $("sim-login").hidden = true;
    await loadMeta();
  } catch (error) {
    $("login-status").textContent = error.message;
    $("login-status").classList.add("error");
  } finally {
    button.disabled = false;
  }
}

function fillSelect(select, entries) {
  select.textContent = "";
  for (const [value, label] of entries) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
}

async function loadMeta() {
  try {
    const meta = await api("/api/sim/scenarios");
    state.meta = meta;
    fillSelect($("scenario-select"), meta.scenarios.map((item) => [item.id, item.label]));
    fillSelect($("policy-a-select"), meta.policies.map((item) => [item.id, item.label]));
    fillSelect($("policy-b-select"), [["", "不对比"], ...meta.policies.map((item) => [item.id, item.label])]);
    $("scenario-select").value = meta.scenarios.find((item) => item.id === "safety-deadlock")?.id ?? meta.scenarios[0]?.id ?? "";
    $("policy-a-select").value = meta.policies.find((item) => item.id === "safety-guided")?.id ?? meta.policies[0]?.id ?? "";
    $("policy-b-select").value = meta.policies.find((item) => item.id === "safety-first")?.id ?? meta.policies.find((item) => item.id === "fifo")?.id ?? "";
    $("start-delay").value = String(meta.constants?.defaultStartDelayMs ?? 800);
    $("speech-rate").value = String(meta.constants?.defaultSpeechRate ?? 1);
    $("safety-deadline").value = String(meta.constants?.safetyDeadlineMs ?? 2000);
    $("constants").textContent = constantsLine(meta.constants);
    await run();
  } catch (error) {
    setStatus(error.message, true);
  }
}

function constantsLine(constants) {
  if (!constants) return "";
  const ttl = constants.defaultTtlMs ?? {};
  const cooldown = constants.cooldownMs ?? {};
  const seconds = (value) => (typeof value === "number" ? `${value / 1000}s` : "—");
  const rates = Array.isArray(constants.speechRates) ? constants.speechRates.map((rate) => `×${rate}`).join(" / ") : "—";
  return [
    `TTL 安全 ${seconds(ttl.safety)} / 澄清 ${seconds(ttl.clarify)} / 任务 ${seconds(ttl.task)} / 环境 ${seconds(ttl.ambient)}`,
    `同类冷却 ${seconds(cooldown.safety)} / ${seconds(cooldown.clarify)} / ${seconds(cooldown.task)} / ${seconds(cooldown.ambient)}`,
    `持续危险提醒 ${seconds(constants.hazardReminderMs)}`,
    `安全送达上限 ${seconds(constants.safetyDeadlineMs)}`,
    `语速档位 ${rates}`,
    "优先级 安全 < 澄清 < 任务 < 环境",
  ].join(" · ");
}

function policyLabel(id) {
  return state.meta?.policies?.find((item) => item.id === id)?.label ?? id;
}

async function run() {
  const scenario = $("scenario-select").value;
  const primary = $("policy-a-select").value;
  const compare = $("policy-b-select").value;
  const policies = [primary];
  if (compare && compare !== primary) policies.push(compare);
  const delay = Number($("start-delay").value);
  const rate = Number($("speech-rate").value);
  const deadline = Number($("safety-deadline").value);
  $("run-button").disabled = true;
  setStatus("正在运行…");
  try {
    const result = await api("/api/sim/arbiter", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scenario,
        policies,
        startDelayMs: Number.isFinite(delay) ? delay : 800,
        speechRate: Number.isFinite(rate) ? rate : 1,
        safetyDeadlineMs: Number.isFinite(deadline) ? deadline : undefined,
      }),
    });
    state.scenario = result.scenario;
    state.timelines = result.timelines;
    setStatus("");
    build();
    start();
    void refreshMatrix();
  } catch (error) {
    setStatus(error.message, true);
  } finally {
    $("run-button").disabled = false;
  }
}

// --- Matrix: the same scenarios as a grid ------------------------------------
// A single animation answers "what happened here". The grid answers "does it survive a slower
// voice and a later start", which is the question a demo cannot answer by playing one scenario.

function matrixRequest() {
  const view = $("matrix-view").value === "all" ? "all" : "delay";
  const policies = [$("policy-a-select").value];
  const compare = $("policy-b-select").value;
  if (compare && compare !== policies[0]) policies.push(compare);
  const delay = Number($("start-delay").value);
  const rate = Number($("speech-rate").value);
  const deadline = Number($("safety-deadline").value);
  return {
    view,
    body: {
      policies,
      delays: view === "delay" ? [0, 400, 800, 1200, 1600, 2000] : [Number.isFinite(delay) ? delay : 800],
      speechRate: Number.isFinite(rate) ? rate : 1,
      ...(Number.isFinite(deadline) ? { safetyDeadlineMs: deadline } : {}),
      ...(view === "delay" ? { scenarioIds: [$("scenario-select").value] } : {}),
    },
  };
}

async function refreshMatrix() {
  if (!state.meta) return;
  const { view, body } = matrixRequest();
  state.matrixView = view;
  try {
    const matrix = await api("/api/sim/matrix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    state.matrix = matrix;
    renderMatrix();
  } catch (error) {
    $("matrix-summary").textContent = error.message;
    $("matrix-summary").classList.add("error");
  }
}

function matrixCellLabel(cell) {
  if (!cell) return "—";
  const delay = cell.safetyMaxDelayMs === null ? "—" : `${(cell.safetyMaxDelayMs / 1000).toFixed(1)}s`;
  return `丢 ${cell.safetyLost} · 迟 ${cell.safetyLate} · 严 ${cell.safetyLostStrict} · ${delay}`;
}

function matrixCellTone(cell) {
  if (!cell) return "";
  if (cell.safetyLostStrict > 0) return "bad";
  if (cell.safetyLate > 0) return "warn";
  if (cell.safetyMaxDelayMs !== null && cell.safetyMaxDelayMs > hazardTtl()) return "warn";
  return "good";
}

function hazardTtl() {
  const ttl = state.meta?.constants?.defaultTtlMs?.safety;
  return typeof ttl === "number" ? ttl : 4000;
}

function renderMatrix() {
  const matrix = state.matrix;
  const table = $("matrix-table");
  table.textContent = "";
  const summary = $("matrix-summary");
  summary.classList.remove("error");
  if (!matrix) return;

  const tableEl = document.createElement("table");
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const title of matrix.scenarios.length === 1 && state.matrixView === "delay"
    ? ["策略", ...matrix.delays.map((delay) => `${delay}ms`)]
    : ["场景", ...matrix.policies.map((policy) => policyLabel(policy.id))]) {
    const th = document.createElement("th");
    th.textContent = title;
    headRow.append(th);
  }
  thead.append(headRow);

  const tbody = document.createElement("tbody");
  if (state.matrixView === "delay") {
    for (const policy of matrix.policies) {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.textContent = policyLabel(policy.id);
      th.scope = "row";
      tr.append(th);
      for (const delay of matrix.delays) {
        const cell = matrix.cells.find((item) => item.policy === policy.id && item.startDelayMs === delay);
        const td = document.createElement("td");
        td.dataset.tone = matrixCellTone(cell);
        td.textContent = matrixCellLabel(cell);
        tr.append(td);
      }
      tbody.append(tr);
    }
  } else {
    for (const scenario of matrix.scenarios) {
      const tr = document.createElement("tr");
      const th = document.createElement("th");
      th.textContent = scenario.label;
      th.scope = "row";
      tr.append(th);
      for (const policy of matrix.policies) {
        const cell = matrix.cells.find((item) => item.policy === policy.id && item.scenarioId === scenario.id);
        const td = document.createElement("td");
        td.dataset.tone = matrixCellTone(cell);
        td.textContent = matrixCellLabel(cell);
        tr.append(td);
      }
      tbody.append(tr);
    }
  }
  tableEl.append(thead, tbody);
  table.append(tableEl);

  const bounds = matrix.policies
    .map((policy) => {
      const aggregate = matrix.aggregate.find((item) => item.policy === policy.id);
      if (!aggregate) return null;
      return `${policyLabel(policy.id)}：未送达 ${aggregate.safetyUndelivered}（未播 ${aggregate.safetyLostStrict} / 迟到 ${aggregate.safetyLate}）、打断 ${aggregate.preemptions}、最坏安全延迟 ${aggregate.worstSafetyDelayMs === null ? "—" : `${(aggregate.worstSafetyDelayMs / 1000).toFixed(1)}s`}`;
    })
    .filter(Boolean);
  const worst = matrix.aggregate.reduce((max, item) => (item.worstSafetyDelayMs !== null && item.worstSafetyDelayMs > (max ?? -1) ? item.worstSafetyDelayMs : max), null);
  summary.textContent = bounds.join("　｜　");
  if (worst !== null && worst > hazardTtl()) {
    summary.dataset.tone = "warn";
    summary.textContent += `。注意：安全行虽然没丢，但最慢一次在检出后 ${(worst / 1000).toFixed(1)} 秒才出声，已经超过安全候选 ${(hazardTtl() / 1000).toFixed(0)} 秒的 TTL——按步速算，用户这时已经走过约 ${Math.round((worst / 1000) * 1.3)} 米。`;
  } else {
    delete summary.dataset.tone;
  }
}

function toCsv(matrix) {
  const header = ["scenario", "policy", "startDelayMs", "speechRate", "safetyDeadlineMs", "safetyArrivals", "safetySpoken", "safetyInTime", "safetyLate", "safetyLost", "safetyLostStrict", "safetyUndelivered", "safetyMaxDelayMs", "preemptions", "spokenTotal", "arrivalsTotal"];
  const rows = matrix.cells.map((cell) => [
    cell.scenarioId, cell.policy, cell.startDelayMs, cell.speechRate, cell.safetyDeadlineMs,
    cell.safetyArrivals, cell.safetySpoken, cell.safetyInTime, cell.safetyLate,
    cell.safetyLost, cell.safetyLostStrict, cell.safetyUndelivered,
    cell.safetyMaxDelayMs ?? "", cell.preemptions, cell.spokenTotal, cell.arrivalsTotal,
  ]);
  return [header, ...rows].map((row) => row.join(",")).join("\n");
}

function downloadCsv() {
  if (!state.matrix) return;
  const blob = new Blob([`${toCsv(state.matrix)}\n`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `sim-matrix-${state.matrix.speechRate}x-${Date.now()}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function sum(record) {
  return Object.values(record ?? {}).reduce((total, value) => total + (typeof value === "number" ? value : 0), 0);
}

function fmtMs(value) {
  return typeof value === "number" && Number.isFinite(value) ? `${(value / 1000).toFixed(1)}s` : "—";
}

function fmtSec(value) {
  return `${Math.max(0, value / 1000).toFixed(1)}s`;
}

function truncate(text, limit) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function pct(ms) {
  const value = ((ms - state.startMs) / state.duration) * 100;
  return Math.max(0, Math.min(100, value));
}

function ticks() {
  const steps = [250, 500, 1000, 2000, 2500, 5000, 10000, 15000, 20000];
  const step = steps.find((candidate) => state.duration / candidate <= 9) ?? 30000;
  const out = [];
  for (let at = 0; at <= state.duration; at += step) out.push(at);
  return out;
}

function playhead() {
  const line = document.createElement("span");
  line.className = "playhead";
  return line;
}

function chip(text, tone) {
  const el = document.createElement("span");
  el.className = "chip";
  if (tone) el.dataset.tone = tone;
  el.textContent = text;
  return el;
}

function build() {
  state.rows = [];
  state.segments = [];
  state.logs = [];
  state.nowLines = [];
  stop();

  $("scenario-desc").textContent = state.scenario?.description ?? "";
  const arrivals = state.timelines.flatMap((timeline) => timeline.utterances.map((item) => item.arrivalMs));
  const ends = state.timelines.map((timeline) => timeline.endsAtMs);
  state.startMs = arrivals.length ? Math.min(...arrivals) : 0;
  state.endMs = (ends.length ? Math.max(...ends) : state.startMs + 1000) + 400;
  state.duration = Math.max(1, state.endMs - state.startMs);
  state.now = state.startMs;

  const tracks = $("tracks");
  tracks.textContent = "";
  tracks.dataset.count = String(state.timelines.length);
  state.timelines.forEach((timeline, index) => tracks.append(buildPanel(timeline, index)));

  renderVerdict();
  update();
}

function buildPanel(timeline, panelIndex) {
  const panel = document.createElement("article");
  panel.className = "panel timeline-panel";

  const head = document.createElement("div");
  head.className = "panel-head";
  const title = document.createElement("h2");
  title.textContent = policyLabel(timeline.policy);
  const chips = document.createElement("div");
  chips.className = "chips";
  const lost = timeline.summary.safetyLost;
  const strict = timeline.summary.safetyLostStrict;
  const late = timeline.summary.safetyLate;
  const undelivered = timeline.summary.safetyUndelivered;
  chips.append(chip(`安全未送达 ${undelivered}`, undelivered > 0 ? "bad" : "good"));
  chips.append(chip(strict === lost ? `未播 ${lost}` : `未播 ${strict}（宽松 ${lost}）`, strict > 0 ? "warn" : "good"));
  chips.append(chip(`迟到 ${late}`, late > 0 ? "warn" : "good"));
  chips.append(chip(`打断 ${timeline.summary.preemptions}`));
  chips.append(chip(`安全最大延迟 ${fmtMs(timeline.summary.safetyMaxDelayMs)}`));
  chips.append(chip(`播报 ${sum(timeline.summary.spoken)}/${sum(timeline.summary.arrivals)}`));
  head.append(title, chips);

  const axis = document.createElement("div");
  axis.className = "axis";
  axis.append(playhead());
  for (const tick of ticks()) {
    const label = document.createElement("span");
    label.className = "tick";
    label.style.left = `${pct(state.startMs + tick)}%`;
    label.textContent = tick % 1000 === 0 ? `${tick / 1000}s` : `${(tick / 1000).toFixed(1)}s`;
    axis.append(label);
  }

  const channelRow = document.createElement("div");
  channelRow.className = "lane-row channel-row";
  const channelLabel = document.createElement("span");
  channelLabel.className = "lane-label";
  channelLabel.textContent = "声道";
  const channelLane = document.createElement("div");
  channelLane.className = "lane channel-lane";
  for (const segment of timeline.channel) {
    const bar = document.createElement("span");
    bar.className = "seg";
    bar.dataset.kind = segment.kind;
    bar.dataset.from = String(segment.fromMs);
    bar.dataset.to = String(segment.toMs);
    if (segment.cutShort) bar.classList.add("is-cut");
    bar.style.left = `${pct(segment.fromMs)}%`;
    bar.style.width = `${Math.max(0.4, pct(segment.toMs) - pct(segment.fromMs))}%`;
    const item = timeline.utterances.find((row) => row.id === segment.id);
    bar.title = `${KIND_LABEL[segment.kind]}：${item ? item.text : segment.id}`;
    channelLane.append(bar);
    state.segments.push(bar);
  }
  channelLane.append(playhead());
  channelRow.append(channelLabel, channelLane);

  const nowLine = document.createElement("p");
  nowLine.className = "now-line";
  nowLine.textContent = "声道空闲";
  state.nowLines.push({ el: nowLine, timeline, panelIndex });

  const rows = document.createElement("div");
  rows.className = "rows";
  const ordered = [...timeline.utterances].sort((a, b) => a.arrivalMs - b.arrivalMs || a.id.localeCompare(b.id));
  for (const item of ordered) rows.append(buildRow(item, timeline, panelIndex));

  const log = document.createElement("div");
  log.className = "log";
  for (const event of timeline.events) {
    const line = document.createElement("div");
    line.className = "log-item";
    line.dataset.kind = event.kind;
    const time = document.createElement("span");
    time.className = "log-time";
    time.textContent = fmtSec(event.atMs - state.startMs);
    const body = document.createElement("span");
    body.className = "log-body";
    const what = document.createElement("b");
    what.textContent = `${EVENT_LABEL[event.type] ?? event.type} ${KIND_LABEL[event.kind] ?? event.kind}`;
    const why = document.createElement("span");
    why.textContent = REASON_LABEL[event.detail] ?? event.detail;
    body.append(what, document.createTextNode(" · "), why);
    if (event.queueDepth > 0) {
      const queue = document.createElement("span");
      queue.className = "log-queue";
      queue.textContent = ` · 队列 ${event.queueDepth}`;
      body.append(queue);
    }
    line.append(time, body);
    log.append(line);
    state.logs.push({ el: line, at: event.atMs });
  }
  const logTitle = document.createElement("h3");
  logTitle.className = "log-title";
  logTitle.textContent = "决策记录";
  const logWrap = document.createElement("div");
  logWrap.className = "log-wrap";
  logWrap.append(logTitle, log);

  panel.append(head, axis, channelRow, nowLine, rows, logWrap);
  return panel;
}

function buildRow(item, timeline, panelIndex) {
  const row = document.createElement("div");
  row.className = "row";
  row.dataset.kind = item.kind;

  const label = document.createElement("div");
  label.className = "row-label";
  const dot = document.createElement("i");
  dot.className = "dot";
  const kind = document.createElement("b");
  kind.textContent = KIND_LABEL[item.kind] ?? item.kind;
  const text = document.createElement("span");
  text.className = "row-text";
  text.textContent = truncate(item.text, 13);
  text.title = item.text;
  label.append(dot, kind, text);

  const lane = document.createElement("div");
  lane.className = "lane";

  const ttl = document.createElement("span");
  ttl.className = "ttl";
  ttl.style.left = `${pct(item.arrivalMs)}%`;
  ttl.style.width = `${Math.max(0.3, pct(item.ttlEndMs) - pct(item.arrivalMs))}%`;
  ttl.title = `这条候选在 ${fmtMs(item.ttlEndMs - item.arrivalMs)} 后过期`;
  lane.append(ttl);

  const segments = timeline.channel.filter((segment) => segment.id === item.id);
  const firstAudible = segments.length ? segments[0].audibleFromMs : null;
  if (firstAudible !== null && firstAudible > item.arrivalMs) {
    const lag = firstAudible - item.arrivalMs;
    const deadline = timeline.summary?.safetyDeadlineMs;
    const late = item.kind === "safety" && typeof deadline === "number" && lag > deadline;
    const wait = document.createElement("span");
    wait.className = late ? "wait is-late" : "wait";
    wait.style.left = `${pct(item.arrivalMs)}%`;
    wait.style.width = `${Math.max(0.3, pct(firstAudible) - pct(item.arrivalMs))}%`;
    wait.title = late ? `等了 ${fmtMs(lag)}，超过安全送达上限 ${fmtMs(deadline)}` : `等了 ${fmtMs(lag)}`;
    lane.append(wait);
  }

  for (const segment of segments) {
    const bar = document.createElement("span");
    bar.className = "speech";
    bar.dataset.kind = item.kind;
    if (segment.cutShort) bar.classList.add("is-cut");
    bar.style.left = `${pct(segment.audibleFromMs)}%`;
    bar.style.width = `${Math.max(0.5, pct(segment.audibleToMs) - pct(segment.audibleFromMs))}%`;
    bar.title = segment.cutShort ? "播到一半被打断" : "播完";
    lane.append(bar);
  }

  if (item.outcome.startsWith("dropped") || item.outcome === "never-spoken") {
    const mark = document.createElement("span");
    mark.className = "mark";
    mark.style.left = `${pct(item.endMs ?? item.arrivalMs)}%`;
    mark.textContent = "✕";
    mark.title = REASON_LABEL[item.reasonDetail ?? item.reason] ?? item.reasonDetail ?? item.reason;
    lane.append(mark);
  }

  lane.append(playhead());

  const badge = document.createElement("span");
  badge.className = "badge";
  badge.textContent = STATE_BADGE.future;

  row.append(label, lane, badge);
  state.rows.push({ el: row, badge, item, segments, panelIndex });
  return row;
}

function stateOf(item, segments, now) {
  if (now < item.arrivalMs) return "future";
  if (segments.some((segment) => now >= segment.audibleFromMs && now < segment.audibleToMs)) return "speaking";
  if (item.outcome === "dropped-expired") return now >= (item.endMs ?? item.arrivalMs) ? "expired" : "waiting";
  if (item.outcome === "dropped-cooldown") return "dropped";
  if (item.outcome === "never-spoken") return now >= item.ttlEndMs ? "never" : "waiting";
  if (item.outcome === "interrupted") {
    const heard = segments[0];
    return heard && now < heard.audibleFromMs ? "waiting" : "interrupted";
  }
  const last = segments[segments.length - 1];
  return last && now >= last.audibleToMs ? "done" : "waiting";
}

function renderVerdict() {
  const el = $("verdict");
  const [primary, compare] = state.timelines;
  if (!compare) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.dataset.tone = compare.summary.safetyUndelivered > primary.summary.safetyUndelivered ? "good" : "neutral";
  const line = (timeline) => `${policyLabel(timeline.policy)}：安全未送达 ${timeline.summary.safetyUndelivered}（未播 ${timeline.summary.safetyLostStrict} / 迟到 ${timeline.summary.safetyLate}，上限 ${fmtMs(timeline.summary.safetyDeadlineMs)}）、最大安全延迟 ${fmtMs(timeline.summary.safetyMaxDelayMs)}、打断 ${timeline.summary.preemptions}`;
  el.textContent = [line(primary), line(compare)].join("　｜　");
}

function update() {
  const percent = pct(state.now);
  document.documentElement.style.setProperty("--now", percent.toFixed(3));
  $("clock").textContent = fmtSec(state.now - state.startMs);
  if (!state.scrubbing) $("scrubber").value = String(Math.round(percent * 10));

  const counts = state.timelines.map(() => ({ waiting: 0, dropped: 0 }));
  for (const row of state.rows) {
    const next = stateOf(row.item, row.segments, state.now);
    if (row.el.dataset.state !== next) {
      row.el.dataset.state = next;
      row.badge.textContent = STATE_BADGE[next];
    }
    const bucket = counts[row.panelIndex];
    if (!bucket) continue;
    if (next === "waiting") bucket.waiting += 1;
    else if (next === "expired" || next === "dropped" || next === "never") bucket.dropped += 1;
  }
  for (const line of state.nowLines) {
    const active = line.timeline.channel.find((segment) => state.now >= segment.audibleFromMs && state.now < segment.audibleToMs);
    const item = active ? line.timeline.utterances.find((row) => row.id === active.id) : null;
    const bucket = counts[line.panelIndex] ?? { waiting: 0, dropped: 0 };
    line.el.dataset.state = active ? "speaking" : "idle";
    line.el.textContent = active && item
      ? `正在播：${KIND_LABEL[active.kind]}「${truncate(item.text, 22)}」`
      : `声道空闲${bucket.waiting ? ` · 排队 ${bucket.waiting} 条` : ""}${bucket.dropped ? ` · 已丢弃 ${bucket.dropped} 条` : ""}`;
  }
  for (const segment of state.segments) {
    const from = Number(segment.dataset.from);
    const to = Number(segment.dataset.to);
    segment.classList.toggle("is-live", state.now >= from && state.now < to);
  }
  for (const log of state.logs) log.el.classList.toggle("is-future", log.at > state.now);
  if (state.playing) {
    for (const box of document.querySelectorAll(".log")) box.scrollTop = box.scrollHeight;
  }
}

function start() {
  stop();
  state.now = state.startMs;
  state.playing = true;
  state.lastTs = 0;
  $("play-button").textContent = "⏸ 暂停";
  state.raf = requestAnimationFrame(tick);
}

function stop() {
  state.playing = false;
  if (state.raf) cancelAnimationFrame(state.raf);
  state.raf = 0;
  $("play-button").textContent = "▶ 播放";
}

function tick(timestamp) {
  if (!state.playing) return;
  const delta = state.lastTs ? timestamp - state.lastTs : 0;
  state.lastTs = timestamp;
  state.now = Math.min(state.endMs, state.now + delta * state.speed);
  update();
  if (state.now >= state.endMs) { stop(); return; }
  state.raf = requestAnimationFrame(tick);
}

// --- wiring ---

$("login-button").addEventListener("click", () => void login());
$("passcode").addEventListener("keydown", (event) => { if (event.key === "Enter") void login(); });
$("run-button").addEventListener("click", () => void run());
$("scenario-select").addEventListener("change", () => void run());
$("policy-a-select").addEventListener("change", () => void run());
$("policy-b-select").addEventListener("change", () => void run());
$("speech-rate").addEventListener("change", () => void run());
$("matrix-view").addEventListener("change", () => void refreshMatrix());
$("matrix-run").addEventListener("click", () => void refreshMatrix());
$("matrix-csv").addEventListener("click", () => downloadCsv());
$("play-button").addEventListener("click", () => {
  if (state.playing) { stop(); update(); return; }
  if (!state.timelines.length) return;
  if (state.now >= state.endMs - 1) state.now = state.startMs;
  state.lastTs = 0;
  state.playing = true;
  $("play-button").textContent = "⏸ 暂停";
  state.raf = requestAnimationFrame(tick);
});
$("scrubber").addEventListener("pointerdown", () => { state.scrubbing = true; });
$("scrubber").addEventListener("pointerup", () => { state.scrubbing = false; });
$("scrubber").addEventListener("input", () => {
  stop();
  state.now = state.startMs + (Number($("scrubber").value) / 1000) * state.duration;
  update();
});
for (const button of document.querySelectorAll("[data-speed]")) {
  button.addEventListener("click", () => {
    state.speed = Number(button.dataset.speed) || 1;
    for (const other of document.querySelectorAll("[data-speed]")) other.classList.toggle("is-active", other === button);
  });
}
window.addEventListener("keydown", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement || target instanceof HTMLButtonElement) return;
  if (event.key === " ") { event.preventDefault(); $("play-button").click(); }
  else if (event.key === "ArrowLeft") { stop(); state.now = Math.max(state.startMs, state.now - 500); update(); }
  else if (event.key === "ArrowRight") { stop(); state.now = Math.min(state.endMs, state.now + 500); update(); }
});
window.addEventListener("pagehide", () => stop());

if (state.token) void loadMeta();
else $("sim-login").hidden = false;
