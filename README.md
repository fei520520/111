# 先声 Warnfirst · 安全优先的第一视角视障出行语音助理

**当前快照：v2.1 · 快慢双层反射 + 全双工交互独立端侧版**（2026-12-15）

一个面向视障人士的第一视角出行系统：融合**端侧 30ms 物理几何快反射（脊髓层）**与**云端多模态语义与动态风险预测（皮层层）**，围绕**单一语音通道 + 双耳空间声像 + 分级触觉震动**解决核心安全调度问题——当致命危险、动态风险预测、主动视角确认、用户全双工语音插话同时竞争声道时，谁先说、谁让位、如何避免安全死锁。

提供两种运行形态：
- **纯手机端独立 Android App（`mobile-app/`）**：彻底脱离电脑与自建服务器，内置同源 **11 大核心引擎** + **30ms 脚下走廊 TTC 快反射** + **常驻 VAD 自适应回声随时打断 + `qwen3-asr-flash` 全机型识别** + **百炼 `Cherry` 真人神经网络嗓音（紧急危险 0ms 本地极速音）** + **双耳空间方位声像** + **全屏盲操手势画布 + 防熄屏保活 + 一键硬件自检**，推送 GitHub 自动构建直链 `.apk`。
- **桌面联调与离线评测服务端（`src/trial-server.ts`）**：提供 `/vlm`、`/sim`（**17 场景 × 5 策略**声道调度模拟器，默认直出 `safety-deadlock` 场景 `safety-guided` vs `safety-first` 对比）与 `/replay`（会话回放）。

```mermaid
flowchart LR
  Cam["手机摄像头 + 麦克风 + 罗盘"] --> Reflex["端侧 30ms 快反射层\nfast-reflex (TTC) + local-safety-guard"]
  Cam --> VAD["全双工常驻 VAD\n自适应回声打断 + qwen3-asr-flash"]
  Cam --> Cortex["云端慢皮层层 (双帧)\nhazard-watch + risk-forecast + Qwen VL"]
  VAD --> Mem["三层出行对话记忆\ndialogue-memory (目标钉住/真实已播)"]
  Reflex -->|halt 0ms| Arbiter["单一真相源声道仲裁器\nresponse-arbiter (safety-guided)"]
  Cortex -->|safety+guidance| Arbiter
  Mem --> Arbiter
  Arbiter -->|0ms本地TTS/双频警报/双震| Out1["紧急安全通道"]
  Arbiter -->|百炼Cherry真人音/StereoPanner| Out2["陪伴对话与空间引导"]
```

本线的硬约束：**安全优先不是加权项**。危险判断不参与打分排序，宁可让用户先停下等确认，也不冒险推进；宁可误报，也不漏报。

> 说明：仓库里 `place-memory` / `place-candidates` 是为「场景/地点」这一条观察线服务的基础实现，本线不对区域分割、三视图身份、空间记忆做任何研究声称，也不保留相关评测口径。历史文档已随上一轮清洗移出。

---

## 1. 使用说明（iOS / Android）

完整步骤见 [docs/application/mobile-trial.md](docs/application/mobile-trial.md)。

### 1.1 前置

- Windows 电脑 + 同一 Wi-Fi 下的手机（iPhone 或 Android）。
- Node.js ≥ 20；Python 3 + OpenCV（图片记忆用，见 `requirements.txt`）。
- 服务端环境变量：`QWEN_API_KEY`、`QWEN_BASE_URL`，可选 `QWEN_MODEL`（默认 `qwen3-vl-plus`）。

### 1.2 电脑端准备

```powershell
npm.cmd install
python -m pip install -r requirements.txt          # 建议装在 .venv 里
powershell -ExecutionPolicy Bypass -File scripts/setup-lan-tls.ps1
```

### 1.3 启动服务

```powershell
$env:VLM_TRIAL_PASSCODE = "zpf"      # 至少 3 位的临时口令
npm.cmd run demo                     # 等同 trial:web
```

先选网络路径，再启动：

| 场景 | 命令 | 手机侧代价 |
|---|---|---|
| 手机能直连电脑、可装证书 | `npm.cmd run demo` | 装一次本地 CA（见 1.4），换 IP 后要重装 |
| 校园网隔离 / 不想折腾证书 | `npm.cmd run demo:tunnel` | 不用装证书；走 cloudflared 临时隧道，URL 每次变化 |

