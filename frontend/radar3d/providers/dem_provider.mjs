// Client-side DEM acquisition: latitude-based source selection, HTTP-range
// COG window reads, seam-aware mosaicking, and resampling onto the target
// site grid.
//
// Sources:
// - ArcticDEM v4.1 10 m mosaic COGs (EPSG:3413, PGC open S3, CORS enabled)
//   for latitudes >= 60N, including the per-pixel MAD companion rasters as
//   an uncertainty layer.
// - Copernicus GLO-30 COGs (EPSG:4326 1x1 degree tiles) elsewhere, served
//   from Microsoft Planetary Computer's Azure blob storage. The AWS open-data
//   bucket hosting the same product has no CORS configuration at all, so its
//   preflight for the Range header a COG read requires is rejected outright
//   and no browser can read it; Planetary Computer answers preflights and
//   serves the identical rasters behind a short-lived SAS token.

import {
    createByteTracker,
    isNotFoundError,
    makeWindowSampler,
    openCog,
    readCogWindow,
    throwIfAborted,
} from './cog_source.mjs';
import { makeMeshMapper, pixelToProjected } from './reproject.mjs';

const ARCTICDEM_BASE =
    'https://pgc-opendata-dems.s3.us-west-2.amazonaws.com/arcticdem/mosaics/v4.1/10m';
export const PLANETARY_COMPUTER_STAC_URL =
    'https://planetarycomputer.microsoft.com/api/stac/v1';
export const PLANETARY_COMPUTER_SIGN_URL =
    'https://planetarycomputer.microsoft.com/api/sas/v1/sign';
const GLO30_COLLECTION = 'cop-dem-glo-30';

const ARCTICDEM_TILE_ORIGIN = -4000000; // metres, both axes, EPSG:3413
const ARCTICDEM_TILE_SIZE = 100000; // metres
const METERS_PER_DEGREE_LAT = 111320;

export const ARCTICDEM_SOURCE = Object.freeze({
    id: 'arcticdem_v4.1_10m',
    providerName: 'ArcticDEM',
    product: 'ArcticDEM Mosaics, Version 4.1 (10 m)',
    publisher: 'Polar Geospatial Center',
    doi: 'https://doi.org/10.7910/DVN/3VDC4W',
    license: 'CC-BY-4.0',
    crsEpsg: 3413,
    nativePixelSizeMeters: 10,
    verticalDatum: 'WGS84 ellipsoidal heights',
    surfaceType: 'DSM',
    uncertaintyKind: 'median absolute deviation of contributing elevations (metres)',
    attribution: [
        'DEM(s) courtesy of the Polar Geospatial Center.',
        'Porter, C., et al. (2023), ArcticDEM - Mosaics, Version 4.1, '
            + 'Harvard Dataverse, V1, https://doi.org/10.7910/DVN/3VDC4W.',
    ],
});

export const COPERNICUS_SOURCE = Object.freeze({
    id: 'copernicus_glo30',
    providerName: 'Copernicus GLO-30',
    product: 'Copernicus DEM GLO-30',
    publisher: 'European Space Agency / Microsoft Planetary Computer',
    doi: 'https://doi.org/10.5270/ESA-c5d3d65',
    license: 'Copernicus DEM free licence (ESA)',
    crsEpsg: 4326,
    nativePixelSizeMeters: 30,
    verticalDatum: 'EGM2008 geoidal heights',
    surfaceType: 'DSM',
    uncertaintyKind: null,
    attribution: [
        'Copernicus DEM GLO-30: produced using Copernicus WorldDEM-30, '
            + '(c) DLR e.V. 2010-2014 and (c) Airbus Defence and Space GmbH 2014-2018, '
            + 'provided under COPERNICUS by the European Union and ESA.',
        'Accessed through the Microsoft Planetary Computer open data catalog.',
    ],
});

/**
 * Latitude-based source selection. ArcticDEM covers land above ~60N; the
 * Copernicus global 30 m DEM covers everything else.
 */
