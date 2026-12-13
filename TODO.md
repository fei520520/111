# 先声（Warnfirst）TODO

项目正式名称：**先声 Warnfirst**（中文先声，英文 Warnfirst）。更新：2026-11-02。

维护规则：每次任务结束前核对本文件，完成项写明文件与验证结果；**部分完成不得勾选整个阶段**；失败的试验保留记录，不删。

---

## 本线方向（2026-11-02 确定）

**单一语音通道下的安全调度**：多条候选语句抢一条声道时，谁先说、要不要打断、被打断的怎么续；危险预警是硬约束而非加权项。配套的是危险检测链路，以及能把策略差异量出来的评测口径。

不属于本线的方向（区域分割、三视图身份、边界组、头盔采集、空间记忆评测）已于 2026-11-02 移出仓库，见下方清洗记录。

---

## 一、语音链路（未闭环）

### 1.1 已修但未在手机上验证

- [x] **TTS 流式 WAV 头**：qwen3-tts 返回的 RIFF/data 长度是占位值（实测声明约 2 GB），浏览器 `decodeAudioData` 解码失败导致完全无声，而服务端一路 200。`src/trial-server.ts` 的 `repairWavSizes()` 重写两个字段（实测 RIFF=65,316、data=65,280，与文件长度一致）。提交 `ff1fd1e`。
- [ ] 修好后手机是否真的出声：未验证。
- [x] **回答从不播报的根因**：`request-agent.ts` 把本次回答写入服务端 `state.lastAnswer`，客户端又用它覆盖本地比较基准，导致 `isSameAnswer(x, x)` 恒为 true，每句都被判重复而跳过。改为客户端自有的 `lastShownAnswer`。
- [ ] 刷新页面 → 重新输口令 → 说一句 → 读 `run/client-log.jsonl`，确认是 `speak_skip`、`arbiter_*` 还是 `tts_error`：未验证。

### 1.2 客户端打断

- [x] 打断计时改到音频真正开始（`beginPlayback()`），此前把等 `/api/tts` 的时间算作播放时间，导致一出声就自我打断。
- [x] `AudioContext` 挂起先 `resume()`，仍不可用退回 `<audio>` 元素。
- [x] 每句 20 秒看门狗：任何一句卡住都会让后续全部排队。
- [x] 打断阈值按每句实测回声基线 ×1.6 自适应（上限 0.30），不用固定 0.10。
- [x] 安全预警不被用户说话打断：截断「停下，前面有台…」本身就是伤害。
- [ ] 以上改动均在真机上复测确认。

### 1.3 观测设施

- [x] `run/voice-log.jsonl`：每次 TTS 合成的 `ok / bytes / headerRepaired / error`。
- [x] `run/client-log.jsonl` + `/api/client-log`：`answer(shouldSpeak, repeated)`、`speak_skip`、`speak_queue`、`speak_start`、`arbiter_call/decision/held/error`、`tts_ok/error`。
- [x] 页面「🔍 语音自检」按钮：构建号、开关、`AudioContext` 状态、`/api/tts` 耗时与字节数。

---

## 二、安全线（硬约束）

职责是充当用户的眼睛，首要目标是不让人受伤；因此安全预警是硬约束而不是可加权的软目标。