`demo` 会打印网页地址 `https://<LAN-IP>:8765/vlm` 与 CA 安装页 `http://<LAN-IP>:8767/`；`demo:tunnel` 会自动下载 cloudflared、打印公网地址并在 `run/mobile-trial-qr.png` 生成二维码。

### 1.4 手机安装并信任 CA

- **iOS**：Safari 打开 `http://<LAN-IP>:8767/` 下载证书 → 设置里安装描述文件 → 证书信任设置里开启完全信任。
- **Android**：Chrome 打开同一地址 → 设置 → 安全 → 加密与凭据 → 安装证书 → CA 证书。

不信任 CA 时浏览器会拦截 HTTPS；换 IP 后需重装。

### 1.5 打开试用页

手机浏览器打开 `https://<LAN-IP>:8765/vlm`，输入口令登录，点「开启摄像头」。iOS 还需允许「运动与方向」权限。

页面三条线：**场景**（当前地点 / 新场景 / 回到已知场景）、**场景变化**（同一地点内的非位移变化）、**用户要求**（提问 / 目标 / 关注条件）。语音输入与语音播报均已接入。

需要投影或答辩时点右上角「演示模式」（或直接打开 `/vlm?demo=1`）：隐藏设置、诊断、反馈表与相机控制，只留实时画面、最新一句播报和三条状态线。退出演示后所有控件原样回来，不需要重新配置。

### 1.6 其他入口

| 入口 | 用途 |
|---|---|
| `/vlm` | 主试用页 |
| `/replay` | 会话回放：时间轴 + 连续帧 + 播放，只读 |
| `/vio` | VIO 探针，采集灰度帧 + IMU |
| `/sim` | 调度模拟器：把候选语句流动画成声道占用、抢占、排队与过期 |
| `/report` | 离线运动轨迹报告列表 |
| `npm.cmd run vio:plot` / `motion:plot` | 生成轨迹报告 |

### 1.7 常见问题

- **证书不受信任**：回到 1.4 第 3 步。
- **没有运动数据**：确认已允许「运动与方向」。
- **`/api/...` 503**：服务端未配置 `QWEN_API_KEY` / `QWEN_BASE_URL`。
- **`/api/...` 401**：口令错误或会话过期（默认 4 小时）。
- **手机完全无声**：先看 `run/voice-log.jsonl` 里 `headerRepaired` 是否为 true。

---

## 2. 现在的架构

### 2.1 三条独立观察线

系统没有「模式」选择，三条线各自运行：

| 线 | Agent | 何时运行 | 由谁决定 |
|---|---|---|---|
| ① 场景/地点 | `SceneAgent` | 有非静止动作时（≤ 每 10s 一次） | VLM（画面 + 场景记忆） |
| ② 场景变化 | `SceneChangeAgent` | 画面稳定 + 有视觉新意（≤ 每 10s 一次） | VLM（基线 vs 当前） |
| ③ 用户要求 | `RequestAgent` | 用户显式提交，关注类每 ~8s 复核 | VLM |

运动信息只作为**定性的运动模式**自然语言输入给 VLM，不参与硬判定，也不提供坐标。

### 2.2 语音通道与安全通路（本线重点）

所有候选语句最终抢同一条声道，调度由 `src/agent/response-arbiter.ts` 决定：

- 优先级固定为 `safety < clarify < task < ambient`（数字越小越急），同级按到达时间先来先播。
- 抢占只在「更急的类型」对「更缓的类型」时发生；被打断的语句回到队列，未过期则稍后重播。
- 重复抑制分层：`latchKey` 标识的持续危险按 3 秒提醒间隔放开重播；相同文本 15 秒内不重复；**安全行不受按类型的 1.5 秒冷却约束**——否则两条不同的危险相隔 1.5 秒时，后一条会被当成重复静默丢弃。

危险链路：`hazard-check.ts`（在线与离线共用同一份模型调用）→ `/api/hazard` → 生成 `safety` 候选 → 抢占声道。`hazard-replay.ts` 可按人工标注回放历史帧，单独统计漏报与误报。

### 2.3 场景记忆（基础实现）

