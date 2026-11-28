#!/bin/sh
set -eu
cd "$(dirname "$0")"
rustc --target wasm32-unknown-unknown --crate-type cdylib -O -C panic=abort \
    -C strip=symbols -C link-arg=--export=__heap_base viewshed.rs -o viewshed.wasm
