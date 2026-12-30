#!/usr/bin/env bash
set -euo pipefail
npx wrangler deploy --config dispatcher/wrangler.toml
npx wrangler deploy --config scanner/SBI/wrangler.toml
npx wrangler deploy --config scanner/IBPS/wrangler.toml
npx wrangler deploy --config scanner/RBI/wrangler.toml
npx wrangler deploy --config scanner/NABARD/wrangler.toml
npx wrangler deploy --config scanner/NIACL/wrangler.toml
npx wrangler deploy --config scanner/NICL/wrangler.toml
npx wrangler deploy --config scanner/OICL/wrangler.toml
npx wrangler deploy --config scanner/UIIC/wrangler.toml
npx wrangler deploy --config scanner/GIC/wrangler.toml
npx wrangler deploy --config scanner/LIC/wrangler.toml
npx wrangler deploy --config scanner/IRDAI/wrangler.toml
npx wrangler deploy --config scanner/AIC/wrangler.toml
npx wrangler deploy --config scanner/ECGC/wrangler.toml
npx wrangler deploy --config scheduler/wrangler.toml