`SceneAgent` 维护一个地点列表，每个地点有 `label / summary / objects / visits` 和最多 5 张代表帧。观察前用本地匹配器 `scripts/image_match.py`（SIFT + 比值检验 + RANSAC 单应）判断「两张图是否共享同一块表面」，内点数达到阈值才把代表图拼进提示词。阈值刻意偏严：两个视角若没有共同纹理表面，宁可不合并，也不猜。

### 2.4 用户要求（RequestAgent）

- `question`（答一次）、`goal`（持续给简短建议）、`watch`（条件监控，只在确实发生时提示一次）。
- 输出为自然语言 `answer` + 控制位 `{kind, shouldSpeak, done, confidence}`。
- 明确告诉模型「画面只是用户前方的窄视野、无深度」，方位用相对用户或已知物体表达，看不到就直说看不到。

### 2.5 服务端接口（`src/trial-server.ts`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/login` | 口令换 token（Bearer） |
| GET | `/api/state` | 当前会话工作状态 |
| POST | `/api/hazard` | 危险检测，产出 `safety` 候选 |
| POST | `/api/arbiter` | 语音通道仲裁决策 |
| POST | `/api/tts` | 语音合成（含流式 WAV 头修复） |
| POST | `/api/asr` | 语音识别 |
| POST | `/api/scene` | ① 场景记录 |
| POST | `/api/scene-change` | ② 场景变化 |
| POST | `/api/request` | ③ 用户要求 |
| POST | `/api/live/batch` | 持续保存帧 + 原始 IMU |
| POST | `/api/vio/burst` | 保存一段 VIO 录制 |
| POST | `/api/client-log` | 客户端语音链路诊断日志 |
| GET | `/report/*` | 离线轨迹报告 |
| GET | `/api/sessions` | 已录会话列表（需口令） |
| GET | `/api/sessions/<id>/events` | 某会话的事件与帧索引（需口令） |
| GET | `/api/sessions/<id>/frame/<name>` | 某会话的一帧 JPEG（需口令，只认 `frame-<ms>.jpg`） |
| GET | `/api/sim/scenarios` | 模拟器场景、策略与常量（需口令） |
| POST | `/api/sim/arbiter` | 用真实仲裁代码跑一个场景，返回可动画的时间轴（需口令、零模型费用） |
| POST | `/api/sim/matrix` | 场景 × 策略 × 起播延迟的网格指标，供图表与 CSV 用（需口令、零模型费用） |

旧的 `/api/observe`、`/api/task`、`/api/watch` 仍在代码中，前端已不使用。

### 2.6 录制与离线分析

每个会话写入 `run/experiments/<session-id>/`：

```
session.json          会话元数据（模型、prompt 版本）
events.jsonl          场景/变化/要求/仲裁事件（含 arbiter_decision）
live/                 连续保存：frame-*.jpg、motion.jsonl、frames.jsonl
inputs/<runId>/       某次观察的原始 IMU 与输入帧
scene-memory/         地点代表帧
```

另有 `run/client-log.jsonl`（客户端语音链路）与 `run/voice-log.jsonl`（每次 TTS 合成结果）。

### 2.7 项目结构

- `src/`：TypeScript 服务与 Agent（`agent/hazard-*.ts`、`agent/response-arbiter.ts`、`agent/scene-agent.ts`、`agent/request-agent.ts`、`agent/place-memory.ts` 等）
- `src/sim/`：离线评测入口（`arbiter-compare.ts`、`arbiter-sweep.ts`、`hazard-replay.ts`、`arbiter-timeline.ts`）
- `web/`：手机网页（`app.js`、`index.html`、`replay.html`/`replay.js`、`sim.html`/`sim.js`、`vio.html`、`vio-flow.js`、`motion-fusion.js`）
- `scripts/`：Python 工具（图片匹配、变化检测）与 `setup-lan-tls.ps1`
- `docs/`：文档索引见 [docs/README.md](docs/README.md)
- `run/`、`datasets/`：本地实验记录与数据（已 git 忽略）

### 2.8 配置

| 变量 | 说明 |
|---|---|
| `QWEN_API_KEY` / `QWEN_BASE_URL` | 必填，Qwen OpenAI 兼容接口 |
| `QWEN_MODEL` | 可选，默认 `qwen3-vl-plus` |
| `VLM_TRIAL_PASSCODE` | 必填，试用口令 |
| `VLM_TRIAL_PORT` | 可选，默认 8765 |
| `VLM_PYTHON` | 可选，图片匹配用的 Python 路径 |
| `VLM_EXPERIMENT_ROOT` | 可选，实验记录根目录 |

