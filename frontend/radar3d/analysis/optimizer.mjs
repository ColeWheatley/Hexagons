import { classifyBeamAndRange } from './classification.mjs';
import { validateObserverCell, validateRaster } from './geometry.mjs';
import { computeRadialViewshed } from './viewshed.mjs';

function localSlopeGrade(elevations, width, height, column, row, pixelSize) {
    const center = elevations[row * width + column];
    const left = column > 0 ? elevations[row * width + column - 1] : center;
    const right = column + 1 < width ? elevations[row * width + column + 1] : center;
    const top = row > 0 ? elevations[(row - 1) * width + column] : center;
    const bottom = row + 1 < height ? elevations[(row + 1) * width + column] : center;
    const dzdx = Number.isFinite(left) && Number.isFinite(right)
        ? (right - left) / (column > 0 && column + 1 < width ? 2 * pixelSize : pixelSize)
        : 0;
    const dzdy = Number.isFinite(top) && Number.isFinite(bottom)
        ? (bottom - top) / (row > 0 && row + 1 < height ? 2 * pixelSize : pixelSize)
        : 0;
    return Math.hypot(dzdx, dzdy);
}

function buildBoundedCandidates({
    elevations,
    width,
    height,
    baseColumn,
    baseRow,
    pixelSizeMeters,
    snapRadiusMeters,
    candidateSpacingMeters,
    maxCandidates,
}) {
    const radiusCells = Math.floor(snapRadiusMeters / pixelSizeMeters);
    const requestedStepCells = Math.max(1, Math.ceil(candidateSpacingMeters / pixelSizeMeters));
    if (radiusCells <= 0 || maxCandidates === 1) {
        return {
            candidates: [{ column: baseColumn, row: baseRow, distanceMeters: 0 }],
            effectiveStepCells: Math.max(1, radiusCells + 1),
            limitedByCap: maxCandidates === 1 && radiusCells > 0,
        };
    }
    // A centered (2h+1)^2 lattice is bounded before iteration begins. This is
    // intentionally conservative for non-square maxCandidates values.
    const halfSlots = Math.max(0, Math.floor((Math.sqrt(maxCandidates) - 1) / 2));
    const capStepCells = halfSlots > 0 ? Math.ceil(radiusCells / halfSlots) : radiusCells + 1;
    const effectiveStepCells = Math.max(requestedStepCells, capStepCells);
    const maximumOffsetSlots = Math.floor(radiusCells / effectiveStepCells);
    const candidates = [];
    for (let rowSlot = -maximumOffsetSlots; rowSlot <= maximumOffsetSlots; rowSlot++) {
        const deltaRow = rowSlot * effectiveStepCells;
        for (let columnSlot = -maximumOffsetSlots; columnSlot <= maximumOffsetSlots; columnSlot++) {
            const deltaColumn = columnSlot * effectiveStepCells;
            const distanceCells = Math.hypot(deltaColumn, deltaRow);
            if (distanceCells > radiusCells) continue;
            const column = baseColumn + deltaColumn;
            const row = baseRow + deltaRow;
            if (column < 0 || column >= width || row < 0 || row >= height) continue;
            if (!Number.isFinite(elevations[row * width + column])) continue;
            candidates.push({
                column,
                row,
                distanceMeters: distanceCells * pixelSizeMeters,
            });
        }
    }
    if (!candidates.some((candidate) => candidate.column === baseColumn && candidate.row === baseRow)) {
        candidates.push({ column: baseColumn, row: baseRow, distanceMeters: 0 });
    }
    candidates.sort((left, right) => left.distanceMeters - right.distanceMeters
        || left.row - right.row || left.column - right.column);
    const limitedByCap = effectiveStepCells > requestedStepCells || candidates.length > maxCandidates;
    if (candidates.length > maxCandidates) candidates.length = maxCandidates;
    return { candidates, effectiveStepCells, limitedByCap };
}

function scoreMinimumVisibility(minimumMask, bands, pixelArea, weights) {
    let nearCells = 0;
    let farCells = 0;
    for (let index = 0; index < minimumMask.length; index++) {
        if (minimumMask[index] === 0) continue;
        if (bands[index] === 1) nearCells++;
        else if (bands[index] === 2) farCells++;
    }
    const reliableAreaSquareMeters = (nearCells + farCells) * pixelArea;
    const weightedAreaSquareMeters = (
        nearCells * weights[0] + farCells * weights[1]
    ) * pixelArea;
    return { nearCells, farCells, reliableAreaSquareMeters, weightedAreaSquareMeters };
}

/**
 * Search a bounded lattice of valid raster cells and maximize definitely
 * visible weighted surface area minus a local-slope penalty.
 */
