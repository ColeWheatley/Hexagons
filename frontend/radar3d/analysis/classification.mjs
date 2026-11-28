import {
    bearingFromCellDelta,
    isBearingWithinBeam,
    validateObserverCell,
} from './geometry.mjs';

/** Preserve slider intent while enforcing 0 <= A <= B <= C. */
export function normalizeRangeStopsMeters(rangeStopsMeters) {
    if (!Array.isArray(rangeStopsMeters) && !ArrayBuffer.isView(rangeStopsMeters)) {
        throw new TypeError('rangeStopsMeters must contain A, B, and C');
    }
    if (rangeStopsMeters.length !== 3) throw new RangeError('rangeStopsMeters must have length 3');
    const a = Math.max(0, Number(rangeStopsMeters[0]));
    const bInput = Math.max(0, Number(rangeStopsMeters[1]));
    const cInput = Math.max(0, Number(rangeStopsMeters[2]));
    if (![a, bInput, cInput].every(Number.isFinite)) {
        throw new TypeError('range stops must be finite');
    }
    const b = Math.max(a, bInput);
    const c = Math.max(b, cInput);
    return new Float64Array([a, b, c]);
}

/**
 * Classify cached slant ranges without re-running the terrain trace.
 *
 * Band code 0 is outside the beam/stops; 1 owns [A,B); 2 owns [B,C].
 * The observer cell is always 0. Exact stop ownership is therefore A->1,
 * B->2, and C->2.
 */
export function classifyBeamAndRange({
    slantRangeMeters,
    width,
    height,
    observerColumn,
    observerRow,
    rangeStopsMeters,
    bearingDegrees = 0,
    beamWidthDegrees = 360,
}) {
    if (!(slantRangeMeters instanceof Float32Array || slantRangeMeters instanceof Float64Array)) {
        throw new TypeError('slantRangeMeters must be Float32Array or Float64Array');
    }
    if (slantRangeMeters.length !== width * height) {
        throw new RangeError('slant-range dimensions do not match the raster');
    }
    validateObserverCell(observerColumn, observerRow, width, height);
    const [stopA, stopB, stopC] = normalizeRangeStopsMeters(rangeStopsMeters);
    const bands = new Uint8Array(width * height);
    let nearCount = 0;
    let farCount = 0;
    for (let index = 0; index < bands.length; index++) {
        const row = Math.floor(index / width);
        const column = index - row * width;
        const deltaColumn = column - observerColumn;
        const deltaRow = row - observerRow;
        if (deltaColumn === 0 && deltaRow === 0) continue;
        const slantRange = slantRangeMeters[index];
        if (!Number.isFinite(slantRange) || slantRange < stopA || slantRange > stopC) continue;
        const bearing = bearingFromCellDelta(deltaColumn, deltaRow);
        if (!isBearingWithinBeam(bearing, bearingDegrees, beamWidthDegrees)) continue;
        if (slantRange < stopB) {
            bands[index] = 1;
            nearCount++;
        } else {
            bands[index] = 2;
            farCount++;
        }
    }
    return {
        bands,
        rangeStopsMeters: new Float64Array([stopA, stopB, stopC]),
        stats: { nearCount, farCount },
    };
}
