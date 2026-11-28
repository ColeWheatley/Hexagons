// Client-side site package builder: turns a GPS coordinate into the
// contract-shaped {metadata, elevation, uncertainty, contextImage} bundle by
// downloading public DEM + Sentinel-2 COG windows directly in the browser.
//
// Progress events are shaped for radar3d.showDataLoading/updateDataLoading:
//   onProgress({phaseLabel, detail, progress, bytesLoaded, bytesTotal})
// and the whole pipeline honors an AbortSignal (Cancel button).

import {
    createByteTracker,
    throwIfAborted,
} from './cog_source.mjs';
import {
    geographicBoundsOfGrid,
    gridFromCenter,
    makeTransform,
    selectSiteCrs,
} from './reproject.mjs';
import { fetchElevationGrid, selectDemSource } from './dem_provider.mjs';
import { fetchContextImagery } from './imagery_provider.mjs';
import { getCachedSite, putCachedSite, siteCacheKey } from './cache.mjs';

const SCHEMA_VERSION = 1;
const CONTRACT_ID = 'radar-planning-site-v1';

// Phase progress spans (fractions of the whole build).
const PHASES = Object.freeze({
    sources: [0, 0.03],
    dem: [0.03, 0.55],
    imagerySearch: [0.55, 0.6],
    imagery: [0.6, 0.85],
    compose: [0.85, 0.95],
    cache: [0.95, 1],
});

// Coarse download estimates so the overlay can show "≈ N MB" before the
// first content-length arrives.
const ESTIMATED_BYTES = Object.freeze({
    arcticdem: 30 * 1024 * 1024,
    copernicus: 18 * 1024 * 1024,
});

function phaseProgress(phase, fraction) {
    const [start, end] = PHASES[phase];
    return start + Math.max(0, Math.min(1, fraction)) * (end - start);
}

function round6(value) {
    return Math.round(value * 1e6) / 1e6;
}

function elevationStats(elevation) {
    let minimum = Infinity;
    let maximum = -Infinity;
    let sum = 0;
    let sumOfSquares = 0;
    let validCellCount = 0;
    for (let index = 0; index < elevation.length; index += 1) {
        const value = elevation[index];
        if (!Number.isFinite(value)) continue;
        minimum = Math.min(minimum, value);
        maximum = Math.max(maximum, value);
        sum += value;
        sumOfSquares += value * value;
        validCellCount += 1;
    }
    if (validCellCount === 0) {
        return {
            minimum: null, maximum: null, mean: null, standardDeviation: null,
            validCellCount: 0, totalCellCount: elevation.length,
        };
    }
    const mean = sum / validCellCount;
    const variance = Math.max(0, sumOfSquares / validCellCount - mean * mean);
    return {
        minimum: round6(minimum),
        maximum: round6(maximum),
        mean: round6(mean),
        standardDeviation: round6(Math.sqrt(variance)),
        validCellCount,
        totalCellCount: elevation.length,
    };
}

/**
 * Hillshade for the context image, ported from
 * hex_backend/proposal_radar/prepare_dataset.py (_hillshade), with a
 * percentile stretch estimated from a sample of valid cells.
 */
