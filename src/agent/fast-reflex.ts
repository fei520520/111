/**
 * FastReflex (30ms Spinal-Cord Layer): zero-network geometric looming / Time-to-Collision (TTC)
 * detector over the walkable path corridor ROI.
 *
 * Physics principle:
 *   Under perspective projection, an obstacle of width W at distance Z subtends image size s = f*W/Z.
 *   As it approaches at relative speed V = -dZ/dt, its relative expansion rate is:
 *       div = (ds/dt) / s = V / Z = 1 / TTC
 *   Under brightness constancy (I_x * u + I_y * v + I_t = 0) with radial expansion u = div*(x-cx),
 *   v = div*(y-cy) around the corridor center (cx, cy), the least-squares expansion estimator is:
 *       div = - sum( g_r * I_t ) / sum( g_r^2 )
 *   where g_r = I_x*(x-cx) + I_y*(y-cy) is the radial spatial gradient!
 *
 *   When `div > 0` is large AND corridor frame-difference energy confirms real motion (suppressing
 *   sensor noise on low-texture walls), TTC = 1 / div seconds. If TTC <= 1.8s, we emit an immediate
 *   on-device `safety/halt` reflex without waiting 2-3s for the cloud VLM.
 */
import type { Utterance } from "./response-arbiter.js";

export interface ReflexInspection {
	triggered: boolean;
	/** Estimated Time-to-Collision in seconds (Infinity when receding or static). */
	ttcSec: number;
	/** Estimated fractional expansion rate per second (1/s). */
	expansionRatePerSec: number;
	/** Mean absolute temporal brightness change inside the walkable corridor ROI (0..255). */
	corridorMotionMad: number;
}

export interface ReflexOptions {
	/** Trigger immediate halt when estimated TTC is at or below this threshold (default 1.8s). */
	ttcThresholdSec?: number;
	/** Minimum corridor temporal MAD required to reject sensor noise (default 7.5). */
	minCorridorMad?: number;
	/** Minimum valid radial gradient energy per pixel to reject blank walls (default 180). */
	minRadialGradEnergy?: number;
}

/**
 * Inspect two consecutive grayscale luma buffers (`width` x `height`, e.g. 64x48) separated by `dtMs`.
 * Focuses on the central-lower walkable path corridor: x in [20%, 80%], y in [30%, 92%].
 */
export function detectCorridorLooming(
	prevLuma: Uint8Array,
	currLuma: Uint8Array,
	width: number,
	height: number,
	dtMs: number,
	options: ReflexOptions = {},
): ReflexInspection {
	const ttcThresholdSec = options.ttcThresholdSec ?? 1.8;
	const minCorridorMad = options.minCorridorMad ?? 7.5;
	const minRadialGradEnergy = options.minRadialGradEnergy ?? 180;

	if (
		prevLuma.length !== width * height ||
		currLuma.length !== width * height ||
		width < 16 ||
		height < 16 ||
		dtMs < 15 ||
		dtMs > 1500
	) {
		return { triggered: false, ttcSec: Infinity, expansionRatePerSec: 0, corridorMotionMad: 0 };
	}

	const x0 = Math.max(1, Math.floor(width * 0.2));
	const x1 = Math.min(width - 2, Math.floor(width * 0.8));
	const y0 = Math.max(1, Math.floor(height * 0.3));
	const y1 = Math.min(height - 2, Math.floor(height * 0.92));

	const cx = (x0 + x1) * 0.5;
	const cy = (y0 + y1) * 0.5;
	const dtSec = dtMs / 1000;

	let num = 0;
	let den = 0;
	let madSum = 0;
	let count = 0;

	for (let y = y0; y <= y1; y++) {
		const row = y * width;
		const dy = y - cy;
		for (let x = x0; x <= x1; x++) {
			const idx = row + x;
			const dx = x - cx;

			// Average spatial gradient across prev and curr frames for stability
			const ix =
				0.25 *
				((currLuma[idx + 1]! - currLuma[idx - 1]!) +
					(prevLuma[idx + 1]! - prevLuma[idx - 1]!));
			const iy =
				0.25 *
				((currLuma[idx + width]! - currLuma[idx - width]!) +
					(prevLuma[idx + width]! - prevLuma[idx - width]!));
			const it = currLuma[idx]! - prevLuma[idx]!;

			const gr = ix * dx + iy * dy;
			num += -gr * it;
			den += gr * gr;
			madSum += Math.abs(it);
			count += 1;
		}
	}

	if (count === 0) {
		return { triggered: false, ttcSec: Infinity, expansionRatePerSec: 0, corridorMotionMad: 0 };
	}

	const corridorMotionMad = madSum / count;
	const meanGradEnergy = den / count;

	if (corridorMotionMad < minCorridorMad || meanGradEnergy < minRadialGradEnergy || den <= 1e-6) {
		return { triggered: false, ttcSec: Infinity, expansionRatePerSec: 0, corridorMotionMad };
	}

	// Fractional expansion per frame -> per second
	const divPerFrame = num / den;
	const expansionRatePerSec = divPerFrame / dtSec;

	if (expansionRatePerSec <= 0.05) {
		return { triggered: false, ttcSec: Infinity, expansionRatePerSec: Math.max(0, expansionRatePerSec), corridorMotionMad };
	}

	const ttcSec = 1 / expansionRatePerSec;
	const triggered = ttcSec <= ttcThresholdSec;
	return {
		triggered,
		ttcSec: Math.round(ttcSec * 100) / 100,
		expansionRatePerSec: Math.round(expansionRatePerSec * 100) / 100,
		corridorMotionMad: Math.round(corridorMotionMad * 10) / 10,
	};
}

export function reflexToUtterance(inspection: ReflexInspection, nowMs: number): Utterance | null {
	if (!inspection.triggered) return null;
	return {
		id: `reflex-ttc-${nowMs}`,
		kind: "safety",
		severity: "halt",
		guidance: "立刻停步",
		text: "正前方物体急速逼近",
		createdAtMs: nowMs,
		ttlMs: 3500,
		source: "fast-reflex",
		latchKey: "reflex:looming",
	};
}
