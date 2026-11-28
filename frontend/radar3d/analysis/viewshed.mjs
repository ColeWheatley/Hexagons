import {
    EARTH_MEAN_RADIUS_METERS,
    FULL_CIRCLE_RADIANS,
    bearingRadiansFromCellDelta,
    clamp,
    uncertaintyAccessor,
    validateObserverCell,
    validateRaster,
} from './geometry.mjs';

function nextPowerOfTwo(value) {
    return 2 ** Math.ceil(Math.log2(Math.max(1, value)));
}

export function recommendedAzimuthBinCount(maxRangeMeters, pixelSizeMeters) {
    const circumferenceCells = FULL_CIRCLE_RADIANS * maxRangeMeters / pixelSizeMeters;
    return clamp(nextPowerOfTwo(circumferenceCells * 1.25), 1024, 16384);
}

function cancelledResult(stage, progress) {
    return { cancelled: true, stage, progress };
}

/**
 * Trace a full-360 viewshed once, independent of antenna beam and A/B/C stops.
 *
 * The three masks are nested certainty envelopes:
 * - minimumMask: definitely visible under conservative elevation bounds.
 * - nominalMask: visible at nominal elevations.
 * - maximumMask: possibly visible under optimistic elevation bounds.
 *
 * Terrain uncertainty applies to every cell, including observer ground.
 * Observer-height uncertainty applies only to antenna height. Conservative
 * extrema intentionally over-bound correlated errors; they are planning masks,
 * not calibrated probabilities.
 */
