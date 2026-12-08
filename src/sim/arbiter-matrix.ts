/**
 * The data view behind `/sim`.
 *
 * A single animation shows what one policy did to one candidate stream. It cannot show whether the
 * result survives a slower voice or a later synthesis start, and those two knobs turned out to
 * matter: on the hazard-burst scenario the same policy loses one warning at a 0ms start delay and
 * three at 1600ms. So the simulator exposes the same scenarios as a grid instead of hiding them
 * behind one run.
 *
 * Everything here calls `simulatePolicy`, so the grid and the animation cannot report different
 * outcomes for the same cell.
 */
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { writeFile } from "node:fs/promises";
import { DEFAULT_SPEECH_RATE, SAFETY_DELIVERY_DEADLINE_MS, simulatePolicy } from "../agent/arbiter-sim.js";
import { SCENARIOS, findPolicy, findScenario } from "./arbiter-timeline.js";

export const MATRIX_MAX_POLICIES = 3;
export const MATRIX_MAX_DELAYS = 6;
export const MATRIX_MAX_RATE = 2;
export const DEFAULT_MATRIX_DELAYS = [0, 400, 800, 1200, 1600, 2000];

export interface MatrixCell {
	scenarioId: string;
	policy: string;
	startDelayMs: number;
	speechRate: number;
	safetyArrivals: number;
	safetySpoken: number;
	safetyLost: number;
	safetyLostStrict: number;
	safetyInTime: number;
	safetyLate: number;
	safetyUndelivered: number;
	safetyDeadlineMs: number;
	safetyMaxDelayMs: number | null;
	preemptions: number;
	spokenTotal: number;
	arrivalsTotal: number;
}

export interface MatrixAggregate {
	policy: string;
	cellCount: number;
	safetyLost: number;
	safetyLostStrict: number;
	safetyLate: number;
	safetyUndelivered: number;
	preemptions: number;
	worstSafetyDelayMs: number | null;
}

export interface MatrixResult {
	scenarios: Array<{ id: string; label: string }>;
	policies: Array<{ id: string; label: string }>;
	delays: number[];
	speechRate: number;
	safetyDeadlineMs: number;
	cells: MatrixCell[];
	aggregate: MatrixAggregate[];
}

export interface MatrixOptions {
	policies?: string[];
	delays?: number[];
	speechRate?: number;
	scenarioIds?: string[];
	safetyDeadlineMs?: number;
}

function sumRecord(record: Record<string, number>): number {
	return Object.values(record).reduce((total, value) => total + value, 0);
}

function clampDelays(values: number[] | undefined): number[] {
	const clean = (values ?? DEFAULT_MATRIX_DELAYS)
		.map((value) => Math.round(value))
		.filter((value) => Number.isFinite(value) && value >= 0 && value <= 3_000);
	const unique = [...new Set(clean)].slice(0, MATRIX_MAX_DELAYS);
	return unique.length ? unique.sort((a, b) => a - b) : [800];
}

function clampRate(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_SPEECH_RATE;
	return Math.min(MATRIX_MAX_RATE, Math.max(0.5, Math.round(value * 100) / 100));
}

function clampDeadline(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return SAFETY_DELIVERY_DEADLINE_MS;
	return Math.min(6_000, Math.max(500, Math.round(value)));
}

export function buildMatrix(options: MatrixOptions = {}): MatrixResult {
	const requestedPolicies = (options.policies ?? ["safety-first", "fifo"]).filter((id) => findPolicy(id) !== null);
	const policyIds = [...new Set(requestedPolicies.length ? requestedPolicies : ["safety-first"])].slice(0, MATRIX_MAX_POLICIES);
	const policies = policyIds.map((id) => findPolicy(id)!);
	const requestedScenarios = options.scenarioIds
		?.map((id) => findScenario(id))
		.filter((item): item is NonNullable<typeof item> => item !== null);
	const scenarios = requestedScenarios && requestedScenarios.length ? requestedScenarios : SCENARIOS;
	const delays = clampDelays(options.delays);
	const speechRate = clampRate(options.speechRate);
	const safetyDeadlineMs = clampDeadline(options.safetyDeadlineMs);

	const cells: MatrixCell[] = [];
	for (const scenario of scenarios) {
		// Build once per scenario: build() returns fresh objects, and reusing them is fine because
		// simulatePolicy never mutates its input.
		const trace = scenario.build();
		for (const policy of policies) {
			for (const startDelayMs of delays) {
				const metrics = simulatePolicy(trace, policy, { startDelayMs, speechRate, safetyDeadlineMs });
				cells.push({
					scenarioId: scenario.id,
					policy: policy.name,
					startDelayMs,
					speechRate,
					safetyArrivals: metrics.arrivals.safety,
					safetySpoken: metrics.spoken.safety,
					safetyLost: metrics.safetyLost,
					safetyLostStrict: metrics.safetyLostStrict,
					safetyInTime: metrics.safetyInTime,
					safetyLate: metrics.safetyLate,
					safetyUndelivered: metrics.safetyUndelivered,
					safetyDeadlineMs: metrics.safetyDeadlineMs,
					safetyMaxDelayMs: metrics.maxDelayMs.safety,
					preemptions: metrics.preemptions,
					spokenTotal: sumRecord(metrics.spoken),
					arrivalsTotal: sumRecord(metrics.arrivals),
				});
			}
		}
	}

	const aggregate: MatrixAggregate[] = policies.map((policy) => {
		const own = cells.filter((cell) => cell.policy === policy.name);
		const maxDelay = own.map((cell) => cell.safetyMaxDelayMs).filter((value): value is number => value !== null);
		return {
			policy: policy.name,
			cellCount: own.length,
			safetyLost: own.reduce((total, cell) => total + cell.safetyLost, 0),
			safetyLostStrict: own.reduce((total, cell) => total + cell.safetyLostStrict, 0),
			safetyLate: own.reduce((total, cell) => total + cell.safetyLate, 0),
			safetyUndelivered: own.reduce((total, cell) => total + cell.safetyUndelivered, 0),
			preemptions: own.reduce((total, cell) => total + cell.preemptions, 0),
			worstSafetyDelayMs: maxDelay.length ? Math.max(...maxDelay) : null,
		};
	});

	return {
		scenarios: scenarios.map(({ id, label }) => ({ id, label })),
		policies: policies.map((policy) => ({ id: policy.name, label: policy.name })),
		delays,
		speechRate,
		safetyDeadlineMs,
		cells,
		aggregate,
	};
}