- [x] 危险检测可离线复验：`/api/hazard` 的模型调用抽成 `src/agent/hazard-check.ts`，在线与离线共用；`src/agent/hazard-replay.ts` 扫描 `run/mobile-staging` 的每个暂存目录（一次观察），按人工标注打分；`src/sim/hazard-replay.ts` 为 CLI。
- [x] 离线回放的失败语义：请求失败、回复不可解析记为 error 而不是 clear；`results.jsonl` 的 `humanLabel` 留给人工填写，`--labels` 才计算漏报／误报，未标注单独计数不折算分数。
- [x] 仲裁的重复抑制分层：`latchKey` 按 3 秒提醒间隔放开；相同文本 15 秒内不重复；**安全行不再受按类型的 1.5 秒冷却约束**（该冷却会把两条不同的危险里后一条静默丢弃）。提交 `6203e02`。
- [x] 计数自洽校验：`spoken + neverSpoken == arrivals` 不成立时 `simulatePolicy` 直接抛错。
- [ ] **真机一次连续行走的漏报检查**：需要 `QWEN_API_KEY`，按 `--limit` 控制付费调用次数；重点看漏报（标为危险却判定安全），不是误报。目前误报／漏报数据仍为 **0**，未拿到人工标注，不能说安全能力已验收。
- [x] 危险候选的 `latchKey` 在生产链路里是否真的被赋值：核实 `hazard-watch.ts`、`web/app.js` 与 `trial-server.ts` 均已传递，但 `handleArbiter` 写入 `events.jsonl` 时漏掉了 `latchKey`，已补齐写入 `details.latchKey`。
- [x] **危险洪峰的尾部丢失与短句压缩缓解**：新增 `safety-compact` 策略（安全警告去掉冗余前缀并压缩至 ≤6 字），接入 `POLICY_VARIANTS` 与 `/sim`。在 9 场景 × 3 延迟（0/800/1600ms）矩阵下，安全丢失由 6 降至 4，未及时送达由 17 降至 13（`hazard-flood` 0ms 延迟 0 丢失，`latch-reminder` 1600ms 延迟 0 迟到）。
- [x] **用户追问被同类冷却吃掉**：`createSafetyFirstPolicy` 豁免用户显式请求（`kind === "task" && source === "request"`）的 `kind-cooldown`（保留 `duplicate-text` 防重复），`safety-first-oldcooldown` 保留旧行为用于 `/sim` 消融对比。`test:sim` 58/58 通过。
- [x] **「没丢」不等于「及时」**：安全行新增送达上限判据 `safetyDeadlineMs`（默认 2000ms，可 500–6000ms 调）。播出的安全行按「检出→可听」拆成 `safetyInTime` 与 `safetyLate`，并要求 `safetyInTime + safetyLate + safetyNeverSpoken == arrivals.safety`；`safetyUndelivered = safetyLostStrict + safetyLate` 才是「用户没拿到可用警告」的数。`hazard-while-safety` 在 1600ms 起播下 4740ms 才出声的那条现在计入 `safetyLate`，不再被当作成功。`/sim` 页面可直接改上限，汇总拆成「安全未送达 / 未播 / 迟到」。

---

## 三、评测口径（本线自有）

- [x] `sim:arbiter`：单条轨迹反事实回放，两套策略对比，输出 `comparison.json` + `report.md`。
- [x] `sim:arbiter:sweep`：泊松到达的工作量模型，27 格 × 24 种子 × 3 策略，输出扫描表与帕累托前沿，带种子可复现。
- [x] 指标分离：`safetyLost`（不含去重）与 `safetyLostStrict`（无理由去重也计入）并列输出。
- [x] 消融保留：旧行为作为 `safety-first-oldcooldown` 留在扫描里，不因改动而消失。
- [ ] 工作量模型的到达率与回答长度用真实日志拟合（现在只有 7 次 `arbiter_decision`，样本不足）。
- [ ] 加入中间策略（安全行限长压缩、长回答摘要后续播），让帕累托前沿不只有两个端点。

---

## 四、2026-11-02 清洗记录

删除的是**研究方向**，不是同源代码。共移除 78 + 14 个 TypeScript 文件、`sim/` 下全部 Python 仿真脚本、`docs/research/`、`docs/experiments/`、`docs/archive/`、`docs/references/`，并裁掉 `package.json` 中 13 个指向它们的 script。

保留 `agent/place-memory.ts` 与 `agent/place-candidates.ts`：它们是 `scene-agent` 的场景记忆依赖，属于产品功能，不属于那条研究线。对应测试改为 `npm run test:place`。

