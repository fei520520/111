/**
 * RiskForecast: proactive 2-8 second dynamic risk prediction for blind/low-vision navigation.
 *
 * Unlike static obstacle detection (which warns about what is already blocking the path),
 * RiskForecast looks at sequential frames to anticipate *emerging* dangers across multiple scenes:
 *   - vehicle-starting    : parked car lights on / engine starting, may pull out in a few seconds
 *   - approaching-traffic : e-bike / cyclist / car accelerating toward the user
 *   - door-closing        : elevator / subway / revolving door about to close
 *   - crowd-convergence   : distracted pedestrians converging on the user's lane
 *   - surface-transition  : upcoming curb, wet patch, construction narrowing, or tactile-paving end
 *
 * Horizon-based tiering:
 *   - imminent (<= 3s) -> safety / halt    (preempts immediately)
 *   - emerging (3-8s)  -> safety / caution (warns early without violently cutting a routing answer)
 */
import type { SafetySeverity, Utterance } from "./response-arbiter.js";

export type RiskForecastKind =
	| "vehicle-starting"
	| "approaching-traffic"
	| "door-closing"
	| "crowd-convergence"
	| "surface-transition"
	| "none";

export type RiskHorizonLevel = "imminent" | "emerging" | "none";

export interface RiskForecast {
	id: string;
	kind: RiskForecastKind;
	level: RiskHorizonLevel;
	/** Estimated seconds until the predicted risk materialises (1-10s). */
	timeHorizonSec: number;
	/** Short spoken warning in Chinese, stating what may happen and what to do. */
	speech: string;
	/** Optional short detour/action hint fused with the warning. */
	guidance?: string;
	confidence: number;
	evidence: string[];
}

const VALID_KINDS: readonly RiskForecastKind[] = [
	"vehicle-starting",
	"approaching-traffic",
	"door-closing",
	"crowd-convergence",
	"surface-transition",
	"none",
];

export const RISK_FORECAST_PROMPT = `你是盲人出行助手的「前瞻风险预测」模块。请结合连续两帧画面，预测未来 2 到 8 秒内可能发生的动态风险（不限于路面车辆，也包括人群、电梯门/旋转门、路面变化）：
- vehicle-starting：路边汽车亮起尾灯/转向灯或正在启动，几秒后可能起步
- approaching-traffic：电动车、自行车或车辆正在靠近
- door-closing：电梯门、地铁门或旋转门即将关闭
- crowd-convergence：前方低头看手机的行人或人群正迎面交汇
- surface-transition：前方即将遇到台阶、积水、施工围挡收窄或盲道中断
- none：未来几秒内未发现明显动态风险

只输出一个 JSON 对象，不要 Markdown：
{"kind": "<类型>", "timeHorizonSec": <预计几秒后发生，1到10的数字>, "speech": "<中文短预警，18字以内>", "guidance": "<可选：简短避让或等待建议，10字以内>", "confidence": <0到1>}`;

export function parseRiskForecastReply(raw: string, frameIds: string[]): RiskForecast {
	const cleaned = raw.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
	const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
	const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned) as Record<string, unknown>;
	const rawKind = typeof parsed.kind === "string" ? parsed.kind : "none";
	const kind: RiskForecastKind = (VALID_KINDS as readonly string[]).includes(rawKind)
		? (rawKind as RiskForecastKind)
		: "none";
	const rawSec = typeof parsed.timeHorizonSec === "number" && Number.isFinite(parsed.timeHorizonSec)
		? Math.max(1, Math.min(10, Math.round(parsed.timeHorizonSec)))
		: 5;
	const level: RiskHorizonLevel = kind === "none" ? "none" : rawSec <= 3 ? "imminent" : "emerging";
	const speech = typeof parsed.speech === "string" ? parsed.speech.trim().slice(0, 45) : "";
	const guidance = typeof parsed.guidance === "string" ? parsed.guidance.trim().slice(0, 24) : "";
	const confidence = typeof parsed.confidence === "number" ? Math.max(0, Math.min(1, parsed.confidence)) : 0.6;
	return {
		id: `forecast:${kind}`,
		kind,
		level,
		timeHorizonSec: rawSec,
		speech: speech || (kind === "none" ? "" : `注意，约${rawSec}秒后前方有动态风险`),
		...(guidance ? { guidance } : {}),
		confidence,
		evidence: frameIds.slice(0, 6),
	};
}

const DEFAULT_GUIDANCE: Record<Exclude<RiskForecastKind, "none">, string> = {
	"vehicle-starting": "路边稍等",
	"approaching-traffic": "靠边停下",
	"door-closing": "放慢脚步",
	"crowd-convergence": "靠右缓行",
	"surface-transition": "减速探路",
};

/** Asymmetric confidence thresholds: imminent dangers tolerate more sensitivity than early cautions. */
export const FORECAST_MIN_CONFIDENCE = {
	imminent: 0.45,
	emerging: 0.6,
} as const;

export function forecastToUtterance(forecast: RiskForecast, nowMs: number): Utterance | null {
	if (forecast.level === "none" || !forecast.speech || forecast.kind === "none") return null;
	const minConf = forecast.level === "imminent" ? FORECAST_MIN_CONFIDENCE.imminent : FORECAST_MIN_CONFIDENCE.emerging;
	if (forecast.confidence < minConf) return null;
	const severity: SafetySeverity = forecast.level === "imminent" ? "halt" : "caution";
	const ttlMs = forecast.level === "imminent" ? 4500 : 8000;
	const guidance = forecast.guidance || DEFAULT_GUIDANCE[forecast.kind];
	return {
		id: `${forecast.id}-${nowMs}`,
		kind: "safety",
		severity,
		guidance,
		text: forecast.speech,
		createdAtMs: nowMs,
		ttlMs,
		source: "risk-forecast",
		evidence: forecast.evidence,
		confidence: forecast.confidence,
		latchKey: forecast.id,
	};
}