export function hillshadeFromElevation(elevation, width, height, cellMeters, {
    azimuthDegrees = 315,
    altitudeDegrees = 42,
} = {}) {
    const shade = new Float32Array(width * height);
    const azimuth = (azimuthDegrees * Math.PI) / 180;
    const altitude = (altitudeDegrees * Math.PI) / 180;
    const lightEast = Math.sin(azimuth) * Math.cos(altitude);
    const lightNorth = Math.cos(azimuth) * Math.cos(altitude);
    const lightUp = Math.sin(altitude);

    const at = (col, row) => {
        const value = elevation[
            Math.max(0, Math.min(height - 1, row)) * width
            + Math.max(0, Math.min(width - 1, col))
        ];
        return Number.isFinite(value) ? value : null;
    };
    for (let row = 0; row < height; row += 1) {
        for (let col = 0; col < width; col += 1) {
            const center = at(col, row);
            if (center === null) {
                shade[row * width + col] = 0.5;
                continue;
            }
            const west = at(col - 1, row) ?? center;
            const east = at(col + 1, row) ?? center;
            const north = at(col, row - 1) ?? center;
            const south = at(col, row + 1) ?? center;
            const dzdx = (east - west) / (2 * cellMeters);
            const dzdrow = (south - north) / (2 * cellMeters);
            const normalEast = -dzdx;
            const normalNorth = dzdrow;
            const norm = Math.sqrt(normalEast * normalEast + normalNorth * normalNorth + 1);
            const dot = (normalEast * lightEast + normalNorth * lightNorth + lightUp) / norm;
            shade[row * width + col] = Math.max(0, Math.min(1, dot));
        }
    }

    // 1..99 percentile stretch from a subsample.
    const sample = [];
    const stride = Math.max(1, Math.floor(shade.length / 50000));
    for (let index = 0; index < shade.length; index += stride) {
        sample.push(shade[index]);
    }
    sample.sort((a, b) => a - b);
    const low = sample[Math.floor(0.01 * (sample.length - 1))];
    const high = sample[Math.floor(0.99 * (sample.length - 1))];
    if (high > low) {
        for (let index = 0; index < shade.length; index += 1) {
            shade[index] = Math.max(0, Math.min(1, (shade[index] - low) / (high - low)));
        }
    } else {
        shade.fill(0.5);
    }
    return shade;
}

function composeContextPixels({
    grid,
    elevation,
    imagery,
    hillshadeStrength = 0.3,
}) {
    const { width, height } = grid;
    const shade = hillshadeFromElevation(
        elevation, width, height, grid.pixelSizeMeters.x,
    );
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let index = 0; index < width * height; index += 1) {
        const modulation = 1 + hillshadeStrength * (2 * shade[index] - 1);
        const covered = imagery && imagery.coverage[index] === 1;
        if (covered) {
            rgba[index * 4] = imagery.rgb[index * 3] * modulation;
            rgba[index * 4 + 1] = imagery.rgb[index * 3 + 1] * modulation;
            rgba[index * 4 + 2] = imagery.rgb[index * 3 + 2] * modulation;
        } else {
            const grey = 38 + 150 * shade[index];
            rgba[index * 4] = grey;
            rgba[index * 4 + 1] = grey;
            rgba[index * 4 + 2] = grey;
        }
        rgba[index * 4 + 3] = 255;
    }
    return { width, height, data: rgba };
}

async function contextPixelsToImageBitmap(contextPixels) {
    if (!contextPixels
        || typeof createImageBitmap !== 'function'
        || typeof ImageData !== 'function') {
        // Node/dev environments: consumers fall back to contextPixels.
        return null;
    }
    const imageData = new ImageData(
        contextPixels.data, contextPixels.width, contextPixels.height,
    );
    return createImageBitmap(imageData);
}

