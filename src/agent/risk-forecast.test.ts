import test from "node:test";
import assert from "node:assert/strict";
import { forecastToUtterance, parseRiskForecastReply } from "./risk-forecast.js";

test("imminent vehicle-starting forecast (<=3s) maps to safety/halt with guidance", () => {
	const raw = JSON.stringify({
		kind: "vehicle-starting",
		timeHorizonSec: 3,
		speech: "前方汽车正在启动，约3秒后可能起步",
		guidance: "先在路边等一下",
		confidence: 0.85,
	});
	const forecast = parseRiskForecastReply(raw, ["f1", "f2"]);
	assert.equal(forecast.level, "imminent");
	const utterance = forecastToUtterance(forecast, 1000);
	assert.ok(utterance);
	assert.equal(utterance.kind, "safety");
	assert.equal(utterance.severity, "halt");
	assert.equal(utterance.guidance, "先在路边等一下");
	assert.equal(utterance.latchKey, "forecast:vehicle-starting");
});

test("emerging door-closing forecast (5s) maps to safety/caution", () => {
	const raw = '```json\n{"kind":"door-closing","timeHorizonSec":5,"speech":"前方旋转门约5秒后闭合","guidance":"放慢脚步等下一格","confidence":0.78}\n```';
	const forecast = parseRiskForecastReply(raw, ["f1"]);
	assert.equal(forecast.level, "emerging");
	const utterance = forecastToUtterance(forecast, 2000);
	assert.ok(utterance);
	assert.equal(utterance.severity, "caution");
});

test("none forecast produces null utterance", () => {
	const forecast = parseRiskForecastReply('{"kind":"none","timeHorizonSec":8,"speech":"","confidence":0.9}', ["f1"]);
	assert.equal(forecast.level, "none");
	assert.equal(forecastToUtterance(forecast, 3000), null);
});

test("low-confidence emerging forecast is filtered out and missing guidance gets a safe default", () => {
	const weak = parseRiskForecastReply('{"kind":"crowd-convergence","timeHorizonSec":6,"speech":"前方有人走来","confidence":0.35}', ["f1"]);
	assert.equal(forecastToUtterance(weak, 4000), null);

	const noGuide = parseRiskForecastReply('{"kind":"surface-transition","timeHorizonSec":2,"speech":"前面盲道中断","confidence":0.7}', ["f1"]);
	const u = forecastToUtterance(noGuide, 5000);
	assert.ok(u);
	assert.equal(u.guidance, "减速探路");
});