export function selectDemSource(latitude) {
    return latitude >= 60 ? ARCTICDEM_SOURCE : COPERNICUS_SOURCE;
}

export function arcticDemTileName(rowIndex, colIndex) {
    return `${rowIndex}_${colIndex}`;
}

/**
 * ArcticDEM mosaic 100 km tiles intersecting a projected EPSG:3413 bbox.
 * Tile indices are 1-based from an origin of (-4,000,000, -4,000,000);
 * tile `22_46` spans x in [500000, 600000], y in [-1900000, -1800000].
 */
export function arcticDemTilesForBbox([minX, minY, maxX, maxY]) {
    const tiles = [];
    const firstCol = Math.floor((minX - ARCTICDEM_TILE_ORIGIN) / ARCTICDEM_TILE_SIZE) + 1;
    const lastCol = Math.floor((maxX - ARCTICDEM_TILE_ORIGIN - 1e-6) / ARCTICDEM_TILE_SIZE) + 1;
    const firstRow = Math.floor((minY - ARCTICDEM_TILE_ORIGIN) / ARCTICDEM_TILE_SIZE) + 1;
    const lastRow = Math.floor((maxY - ARCTICDEM_TILE_ORIGIN - 1e-6) / ARCTICDEM_TILE_SIZE) + 1;
    for (let row = firstRow; row <= lastRow; row += 1) {
        for (let col = firstCol; col <= lastCol; col += 1) {
            if (row < 1 || row > 80 || col < 1 || col > 80) continue;
            const name = arcticDemTileName(row, col);
            tiles.push({
                name,
                demUrl: `${ARCTICDEM_BASE}/${name}/${name}_10m_v4.1_dem.tif`,
                madUrl: `${ARCTICDEM_BASE}/${name}/${name}_10m_v4.1_mad.tif`,
                bbox: [
                    ARCTICDEM_TILE_ORIGIN + (col - 1) * ARCTICDEM_TILE_SIZE,
                    ARCTICDEM_TILE_ORIGIN + (row - 1) * ARCTICDEM_TILE_SIZE,
                    ARCTICDEM_TILE_ORIGIN + col * ARCTICDEM_TILE_SIZE,
                    ARCTICDEM_TILE_ORIGIN + row * ARCTICDEM_TILE_SIZE,
                ],
            });
        }
    }
    return tiles;
}

export function copernicusTileName(latFloor, lonFloor) {
    const latLabel = latFloor >= 0
        ? `N${String(latFloor).padStart(2, '0')}`
        : `S${String(-latFloor).padStart(2, '0')}`;
    const lonLabel = lonFloor >= 0
        ? `E${String(lonFloor).padStart(3, '0')}`
        : `W${String(-lonFloor).padStart(3, '0')}`;
    return `Copernicus_DSM_COG_10_${latLabel}_00_${lonLabel}_00_DEM`;
}

/**
 * Copernicus GLO-30 1x1 degree tiles intersecting a geographic bbox, named
 * but not yet resolved to a URL. Ocean tiles simply do not exist in the
 * archive and are treated as elevation 0 by the caller.
 */
export function copernicusTilesForBounds({ west, south, east, north }) {
    const tiles = [];
    for (let latFloor = Math.floor(south); latFloor <= Math.floor(north - 1e-9); latFloor += 1) {
        for (let lonFloor = Math.floor(west); lonFloor <= Math.floor(east - 1e-9); lonFloor += 1) {
            tiles.push({
                name: copernicusTileName(latFloor, lonFloor),
                demUrl: null,
                madUrl: null,
                bbox: [lonFloor, latFloor, lonFloor + 1, latFloor + 1],
            });
        }
    }
    return tiles;
}

/**
 * Look up the GLO-30 assets covering a geographic bbox in the Planetary
 * Computer STAC catalog. Item ids are exactly the GLO-30 tile names, so the
 * result maps straight onto copernicusTilesForBounds() output.
 *
 * @returns {Promise<Map<string, string>>} tile name -> unsigned asset href
 */
