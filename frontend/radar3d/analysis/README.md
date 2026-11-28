# Radar 3D analysis core

Dependency-free ES modules for a browser worker. The modules have no DOM,
Three.js, or application-state imports.

## Pipeline

1. `computeRadialViewshed(...)` performs the expensive full-360 terrain trace.
   It returns three nested `Uint8Array` masks and cached nominal
   `Float32Array` slant ranges.
2. `classifyBeamAndRange(...)` consumes only cached slant ranges and geometry.
   Beam bearing/width and A/B/C sliders can therefore change without retracing
   terrain.
3. The renderer combines a certainty mask with range-band codes as desired.
4. `optimizeRadarSnap(...)` evaluates a bounded coarse lattice of observer
   cells and scores definitely visible area.

All distances and elevations are metres. Raster rows increase southward;
bearing is clockwise from raster north.

## Certainty semantics

- `minimumMask` means **definitely visible** under deliberately conservative
  vertical-error extrema: low target/high observer against high intervening
  terrain/low observer.
- `nominalMask` is the nominal DSM result.
- `maximumMask` means **possibly visible** under optimistic extrema: high
  target/low observer against low intervening terrain/high observer.

The implementation explicitly enforces
`minimumMask subset nominalMask subset maximumMask`, even at floating-point
ties. A scalar `verticalUncertaintyMeters` applies to all DSM cells, including
observer ground; a same-sized `Float32Array`/`Float64Array` supplies per-cell
uncertainty. `observerHeightUncertaintyMeters` is an additional antenna-height
term. These masks are bounded planning scenarios, not probability levels. An
absolute/common DEM bias should be handled separately when it is correlated
across cells.

Earth curvature uses `distance^2 / (2 * effectiveEarthRadius)`, with a default
4/3 effective-radius refraction approximation. Pass factor `0` to disable it.
Each cell is splatted across its square-cell angular footprint. Annuli are
evaluated before their horizons are committed, preventing row-order artifacts
among cells at effectively equal range.

## A/B/C ownership

Range stops are monotonically clamped to `0 <= A <= B <= C`. Code `1` owns
`[A,B)`; code `2` owns `[B,C]`; code `0` is outside. Thus exact A belongs to the
near band, while exact B and C belong to the far band. Classification uses
slant rather than horizontal range.

## Snap bounds, cancellation, and progress

`optimizeRadarSnap` increases candidate spacing when necessary so its centered
lattice is bounded before enumeration, then enforces `maxCandidates` again.
It scores weighted, definitely visible near/far cell area minus
`slopePenaltySquareMetersPerGrade * localSlopeGrade`. `snapRadiusMeters: 0`
evaluates and returns the input cell unchanged.

`shouldCancel()` is checked during candidate construction, every radial
annulus, and between optimizer candidates. Cancellation returns a discriminated
`{ cancelled: true, ... }` result. `onProgress(fraction, detail)` receives a
monotonic fraction; optimizer detail includes completed/total candidates and
best score.

## Worker transfer

The output masks, slant ranges, band codes, normalized stops, and input rasters
are ordinary typed arrays. Their `.buffer` values can be included in a
`postMessage` transfer list. Do not transfer an input uncertainty/elevation
buffer if the caller still needs it. The optimizer's retained best result has
the same transferable arrays as a direct trace.

## WebAssembly viewshed

The built worker embeds the full-resolution radial kernel from `wasm/viewshed.rs`.
The JavaScript trace remains available for unsupported inputs, failed Wasm
initialization, and unbundled development. The snap optimizer's coarse search
continues to use JavaScript. The full-resolution trace still reports progress
and checks for cancellation between candidate rows and radial bins.

Rebuild the checked-in module with `sh analysis/wasm/build.sh` from
`frontend/radar3d`. Rebuilding requires Rust and the `wasm32-unknown-unknown`
target. The normal `npm run build` uses the checked-in module.

Run `node bench/viewshed.mjs` to compare warmed trace times on both bundled
DEMs, including the copies into and out of Wasm memory. `npm test` checks mask
parity, slant-range rounding, cancellation, and odd raster layouts.