export function optimizeRadarSnap({
    elevations,
    width,
    height,
    baseColumn,
    baseRow,
    pixelSizeMeters,
    snapRadiusMeters = 0,
    candidateSpacingMeters = null,
    maxCandidates = 64,
    viewshed = {},
    classification = {},
    bandWeights = [1, 1],
    slopePenaltySquareMetersPerGrade = 0,
    onProgress = null,
    shouldCancel = null,
}) {
    validateRaster(elevations, width, height);
    validateObserverCell(baseColumn, baseRow, width, height);
    if (!Number.isFinite(elevations[baseRow * width + baseColumn])) {
        throw new RangeError('base observer cell must contain valid terrain');
    }
    const pixelSize = Number(pixelSizeMeters);
    const radius = Number(snapRadiusMeters);
    const spacing = candidateSpacingMeters == null ? pixelSize : Number(candidateSpacingMeters);
    const candidateLimit = Math.max(1, Math.trunc(Number(maxCandidates)));
    if (!(pixelSize > 0) || !Number.isFinite(pixelSize)) throw new RangeError('pixel size must be positive');
    if (!(radius >= 0) || !Number.isFinite(radius)) throw new RangeError('snap radius must be non-negative');
    if (!(spacing > 0) || !Number.isFinite(spacing)) throw new RangeError('candidate spacing must be positive');
    if (!Number.isFinite(candidateLimit)) throw new RangeError('maxCandidates must be finite');
    if (!Array.isArray(bandWeights) && !ArrayBuffer.isView(bandWeights)) {
        throw new TypeError('bandWeights must contain near and far weights');
    }
    if (bandWeights.length !== 2 || ![...bandWeights].every((value) => Number.isFinite(Number(value)))) {
        throw new RangeError('bandWeights must contain two finite values');
    }
    const weights = [Number(bandWeights[0]), Number(bandWeights[1])];
    const slopePenalty = Number(slopePenaltySquareMetersPerGrade);
    if (!Number.isFinite(slopePenalty) || slopePenalty < 0) {
        throw new RangeError('slope penalty must be finite and non-negative');
    }

    const candidatePlan = buildBoundedCandidates({
        elevations,
        width,
        height,
        baseColumn,
        baseRow,
        pixelSizeMeters: pixelSize,
        snapRadiusMeters: radius,
        candidateSpacingMeters: spacing,
        maxCandidates: candidateLimit,
    });
    const total = candidatePlan.candidates.length;
    let best = null;
    let evaluatedCandidates = 0;
    onProgress?.(0, { completed: 0, total, bestScore: null });

    for (let candidateIndex = 0; candidateIndex < total; candidateIndex++) {
        if (shouldCancel?.()) {
            return {
                cancelled: true,
                best,
                evaluatedCandidates,
                candidateCount: total,
                effectiveCandidateSpacingMeters: candidatePlan.effectiveStepCells * pixelSize,
                limitedByCandidateCap: candidatePlan.limitedByCap,
            };
        }
        const candidate = candidatePlan.candidates[candidateIndex];
        const trace = computeRadialViewshed({
            ...viewshed,
            elevations,
            width,
            height,
            observerColumn: candidate.column,
            observerRow: candidate.row,
            pixelSizeMeters: pixelSize,
            onProgress: (fraction) => {
                onProgress?.((candidateIndex + fraction) / total, {
                    completed: candidateIndex,
                    total,
                    bestScore: best?.score ?? null,
                });
            },
            shouldCancel,
        });
        if (trace.cancelled) {
            return {
                cancelled: true,
                best,
                evaluatedCandidates,
                candidateCount: total,
                effectiveCandidateSpacingMeters: candidatePlan.effectiveStepCells * pixelSize,
                limitedByCandidateCap: candidatePlan.limitedByCap,
            };
        }
        const bandResult = classifyBeamAndRange({
            ...classification,
            slantRangeMeters: trace.slantRangeMeters,
            width,
            height,
            observerColumn: candidate.column,
            observerRow: candidate.row,
        });
        const area = scoreMinimumVisibility(
            trace.minimumMask,
            bandResult.bands,
            pixelSize * pixelSize,
            weights,
        );
        const slopeGrade = localSlopeGrade(
            elevations,
            width,
            height,
            candidate.column,
            candidate.row,
            pixelSize,
        );
        const score = area.weightedAreaSquareMeters - slopePenalty * slopeGrade;
        const result = {
            column: candidate.column,
            row: candidate.row,
            snapDistanceMeters: candidate.distanceMeters,
            score,
            slopeGrade,
            ...area,
            viewshed: trace,
            classification: bandResult,
        };
        if (!best || score > best.score || (
            score === best.score && candidate.distanceMeters < best.snapDistanceMeters
        )) {
            best = result;
        }
        evaluatedCandidates++;
        onProgress?.((candidateIndex + 1) / total, {
            completed: candidateIndex + 1,
            total,
            bestScore: best.score,
        });
    }

    return {
        cancelled: false,
        best,
        selectedColumn: best.column,
        selectedRow: best.row,
        snapped: best.column !== baseColumn || best.row !== baseRow,
        evaluatedCandidates,
        candidateCount: total,
        effectiveCandidateSpacingMeters: candidatePlan.effectiveStepCells * pixelSize,
        limitedByCandidateCap: candidatePlan.limitedByCap,
    };
}
