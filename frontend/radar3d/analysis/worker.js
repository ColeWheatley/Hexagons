import {
    classifyBeamAndRange,
    computeRadialViewshed,
    optimizeRadarSnap,
} from './index.mjs';
import { createWasmViewshed } from './wasm_viewshed.mjs';

let wasmViewshed = null;
if (typeof RADAR_VIEWSHED_WASM === 'string') {
    try {
        wasmViewshed = createWasmViewshed(Uint8Array.from(atob(RADAR_VIEWSHED_WASM), c => c.charCodeAt(0)));
    } catch {
        // A browser policy or a missing WebAssembly runtime leaves the JS path available.
    }
}

let source = null;
let coarse = null;
let activeTrace = null;
let activeObserver = null;
let activeJobId = 0;
// Latest-wins job slot: analyze/optimize messages overwrite pendingJob and the
// scheduled runner executes only the newest one. cancelCell is an Int32Array
// over a SharedArrayBuffer (when the page is cross-origin isolated) that the
// client bumps to the newest jobId, letting shouldCancel abort a trace
// mid-flight; without it, cancellation resolves at job boundaries.
let pendingJob = null;
let latestJobId = 0;
let cancelCell = null;
let runScheduled = false;
let combinedUncertainty = null;
let combinedUncertaintyExtra = NaN;
let coarseCombinedUncertainty = null;
let coarseCombinedUncertaintyExtra = NaN;

function downsampleElevations(elevations, width, height, factor = 4) {
    const coarseWidth = Math.ceil(width / factor);
    const coarseHeight = Math.ceil(height / factor);
    const values = new Float32Array(coarseWidth * coarseHeight);
    values.fill(NaN);
    for (let coarseRow = 0; coarseRow < coarseHeight; coarseRow++) {
        for (let coarseColumn = 0; coarseColumn < coarseWidth; coarseColumn++) {
            let sum = 0;
            let count = 0;
            const startRow = coarseRow * factor;
            const startColumn = coarseColumn * factor;
            for (let row = startRow; row < Math.min(height, startRow + factor); row++) {
                for (let column = startColumn; column < Math.min(width, startColumn + factor); column++) {
                    const elevation = elevations[row * width + column];
                    if (!Number.isFinite(elevation)) continue;
                    sum += elevation;
                    count++;
                }
            }
            if (count) values[coarseRow * coarseWidth + coarseColumn] = sum / count;
        }
    }
    return { elevations: values, width: coarseWidth, height: coarseHeight, factor };
}

function coverageCodes(trace, classification) {
    const codes = new Uint8Array(classification.bands.length);
    const counts = {
        minimumNear: 0,
        nominalNear: 0,
        maximumNear: 0,
        minimumFar: 0,
        nominalFar: 0,
        maximumFar: 0,
    };
    for (let index = 0; index < codes.length; index++) {
        const band = classification.bands[index];
        if (band === 0 || trace.maximumMask[index] === 0) continue;
        const offset = band === 1 ? 0 : 3;
        if (trace.minimumMask[index]) {
            codes[index] = offset + 1;
            counts[band === 1 ? 'minimumNear' : 'minimumFar']++;
            counts[band === 1 ? 'nominalNear' : 'nominalFar']++;
            counts[band === 1 ? 'maximumNear' : 'maximumFar']++;
        } else if (trace.nominalMask[index]) {
            codes[index] = offset + 2;
            counts[band === 1 ? 'nominalNear' : 'nominalFar']++;
            counts[band === 1 ? 'maximumNear' : 'maximumFar']++;
        } else {
            codes[index] = offset + 3;
            counts[band === 1 ? 'maximumNear' : 'maximumFar']++;
        }
    }
    const areaFactor = source.pixelSizeMeters * source.pixelSizeMeters / 1_000_000;
    return {
        codes,
        areasKm2: Object.fromEntries(
            Object.entries(counts).map(([key, value]) => [key, value * areaFactor]),
        ),
    };
}

function classificationFor(trace, observer, settings) {
    return classifyBeamAndRange({
        slantRangeMeters: trace.slantRangeMeters,
        width: source.width,
        height: source.height,
        observerColumn: observer.column,
        observerRow: observer.row,
        rangeStopsMeters: settings.rangeStopsMeters,
        bearingDegrees: settings.bearingDegrees,
        beamWidthDegrees: settings.beamWidthDegrees,
    });
}

function shouldCancelFor(jobId) {
    return () => latestJobId !== jobId
        || (cancelCell !== null && Atomics.load(cancelCell, 0) !== jobId);
}

// Progress floods the main thread if forwarded per radial bin (501 messages
// per analysis); throttle to >=8% deltas plus a single final message.
function progressPoster(jobId, phase) {
    let lastProgress = -1;
    return progress => {
        if (progress >= 1 ? lastProgress >= 1 : progress - lastProgress < 0.08) return;
        lastProgress = progress;
        self.postMessage({ type: 'progress', jobId, phase, progress });
    };
}

