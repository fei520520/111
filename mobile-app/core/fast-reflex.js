/**
 * Inspect two consecutive grayscale luma buffers (`width` x `height`, e.g. 64x48) separated by `dtMs`.
 * Focuses on the central-lower walkable path corridor: x in [20%, 80%], y in [30%, 92%].
 */
export function detectCorridorLooming(prevLuma, currLuma, width, height, dtMs, options = {}) {
    const ttcThresholdSec = options.ttcThresholdSec ?? 1.8;
    const minCorridorMad = options.minCorridorMad ?? 7.5;
    const minRadialGradEnergy = options.minRadialGradEnergy ?? 180;
    if (prevLuma.length !== width * height ||
        currLuma.length !== width * height ||
        width < 16 ||
        height < 16 ||
        dtMs < 15 ||
        dtMs > 1500) {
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
            const ix = 0.25 *
                ((currLuma[idx + 1] - currLuma[idx - 1]) +
                    (prevLuma[idx + 1] - prevLuma[idx - 1]));
            const iy = 0.25 *
                ((currLuma[idx + width] - currLuma[idx - width]) +
                    (prevLuma[idx + width] - prevLuma[idx - width]));
            const it = currLuma[idx] - prevLuma[idx];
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
export function reflexToUtterance(inspection, nowMs) {
    if (!inspection.triggered)
        return null;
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
