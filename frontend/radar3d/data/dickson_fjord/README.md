# Dickson Fjord browser data

Run:

```sh
/Users/cole/bin/python3 hex_backend/proposal_radar/prepare_high_res_dataset.py
```

`preview/` is the immediate 40 m tier. `refinement/` is the authoritative 10 m
tier and stores numeric typed-array bytes in deterministic gzip streams. Do not
interpret the `.gz` files as rendered imagery: decompress them, then construct
the typed array specified in `metadata.json`. `checksums.sha256` verifies every
browser artifact.

Recommended loading order:

1. Load preview context, elevation, and maximum-pooled MAD for hover feedback.
2. After the radar location is pinned, load 10 m context, elevation, and MAD.
3. Defer observation count, dates, and datamask until QA inspection or export.

The exact measured bytes and scientific caveats live in `metadata.json`.
The folder follows the reusable `radar-planning-site-v1` 40 km square contract
documented in `../SITE_DATA_CONTRACT.md`; positions over 4 km from its center
must trigger a recentered bundle before claiming complete 16 km coverage.
