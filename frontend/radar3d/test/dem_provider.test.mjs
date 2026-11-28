import assert from 'node:assert/strict';
import test from 'node:test';
import {
    clearSasQueryCache,
    copernicusTileName,
    copernicusTilesForBounds,
    resolveCopernicusTileUrls,
    searchGlo30Assets,
    selectDemSource,
    signPlanetaryComputerHref,
} from '../providers/dem_provider.mjs';

const BLOB_BASE = 'https://elevationeuwest.blob.core.windows.net/copernicus-dem/COP30_hh';
const SAS_QUERY = 'st=2026-07-26T00%3A00%3A00Z&se=2026-07-26T00%3A45%3A00Z&sp=rl&sr=c&sig=abc%3D';

function jsonResponse(body) {
    return {
        ok: true,
        status: 200,
        json: async () => body,
    };
}

/**
 * Stub global fetch with the Planetary Computer STAC + SAS sequence and
 * record every request so call counts can be asserted.
 */
function stubPlanetaryComputer({ availableTiles }) {
    const calls = { stac: [], sign: [] };
    const original = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        const href = String(url);
        if (href.includes('/api/stac/v1/search')) {
            calls.stac.push(JSON.parse(options.body));
            return jsonResponse({
                features: availableTiles.map(name => ({
                    id: name,
                    assets: { data: { href: `${BLOB_BASE}/${name}.tif` } },
                })),
            });
        }
        if (href.includes('/api/sas/v1/sign')) {
            const target = decodeURIComponent(href.split('href=')[1]);
            calls.sign.push(target);
            return jsonResponse({
                href: `${target}?${SAS_QUERY}`,
                'msft:expiry': new Date(Date.now() + 45 * 60 * 1000).toISOString(),
            });
        }
        throw new Error(`unexpected fetch: ${href}`);
    };
    return {
        calls,
        restore: () => { globalThis.fetch = original; },
    };
}

test('latitude selects ArcticDEM above 60N and Copernicus elsewhere', () => {
    assert.equal(selectDemSource(69.65).id, 'arcticdem_v4.1_10m');
    assert.equal(selectDemSource(27.988).id, 'copernicus_glo30');
    assert.equal(selectDemSource(-45).id, 'copernicus_glo30');
});

test('a mid-latitude AOI enumerates every 1-degree GLO-30 tile it straddles', () => {
    const tiles = copernicusTilesForBounds({
        west: 86.72, south: 27.80, east: 87.13, north: 28.17,
    });
    assert.deepEqual(tiles.map(tile => tile.name), [
        copernicusTileName(27, 86), copernicusTileName(27, 87),
        copernicusTileName(28, 86), copernicusTileName(28, 87),
    ]);
    assert.deepEqual(tiles[0].bbox, [86, 27, 87, 28]);
    assert.equal(tiles[0].demUrl, null);
});

test('southern and western tile names carry the S/W hemisphere prefixes', () => {
    assert.equal(copernicusTileName(-34, -59), 'Copernicus_DSM_COG_10_S34_00_W059_00_DEM');
    assert.equal(copernicusTileName(6, 3), 'Copernicus_DSM_COG_10_N06_00_E003_00_DEM');
});

test('the STAC search maps catalog items onto tile names', async () => {
    const stub = stubPlanetaryComputer({
        availableTiles: [copernicusTileName(27, 86), copernicusTileName(28, 86)],
    });
    try {
        const assets = await searchGlo30Assets({
            west: 86.72, south: 27.80, east: 87.13, north: 28.17,
        });
        assert.equal(stub.calls.stac[0].collections[0], 'cop-dem-glo-30');
        assert.deepEqual(stub.calls.stac[0].bbox, [86.72, 27.80, 87.13, 28.17]);
        assert.equal(
            assets.get(copernicusTileName(27, 86)),
            `${BLOB_BASE}/${copernicusTileName(27, 86)}.tif`,
        );
    } finally {
        stub.restore();
    }
});

test('the STAC search clamps a padded bbox to valid geographic ranges', async () => {
    const stub = stubPlanetaryComputer({ availableTiles: [] });
    try {
        await searchGlo30Assets({ west: -180.4, south: -90.6, east: 180.4, north: 90.6 });
        assert.deepEqual(stub.calls.stac[0].bbox, [-180, -90, 180, 90]);
    } finally {
        stub.restore();
    }
});

test('one SAS token is signed per container and reused across tiles', async () => {
    clearSasQueryCache();
    const stub = stubPlanetaryComputer({ availableTiles: [] });
    try {
        const first = await signPlanetaryComputerHref(`${BLOB_BASE}/a.tif`);
        const second = await signPlanetaryComputerHref(`${BLOB_BASE}/b.tif`);
        assert.equal(first, `${BLOB_BASE}/a.tif?${SAS_QUERY}`);
        assert.equal(second, `${BLOB_BASE}/b.tif?${SAS_QUERY}`);
        assert.equal(stub.calls.sign.length, 1);
    } finally {
        stub.restore();
        clearSasQueryCache();
    }
});

test('tiles missing from the catalog become ocean boxes rather than downloads', async () => {
    clearSasQueryCache();
    const present = copernicusTileName(27, 86);
    const stub = stubPlanetaryComputer({ availableTiles: [present] });
    try {
        const { tiles, missingTileBoxes } = await resolveCopernicusTileUrls(
            copernicusTilesForBounds({
                west: 86.72, south: 27.80, east: 87.13, north: 28.17,
            }),
            { bounds: { west: 86.72, south: 27.80, east: 87.13, north: 28.17 } },
        );
        assert.deepEqual(tiles.map(tile => tile.name), [present]);
        assert.equal(tiles[0].demUrl, `${BLOB_BASE}/${present}.tif?${SAS_QUERY}`);
        assert.equal(missingTileBoxes.length, 3);
        assert.equal(stub.calls.sign.length, 1);
    } finally {
        stub.restore();
        clearSasQueryCache();
    }
});

test('a mirror url template bypasses the catalog and signing entirely', async () => {
    const stub = stubPlanetaryComputer({ availableTiles: [] });
    try {
        const { tiles, missingTileBoxes } = await resolveCopernicusTileUrls(
            copernicusTilesForBounds({ west: 10.4, south: 46.6, east: 10.9, north: 46.9 }),
            { bounds: {}, urlTemplate: 'https://mirror.example/glo30/{name}.tif' },
        );
        assert.equal(tiles.length, 1);
        assert.equal(
            tiles[0].demUrl,
            `https://mirror.example/glo30/${copernicusTileName(46, 10)}.tif`,
        );
        assert.deepEqual(missingTileBoxes, []);
        assert.equal(stub.calls.stac.length, 0);
        assert.equal(stub.calls.sign.length, 0);
    } finally {
        stub.restore();
    }
});
