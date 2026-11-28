# Radar-planning site bundle contract v1

Every pre-cached site is a **40,000 m x 40,000 m square** in an appropriate
local metric projected CRS, centered on the requested site coordinate.

| Tier | Grid | Pixel size | Role |
| --- | ---: | ---: | --- |
| Preview | 1000 x 1000 | 40 m | Immediate terrain/context and hover feedback |
| Refinement | 4000 x 4000 | 10 m | Pinned analysis and aligned imagery when the source supports 10 m |

The square has a 20 km center-to-edge radius. Radar analysis is limited to a
16 km radius, reserving a 4 km context margin. A radar position more than
4,000 m from the bundle center crosses the machine-readable recenter threshold:
the provider should select or generate another standardized square centered on
that requested coordinate before claiming complete 16 km coverage.

Metadata must preserve the source's actual native resolution, vertical datum,
surface/terrain semantics, stated accuracy, acquisition or mosaic date range,
license, attribution, CRS and affine. A 10 m output created from a coarser DEM
must say so explicitly and must never be presented as new 10 m information.

Numeric elevation and uncertainty values remain numeric. Compact transfer
encodings may be used if their exact typed-array type, byte order, compression,
NoData representation, uncompressed byte count, and SHA-256 are recorded.
