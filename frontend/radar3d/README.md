# Radar3D shell

This is the stripped Three.js foundation for the Greenland radar planner. It is
deliberately independent of `frontend/app` and `frontend/radar`.

## Retained from Hexagons

- Three.js `MapControls` feel: left-drag pan, right-drag orbit, wheel zoom,
  ground-relative keyboard pan, and `R`/`0` reset.
- Perspective camera, north-up scene convention, capped device pixel ratio,
  responsive full-window canvas, dark/glass visual language, scale bar, and
  compass.
- Render-on-demand behavior. The renderer sleeps when nothing changes; camera
  gestures and explicit external holds wake it.
- A rebased-scene-friendly shape: terrain, visibility overlays, and annotations
  have separate scene roots.

## Intentionally removed

- Profiler, benchmark harness, failure injection, release gates, debug console,
  frametime/FPS/VRAM telemetry, and granular LOD controls.
- Gosper/hex streaming, tile workers, CDLOD, horizon fallbacks, geometry rebuild
  queues, and binary codec support.
- Texture-page residency, tier promotion, KTX2/Basis transcoding, texture HUD,
  cache accounting, and S3-specific asset assumptions.
- Peaks/search, ski-area data, Stubai defaults, EPSG:31254 calibration, and all
  Austria-specific coordinates.
- Landing-page/demo code and application-specific mobile telemetry.

No viewshed, radar snapping, certainty model, terrain loader, radar controls, or
PNG renderer is implemented here. Those belong in the feature modules described
below.

## Extension seams

The running app is exported as `window.radar3d`.

### Greenland terrain

Load and georeference the DEM/imagery in a separate module, then attach one
Three.js object:

```js
radar3d.setTerrain(terrainObject);
radar3d.setStatus('Greenland terrain ready');
```

The shell makes no CRS assumptions. Keep projected source coordinates and the
local scene rebase in the terrain adapter, not in this app shell.

### Client-side data loading

The shell owns a polished full-canvas loading presentation, but intentionally
does not fetch, cache, cancel, retry, or choose providers. A provider module can
drive it through the public app methods:

```js
radar3d.showDataLoading({
  siteLabel: 'Dickson Fjord target area',
  coordinate: '72.6°N, 28.0°W',
  providerNames: ['ArcticDEM', 'Copernicus Data Space'],
  phaseLabel: 'Downloading elevation',
  detail: 'Receiving public DEM tiles directly in this browser.',
  progress: 0.18, // normalized 0–1; null is indeterminate
  bytesLoaded: 29 * 1024 * 1024,
  bytesTotal: 160 * 1024 * 1024,
  estimatedBytes: 160 * 1024 * 1024,
});

radar3d.updateDataLoading({
  phaseLabel: 'Reprojecting source rasters',
  progress: 0.61,
});

radar3d.completeDataLoading();
// Visible completion copy: "The processed site is now cached on this device."
radar3d.hideDataLoading();
```

For a cached/default load that should disappear without a transition:

```js
radar3d.showDataLoading({ warmStart: true, siteLabel: 'Dickson Fjord demo' });
radar3d.hideDataLoading({ immediate: true });
```

Errors use `showDataLoadingError({ detail })`. The Cancel, Retry, and
`Use Dickson Fjord demo` buttons emit a `dataloadingaction` event from the app;
provider code handles the requested action:

```js
radar3d.addEventListener('dataloadingaction', ({ detail }) => {
  if (detail.action === 'cancel') abortController.abort();
  if (detail.action === 'retry') retrySite();
  if (detail.action === 'demo') openDicksonFjordDemo();
});
```

Stable DOM IDs expose the site label, coordinate, provider names, phase, detail,
progress bar/value, bytes, and all three buttons. The overlay explains that the
browser downloads from public providers, reprojects, builds Hexagons terrain,
and caches locally; it is not a server-rendered map lookup. Motion is disabled
when `prefers-reduced-motion` is active.

### Picking and overlays

Install a terrain-aware picker; the shell supplies the screen ray and filters
clicks from drags:

```js
radar3d.setTerrainPicker(({ ray, ndc, camera }) => terrain.pick(ray));
radar3d.addEventListener('terrainpick', event => {
  const result = event.detail.result;
});
```

Attach each radar product independently so it can be replaced without touching
terrain ownership:

```js
radar3d.setOverlay('viewshed', viewshedObject);
radar3d.addAnnotation(radarMarker);
radar3d.requestRender('viewshed-ready');
```

### Radar controls

Build the range/FOV/bearing UI as its own DOM component and mount it with
`radar3d.mountControls(node)`. Control changes must call `requestRender()` after
updating shader uniforms. Long worker calculations should not hold the render
loop open.

### Planning and first-person cameras

The default `MapControls` camera is the planning camera. Save/restore it with
`cameraController.getPose()` and `setCameraPose(pose)`. A first-person module
should disable the map controller with `setCameraControlsEnabled(false)`, own
the same `camera`, and bracket movement with:

```js
radar3d.beginContinuousRender('first-person');
radar3d.endContinuousRender('first-person');
```

Re-enable map controls and restore the saved planning pose when leaving that
mode. This avoids maintaining two competing render loops.

### PNG export

`radar3d.snapshotContext()` exposes the renderer, scene, camera, target, canvas,
and a synchronous `renderNow()` callback. A PNG module can render once, copy the
WebGL canvas immediately into a 2D export canvas, add legend/coordinate text,
then call `toBlob('image/png')`. UI chrome is intentionally not part of the
WebGL canvas.

## Development

```sh
npm install
npm test
npm run build
```

Serve this directory for unbundled development, or serve `dist/` after the
build. The build is self-contained and bundles Three.js; no import map remains
in `dist/index.html`.
