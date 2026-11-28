import test from 'node:test';
import assert from 'node:assert/strict';

import {
    classifyBeamAndRange,
    computeRadialViewshed,
    isBearingWithinBeam,
    normalizeRangeStopsMeters,
    optimizeRadarSnap,
} from '../analysis/index.mjs';

function trace(overrides = {}) {
    const width = overrides.width ?? 9;
    const height = overrides.height ?? 9;
    return computeRadialViewshed({
        elevations: overrides.elevations ?? new Float32Array(width * height),
        width,
        height,
        observerColumn: overrides.observerColumn ?? Math.floor(width / 2),
        observerRow: overrides.observerRow ?? Math.floor(height / 2),
        pixelSizeMeters: overrides.pixelSizeMeters ?? 10,
        maxRangeMeters: overrides.maxRangeMeters ?? 30,
        observerHeightMeters: overrides.observerHeightMeters ?? 0,
        verticalUncertaintyMeters: overrides.verticalUncertaintyMeters ?? 0,
        observerHeightUncertaintyMeters: overrides.observerHeightUncertaintyMeters ?? 0,
        effectiveEarthRadiusFactor: overrides.effectiveEarthRadiusFactor ?? 0,
        azimuthBinCount: overrides.azimuthBinCount ?? 1024,
        angularToleranceRadians: 0,
    });
}

test('flat terrain is visible in every direction within the radial limit', () => {
    const result = trace();
    assert.equal(result.cancelled, false);
    for (let row = 0; row < 9; row++) {
        for (let column = 0; column < 9; column++) {
            const expected = Math.hypot(column - 4, row - 4) <= 3 ? 1 : 0;
            const index = row * 9 + column;
            assert.equal(result.minimumMask[index], expected, `minimum ${column},${row}`);
            assert.equal(result.nominalMask[index], expected, `nominal ${column},${row}`);
            assert.equal(result.maximumMask[index], expected, `maximum ${column},${row}`);
        }
    }
});

test('Earth curvature lowers farther flat cells behind the near horizon', () => {
    const elevations = new Float32Array(5);
    const curved = trace({
        elevations,
        width: 5,
        height: 1,
        observerColumn: 0,
        observerRow: 0,
        pixelSizeMeters: 10_000,
        maxRangeMeters: 40_000,
        effectiveEarthRadiusFactor: 1,
    });
    const planar = trace({
        elevations,
        width: 5,
        height: 1,
        observerColumn: 0,
        observerRow: 0,
        pixelSizeMeters: 10_000,
        maxRangeMeters: 40_000,
        effectiveEarthRadiusFactor: 0,
    });
    assert.equal(curved.nominalMask[1], 1);
    assert.equal(curved.nominalMask[4], 0);
    assert.equal(planar.nominalMask[4], 1);
});

test('blocking ridge hides lower terrain while remaining visible itself', () => {
    const width = 12;
    const elevations = new Float32Array(width * 3);
    const row = 1;
    elevations[row * width + 4] = 100;
    elevations[row * width + 9] = 500;
    const result = trace({
        elevations,
        width,
        height: 3,
        observerColumn: 1,
        observerRow: row,
        pixelSizeMeters: 20,
        maxRangeMeters: 210,
    });
    assert.equal(result.nominalMask[row * width + 4], 1, 'ridge is visible');
    assert.equal(result.nominalMask[row * width + 7], 0, 'low terrain behind ridge is hidden');
    assert.equal(result.nominalMask[row * width + 9], 1, 'high target clears the ridge');
});

test('uncertainty masks are nested and expose strict nominal/possible envelopes', () => {
    const width = 8;
    const row = 1;
    const elevations = new Float32Array(width * 3);
    elevations[row * width + 3] = 10;
    elevations[row * width + 5] = 21;
    elevations[row * width + 7] = 26;
    const uncertainty = new Float32Array(elevations.length).fill(5);
    const result = trace({
        elevations,
        width,
        height: 3,
        observerColumn: 1,
        observerRow: row,
        pixelSizeMeters: 10,
        maxRangeMeters: 70,
        verticalUncertaintyMeters: uncertainty,
        observerHeightUncertaintyMeters: 1,
    });
    let nominalOnly = 0;
    let possibleOnly = 0;
    for (let index = 0; index < elevations.length; index++) {
        assert.ok(result.minimumMask[index] <= result.nominalMask[index], `minimum subset at ${index}`);
        assert.ok(result.nominalMask[index] <= result.maximumMask[index], `nominal subset at ${index}`);
        if (!result.minimumMask[index] && result.nominalMask[index]) nominalOnly++;
        if (!result.nominalMask[index] && result.maximumMask[index]) possibleOnly++;
    }
    assert.ok(nominalOnly > 0, 'fixture produces at least one nominal-but-not-definite cell');
    assert.ok(possibleOnly > 0, 'fixture produces at least one possible-but-not-nominal cell');
});

