# Hintereisferner browser data

Run:

```sh
pixi run python hex_backend/proposal_radar/prepare_hintereisferner.py
```

Preview-only bundle (no `refinement/` tier) following the reusable
`radar-planning-site-v1` 40 km square contract in `../SITE_DATA_CONTRACT.md`:
a 1000x1000 grid of 40 m cells in EPSG:32632 centered on the Hintereisferner
glacier tongue / LTER station (approx. 46.797 N, 10.767 E), Oetztal Alps,
Austria. Positions over 4 km from the bundle center must trigger a recentered
bundle before claiming complete 16 km coverage.

- `preview/elevation.f32` — little-endian Float32, row-major, metres.
  Composite of the Land Tirol open-government 5 m airborne laser scanning
  terrain model (CC BY 4.0, data.tirol.gv.at; Austrian territory) with
  Copernicus GLO-30 filling the Italian (South Tyrol) part of the square.
- `preview/mad_max.f32` — all zeros: neither source publishes a per-pixel
  uncertainty layer. Zeros mean "no estimate", not "zero uncertainty".
- `preview/context.webp` — same-day Sentinel-2B L2A true-colour mosaic
  (32TPS + 32TPT, 2025-08-08, <1 % cloud) with a subtle DEM hillshade.
  Contains modified Copernicus Sentinel data [2025].
- `metadata.json` — georeferencing, statistics, provenance, licensing and
  accuracy caveats. `checksums.sha256` verifies every browser artifact.

Raster sources are cached under `.proposal_data/hintereisferner/`
(gitignored); the Tirol DGM lives at
`hex_backend/DGM_Tirol_5m_epsg31254_2006_2020.tif`.

## Along-flow sensitivity

`flow-direction.json` is a 10 × 10 km crop of the 50 m AlpGlacier 2015–2021
flow direction grid, nearest-neighbor sampled onto the 40 m preview grid.
It contains grid offsets and row-major directions in tenths of a degree
clockwise from grid north, following the NetCDF convention and the local
flow-direction check. A value of `-1` marks missing or quality-flagged cells.

Source: Rabatel, A., Ducasse, E., Millan, R. and Mouginot, J. (2023), *Annual
Glacier Surface Flow Velocity Product from Sentinel-2 Data for the European
Alps*. [Dataset](https://doi.org/10.57745/XHQ7TL) ·
[CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/).

Regenerate with `python hex_backend/proposal_radar/prepare_hintereisferner_flow.py ALPES_wFLAG_wKT_ANNUALv2016-2021.nc`.
The script uses NumPy and netCDF4.
