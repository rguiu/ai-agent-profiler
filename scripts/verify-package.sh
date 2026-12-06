#!/usr/bin/env bash
# Verify an ai-agent-profiler package the way a user installs it.
#
# Usage: scripts/verify-package.sh <npm-spec-or-tarball>
#
# It uses a temporary prefix and HOME, so it never touches the caller's global
# install or ~/.aap. This is the release gate: the exact tarball is installed,
# then the CLI, demo data, proxy, UI and route write/undo are exercised.
set -euo pipefail

SPEC="${1:-}"
if [ -z "$SPEC" ]; then
  echo "usage: $0 <npm-spec-or-tarball>" >&2
  exit 2
fi

WORK=$(mktemp -d)
PREFIX="$WORK/prefix"
export HOME="$WORK/home"
export AAP_PORT="${AAP_PORT:-18080}"
SERVE_PID=""

cleanup() {
  if [ -n "$SERVE_PID" ]; then
    kill "$SERVE_PID" 2>/dev/null || true
    wait "$SERVE_PID" 2>/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$PREFIX" "$HOME"

echo "== installing: $SPEC =="
npm install --prefix "$PREFIX" "$SPEC" >"$WORK/install.log" 2>&1 || {
  cat "$WORK/install.log"
  exit 1
}
AAP="$PREFIX/node_modules/.bin/aap"
echo "version: $("$AAP" --version)"

echo "== install/doctor =="
"$AAP" install
"$AAP" doctor

echo "== demo data =="
"$AAP" demo
DEMO_CONFIG="$HOME/.aap/demo/config.toml"
AAP_CONFIG="$DEMO_CONFIG" "$AAP" sessions >"$WORK/sessions.txt"
head -5 "$WORK/sessions.txt"
AAP_CONFIG="$DEMO_CONFIG" "$AAP" usage --days 1 >"$WORK/usage.txt"
head -10 "$WORK/usage.txt"
AAP_CONFIG="$DEMO_CONFIG" "$AAP" health >"$WORK/health.txt"
head -10 "$WORK/health.txt"
AAP_CONFIG="$DEMO_CONFIG" "$AAP" advise >"$WORK/advice.txt"
head -10 "$WORK/advice.txt"

echo "== serve + UI (port $AAP_PORT) =="
"$AAP" serve >"$WORK/serve.log" 2>&1 &
SERVE_PID=$!

node - "$AAP_PORT" <<'JS'
const port = process.argv[2];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
  let health = null;
  for (let i = 0; i < 40; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        health = await res.text();
        break;
      }
    } catch {
      // proxy not up yet
    }
    await sleep(500);
  }
  if (health === null) throw new Error("proxy did not become healthy");
  console.log("health:", health);

  const ui = await fetch(`http://127.0.0.1:${port}/ui`);
  if (!ui.ok) throw new Error(`ui returned ${ui.status}`);
  console.log("ui:", ui.status);
})().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
JS

echo "== route write/undo =="
"$AAP" route --write claude
test -f "$HOME/.claude/settings.json"
"$AAP" route --undo
test ! -f "$HOME/.claude/settings.json"
echo "route write/undo: ok"

kill "$SERVE_PID" 2>/dev/null || true
wait "$SERVE_PID" 2>/dev/null || true
SERVE_PID=""
trap cleanup EXIT

echo "ALL CHECKS PASSED"