test('beam math wraps through 359/0 degrees', () => {
    assert.equal(isBearingWithinBeam(359, 0, 4), true);
    assert.equal(isBearingWithinBeam(1, 0, 4), true);
    assert.equal(isBearingWithinBeam(3, 0, 4), false);
    assert.equal(isBearingWithinBeam(180, 0, 360), true);
});

test('classification uses slant range and exact A/B/C stop ownership', () => {
    const slantRangeMeters = new Float32Array([0, 99, 100, 199, 200, 300, 301]);
    const result = classifyBeamAndRange({
        slantRangeMeters,
        width: 7,
        height: 1,
        observerColumn: 0,
        observerRow: 0,
        rangeStopsMeters: [100, 200, 300],
        bearingDegrees: 90,
        beamWidthDegrees: 10,
    });
    assert.deepEqual([...result.bands], [0, 0, 1, 1, 2, 2, 0]);
    assert.deepEqual([...normalizeRangeStopsMeters([120, 40, 80])], [120, 120, 120]);
});

function optimizerFixture(overrides = {}) {
    const width = overrides.width ?? 9;
    const height = overrides.height ?? 9;
    return {
        elevations: overrides.elevations ?? new Float32Array(width * height),
        width,
        height,
        baseColumn: overrides.baseColumn ?? 4,
        baseRow: overrides.baseRow ?? 4,
        pixelSizeMeters: overrides.pixelSizeMeters ?? 10,
        snapRadiusMeters: overrides.snapRadiusMeters ?? 10,
        candidateSpacingMeters: overrides.candidateSpacingMeters ?? 10,
        maxCandidates: overrides.maxCandidates ?? 9,
        viewshed: {
            maxRangeMeters: overrides.maxRangeMeters ?? 30,
            observerHeightMeters: 0,
            verticalUncertaintyMeters: 0,
            observerHeightUncertaintyMeters: 0,
            effectiveEarthRadiusFactor: 0,
            azimuthBinCount: 1024,
            angularToleranceRadians: 0,
        },
        classification: {
            rangeStopsMeters: [0, 15, overrides.maxRangeMeters ?? 30],
            bearingDegrees: 0,
            beamWidthDegrees: 360,
        },
        bandWeights: overrides.bandWeights ?? [1, 1],
        slopePenaltySquareMetersPerGrade: overrides.slopePenaltySquareMetersPerGrade ?? 0,
        onProgress: overrides.onProgress,
        shouldCancel: overrides.shouldCancel,
    };
}

test('snap-off is identity and evaluates exactly the requested cell', () => {
    const result = optimizeRadarSnap(optimizerFixture({ snapRadiusMeters: 0 }));
    assert.equal(result.cancelled, false);
    assert.equal(result.selectedColumn, 4);
    assert.equal(result.selectedRow, 4);
    assert.equal(result.snapped, false);
    assert.equal(result.candidateCount, 1);
    assert.equal(result.evaluatedCandidates, 1);
});

test('snap optimizer finds the known bounded score optimum', () => {
    const elevations = new Float32Array(9 * 9);
    // The east candidate (5,4) has a zero central-difference slope. Every
    // other candidate in the one-cell search has a non-zero slope by design.
    elevations[4 * 9 + 3] = 10;
    elevations[4 * 9 + 2] = 10;
    elevations[3 * 9 + 3] = 10;
    elevations[5 * 9 + 3] = 10;
    const result = optimizeRadarSnap(optimizerFixture({
        elevations,
        bandWeights: [0, 0],
        slopePenaltySquareMetersPerGrade: 10_000,
    }));
    assert.equal(result.cancelled, false);
    assert.equal(result.selectedColumn, 5);
    assert.equal(result.selectedRow, 4);
    assert.equal(result.snapped, true);
    assert.ok(result.best.reliableAreaSquareMeters > 0);
});

test('snap optimizer supports cooperative cancellation with best-so-far', () => {
    let cancel = false;
    const result = optimizeRadarSnap(optimizerFixture({
        snapRadiusMeters: 20,
        maxCandidates: 25,
        onProgress(fraction) {
            if (fraction >= 1 / 10) cancel = true;
        },
        shouldCancel() {
            return cancel;
        },
    }));
    assert.equal(result.cancelled, true);
    assert.ok(result.evaluatedCandidates < result.candidateCount);
});

test('snap optimizer enforces max-candidate cap before tracing', () => {
    const result = optimizeRadarSnap(optimizerFixture({
        width: 41,
        height: 41,
        baseColumn: 20,
        baseRow: 20,
        snapRadiusMeters: 180,
        candidateSpacingMeters: 1,
        maxCandidates: 9,
        maxRangeMeters: 20,
    }));
    assert.equal(result.cancelled, false);
    assert.ok(result.candidateCount <= 9, String(result.candidateCount));
    assert.equal(result.evaluatedCandidates, result.candidateCount);
    assert.equal(result.limitedByCandidateCap, true);
});