function postCoverage(jobId, trace, observer, settings, extra = {}) {
    activeTrace = trace;
    activeObserver = observer;
    activeJobId = jobId;
    const classified = classificationFor(trace, observer, settings);
    const coverage = coverageCodes(trace, classified);
    self.postMessage({
        type: 'result',
        jobId,
        observer,
        observerModel: trace.observer,
        traceStats: trace.stats,
        areasKm2: coverage.areasKm2,
        coverageCodes: coverage.codes,
        ...extra,
    }, [coverage.codes.buffer]);
}

function traceAt(jobId, observer, settings, shouldCancel) {
    let uncertainty = Number(settings.verticalUncertaintyMeters || 0);
    if (source.verticalUncertainty) {
        if (!combinedUncertainty || combinedUncertaintyExtra !== uncertainty) {
            combinedUncertainty = new Float32Array(source.verticalUncertainty.length);
            for (let index = 0; index < combinedUncertainty.length; index++) {
                combinedUncertainty[index] = source.verticalUncertainty[index] + uncertainty;
            }
            combinedUncertaintyExtra = uncertainty;
        }
        uncertainty = combinedUncertainty;
    }
    const options = {
        elevations: source.elevations,
        width: source.width,
        height: source.height,
        observerColumn: observer.column,
        observerRow: observer.row,
        pixelSizeMeters: source.pixelSizeMeters,
        maxRangeMeters: settings.maxRangeMeters,
        observerHeightMeters: settings.observerHeightMeters,
        verticalUncertaintyMeters: uncertainty,
        observerHeightUncertaintyMeters: settings.observerHeightUncertaintyMeters,
        effectiveEarthRadiusFactor: settings.effectiveEarthRadiusFactor,
        onProgress: progressPoster(jobId, 'viewshed'),
        shouldCancel,
    };
    if (wasmViewshed) {
        try {
            const trace = wasmViewshed(options);
            if (trace) return trace;
        } catch {
            wasmViewshed = null;
        }
    }
    return computeRadialViewshed(options);
}

function analyze(message) {
    const { jobId, observer, settings } = message;
    const shouldCancel = shouldCancelFor(jobId);
    const trace = traceAt(jobId, observer, settings, shouldCancel);
    if (trace.cancelled) {
        self.postMessage({ type: 'cancelled', jobId });
        return;
    }
    postCoverage(jobId, trace, observer, settings, { snapped: false });
}

function optimize(message) {
    const { jobId, observer, settings, snap } = message;
    const shouldCancel = shouldCancelFor(jobId);
    const factor = coarse.factor;
    const coarseObserver = {
        column: Math.max(0, Math.min(coarse.width - 1, Math.floor(observer.column / factor))),
        row: Math.max(0, Math.min(coarse.height - 1, Math.floor(observer.row / factor))),
    };
    let snapUncertainty = Number(settings.verticalUncertaintyMeters || 0);
    if (coarse.verticalUncertainty) {
        if (!coarseCombinedUncertainty || coarseCombinedUncertaintyExtra !== snapUncertainty) {
            coarseCombinedUncertainty = new Float32Array(coarse.verticalUncertainty.length);
            for (let index = 0; index < coarseCombinedUncertainty.length; index++) {
                coarseCombinedUncertainty[index] = coarse.verticalUncertainty[index] + snapUncertainty;
            }
            coarseCombinedUncertaintyExtra = snapUncertainty;
        }
        snapUncertainty = coarseCombinedUncertainty;
    }
    const common = {
        elevations: coarse.elevations,
        width: coarse.width,
        height: coarse.height,
        baseColumn: coarseObserver.column,
        baseRow: coarseObserver.row,
        pixelSizeMeters: source.pixelSizeMeters * factor,
        candidateSpacingMeters: Math.max(
            source.pixelSizeMeters * factor,
            Number(snap.candidateSpacingMeters || 0),
        ),
        maxCandidates: snap.maxCandidates,
        viewshed: {
            maxRangeMeters: settings.maxRangeMeters,
            observerHeightMeters: settings.observerHeightMeters,
            verticalUncertaintyMeters: snapUncertainty,
            observerHeightUncertaintyMeters: settings.observerHeightUncertaintyMeters,
            effectiveEarthRadiusFactor: settings.effectiveEarthRadiusFactor,
        },
        classification: {
            rangeStopsMeters: settings.rangeStopsMeters,
            bearingDegrees: settings.bearingDegrees,
            beamWidthDegrees: settings.beamWidthDegrees,
        },
        bandWeights: snap.bandWeights,
        slopePenaltySquareMetersPerGrade: snap.slopePenaltySquareMetersPerGrade,
    };
    const baseline = optimizeRadarSnap({ ...common, snapRadiusMeters: 0, shouldCancel });
    if (baseline.cancelled) {
        self.postMessage({ type: 'cancelled', jobId });
        return;
    }
    const result = optimizeRadarSnap({
        ...common,
        snapRadiusMeters: snap.radiusMeters,
        onProgress: progressPoster(jobId, 'snap'),
        shouldCancel,
    });
    if (result.cancelled) {
        self.postMessage({ type: 'cancelled', jobId });
        return;
    }
    const selected = {
        column: Math.max(0, Math.min(source.width - 1, result.selectedColumn * factor + Math.floor(factor / 2))),
        row: Math.max(0, Math.min(source.height - 1, result.selectedRow * factor + Math.floor(factor / 2))),
    };
    const trace = traceAt(jobId, selected, settings, shouldCancel);
    if (trace.cancelled) {
        self.postMessage({ type: 'cancelled', jobId });
        return;
    }
    postCoverage(jobId, trace, selected, settings, {
        requestedObserver: observer,
        snapped: selected.column !== observer.column || selected.row !== observer.row,
        snap: {
            radiusMeters: snap.radiusMeters,
            evaluatedCandidates: result.evaluatedCandidates,
            candidateCount: result.candidateCount,
            effectiveCandidateSpacingMeters: result.effectiveCandidateSpacingMeters,
            limitedByCandidateCap: result.limitedByCandidateCap,
            baselineScore: baseline.best.score,
            selectedScore: result.best.score,
            scoreGain: result.best.score - baseline.best.score,
            snapDistanceMeters: Math.hypot(
                selected.column - observer.column,
                selected.row - observer.row,
            ) * source.pixelSizeMeters,
            reliableAreaSquareMeters: result.best.reliableAreaSquareMeters,
            slopeGrade: result.best.slopeGrade,
        },
    });
}

