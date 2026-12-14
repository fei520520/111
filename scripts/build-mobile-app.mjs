import { cpSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";

const root = process.cwd();
const distAgent = resolve(root, "dist/agent");
const targetCore = resolve(root, "mobile-app/core");

const CORE_FILES = [
	"response-arbiter.js",
	"hazard-watch.js",
	"risk-forecast.js",
	"view-guidance.js",
	"local-safety-guard.js",
	"compass-scan-tracker.js",
	"travel-mode.js",
	"dialogue-memory.js",
	"fast-reflex.js",
	"telemetry-stats.js",
	"spatial-interaction.js",
];

mkdirSync(targetCore, { recursive: true });

for (const file of CORE_FILES) {
	const src = resolve(distAgent, file);
	if (!existsSync(src)) {
		throw new Error(`Missing compiled core file: ${src}. Run "npm run build" first.`);
	}
	cpSync(src, resolve(targetCore, file));
}

console.log(`Synced ${CORE_FILES.length} core modules to mobile-app/core/`);