---

## 3. 评测工具（本线自有的口径）

```powershell
npm.cmd run check                # 零模型费用门禁：typecheck + 危险/场景/回放/模拟测试 + 文档链接
npm.cmd run test:hazard          # 危险线与仲裁 37 项
npm.cmd run test:place           # 场景记忆 基础行为
npm.cmd run test:replay          # 回放索引：路径越界、坏行计数、最近帧
npm.cmd run test:sim             # 时间轴与指标逐条比对、抢占/过期/队列满等行为
npm.cmd run test:docs            # README/TODO/docs 内相对链接可达
npm.cmd run sim:arbiter -- --scenario hazard-mid-answer   # 构造场景：长回答播到一半时检出危险
npm.cmd run sim:arbiter -- --session latest               # 回放真实会话的仲裁候选
npm.cmd run sim:arbiter:sweep                             # 工作量扫描：27 格 × 24 种子 × 3 策略
```

`check` 全部在本地完成、不调用模型，所以改完代码先跑它再上手机。网页版 `/replay` 与 `sim:arbiter` 读的是同一份 `run/experiments`，前者给人看，后者给数看。

### 3.1 调度模拟器 `/sim`

九个构造场景（长回答中途来危险、两条危险相隔 1 秒、持续台阶、两秒五条危险、排队过期、追问被冷却吃掉、队列满、澄清抢占、危险播报中再来危险），可以任意挑两种策略并排跑。画面给出声道占用条、每条候选的等待/播报/过期区间、逐事件决策记录，时间轴可拖动、可 0.5×–4× 播放。

两点约束写进代码而不是靠自觉：

1. **决策来自服务端**：`POST /api/sim/arbiter` 调用的是 `response-arbiter.ts` 本体，前端只负责画，不复制规则。
2. **时间轴不许比指标好看**：`src/sim/arbiter-timeline.ts` 为了取出中间时刻重走了一遍循环，因此 `test:sim` 对 9 场景 × 3 策略逐条断言它与 `simulatePolicy` 的最终结果、可听时刻、`safetyLost`、`safetyLate` 完全一致；不一致就红。另外还断言声道区间不重叠、被打断的片段不会响到本应结束之后。
3. **丢弃原因必须能分开数**：`cooldown-or-duplicate` 一个字符串同时代表了「同一句刚说过」和「这一类说得太快」，两者对安全的意义完全不同。仲裁决策新增 `reasonDetail`（`kind-cooldown` / `duplicate-text` / `latch-reminder-interval`），写入 `events.jsonl`；旧记录没有该字段，读取时要容错。
4. **播出了不等于送达**：安全行按「检出→可听」是否落在 `safetyDeadlineMs`（默认 2000ms，页面可调 500–6000ms）内拆成 `safetyInTime` / `safetyLate`，`safetyUndelivered = safetyLostStrict + safetyLate`。三桶必须等于到达数，否则 `simulatePolicy` 抛错——口径不成立时宁可不输出表格。

### 3.2 已经跑出来的数据（17 场景 × 3 档起播延迟 = 51 格）

```powershell
npm run sim:matrix -- --policies safety-first,safety-guided,fifo --delays 0,800,1600 --csv run/sim-matrix-v12.csv
```

| 策略 | 安全丢失（51 格） | 安全迟到 | 未及时送达 | 最坏安全延迟 |
|---|---:|---:|---:|---:|
| `fifo`（基线） | 26 | 45 | 71 | 5460ms |
| `safety-first`（旧版） | 7 | 21 | 28 | 5460ms |
| **`safety-guided`（v1.2 深度精修版）** | **3** | **10** | **13** | **4360ms** |

