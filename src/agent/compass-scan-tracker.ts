/**
 * CompassScanTracker: closes the active-view-guidance loop with real compass/gyroscope heading.
 *
 * When ViewGuidance asks a blind user to "turn slowly to the right", the user cannot see how far
 * they have turned. This tracker computes the signed shortest angle delta across the 0/360 seam
 * and emits:
 *   - "turning"  : still rotating toward target window
 *   - "reached"  : entered target window (e.g. 25..45 deg) -> haptic tap + auto capture!
 *   - "overshot" : turned past 65 deg -> gentle cue to turn slightly back
 */

export type ScanTurnDirection = "left" | "right";
export type CompassScanStatus = "turning" | "reached" | "overshot";

export interface CompassScanSession {
	direction: ScanTurnDirection;
	startHeadingDeg: number;
	minAngleDeg: number;
	overshootAngleDeg: number;
}

/** Signed shortest angle delta in (-180, 180]: positive = clockwise (right), negative = counter-clockwise (left). */
export function shortestAngleDeltaDeg(fromDeg: number, toDeg: number): number {
	const raw = ((toDeg - fromDeg) % 360 + 540) % 360 - 180;
	return raw === -180 ? 180 : raw;
}

export function startCompassScan(
	direction: ScanTurnDirection,
	startHeadingDeg: number,
	minAngleDeg = 25,
	overshootAngleDeg = 65,
): CompassScanSession {
	return { direction, startHeadingDeg, minAngleDeg, overshootAngleDeg };
}

export function updateCompassScan(
	session: CompassScanSession,
	currentHeadingDeg: number,
): { status: CompassScanStatus; turnedDeg: number } {
	const delta = shortestAngleDeltaDeg(session.startHeadingDeg, currentHeadingDeg);
	// Positive `turnedDeg` means turning in the requested direction.
	const turnedDeg = session.direction === "right" ? delta : -delta;
	if (turnedDeg >= session.overshootAngleDeg) {
		return { status: "overshot", turnedDeg: Math.round(turnedDeg) };
	}
	if (turnedDeg >= session.minAngleDeg) {
		return { status: "reached", turnedDeg: Math.round(turnedDeg) };
	}
	return { status: "turning", turnedDeg: Math.round(turnedDeg) };
}
