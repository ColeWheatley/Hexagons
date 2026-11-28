# Wiring the client-side data-acquisition layer

Status: implemented and verified end-to-end from Node on 2026-07-26 against
the live services (ArcticDEM path at Dickson Fjord, Copernicus path at
Hintereisferner, ocean-tile 404 handling, AbortSignal cancellation). New
dependencies `geotiff@3.0.5` and `proj4@2.20.9` are already installed in
`frontend/radar3d/package.json`.

## Modules (all ES modules, browser + worker friendly)

| File | Role |
| --- | --- |
| `providers/site_builder.mjs` | Orchestrator: coordinate -> full site package |
| `providers/dem_provider.mjs` | ArcticDEM v4.1 10 m / Copernicus GLO-30 COG windows, mosaicking, resampling |
| `providers/imagery_provider.mjs` | Sentinel-2 L2A true-colour via Element 84 earth-search STAC |
| `providers/reproject.mjs` | EPSG:4326 <-> EPSG:3413 / UTM, grid affine helpers, mesh warper |
| `providers/cache.mjs` | IndexedDB persistence of finished site packages |
| `providers/cog_source.mjs` | Shared internal COG range-read/byte-count/abort plumbing |

## Public API

```js
import { buildSite } from './providers/site_builder.mjs';

const site = await buildSite({
    lat, lon,                    // decimal degrees (aliases: latitude, longitude)
    sideMeters: 40000,           // default; 40 km contract square
    cellMeters: 40,              // default; -> 1000 x 1000 preview grid
    includeUncertainty: true,    // ArcticDEM MAD companion rasters
    includeImagery: true,        // imagery failure degrades to hillshade, never throws
    useCache: true,              // check + populate the IndexedDB cache
    onProgress,                  // see below
    signal,                      // AbortSignal; aborts all fetches end-to-end
    copernicusUrlTemplate,       // optional '{name}' URL template (CORS, below)
    imagerySearchUrl,            // optional STAC endpoint override
});
// -> {
//   metadata,                   // contract-shaped georef/source/attribution object
//   elevation,                  // Float32Array(width*height), row-major,
//                               //   north-to-south rows, metres, NaN = invalid
//   uncertainty,                // Float32Array | null (ArcticDEM per-pixel MAD, metres)
//   contextImage,               // ImageBitmap | null (null where createImageBitmap
//                               //   is unavailable, e.g. Node)
//   contextPixels,              // {width, height, data: Uint8ClampedArray RGBA},
//                               //   always present, grid-aligned 1:1
//   cacheKey, fromCache,
// }
```

Grid georeferencing lives in `site.metadata.grid`: `crs.code` (3413 above
60N, 326xx/327xx UTM elsewhere), `affine` {a..f}, `bounds`, `width`,
`height`, plus `center.projected` / `center.wgs84`. Elevation cell (col,
row) center is at `x = c + (col+0.5)*a`, `y = f + (row+0.5)*e`.

Other useful exports:

```js
import { selectDemSource } from './providers/dem_provider.mjs';
selectDemSource(lat) // -> {providerName: 'ArcticDEM'|'Copernicus GLO-30', ...}

import {
    siteCacheKey, getCachedSite, putCachedSite,
    listCachedSites, evictCachedSite, clearSiteCache,
} from './providers/cache.mjs';
// listCachedSites() -> [{key, storedAt, byteLength, id, name}] for a
// storage-management UI; evictCachedSite(key) / clearSiteCache() to free space.

import { selectSiteCrs, makeTransform } from './providers/reproject.mjs';
```

## Exact wiring into the radar3d shell

Do this in app-level code (e.g. wherever the coordinate form is handled);
nothing in the providers touches the DOM.