const CSV_HEADER = [
	"scenario",
	"policy",
	"startDelayMs",
	"speechRate",
	"safetyArrivals",
	"safetySpoken",
	"safetyLost",
	"safetyLostStrict",
	"safetyInTime",
	"safetyLate",
	"safetyUndelivered",
	"safetyDeadlineMs",
	"safetyMaxDelayMs",
	"preemptions",
	"spokenTotal",
	"arrivalsTotal",
];

export function matrixToCsv(matrix: MatrixResult): string {
	const rows = matrix.cells.map((cell) => [
		cell.scenarioId,
		cell.policy,
		cell.startDelayMs,
		cell.speechRate,
		cell.safetyArrivals,
		cell.safetySpoken,
		cell.safetyLost,
		cell.safetyLostStrict,
		cell.safetyInTime,
		cell.safetyLate,
		cell.safetyUndelivered,
		cell.safetyDeadlineMs,
		cell.safetyMaxDelayMs ?? "",
		cell.preemptions,
		cell.spokenTotal,
		cell.arrivalsTotal,
	]);
	return [CSV_HEADER, ...rows].map((row) => row.join(",")).join("\n");
}

// --- CLI ---------------------------------------------------------------------

function isMain(): boolean {
	const entry = process.argv[1];
	if (!entry) return false;
	try {
		return import.meta.url === pathToFileURL(resolve(entry)).href;
	} catch {
		return false;
	}
}

async function main(): Promise<void> {
	const args = process.argv.slice(2);
	const valueOf = (name: string): string | undefined => {
		const index = args.indexOf(name);
		return index >= 0 ? args[index + 1] : undefined;
	};
	const list = (name: string): string[] | undefined => {
		const raw = valueOf(name);
		return raw ? raw.split(",").map((item) => item.trim()).filter(Boolean) : undefined;
	};
	const numbers = (name: string): number[] | undefined => {
		const raw = valueOf(name);
		if (!raw) return undefined;
		return raw.split(",").map((item) => Number(item.trim())).filter((item) => Number.isFinite(item));
	};

	const policies = list("--policies");
	const delays = numbers("--delays");
	const rates = numbers("--rate");
	const scenarios = list("--scenarios");
	const deadlines = numbers("--deadline");
	const matrix = buildMatrix({
		...(policies ? { policies } : {}),
		...(delays ? { delays } : {}),
		...(rates && rates.length > 0 ? { speechRate: rates[0]! } : {}),
		...(scenarios ? { scenarioIds: scenarios } : {}),
		...(deadlines && deadlines.length > 0 ? { safetyDeadlineMs: deadlines[0]! } : {}),
	});

	const pad = (value: string | number, width: number): string => String(value).padEnd(width);
	console.log(`延迟 ${matrix.delays.join("/")}ms · 语速 ×${matrix.speechRate} · 送达上限 ${matrix.safetyDeadlineMs}ms`);
	console.log([pad("scenario", 26), pad("policy", 26), ...matrix.delays.map((delay) => pad(`d${delay}`, 26))].join(" "));
	for (const scenario of matrix.scenarios) {
		for (const policy of matrix.policies) {
			const row = matrix.delays.map((delay) => {
				const cell = matrix.cells.find((item) => item.scenarioId === scenario.id && item.policy === policy.id && item.startDelayMs === delay);
				return cell ? pad(`丢${cell.safetyLost}/迟${cell.safetyLate}/严${cell.safetyLostStrict}/断${cell.preemptions}`, 26) : pad("-", 26);
			});
			console.log([pad(scenario.id, 26), pad(policy.id, 26), ...row].join(" "));
		}
	}
	console.log("--- aggregate ---");
	for (const item of matrix.aggregate) {
		console.log(`${pad(item.policy, 26)} 丢失 ${item.safetyLost} · 迟到 ${item.safetyLate} · 未及时 ${item.safetyUndelivered} · 严格 ${item.safetyLostStrict} · 打断 ${item.preemptions} · 最坏安全延迟 ${item.worstSafetyDelayMs ?? "—"}ms`);
	}

	const csvPath = valueOf("--csv");
	if (csvPath) {
		await writeFile(resolve(csvPath), `${matrixToCsv(matrix)}\n`, "utf8");
		console.log(`CSV 已写入 ${resolve(csvPath)}`);
	}
}

if (isMain()) {
	await main();
}