function scheduleRun() {
    if (runScheduled) return;
    runScheduled = true;
    // Macrotask, so every already-queued message updates pendingJob first and
    // a burst of analyze requests collapses into a single (newest) run.
    setTimeout(runPendingJob, 0);
}

function runPendingJob() {
    runScheduled = false;
    const job = pendingJob;
    pendingJob = null;
    if (!job) return;
    if (job.jobId !== latestJobId) {
        self.postMessage({ type: 'cancelled', jobId: job.jobId });
        return;
    }
    try {
        if (job.type === 'optimize') optimize(job);
        else analyze(job);
    } catch (error) {
        self.postMessage({
            type: 'error',
            jobId: job.jobId,
            error: error?.message || String(error),
        });
    }
}

self.addEventListener('message', event => {
    const message = event.data || {};
    try {
        if (message.type === 'init') {
            source = {
                elevations: new Float32Array(message.elevationBuffer),
                verticalUncertainty: message.uncertaintyBuffer
                    ? new Float32Array(message.uncertaintyBuffer)
                    : null,
                width: Number(message.width),
                height: Number(message.height),
                pixelSizeMeters: Number(message.pixelSizeMeters),
            };
            coarse = downsampleElevations(source.elevations, source.width, source.height, 4);
            if (source.verticalUncertainty) {
                coarse.verticalUncertainty = downsampleElevations(
                    source.verticalUncertainty,
                    source.width,
                    source.height,
                    4,
                ).elevations;
            }
            combinedUncertainty = null;
            combinedUncertaintyExtra = NaN;
            coarseCombinedUncertainty = null;
            coarseCombinedUncertaintyExtra = NaN;
            activeTrace = null;
            activeObserver = null;
            pendingJob = null;
            latestJobId = 0;
            cancelCell = message.cancelBuffer ? new Int32Array(message.cancelBuffer) : null;
            self.postMessage({ type: 'ready' });
            return;
        }
        if (!source) throw new Error('analysis worker is not initialized');
        if (message.type === 'analyze' || message.type === 'optimize') {
            if (pendingJob) self.postMessage({ type: 'cancelled', jobId: pendingJob.jobId });
            pendingJob = message;
            latestJobId = message.jobId;
            scheduleRun();
        } else if (message.type === 'cancel') {
            latestJobId = message.jobId;
            if (pendingJob) {
                self.postMessage({ type: 'cancelled', jobId: pendingJob.jobId });
                pendingJob = null;
            }
        } else if (message.type === 'reclassify') {
            if (!activeTrace || !activeObserver) return;
            const classified = classificationFor(activeTrace, activeObserver, message.settings);
            const coverage = coverageCodes(activeTrace, classified);
            self.postMessage({
                type: 'reclassified',
                jobId: activeJobId,
                areasKm2: coverage.areasKm2,
                coverageCodes: coverage.codes,
            }, [coverage.codes.buffer]);
        }
    } catch (error) {
        self.postMessage({
            type: 'error',
            jobId: message.jobId,
            error: error?.message || String(error),
        });
    }
});