```js
import { buildSite } from './providers/site_builder.mjs';
import { selectDemSource } from './providers/dem_provider.mjs';

let controller = null;

async function loadSite(lat, lon) {
    controller = new AbortController();
    const demSource = selectDemSource(lat);
    radar3d.showDataLoading({
        siteLabel: `Target area ${lat.toFixed(4)}, ${lon.toFixed(4)}`,
        coordinate: `${Math.abs(lat).toFixed(4)}°${lat < 0 ? 'S' : 'N'}, `
            + `${Math.abs(lon).toFixed(4)}°${lon < 0 ? 'W' : 'E'}`,
        providerNames: [demSource.providerName, 'Sentinel-2 via Earth Search'],
        phaseLabel: 'Contacting providers',
        progress: null, // indeterminate until the first onProgress event
    });
    try {
        const site = await buildSite({
            lat, lon,
            signal: controller.signal,
            onProgress: update => radar3d.updateDataLoading({
                phaseLabel: update.phaseLabel,
                detail: update.detail,
                progress: update.progress,
                bytesLoaded: update.bytesLoaded,
                bytesTotal: update.bytesTotal,       // null: totals are not known upfront
                estimatedBytes: update.estimatedBytes,
            }),
        });
        radar3d.completeDataLoading();
        radar3d.hideDataLoading();
        installSite(site); // hand off to terrain building, below
    } catch (error) {
        if (error.name === 'AbortError') { radar3d.hideDataLoading({ immediate: true }); return; }
        radar3d.showDataLoadingError({ detail: error.message });
    }
}

radar3d.addEventListener('dataloadingaction', ({ detail }) => {
    if (detail.action === 'cancel' && controller) controller.abort();
    if (detail.action === 'retry') loadSite(lastLat, lastLon);
    if (detail.action === 'demo') loadBundledSite('dickson_fjord');
});
```

`onProgress` fires on phase changes and (throttled to ~8 Hz) on every
counted network payload, so the bytes line stays live during downloads.
Phase labels emitted, in order: `Checking local cache`, `Selecting data
sources`, `Downloading elevation` (per-tile detail), `Searching imagery
catalog`, `Downloading imagery`, `Reprojecting imagery`, `Building terrain
package`, `Caching site locally`, `Site ready`. Cache hits emit `Loading
cached site` with progress 1 — treat like the documented warm start.

### Handing off to terrain

- `site.elevation` + `site.metadata.grid` are shaped exactly like the
  bundled `data/dickson_fjord` preview tier (1000 x 1000 Float32, 40 m,
  upper-left origin, north-to-south rows, NaN invalid), so the existing
  terrain-build path for the bundled site applies unchanged.
- `site.contextImage` (ImageBitmap) is pixel-aligned 1:1 with the elevation
  grid and already hillshade-modulated (same 315°/42°/0.30 recipe as
  `prepare_dataset.py`); use it directly as the terrain texture. If you need
  a canvas/Blob instead, draw `site.contextPixels` via `ImageData`.
- `site.uncertainty` is the ArcticDEM MAD layer resampled to the grid
  (null on the Copernicus path) for the uncertainty-band feature.

### Build/bundling

- `build.mjs` needs no changes for main-thread use: importing
  `./providers/site_builder.mjs` from any module reachable from `main.js`
  lets esbuild bundle geotiff + proj4 into `dist/main.js` (verified: both
  packages resolve under esbuild's browser conditions; geotiff ships real
  ESM, proj4 ships bundler-style ESM).
- The providers are NOT loadable via the native importmap in `index.html`
  (proj4/geotiff use bare/extensionless imports) — always go through the
  esbuild bundle, which is what `dev_server.mjs` serves anyway.
- To run the pipeline inside a Web Worker (recommended eventually — the
  resample/warp loops cost a few hundred ms at 1000²), add a third esbuild
  entry point wrapping `buildSite` and postMessage the result; the modules
  use no DOM APIs. `contextImage` is transferable; `elevation.buffer`,
  `uncertainty.buffer` and `contextPixels.data.buffer` are transferable.
  Note `createImageBitmap`/`ImageData` exist in workers, so `contextImage`
  is still produced there.

## CORS findings (verified 2026-07-26 with Origin + Range requests)