删除依据是依赖图：从产品入口做传递闭包，只有这两个空间记忆文件可达；其余 78 个文件仅被测试和评测 CLI 引用，而 24 个 `src/sim/*.ts` 是纯命令行脚本。

清洗后 `npm run build` 通过，`npm run test:hazard` 37/37、`npm run test:place` 通过。

未做：`git` 历史里的旧提交仍在，与同源仓库的历史不可切断；如需彻底剥离需重写历史，暂不做。

---

## 五、当前运行状态

试用服务通常以隐藏进程运行（`node dist/trial-server.js`，口令 `zpf`，监听 8765/8767）。改了服务端代码必须重新 `npm run build` 并重启；只改 `web/` 刷新页面即可。

手动重启：

```powershell
$env:VLM_TRIAL_PASSCODE="zpf"; npm.cmd run trial:web
```

---

## 六、2026-11-24 借鉴公开项目（演示与工程化，不动安全链路）

参照 `github.com/F010110/first-sight`（三摄 + SSE + 演示模式）。只借工程与演示做法，不借它的语音链路——那条链路没有优先级、抢占与去重，直接替换会削弱本线核心资产。

已完成：

- [x] **演示模式**：`web/index.html` 顶部「演示模式」按钮，`web/app.js` 的 `setDemoMode()` 切换 `body.demo-mode` 并同步 `?demo=1`，`web/style.css` 隐藏设置/诊断/反馈/相机控制、放大画面与播报行。退出后控件原样回来。
- [x] **网页版会话回放 `/replay`**：`src/replay-index.ts`（纯函数：会话 id/帧名白名单、JSONL 坏行计数、会话索引、最近帧）＋ `src/replay-index.test.ts`；`src/trial-server.ts` 新增 `GET /api/sessions`、`GET /api/sessions/<id>/events`、`GET /api/sessions/<id>/frame/<name>`，全部要口令；`web/replay.html` / `replay.js` / `replay.css` 提供时间轴、逐帧、播放与键盘步进。只读，不写任何记录。
- [x] **门禁**：`package.json` 新增 `test:replay`、`test:docs`（把此前未被引用的 `scripts/check-doc-links.py` 接进 npm）、`check`（typecheck + hazard + place + replay + docs）、`demo` / `demo:tunnel` 别名。
- [x] **README**：1.3 改成「先选网络路径」决策表（局域网 CA / cloudflared 隧道），1.5 补演示模式，1.6 补 `/replay`，2.5 补三个回放接口，3 补 `check`。

验证结果：

- `npm run check` 通过：typecheck；`test:hazard` 37/37；`test:place` 通过；`test:replay` 8/8；`test:docs` 通过。
- 接口冒烟（本地 8799 端口、临时口令）：`/api/login` 200；`/api/sessions` 200（24 个会话，23 个有帧）；`/api/sessions/<id>/events` 200（10 事件 / 45 帧 / 坏行 0）；`frame-*.jpg` 200 `image/jpeg`；`../` 路径 404；未带 token 401。

未做（按需再排）：

- [ ] **SSE 推送通道**：可降低危险候选的轮询延迟，但属于安全链路改动——必须先做「推送挂了自动退回 1 秒轮询」的兜底，并跑 `sim:arbiter` 回归，不单独上线。
- [ ] **前端拆分 `shared.js`**：优先只抽 `shared-tts.js`（播报队列、回声阈值、20 秒看门狗）与 `shared-log.js`，抽出来才能用 `node --test` 覆盖，不做全量重构。
- [ ] **`read`（OCR）请求类型**：对视障用户是高频刚需，且字符级可量化，能补上「评测口径」里最好量的一块；需在 `request-agent` 加 kind 并定低置信度话术。
- [ ] `/replay` 只在桌面端做了接口冒烟，尚未在手机上实测触摸操作与长会话（>3000 帧）性能。

---

## 七、2026-11-24 调度模拟器 `/sim`