export async function searchGlo30Assets({
    west, south, east, north,
}, { stacUrl = PLANETARY_COMPUTER_STAC_URL, signal = null } = {}) {
    throwIfAborted(signal);
    const bbox = [
        Math.max(-180, west), Math.max(-90, south),
        Math.min(180, east), Math.min(90, north),
    ];
    const response = await fetch(`${stacUrl}/search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ collections: [GLO30_COLLECTION], bbox, limit: 100 }),
        signal: signal || undefined,
    });
    if (!response.ok) {
        throw new Error(
            `Planetary Computer STAC search failed with HTTP ${response.status}`,
        );
    }
    const result = await response.json();
    const assets = new Map();
    for (const feature of result.features || []) {
        const href = feature.assets && feature.assets.data && feature.assets.data.href;
        if (feature.id && href) assets.set(feature.id, href);
    }
    return assets;
}

// Planetary Computer SAS tokens are container-scoped (`sr=c`) and live ~45
// minutes, so one signature covers every tile of a build (and usually every
// build in a session). Keyed by blob container so a catalog that spreads
// assets over several containers still signs each one exactly once.
const sasQueryCache = new Map();
const SAS_EXPIRY_MARGIN_MS = 5 * 60 * 1000;

function blobContainerKey(href) {
    const url = new URL(href);
    return `${url.origin}/${url.pathname.split('/')[1] || ''}`;
}

export function clearSasQueryCache() {
    sasQueryCache.clear();
}

/**
 * Append a Planetary Computer SAS token to an asset href, reusing a cached
 * container token when one is still valid.
 */
export async function signPlanetaryComputerHref(href, {
    signUrl = PLANETARY_COMPUTER_SIGN_URL,
    signal = null,
} = {}) {
    throwIfAborted(signal);
    const containerKey = blobContainerKey(href);
    const cached = sasQueryCache.get(containerKey);
    if (cached && cached.expiresAt > Date.now()) {
        return `${href}?${cached.query}`;
    }
    const response = await fetch(`${signUrl}?href=${encodeURIComponent(href)}`, {
        signal: signal || undefined,
    });
    if (!response.ok) {
        throw new Error(
            `Planetary Computer SAS signing failed with HTTP ${response.status}`,
        );
    }
    const result = await response.json();
    const signedHref = result.href;
    if (typeof signedHref !== 'string' || !signedHref.includes('?')) {
        throw new Error('Planetary Computer SAS signing returned no signed href');
    }
    const expiry = Date.parse(result['msft:expiry']);
    sasQueryCache.set(containerKey, {
        query: signedHref.slice(signedHref.indexOf('?') + 1),
        expiresAt: Number.isFinite(expiry)
            ? expiry - SAS_EXPIRY_MARGIN_MS
            : Date.now() + SAS_EXPIRY_MARGIN_MS,
    });
    return signedHref;
}

/**
 * Resolve enumerated GLO-30 tiles to readable URLs. Tiles the catalog does
 * not list are ocean (or outside coverage) and come back as missing boxes so
 * the caller can fill them with sea level, matching the 404 handling the AWS
 * archive used to trigger.
 *
 * @returns {Promise<{tiles: object[], missingTileBoxes: number[][]}>}
 */
export async function resolveCopernicusTileUrls(tiles, {
    bounds,
    urlTemplate = null,
    stacUrl = PLANETARY_COMPUTER_STAC_URL,
    signUrl = PLANETARY_COMPUTER_SIGN_URL,
    signal = null,
    onPhase = null,
} = {}) {
    if (urlTemplate) {
        return {
            tiles: tiles.map(tile => ({
                ...tile,
                demUrl: urlTemplate.replaceAll('{name}', tile.name),
            })),
            missingTileBoxes: [],
        };
    }
    if (onPhase) onPhase('catalog');
    const assets = await searchGlo30Assets(bounds, { stacUrl, signal });
    const resolved = [];
    const missingTileBoxes = [];
    for (const tile of tiles) {
        const href = assets.get(tile.name);
        if (!href) {
            missingTileBoxes.push(tile.bbox);
            continue;
        }
        if (onPhase && resolved.length === 0) onPhase('sign');
        resolved.push({
            ...tile,
            demUrl: await signPlanetaryComputerHref(href, { signUrl, signal }),
        });
    }
    return { tiles: resolved, missingTileBoxes };
}

function bboxIntersection(a, b) {
    const box = [
        Math.max(a[0], b[0]), Math.max(a[1], b[1]),
        Math.min(a[2], b[2]), Math.min(a[3], b[3]),
    ];
    return box[2] > box[0] && box[3] > box[1] ? box : null;
}

async function readTileWindows(tiles, {
    bbox,
    resolution,
    tracker,
    signal,
    withUncertainty,
    onTileProgress,
}) {
    const demReads = [];
    const madReads = [];
    const missingTileBoxes = [];
    let tilesDone = 0;
    for (const tile of tiles) {
        throwIfAborted(signal);
        const windowBbox = bboxIntersection(bbox, tile.bbox);
        if (!windowBbox) {
            tilesDone += 1;
            continue;
        }
        try {
            const tiff = await openCog(tile.demUrl, { tracker, signal });
            demReads.push(await readCogWindow(tiff, {
                bbox: windowBbox,
                resolution,
                signal,
                fillValue: NaN,
            }));
            if (withUncertainty && tile.madUrl) {
                const madTiff = await openCog(tile.madUrl, { tracker, signal });
                madReads.push(await readCogWindow(madTiff, {
                    bbox: windowBbox,
                    resolution,
                    signal,
                    fillValue: NaN,
                }));
            }
        } catch (error) {
            if (isNotFoundError(error)) {
                missingTileBoxes.push(tile.bbox);
            } else {
                throw error;
            }
        }
        tilesDone += 1;
        if (onTileProgress) onTileProgress(tilesDone, tiles.length, tile.name);
    }
    return { demReads, madReads, missingTileBoxes };
}

function resampleToGrid({
    grid,
    mapPixelToSource,
    sampler,
    missingTileBoxes,
    missingValue,
}) {
    const { width, height } = grid;
    const output = new Float32Array(width * height);
    for (let row = 0; row < height; row += 1) {
        for (let col = 0; col < width; col += 1) {
            const { x, y } = mapPixelToSource(col + 0.5, row + 0.5);
            let value = sampler(x, y);
            if (!Number.isFinite(value) && missingTileBoxes.length > 0) {
                for (const box of missingTileBoxes) {
                    if (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]) {
                        value = missingValue;
                        break;
                    }
                }
            }
            output[row * width + col] = value;
        }
    }
    return output;
}

/**
 * Download and resample elevation (plus uncertainty when the source has it)
 * onto a projected target grid.
 *
 * @param {object} options
 * @param {object} options.grid target grid from gridFromCenter()
 * @param {object} options.crs selected site CRS from selectSiteCrs()
 * @param {object} options.transform geographic<->projected from makeTransform()
 * @param {{west,south,east,north}} options.geographicBounds AOI in WGS84
 * @param {number} options.latitude requested site latitude (source selection)
 * @param {boolean} [options.includeUncertainty]
 * @param {object} [options.tracker] byte tracker (createByteTracker)
 * @param {AbortSignal} [options.signal]
 * @param {(info: {done, total, tileName}) => void} [options.onTileProgress]
 * @param {(phase: 'catalog'|'sign') => void} [options.onPhase]
 * @param {string} [options.copernicusUrlTemplate] `{name}` template override
 *   that bypasses the Planetary Computer catalog for a mirror or proxy
 * @returns {Promise<{elevation: Float32Array, uncertainty: Float32Array|null,
 *   source: object, tilesUsed: string[]}>}
 */
export async function fetchElevationGrid({
    grid,
    crs,
    transform,
    geographicBounds,
    latitude,
    includeUncertainty = true,
    tracker = null,
    signal = null,
    onTileProgress = null,
    onPhase = null,
    copernicusUrlTemplate = null,
}) {
    throwIfAborted(signal);
    const source = selectDemSource(latitude);
    const activeTracker = tracker || createByteTracker();
    const cell = grid.pixelSizeMeters.x;

    if (source.id === ARCTICDEM_SOURCE.id) {
        if (crs.code !== 3413) {
            throw new Error('ArcticDEM requires the EPSG:3413 site grid');
        }
        const pad = 2 * cell;
        const bbox = [
            grid.bounds.left - pad, grid.bounds.bottom - pad,
            grid.bounds.right + pad, grid.bounds.top + pad,
        ];
        const tiles = arcticDemTilesForBbox(bbox);
        const { demReads, madReads, missingTileBoxes } = await readTileWindows(tiles, {
            bbox,
            resolution: Math.max(cell, source.nativePixelSizeMeters),
            tracker: activeTracker,
            signal,
            withUncertainty: includeUncertainty,
            onTileProgress,
        });
        if (demReads.length === 0) {
            throw new Error('No ArcticDEM coverage for the requested area');
        }
        const identity = (col, row) => pixelToProjected(grid.affine, col, row);
        const elevation = resampleToGrid({
            grid,
            mapPixelToSource: identity,
            sampler: makeWindowSampler(demReads),
            missingTileBoxes,
            missingValue: NaN,
        });
        throwIfAborted(signal);
        const uncertainty = includeUncertainty && madReads.length > 0
            ? resampleToGrid({
                grid,
                mapPixelToSource: identity,
                sampler: makeWindowSampler(madReads),
                missingTileBoxes,
                missingValue: NaN,
            })
            : null;
        return {
            elevation,
            uncertainty,
            source,
            tilesUsed: tiles.map(tile => tile.name),
        };
    }

    // Copernicus GLO-30: geographic 1-degree tiles resampled through the
    // projected->geographic mesh mapper.
    const latMid = (geographicBounds.south + geographicBounds.north) / 2;
    const lonMetersPerDegree = Math.max(
        1e-6,
        METERS_PER_DEGREE_LAT * Math.cos((latMid * Math.PI) / 180),
    );
    const padDegrees = (2 * cell) / lonMetersPerDegree;
    const paddedBounds = {
        west: geographicBounds.west - padDegrees,
        south: geographicBounds.south - padDegrees,
        east: geographicBounds.east + padDegrees,
        north: geographicBounds.north + padDegrees,
    };
    const { tiles, missingTileBoxes: absentTileBoxes } = await resolveCopernicusTileUrls(
        copernicusTilesForBounds(paddedBounds),
        {
            bounds: paddedBounds,
            urlTemplate: copernicusUrlTemplate,
            signal,
            onPhase,
        },
    );
    const bbox = [
        paddedBounds.west, paddedBounds.south,
        paddedBounds.east, paddedBounds.north,
    ];
    const { demReads, missingTileBoxes } = await readTileWindows(tiles, {
        bbox,
        resolution: Math.max(cell, source.nativePixelSizeMeters) / METERS_PER_DEGREE_LAT,
        tracker: activeTracker,
        signal,
        withUncertainty: false,
        onTileProgress,
    });
    const allMissingBoxes = [...absentTileBoxes, ...missingTileBoxes];
    if (demReads.length === 0 && allMissingBoxes.length === 0) {
        throw new Error('No Copernicus GLO-30 coverage for the requested area');
    }
    const mapper = makeMeshMapper({
        width: grid.width,
        height: grid.height,
        mapPixel: (col, row) => {
            const projected = pixelToProjected(grid.affine, col, row);
            const geographic = transform.inverse(projected.x, projected.y);
            return { x: geographic.longitude, y: geographic.latitude };
        },
    });
    const elevation = resampleToGrid({
        grid,
        mapPixelToSource: mapper,
        sampler: makeWindowSampler(demReads),
        missingTileBoxes: allMissingBoxes,
        missingValue: 0, // absent GLO-30 tiles are ocean at ~0 m
    });
    return {
        elevation,
        uncertainty: null,
        source,
        tilesUsed: tiles.map(tile => tile.name),
    };
}
