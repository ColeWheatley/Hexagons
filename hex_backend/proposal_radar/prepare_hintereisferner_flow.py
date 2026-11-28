#!/usr/bin/env python3
"""Crop the public AlpGlacier direction grid onto the Radar Planner preview grid."""

import argparse
import json
from pathlib import Path

import numpy as np
from netCDF4 import Dataset


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("netcdf", type=Path, help="AlpGlacier annual velocity NetCDF")
    args = parser.parse_args()
    site = Path(__file__).resolve().parents[2] / "frontend/radar3d/data/hintereisferner"
    metadata = json.loads((site / "metadata.json").read_text())
    affine = metadata["previewGrid"]["affine"]
    if metadata["authoritativeGrid"]["crs"]["code"] != 32632 or affine["a"] != 40 or affine["e"] != -40:
        raise ValueError("Expected the Hintereisferner 40 m UTM32 preview grid")

    # Ten kilometres around the demo centre includes the glacier and adjoining ice.
    center = metadata["provisionalCenter"]["projected"]
    start_column = int((center["x"] - 5000 - affine["c"]) / 40)
    start_row = int((affine["f"] - center["y"] - 5000) / 40)
    width = height = 250
    x = affine["c"] + (start_column + np.arange(width) + 0.5) * 40
    y = affine["f"] - (start_row + np.arange(height) + 0.5) * 40

    with Dataset(args.netcdf) as source:
        if "EPSG:32632" not in source.Projection or source["dir"].units != "degrees":
            raise ValueError("Expected the AlpGlacier UTM32 direction grid in degrees")
        source_x, source_y = np.asarray(source["x"][:]), np.asarray(source["y"][:])
        if not (np.all(np.diff(source_x) == 50) and np.all(np.diff(source_y) == 50)):
            raise ValueError("Expected increasing 50 m axes")
        columns = np.rint((x - source_x[0]) / 50).astype(int)
        rows = np.rint((y - source_y[0]) / 50).astype(int)
        if columns.min() < 0 or columns.max() >= len(source_x) or rows.min() < 0 or rows.max() >= len(source_y):
            raise ValueError("The crop extends outside the source data")
        bounds_y = slice(rows.min(), rows.max() + 1)
        bounds_x = slice(columns.min(), columns.max() + 1)
        window = np.ix_(rows - rows.min(), columns - columns.min())
        direction = source["dir"][bounds_y, bounds_x].filled(np.nan)[window]
        quality = np.asarray(source["fmask"][bounds_y, bounds_x])[window]
        count = np.asarray(source["cnt"][bounds_y, bounds_x])[window]

    valid = np.isfinite(direction) & (direction >= 0) & (direction <= 360) & (quality == 1) & (count > 0)
    encoded = np.full((height, width), -1, dtype=np.int16)
    encoded[valid] = np.rint(direction[valid] * 10).astype(np.int16) % 3600
    output = {
        "terrainId": metadata["id"], "column": start_column, "row": start_row,
        "width": width, "height": height, "tenthsOfDegrees": encoded.ravel().tolist(),
    }
    (site / "flow-direction.json").write_text(json.dumps(output, separators=(",", ":")) + "\n")
    print(f"{valid.sum()} cells with flow direction in a {width} × {height} crop")


if __name__ == "__main__":
    main()