| Endpoint | CORS | Notes |
| --- | --- | --- |
| `pgc-opendata-dems.s3.us-west-2.amazonaws.com` (ArcticDEM) | OK `*` | Preflight OPTIONS also OK; range reads allowed |
| `sentinel-cogs.s3.us-west-2.amazonaws.com` (S2 visual COGs) | OK `*` | |
| `earth-search.aws.element84.com/v1` (STAC) | OK `*` | |
| `planetarycomputer.microsoft.com/api/stac/v1` | OK `*` | Preflight 204 |
| `planetarycomputer.microsoft.com/api/sas/v1/sign` | OK `*` | Preflight 200 |
| `elevationeuwest.blob.core.windows.net` (GLO-30 COGs) | OK, echoes Origin | Preflight 200 with `Access-Control-Allow-Headers: range` |
| `copernicus-dem-30m.s3.amazonaws.com` (GLO-30) | **NONE** | Unusable from a browser; see below |

The AWS open-data GLO-30 bucket has no CORS configuration at all
(`OPTIONS` → 403 `CORSResponse: CORS is not enabled for this bucket`).
`Range` is not a CORS-safelisted header, so every COG window read triggers a
preflight that the bucket rejects, and the browser blocks the request before
the real GET is sent — the failure surfaces as a bare "Failed to fetch". We
do not own that bucket and cannot add a policy to it, so **mid-latitude DEM
reads go through Microsoft Planetary Computer instead**:

1. `POST /api/stac/v1/search` with `{collections: ['cop-dem-glo-30'], bbox}`
   returns one feature per intersecting 1° tile; the STAC item id is exactly
   the GLO-30 tile name, and `assets.data.href` points at Azure blob storage.
2. `GET /api/sas/v1/sign?href=<asset href>` returns `{href: <signed url>}`
   plus `msft:expiry`. The SAS is **container-scoped** (`sr=c`), so one
   signature covers every tile of a build; `dem_provider.mjs` caches it per
   blob container until 5 minutes before expiry (~45 min lifetime).
3. The signed URL is then read with the same windowed COG path ArcticDEM
   uses. Measured: one STAC call, one signing call and 29 range requests for
   a four-tile Everest build.

Note the `/api/sas/v1/token/<collection>` endpoint is *not* used: the token
it returns is rejected by Azure with `AuthenticationFailed: Signature did
not match` when appended to an asset href (reproduced from Node, so it is
not a URL-encoding artifact). `/sign` is the documented per-href call the
Planetary Computer clients use, and it works.

Tiles the catalog does not list are ocean and are filled with 0 m, the same
handling the AWS archive's 404s used to trigger.

A `copernicusUrlTemplate: 'https://your-host/glo30/{name}.tif'` option on
`buildSite` still bypasses all of the above for a self-hosted mirror
(`{name}` expands to e.g. `Copernicus_DSM_COG_10_N46_00_E010_00_DEM`); any
proxy that forwards Range headers and sets `Access-Control-Allow-Origin`
works. A single 1° tile is ~40 MB but COG range reads only pull ~1-3 MB per
site build.

## Behavior notes / TODOs

- Vertical datums differ by source and are recorded in
  `metadata.elevation.verticalDatum`: ArcticDEM v4.1 = WGS84 ellipsoidal,
  GLO-30 = EGM2008 geoidal. Viewshed math (relative heights within one
  grid) is unaffected.
- Imagery uses the single best scene (low cloud, summer-biased, must cover
  the AOI center); pixels outside it fall back to hillshade grey.
  TODO in `imagery_provider.mjs`: mosaic top-N scenes across MGRS seams.
- Snow/ice scenes can look near-white at high latitudes; that is the data,
  not a decoding bug (checked against the bundled Dickson imagery).
- Antimeridian-crossing AOIs are not handled (TODO in `reproject.mjs`).
- Antarctica currently routes to the UTM/GLO-30 path; EPSG:3031 + REMA
  would be the proper polar-south twin (TODO in `reproject.mjs`).
- Elevation values were cross-checked against the bundled
  `data/dickson_fjord/preview/elevation.f32` at identical projected
  coordinates (agreement within resampling differences, ~8 m at the
  center cell).
- The elevation download phase assumes ~55% of the progress bar, imagery
  ~25%; totals are estimates (`estimatedBytes`), since COG range reads have
  no upfront byte total.