`safety-guided` 集成了真机实测与 17 场景模拟打磨出的 6 项核心机制：
1. **严重度分层（`halt` vs `caution`）**：3 秒内紧迫风险（`halt`）可立即抢占轻度提醒（`caution`）与普通回答；`caution` 不暴力打断绕行指导。
2. **防安全死锁（Acknowledged Hazard Demotion）**：同一持续障碍首次喊停后，10 秒窗口内降级为非抢占，保证盲人停下后能完整听完“往哪边绕行”，同时对新出现的不同危险保持 0 迟到抢占。
3. **作废过时旧回答 + 用户说话态保护**：被致命危险打断的旧回答直接作废，杜绝“打断→复读→再打断”死循环；用户开麦说话期间仅 `halt` 可抢占。
4. **危险 + 绕行同句紧凑融合**：`Utterance.guidance` 与核心危险短句一次合成播报（如「前方有障碍物，向左绕两步」），省去二次追问延迟。
5. **洪峰多源合并（`takeNextBatch`）**：队列积压多条安全预警时合并成一句复合警报一次送达，安全丢失较旧版降低 **57.1%**，未及时送达降低 **53.6%**。
6. **端侧 11 大同源引擎（`npm run build:app`，166 项自动化测试全绿）**：`response-arbiter`、`hazard-watch`、`risk-forecast`（多场景 2–8s 动态风险预测）、`view-guidance`（盲人主动转头确认引导）、`local-safety-guard`（`<1ms` 镜头遮挡/极暗/断网熔断兜底）、`compass-scan-tracker`（罗盘实转 25° 自动确认）、`travel-mode`（极简/标准/探索三档 + 语音 SOS）、`dialogue-memory`（钉住目的地 + 真实已播时间线 + 30 分钟持久化三层记忆）、`fast-reflex`（30ms 脚下走廊径向光流膨胀 TTC 物理急停）、`telemetry-stats`（P50/P95 延迟与抢占率遥测仪表盘）、`spatial-interaction`（双耳左右声道空间声像定位 + 去模式化自然语音控制）。

三条可以直接讲的结论（全部来自构造场景，不是用户研究）：

1. **丢失集中在危险洪峰，且随起播延迟单调变差**：`hazard-flood` 在 0 / 800 / 1600ms 延迟下分别丢 1 / 2 / 3 条（共 5 条）。TTS 起播延迟不是体验参数，是安全参数。
2. **FIFO 的丢失集中在持续危险**：`latch-reminder` 同样三档延迟分别丢 2 / 4 / 5 条（共 8 条），因为它没有提醒间隔，重复的危险只会排队然后过期。
3. **「不丢失」掩盖了延迟**：`hazard-while-safety` 在 1600ms 延迟下，第二条危险在检出后 4740ms 才出声，已经超过安全候选 4000ms 的 TTL——按 1.3 m/s 步速约 6 米。`safetyLost = 0` 的格子不等于安全；这类情况现在单独计入 `safetyLate`（送达上限默认 2 秒），矩阵与 CSV 都不再把它算作成功。

评测遵循两条纪律：

1. **反事实回放**：只取记录里的候选语句与到达时刻，忽略记录自身的决策，重新走两套调度。差异只可能来自策略。
2. **计数必须自洽**：`spoken + neverSpoken == arrivals` 不成立时直接抛错，不输出表格。

已产出的结论（可复现，见 `run/arbiter-sweep/`）：`safety-first` 在 27 个工作量格子里安全行严格丢失为 0，基线 `fifo` 27 个格子全部有丢失（7.7%–36.4%），代价是每 288 次回答多打断约 0.33 次。这些数字来自假设的到达过程，不是真机统计——真机漏报率至今仍是空白。

---

## 4. 目前还要做的

- **真机危险漏报率**：需要 `QWEN_API_KEY` 与一次连续行走的人工标注，`hazard-replay` 才能算出漏报/误报。目前为 0 个数据点。
- **工作量模型拟合**：`sim:arbiter:sweep` 的到达率是假设值，需要用真实会话日志拟合后再报结论。
- **中间策略**：现有策略空间只有「安全优先」和「FIFO」两端，缺「安全行限长压缩」「长回答摘要后续播」这类折中，帕累托前沿因此只有端点。
- **场景粒度**：同一房间的不同角落仍会被拆成两个地点（视场太窄、无共同表面）。
- **运动可信度**：转身角度只报 1 秒窗口的转角和，长时间转会被低估；位移只有定性描述。

---

## 5. 本项目的固有局限

- **单目、窄视野、无尺度**：一次只能看到前方一小块，光流无法恢复真实米数。
- **不是导航或避障设备**：不提供测距、绝对定位或可靠方向；历史观察过的物体不等于此刻在场。
- **模型本身不确定**：同一输入两次回答可能不同；做法是固定协议、保留原始响应，而不是反复挑结果。
- **样本量小**：所有结论来自有限的录制会话，不足以声称泛化。
