#!/usr/bin/env bash
# Friendly wrapper around tools/ui-audit/run.ts (defaults to `capture`).
# Examples:
#   ./scripts/capture.sh                                    # capture core states from http://127.0.0.1:48995
#   ./scripts/capture.sh --out .qa/before --states all      # capture all states
#   ./scripts/capture.sh compare --base .qa/before --curr .qa/after --out .qa/diff --fail-on-shift
#   ./scripts/capture.sh shifts --url http://127.0.0.1:48995
#   ./scripts/capture.sh lint --url http://127.0.0.1:48995
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
case "${1:-}" in
  capture|compare|shifts|lint|perf|e2e|all|-h|--help|help)
    exec bun "$ROOT/tools/ui-audit/run.ts" "$@"
    ;;
  *)
    HAS_URL=0; HAS_OUT=0
    for a in "$@"; do
      case "$a" in --url|--url=*) HAS_URL=1 ;; --out|--out=*) HAS_OUT=1 ;; esac
    done
    EXTRA=()
    [ "$HAS_URL" -eq 0 ] && EXTRA+=(--url "${BD_URL:-http://127.0.0.1:48995}")
    [ "$HAS_OUT" -eq 0 ] && EXTRA+=(--out "$ROOT/.qa/captures/$(date +%Y%m%d-%H%M%S)")
    exec bun "$ROOT/tools/ui-audit/run.ts" capture ${EXTRA[@]+"${EXTRA[@]}"} "$@"
    ;;
esac