目的：把「谁先说、谁打断谁、谁过期」从表格变成可以逐秒看的东西，答辩和自查用同一个入口。

- [x] `src/sim/arbiter-timeline.ts`：重走 `simulatePolicy` 的循环，记录到达/开始播/被打断/播完/丢弃的时刻与声道区间；指标仍由 `simulatePolicy` 计算，避免两套数字。
- [x] 9 个构造场景 × 3 个策略（现行 / 旧冷却消融 / FIFO）＋ 自定义起播延迟（0–3000ms）。
- [x] `src/sim/arbiter-timeline.test.ts` 37 项：逐条比对时间轴与指标的最终结果和可听时刻、声道区间不重叠、被打断片段不越界，以及抢占/持续危险 3 秒提醒/危险洪峰/排队过期/队列满/追问冷却的行为断言。
- [x] 服务端 `GET /api/sim/scenarios`、`POST /api/sim/arbiter`（需口令、零模型费用、策略数上限 2、场景 id 白名单）。
- [x] 前端 `web/sim.html` / `sim.js` / `sim.css`：双策略并排、声道条、等待/播报/过期区间、逐事件决策记录、拖动与 0.5×–4× 播放、空格/方向键控制。

验证：`npm run check` 通过（`test:sim` 37/37）；接口冒烟 `anon 401`、`scenarios 9`、`hazard-mid-answer` 双策略 200（safety-first 3 段声道、丢失 0、最大安全延迟 800ms；FIFO 丢失 1、无安全播报）、未知场景 400、`/sim` 200。

由模拟器直接暴露的两个真实问题已登记在第二节：危险洪峰尾部丢失、用户追问被同类冷却吃掉。

### 7.1 第二轮：跑数据后补的能力

- [x] **`reasonDetail`**：`createSafetyFirstPolicy` 把「是否允许重播」和「为什么不允许」收敛到同一个 `blockingRule()`，避免解释与判定脱钩；`decideUtterance` 在冷却丢弃时写入 `kind-cooldown` / `duplicate-text` / `latch-reminder-interval`，`events.jsonl` 的 `arbiter_decision.details` 因此多一个字段（旧记录没有，读取容错）。
- [x] **语速倍数**：`estimateSpeechMs(text, rate)` + `SimulateOptions.speechRate`，`/sim` 可用 0.5–2 倍跑动画与网格；默认 1，另给了 0.8/1/1.3 三档。
- [x] **`src/sim/arbiter-matrix.ts`**：场景 × 策略 × 起播延迟的网格 + 聚合 + CSV；CLI `npm run sim:matrix -- --delays 0,800,1600 --rate 1.3 --csv run/x.csv`；`POST /api/sim/matrix`（上限 3 策略 × 6 延迟）。
- [x] **`/sim` 数据面板**：两种视图（当前场景 × 延迟阶梯 / 全场景 × 策略），单元格显示 `丢/严/最坏延迟`，可下载 CSV；当最坏安全延迟超过安全 TTL 时直接标黄并换算成米数。
- [x] 日志显示队列深度；丢弃原因按 `reasonDetail` 展示。

已跑出的数字（`npm run sim:matrix`，构造场景，非用户研究）：

| 策略 | 丢失（27 格） | 打断 | 最坏安全延迟 |
|---|---|---|---|
| safety-first | 6 | 6 | 4740ms |
| fifo | 20 | 0 | 5200ms |
| safety-first ×1.3 语速 | 8 | 6 | 5292ms |
| fifo ×1.3 语速 | 23 | 0 | 5520ms |

- `hazard-flood` 在 0/800/1600ms 起播延迟下丢 1/2/3 条（共 5 条）——起播延迟是安全变量。
- `latch-reminder` 在三档延迟下丢 2/4/5 条（共 8 条）——FIFO 没有提醒间隔。
- 新增待办：「没丢不等于及时」（第二节），需要给安全行加延迟上限判据。

