#!/bin/bash
# Builds infinitescope for Cloudflare Workers into dist/ (Workers Builds runs this, then `npx wrangler deploy`):
# scope beside this repo (cloned when it isn't there), then its tools/build_site.py.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ -d ../scope ]] || git clone --depth 1 https://github.com/kyleboas/scope ../scope
python3 ../scope/tools/build_site.py . dist