export function computeRadialViewshed({
    elevations,
    width,
    height,
    observerColumn,
    observerRow,
    pixelSizeMeters,
    maxRangeMeters,
    observerHeightMeters = 2,
    verticalUncertaintyMeters = 0,
    observerHeightUncertaintyMeters = 0,
    effectiveEarthRadiusFactor = 4 / 3,
    azimuthBinCount = null,
    angularToleranceRadians = 1e-12,
    onProgress = null,
    shouldCancel = null,
}) {
    validateRaster(elevations, width, height);
    validateObserverCell(observerColumn, observerRow, width, height);
    const pixelSize = Number(pixelSizeMeters);
    const maxRange = Number(maxRangeMeters);
    if (!(pixelSize > 0) || !Number.isFinite(pixelSize)) {
        throw new RangeError('pixelSizeMeters must be finite and positive');
    }
    if (!(maxRange >= 0) || !Number.isFinite(maxRange)) {
        throw new RangeError('maxRangeMeters must be finite and non-negative');
    }
    const observerHeight = Number(observerHeightMeters);
    const heightUncertainty = Number(observerHeightUncertaintyMeters);
    if (!Number.isFinite(observerHeight)) throw new TypeError('observerHeightMeters must be finite');
    if (!Number.isFinite(heightUncertainty) || heightUncertainty < 0) {
        throw new RangeError('observerHeightUncertaintyMeters must be finite and non-negative');
    }
    const tolerance = Number(angularToleranceRadians);
    if (!Number.isFinite(tolerance) || tolerance < 0) {
        throw new RangeError('angularToleranceRadians must be finite and non-negative');
    }

    const cellCount = width * height;
    const uncertaintyAt = uncertaintyAccessor(verticalUncertaintyMeters, cellCount);
    const observerIndex = observerRow * width + observerColumn;
    const observerGround = elevations[observerIndex];
    if (!Number.isFinite(observerGround)) throw new RangeError('observer must be placed on valid terrain');
    const observerGroundUncertainty = uncertaintyAt(observerIndex);
    const observerNominal = observerGround + observerHeight;
    const observerMinimum = observerGround - observerGroundUncertainty
        + observerHeight - heightUncertainty;
    const observerMaximum = observerGround + observerGroundUncertainty
        + observerHeight + heightUncertainty;

    const radiusFactor = Number(effectiveEarthRadiusFactor);
    if (!Number.isFinite(radiusFactor)) throw new TypeError('effectiveEarthRadiusFactor must be finite');
    const effectiveEarthRadius = radiusFactor > 0
        ? EARTH_MEAN_RADIUS_METERS * radiusFactor
        : Infinity;
    const maxRadiusCells = Math.ceil(maxRange / pixelSize);
    const radialBinCount = maxRadiusCells + 1;
    const radialHeads = new Int32Array(radialBinCount);
    radialHeads.fill(-1);
    const nextCell = new Int32Array(cellCount);
    nextCell.fill(-1);
    let candidateCount = 0;

    const minimumColumn = Math.max(0, observerColumn - maxRadiusCells);
    const maximumColumn = Math.min(width - 1, observerColumn + maxRadiusCells);
    const minimumRow = Math.max(0, observerRow - maxRadiusCells);
    const maximumRow = Math.min(height - 1, observerRow + maxRadiusCells);
    for (let row = minimumRow; row <= maximumRow; row++) {
        const deltaRow = row - observerRow;
        for (let column = minimumColumn; column <= maximumColumn; column++) {
            const deltaColumn = column - observerColumn;
            if (deltaColumn === 0 && deltaRow === 0) continue;
            const distanceCells = Math.hypot(deltaColumn, deltaRow);
            const horizontalDistance = distanceCells * pixelSize;
            if (horizontalDistance > maxRange) continue;
            const index = row * width + column;
            if (!Number.isFinite(elevations[index])) continue;
            // Validate uncertainty during candidate construction, so a bad QA
            // pixel cannot silently affect just one certainty horizon.
            uncertaintyAt(index);
            const radialBin = Math.min(maxRadiusCells, Math.floor(distanceCells));
            nextCell[index] = radialHeads[radialBin];
            radialHeads[radialBin] = index;
            candidateCount++;
        }
        if (shouldCancel?.()) return cancelledResult('candidate-build', 0);
    }

    const bins = azimuthBinCount == null
        ? recommendedAzimuthBinCount(maxRange, pixelSize)
        : Math.trunc(Number(azimuthBinCount));
    if (!Number.isInteger(bins) || bins < 8 || bins > 131072) {
        throw new RangeError('azimuthBinCount must be an integer from 8 through 131072');
    }
    const binAngularWidth = FULL_CIRCLE_RADIANS / bins;
    const worstBlockingHorizon = new Float64Array(bins);
    const nominalHorizon = new Float64Array(bins);
    const bestOpenHorizon = new Float64Array(bins);
    worstBlockingHorizon.fill(-Infinity);
    nominalHorizon.fill(-Infinity);
    bestOpenHorizon.fill(-Infinity);

    const minimumMask = new Uint8Array(cellCount);
    const nominalMask = new Uint8Array(cellCount);
    const maximumMask = new Uint8Array(cellCount);
    const slantRangeMeters = new Float32Array(cellCount);
    slantRangeMeters.fill(Infinity);
    minimumMask[observerIndex] = 1;
    nominalMask[observerIndex] = 1;
    maximumMask[observerIndex] = 1;
    slantRangeMeters[observerIndex] = 0;

    let evaluated = 0;
    let minimumVisible = 1;
    let nominalVisible = 1;
    let maximumVisible = 1;
    let enforcedNominal = 0;
    let enforcedMaximum = 0;

    const anglesForCell = (index) => {
        const row = Math.floor(index / width);
        const column = index - row * width;
        const deltaColumn = column - observerColumn;
        const deltaRow = row - observerRow;
        const horizontalDistance = Math.hypot(deltaColumn, deltaRow) * pixelSize;
        const curvatureDrop = Number.isFinite(effectiveEarthRadius)
            ? horizontalDistance * horizontalDistance / (2 * effectiveEarthRadius)
            : 0;
        const ground = elevations[index] - curvatureDrop;
        const uncertainty = uncertaintyAt(index);
        const targetMinimum = ground - uncertainty;
        const targetMaximum = ground + uncertainty;
        return {
            bearingRadians: bearingRadiansFromCellDelta(deltaColumn, deltaRow),
            horizontalDistance,
            targetDefiniteAngle: Math.atan2(targetMinimum - observerMaximum, horizontalDistance),
            targetNominalAngle: Math.atan2(ground - observerNominal, horizontalDistance),
            targetPossibleAngle: Math.atan2(targetMaximum - observerMinimum, horizontalDistance),
            blockerWorstAngle: Math.atan2(targetMaximum - observerMinimum, horizontalDistance),
            blockerNominalAngle: Math.atan2(ground - observerNominal, horizontalDistance),
            blockerBestAngle: Math.atan2(targetMinimum - observerMaximum, horizontalDistance),
            nominalVerticalDifference: ground - observerNominal,
        };
    };

    for (let radialBin = 0; radialBin < radialBinCount; radialBin++) {
        // Evaluate an entire annulus against only nearer annuli. This removes
        // row-order artifacts among cells at effectively the same range.
        for (let index = radialHeads[radialBin]; index !== -1; index = nextCell[index]) {
            const angles = anglesForCell(index);
            const centerBin = Math.min(bins - 1, Math.floor(angles.bearingRadians / binAngularWidth));
            const rawMinimum = angles.targetDefiniteAngle + tolerance >= worstBlockingHorizon[centerBin];
            const rawNominal = angles.targetNominalAngle + tolerance >= nominalHorizon[centerBin];
            const rawMaximum = angles.targetPossibleAngle + tolerance >= bestOpenHorizon[centerBin];
            const nominal = rawNominal || rawMinimum;
            const maximum = rawMaximum || nominal;
            if (!rawNominal && rawMinimum) enforcedNominal++;
            if (!rawMaximum && nominal) enforcedMaximum++;
            if (rawMinimum) {
                minimumMask[index] = 1;
                minimumVisible++;
            }
            if (nominal) {
                nominalMask[index] = 1;
                nominalVisible++;
            }
            if (maximum) {
                maximumMask[index] = 1;
                maximumVisible++;
            }
            slantRangeMeters[index] = Math.hypot(
                angles.horizontalDistance,
                angles.nominalVerticalDifference,
            );
            evaluated++;
        }

        // Then add this annulus to all three horizons. A square raster cell has
        // a finite azimuth footprint; splatting the half diagonal prevents thin
        // ridges from leaking alternating pixels between infinitesimal rays.
        for (let index = radialHeads[radialBin]; index !== -1; index = nextCell[index]) {
            const angles = anglesForCell(index);
            const centerBin = Math.min(bins - 1, Math.floor(angles.bearingRadians / binAngularWidth));
            const halfAngularFootprint = Math.atan2(
                pixelSize * Math.SQRT1_2,
                Math.max(pixelSize * 0.5, angles.horizontalDistance),
            );
            const binRadius = Math.max(1, Math.ceil(halfAngularFootprint / binAngularWidth));
            for (let offset = -binRadius; offset <= binRadius; offset++) {
                const bin = (centerBin + offset + bins) % bins;
                if (angles.blockerWorstAngle > worstBlockingHorizon[bin]) {
                    worstBlockingHorizon[bin] = angles.blockerWorstAngle;
                }
                if (angles.blockerNominalAngle > nominalHorizon[bin]) {
                    nominalHorizon[bin] = angles.blockerNominalAngle;
                }
                if (angles.blockerBestAngle > bestOpenHorizon[bin]) {
                    bestOpenHorizon[bin] = angles.blockerBestAngle;
                }
            }
        }
        const progress = radialBinCount <= 1 ? 1 : radialBin / (radialBinCount - 1);
        onProgress?.(progress);
        if (shouldCancel?.()) return cancelledResult('radial-trace', progress);
    }
    onProgress?.(1);

    return {
        cancelled: false,
        minimumMask,
        nominalMask,
        maximumMask,
        slantRangeMeters,
        observer: {
            column: observerColumn,
            row: observerRow,
            groundElevationMeters: observerGround,
            nominalElevationMeters: observerNominal,
            minimumElevationMeters: observerMinimum,
            maximumElevationMeters: observerMaximum,
        },
        stats: {
            candidates: candidateCount,
            evaluated,
            minimumVisible,
            nominalVisible,
            maximumVisible,
            azimuthBins: bins,
            radialBins: radialBinCount,
            enforcedNominal,
            enforcedMaximum,
        },
    };
}