function buildMetadata({
    requested,
    crs,
    grid,
    centerProjected,
    centerWgs84,
    geographicBounds,
    sideMeters,
    cellMeters,
    elevation,
    demResult,
    imagery,
}) {
    const affine = grid.affine;
    const source = demResult.source;
    const idLat = `${Math.abs(requested.latitude).toFixed(3)}${requested.latitude < 0 ? 's' : 'n'}`;
    const idLon = `${Math.abs(requested.longitude).toFixed(3)}${requested.longitude < 0 ? 'w' : 'e'}`;
    return {
        schemaVersion: SCHEMA_VERSION,
        providerContract: {
            id: CONTRACT_ID,
            squareSideMeters: sideMeters,
            centerToEdgeMeters: sideMeters / 2,
            safeRadarRadiusMeters: Math.max(0, sideMeters / 2 - 4000),
            contextMarginMeters: 4000,
            recenterThresholdMeters: 4000,
        },
        id: `site_${idLat}_${idLon}_${source.id}`,
        name: `Radar planning area at ${requested.latitude.toFixed(4)}, ${requested.longitude.toFixed(4)}`,
        generatedAt: new Date().toISOString(),
        generator: 'radar3d client-side provider layer v1',
        grid: {
            width: grid.width,
            height: grid.height,
            crs: {
                authority: crs.authority,
                code: crs.code,
                name: crs.name,
                units: crs.units,
            },
            pixelSizeMeters: { x: cellMeters, y: cellMeters },
            affine: {
                a: affine.a, b: affine.b, c: round6(affine.c),
                d: affine.d, e: affine.e, f: round6(affine.f),
            },
            gdalGeoTransform: [
                round6(affine.c), affine.a, affine.b,
                round6(affine.f), affine.d, affine.e,
            ],
            bounds: {
                left: round6(grid.bounds.left),
                bottom: round6(grid.bounds.bottom),
                right: round6(grid.bounds.right),
                top: round6(grid.bounds.top),
            },
            origin: 'upper-left',
            rowOrder: 'north-to-south',
            columnOrder: 'west-to-east',
            pixelInterpretation: 'area',
        },
        center: {
            projected: { x: round6(centerProjected.x), y: round6(centerProjected.y) },
            wgs84: {
                latitude: round6(centerWgs84.latitude),
                longitude: round6(centerWgs84.longitude),
            },
            requestedWgs84: {
                latitude: round6(requested.latitude),
                longitude: round6(requested.longitude),
            },
        },
        geographicBoundsWgs84: {
            west: round6(geographicBounds.west),
            south: round6(geographicBounds.south),
            east: round6(geographicBounds.east),
            north: round6(geographicBounds.north),
        },
        elevation: {
            format: 'Float32',
            byteOrder: 'little-endian',
            layout: 'row-major',
            units: 'metres',
            verticalDatum: source.verticalDatum,
            surfaceType: source.surfaceType,
            invalidValueEncoding: 'IEEE-754 NaN',
            stats: elevationStats(elevation),
        },
        uncertainty: demResult.uncertainty
            ? {
                format: 'Float32',
                units: 'metres',
                kind: source.uncertaintyKind,
                note: 'Per-pixel spread of source observations; not an absolute error bound.',
            }
            : null,
        contextImage: imagery
            ? {
                width: grid.width,
                height: grid.height,
                alignedToElevationGrid: true,
                coveragePercent: round6(imagery.coveragePercent),
                hillshade: {
                    derivedFromElevation: true,
                    azimuthDegrees: 315,
                    altitudeDegrees: 42,
                    strength: 0.3,
                },
            }
            : null,
        sources: {
            elevation: {
                product: source.product,
                publisher: source.publisher,
                doi: source.doi,
                license: source.license,
                sourcePixelSizeMeters: source.nativePixelSizeMeters,
                resampledToMeters: cellMeters,
                resampledNote: cellMeters > source.nativePixelSizeMeters
                    ? `Downsampled in-browser from ${source.nativePixelSizeMeters} m source data.`
                    : `Interpolated in-browser from ${source.nativePixelSizeMeters} m source data; `
                        + 'no information finer than the source resolution exists in this grid.',
                tiles: demResult.tilesUsed,
                accessedUtc: new Date().toISOString(),
            },
            imagery: imagery
                ? {
                    product: 'Sentinel-2 Level-2A true-colour imagery',
                    item: imagery.item.id,
                    acquiredUtc: imagery.item.datetime,
                    cloudCoverPercent: imagery.item.cloudCover,
                    provider: 'Copernicus Sentinel data via Element 84 Earth Search',
                    sourcePixelSizeMeters: 10,
                }
                : null,
        },
        attribution: [
            ...source.attribution,
            ...(imagery
                ? ['Contains modified Copernicus Sentinel data, accessed through Element 84 Earth Search.']
                : []),
        ],
        disclaimer: [
            'Built in-browser from public sources; not survey-grade and not suitable for field safety decisions.',
            'A terrain viewshed represents geometric line of sight, not radar propagation or instrument performance.',
        ],
    };
}