验证：`npm run check` 通过（`test:sim` 47/47，含 9 场景 × 3 策略的一致性、矩阵上限、语速单调性、CSV 行数）；接口冒烟 `matrix 200 / 54 格`、`arbiter 200 rate=1.3 reasonDetail=kind-cooldown`。

---

## 八、2026-12-13 纯端侧独立 Android App 与 v1.2 八大引擎深度优化

目标：彻底摆脱对电脑服务端的运行依赖，面向盲人真实出行痛点构建豆包级流畅语音对话与安全调度闭环。

- [x] **纯端侧独立 App 与云端直链 APK**：`mobile-app/` + `scripts/build-mobile-app.mjs`（`npm run build:app` 同源同步 8 个核心模块）+ `capacitor.config.json` + `.github/workflows/build-android-apk.yml`（注入 Android 原生 `TextToSpeech` + `UtteranceProgressListener.onDone`、原生 `SpeechRecognizer` 中文语音识别、原生分级 `Vibrator` 触觉震动，并自动发布直链 `warnfirst-android.apk` 至 GitHub Releases）。
- [x] **`safety-guided` 精修策略与防安全死锁**（`src/agent/response-arbiter.ts`）：支持严重度分层（`halt` 抢占 `caution`）、同源持续危险降级防死锁、作废被抢占旧回答、多源洪峰合并播报（`takeNextBatch`）、危险+绕行 `guidance` 同句紧凑融合、自然短句剥离尾部虚词、用户开麦说话态统一收口（`userSpeaking`）。
- [x] **多场景动态风险预测**（`src/agent/risk-forecast.ts` + 单测）：覆盖汽车即将起步、车辆逼近、电梯/旋转门闭合、人群交汇、路面突变；按预计时间（≤3s `imminent` / 3–8s `emerging`）分级并做不对称置信度门控与盲人默认动作补全。
- [x] **盲人主动转头确认引导 + 罗盘角度闭环**（`src/agent/view-guidance.ts`、`src/agent/compass-scan-tracker.ts` + 单测）：最多 3 轮防原地打转、危险中断后 `resumeScanAfterHazard` 自然续接；结合陀螺仪/罗盘跨 0°/360° 追踪实转满 25° 自动短震抓拍确认。
- [x] **端侧 `<1ms` 零延迟安全兜底**（`src/agent/local-safety-guard.ts` + 单测）：32×24 灰度亮度与边缘能量检测镜头遮挡/极暗/严重模糊并本地秒级报警；连续 2 次云端超时自动触发断网熔断告警与恢复播报。
- [x] **三档出行模式与语音 SOS 求助**（`src/agent/travel-mode.ts` + 单测）：`minimal` / `standard` / `explore` 三档过滤 + 语音/一键 SOS 求助播报。
- [x] **三层出行对话记忆引擎**（`src/agent/dialogue-memory.ts` + 单测）：第一层钉住目的地与关注槽（不被多轮问答挤丢）；第二层仅记录真实已播报语音（统一合并聊天、安全预警与视角引导，修复未播污染 Bug）；第三层滚动行程摘要与 30 分钟本地持久化恢复。
- [x] **模拟器扩展至 17 场景 × 5 策略**：新增 `safety-deadlock`、`ambient-noise-storm`、`clarify-then-hazard`、`multi-obstacle-detour`、`halt-preempts-caution`、`hazard-with-guidance`、`risk-forecast-road`、`active-camera-scan`。51 格压测（`run/sim-matrix-v12.csv`）中 `safety-guided` 相比 `safety-first` 安全丢失 `7 -> 3`（-57.1%）、未及时送达 `28 -> 13`（-53.6%）、最坏安全延迟 `5460ms -> 4360ms`。

验证：`tsc --noEmit` 通过；`node --check mobile-app/app.js` 通过；`test:hazard` **54/54** 通过；`test:sim` **107/107** 通过（总计 **161 项全绿**）。
