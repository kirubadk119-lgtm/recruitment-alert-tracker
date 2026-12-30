#!/usr/bin/env bash
set -euo pipefail
npx wrangler deploy --config scheduler/wrangler.toml
