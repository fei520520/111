import test from "node:test";
import assert from "node:assert/strict";
import { detectCorridorLooming, reflexToUtterance } from "./fast-reflex.js";

/** Render a smooth radial Gaussian blob centered in the walkable corridor to simulate an object at radius R. */
function renderBlobFrame(width: number, height: number, radiusPx: number): Uint8Array {
	const buf = new Uint8Array(width * height);
	const cx = width * 0.5;
	const cy = height * 0.61;
	const sigma2 = radiusPx * radiusPx;
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const r2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
			const val = 30 + Math.round(200 * Math.exp(-r2 / (2 * sigma2)));
			buf[y * width + x] = Math.max(0, Math.min(255, val));
		}
	}
	return buf;
}

test("rapidly expanding obstacle in walkable corridor triggers <1.8s TTC fast reflex halt", () => {
	const w = 64;
	const h = 48;
	// Object expands from radius 8px to 11px in 200ms (~1.5s TTC)
	const f1 = renderBlobFrame(w, h, 8);
	const f2 = renderBlobFrame(w, h, 11);
	const res = detectCorridorLooming(f1, f2, w, h, 200);
	assert.equal(res.triggered, true, `expected reflex trigger, got TTC=${res.ttcSec}s mad=${res.corridorMotionMad}`);
	assert.ok(res.ttcSec > 0.3 && res.ttcSec <= 1.8);

	const u = reflexToUtterance(res, 1000);
	assert.ok(u);
	assert.equal(u.kind, "safety");
	assert.equal(u.severity, "halt");
	assert.equal(u.source, "fast-reflex");
});

test("receding or static object does NOT trigger false-positive fast reflex", () => {
	const w = 64;
	const h = 48;
	const f1 = renderBlobFrame(w, h, 11);
	const f2 = renderBlobFrame(w, h, 8); // shrinking = moving away
	const receding = detectCorridorLooming(f1, f2, w, h, 200);
	assert.equal(receding.triggered, false);

	const same = detectCorridorLooming(f1, f1, w, h, 200);
	assert.equal(same.triggered, false);
});