/**
 * Build a complete site package for a GPS coordinate, downloading public
 * DEM and imagery COG windows directly from the client.
 *
 * @param {object} options
 * @param {number} options.lat latitude in decimal degrees (alias: latitude)
 * @param {number} options.lon longitude in decimal degrees (alias: longitude)
 * @param {number} [options.sideMeters] square side length (default 40000)
 * @param {number} [options.cellMeters] grid cell size (default 40 -> 1000x1000)
 * @param {boolean} [options.includeUncertainty]
 * @param {boolean} [options.includeImagery]
 * @param {boolean} [options.useCache]
 * @param {(update: {phaseLabel, detail, progress, bytesLoaded, bytesTotal,
 *   estimatedBytes}) => void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @param {string} [options.copernicusUrlTemplate] `{name}` URL template that
 *   bypasses the Planetary Computer catalog, e.g. a self-hosted GLO-30 mirror.
 * @param {string} [options.imagerySearchUrl] STAC endpoint override
 * @returns {Promise<{metadata: object, elevation: Float32Array,
 *   uncertainty: Float32Array|null, contextImage: ImageBitmap|null,
 *   contextPixels: {width, height, data: Uint8ClampedArray}|null,
 *   cacheKey: string, fromCache: boolean}>}
 */
export async function buildSite({
    lat,
    lon,
    latitude,
    longitude,
    sideMeters = 40000,
    cellMeters = 40,
    includeUncertainty = true,
    includeImagery = true,
    useCache = true,
    onProgress = null,
    signal = null,
    copernicusUrlTemplate = null,
    imagerySearchUrl = undefined,
} = {}) {
    const siteLatitude = Number(lat ?? latitude);
    const siteLongitude = Number(lon ?? longitude);
    if (!Number.isFinite(siteLatitude) || siteLatitude < -90 || siteLatitude > 90
        || !Number.isFinite(siteLongitude) || siteLongitude < -180 || siteLongitude > 180) {
        throw new RangeError('buildSite requires finite lat/lon in degrees');
    }
    const requested = { latitude: siteLatitude, longitude: siteLongitude };
    throwIfAborted(signal);

    const source = selectDemSource(siteLatitude);
    const estimatedBytes = source.id === 'arcticdem_v4.1_10m'
        ? ESTIMATED_BYTES.arcticdem
        : ESTIMATED_BYTES.copernicus;

    let latestPhaseLabel = 'Preparing';
    let latestDetail = '';
    let latestProgress = 0;
    const tracker = createByteTracker();
    const emit = (phaseLabel, detail, progress) => {
        if (phaseLabel != null) latestPhaseLabel = phaseLabel;
        if (detail != null) latestDetail = detail;
        if (progress != null) latestProgress = progress;
        if (!onProgress) return;
        onProgress({
            phaseLabel: latestPhaseLabel,
            detail: latestDetail,
            progress: latestProgress,
            bytesLoaded: tracker.bytesLoaded,
            bytesTotal: null,
            estimatedBytes,
        });
    };
    let lastByteEmit = 0;
    tracker.onChange = () => {
        const now = Date.now();
        if (now - lastByteEmit < 120) return;
        lastByteEmit = now;
        emit(null, null, null);
    };

    const cacheKey = siteCacheKey({
        latitude: siteLatitude,
        longitude: siteLongitude,
        sideMeters,
        cellMeters,
    });
    if (useCache) {
        emit('Checking local cache', 'Looking for a previously built site on this device.', 0.01);
        try {
            const cached = await getCachedSite(cacheKey);
            if (cached) {
                emit('Loading cached site', 'The processed site is already cached on this device.', 1);
                return {
                    metadata: cached.metadata,
                    elevation: cached.elevation,
                    uncertainty: cached.uncertainty,
                    contextPixels: cached.contextPixels,
                    contextImage: await contextPixelsToImageBitmap(cached.contextPixels),
                    cacheKey,
                    fromCache: true,
                };
            }
        } catch {
            // A broken cache must never block a rebuild from source.
        }
    }

    emit(
        'Selecting data sources',
        `${source.providerName} elevation with Sentinel-2 context imagery.`,
        phaseProgress('sources', 1),
    );
    const crs = selectSiteCrs(requested);
    const transform = makeTransform(crs.projDef);
    const centerProjected = transform.forward(requested);
    const grid = gridFromCenter({
        x: centerProjected.x,
        y: centerProjected.y,
        sideMeters,
        cellMeters,
    });
    const centerWgs84 = transform.inverse(centerProjected.x, centerProjected.y);
    const geographicBounds = geographicBoundsOfGrid(transform, grid.bounds);

    emit(
        'Preparing elevation download',
        `Locating ${source.providerName} coverage for this area.`,
        phaseProgress('dem', 0.02),
    );
    const demResult = await fetchElevationGrid({
        grid,
        crs,
        transform,
        geographicBounds,
        latitude: siteLatitude,
        includeUncertainty,
        tracker,
        signal,
        copernicusUrlTemplate,
        onPhase: phase => {
            if (phase === 'catalog') {
                emit(
                    'Querying Planetary Computer',
                    'Finding the Copernicus GLO-30 tiles covering this area.',
                    phaseProgress('dem', 0.05),
                );
            } else if (phase === 'sign') {
                emit(
                    'Authorizing tile downloads',
                    'Requesting a short-lived read token for the elevation archive.',
                    phaseProgress('dem', 0.1),
                );
            }
        },
        onTileProgress: (done, total, tileName) => emit(
            'Downloading elevation',
            `Tile ${tileName} (${done} of ${total}) from ${source.providerName}.`,
            phaseProgress('dem', 0.15 + 0.85 * (done / total)),
        ),
    });
    throwIfAborted(signal);

    let imagery = null;
    if (includeImagery) {
        try {
            imagery = await fetchContextImagery({
                grid,
                crs,
                geographicBounds,
                latitude: siteLatitude,
                tracker,
                signal,
                ...(imagerySearchUrl ? { searchUrl: imagerySearchUrl } : {}),
                onPhase: (phase, item) => {
                    if (phase === 'search') {
                        emit(
                            'Searching imagery catalog',
                            'Finding a clear summer Sentinel-2 scene via Earth Search.',
                            phaseProgress('imagerySearch', 0.5),
                        );
                    } else if (phase === 'fetch') {
                        emit(
                            'Downloading imagery',
                            `Sentinel-2 scene ${item.id} (${Math.round(item.properties?.['eo:cloud_cover'] ?? 0)}% cloud).`,
                            phaseProgress('imagery', 0.1),
                        );
                    } else if (phase === 'warp') {
                        emit(
                            'Reprojecting imagery',
                            'Warping the scene onto the site grid.',
                            phaseProgress('imagery', 0.85),
                        );
                    }
                },
            });
        } catch (error) {
            if (error && error.name === 'AbortError') throw error;
            // Imagery is a context nicety; elevation alone is still a usable
            // site. The composed image falls back to pure hillshade.
            imagery = null;
        }
    }
    throwIfAborted(signal);

    emit(
        'Building terrain package',
        'Compositing hillshaded context imagery and grid metadata.',
        phaseProgress('compose', 0.3),
    );
    const contextPixels = composeContextPixels({
        grid,
        elevation: demResult.elevation,
        imagery,
    });
    const metadata = buildMetadata({
        requested,
        crs,
        grid,
        centerProjected,
        centerWgs84,
        geographicBounds,
        sideMeters,
        cellMeters,
        elevation: demResult.elevation,
        demResult,
        imagery,
    });
    const contextImage = await contextPixelsToImageBitmap(contextPixels);
    throwIfAborted(signal);

    const sitePackage = {
        metadata,
        elevation: demResult.elevation,
        uncertainty: demResult.uncertainty,
        contextPixels,
        contextImage,
        cacheKey,
        fromCache: false,
    };
    if (useCache) {
        emit('Caching site locally', 'Storing the processed site on this device.', phaseProgress('cache', 0.5));
        try {
            await putCachedSite(cacheKey, sitePackage);
        } catch {
            // Quota/private-mode failures should not fail the build.
        }
    }
    emit('Site ready', 'The processed site is now cached on this device.', 1);
    return sitePackage;
}
