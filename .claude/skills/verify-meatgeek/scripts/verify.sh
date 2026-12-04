#!/usr/bin/env bash
# Verification helper for the MeatGeek web app against the live dev backend.
#   verify.sh run-dir              print `export` lines for a new run (evidence + state dirs)
#   verify.sh launch               build this checkout's web app and serve it on :4200 (needs VERIFY_RUN_DIR)
#   verify.sh doctor               read-only: az, API, and the :4200 server is ours and this build
#   verify.sh api METHOD PATH [JSON]  call the dev API as the signed-in user; prints status and body
#   verify.sh token                print the API access token (for ios.sh and web.mjs; never log it)
# The token: VERIFY_TOKEN_COMMAND's output (a pipeline agent run), else VERIFY_ACCESS_TOKEN,
# else `az` (the owner's machine). The first two never call az.
#   verify.sh stop                 stop the server this run started (by its pid file only)
set -euo pipefail

REPO=$(git rev-parse --show-toplevel)
PORT=4200   # one of the two localhost origins the dev API's CORS allows (dev.tfvars); 3000 is the other
SCOPE='api://348570b2-44e5-41a6-ad15-2a7032366130/access_as_user'
TENANT='7466b411-ac2e-49a0-b5d5-b1e866d26bac'

need_run() { [ -n "${VERIFY_RUN_DIR:-}" ] || { echo "VERIFY_RUN_DIR is not set: eval \"\$(verify.sh run-dir)\" first" >&2; exit 2; }; }
api_base() { jq -r .apiBaseUrl "$REPO/apps/web/public/config.json"; }
token() {
  if [ -n "${VERIFY_TOKEN_COMMAND:-}" ]; then "$VERIFY_TOKEN_COMMAND"
  elif [ -n "${VERIFY_ACCESS_TOKEN:-}" ]; then printf '%s\n' "$VERIFY_ACCESS_TOKEN"
  else az account get-access-token --scope "$SCOPE" --query accessToken -o tsv; fi
}
# The token's caller, from its claims: "app-only <appid>" or the user's name.
token_who() {
  local p
  p=$(token | cut -d. -f2 | tr '_-' '/+')
  while [ $((${#p} % 4)) -ne 0 ]; do p="$p="; done
  printf '%s' "$p" | base64 -d 2>/dev/null \
    | jq -r 'if (.name // .upn // .preferred_username) then (.name // .upn // .preferred_username) else "app-only \(.appid // .azp)" end'
}

case "${1:-}" in
  run-dir)
    id="$(date -u +%Y%m%dT%H%M%SZ)-$$"
    run="$REPO/dist/.verify/$id"
    mkdir -p "$run/evidence" "$run/state"
    echo "export VERIFY_RUN_DIR=$run"
    echo "export VERIFY_EVIDENCE_DIR=$run/evidence"
    ;;

  launch)
    need_run
    if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
      echo "port $PORT is already in use; not starting a second server. Run doctor, or stop whatever owns it if it is yours." >&2
      lsof -nP -iTCP:$PORT -sTCP:LISTEN >&2; exit 1
    fi
    sha=$(git -C "$REPO" rev-parse HEAD)
    dirty=$(git -C "$REPO" status --porcelain -- apps/web libs | head -1)
    [ -z "$dirty" ] || echo "note: apps/web or libs has uncommitted changes; they are built too, but version.json names only $sha" >&2
    (cd "$REPO" && GITHUB_SHA="$sha" npx nx build web --skip-nx-cache >"$VERIFY_RUN_DIR/state/build.log" 2>&1) \
      || { echo "build failed: see $VERIFY_RUN_DIR/state/build.log" >&2; exit 1; }
    # exec: the recorded pid is the server's own (npx), and nothing keeps this script's stdout
    # open, so `verify.sh launch | tail` returns once the server is ready.
    (cd "$REPO" && exec nohup npx vite preview --outDir dist/apps/web --port $PORT --strictPort) \
      >"$VERIFY_RUN_DIR/state/server.log" 2>&1 </dev/null &
    echo $! >"$VERIFY_RUN_DIR/state/server.pid"
    for _ in $(seq 1 60); do
      got=$(curl -fsS "http://localhost:$PORT/version.json" 2>/dev/null | jq -r .sha 2>/dev/null || true)
      if [ "$got" = "$sha" ]; then
        # Record the listener itself: npx may exit and leave vite running under pid 1 (an
        # agent run's Bash tool does that), and stop kills what server.pid names.
        lsof -nP -t -iTCP:$PORT -sTCP:LISTEN | head -1 >"$VERIFY_RUN_DIR/state/server.pid"
        echo "ready: http://localhost:$PORT serves $sha (pid $(cat "$VERIFY_RUN_DIR/state/server.pid"))"; exit 0
      fi
      sleep 1
    done
    echo "server did not answer with build $sha: see $VERIFY_RUN_DIR/state/server.log" >&2; exit 1
    ;;

  doctor)
    ok=1
    if [ -n "${VERIFY_TOKEN_COMMAND:-}${VERIFY_ACCESS_TOKEN:-}" ]; then
      src=VERIFY_ACCESS_TOKEN; [ -n "${VERIFY_TOKEN_COMMAND:-}" ] && src=VERIFY_TOKEN_COMMAND
      if who=$(token_who) && [ -n "$who" ]; then echo "ok   token from $src ($who)"
      else echo "FAIL $src gave no readable token"; ok=0; fi
    else
      tid=$(az account show --query tenantId -o tsv 2>/dev/null || true)
      if [ "$tid" = "$TENANT" ]; then echo "ok   az signed in to the dev tenant as $(az account show --query user.name -o tsv)"
      else echo "FAIL az is not signed in to tenant $TENANT (got '${tid:-none}'): az login --tenant $TENANT"; ok=0; fi
    fi
    if [ $ok = 1 ]; then
      code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(token)" "$(api_base)/devices")
      if [ "$code" = 200 ]; then echo "ok   dev API answers GET /devices 200 at $(api_base)"
      else echo "FAIL dev API GET /devices -> $code"; ok=0; fi
    fi
    if lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1; then
      pid=$(lsof -nP -t -iTCP:$PORT -sTCP:LISTEN | head -1)
      mine=no
      started=$(cat "${VERIFY_RUN_DIR:-/nonexistent}/state/server.pid" 2>/dev/null || true)
      p=$pid
      while [ -n "$started" ] && [ -n "$p" ] && [ "$p" -gt 1 ]; do
        [ "$p" = "$started" ] && { mine=yes; break; }
        p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
      done
      served=$(curl -fsS "http://localhost:$PORT/version.json" 2>/dev/null | jq -r .sha 2>/dev/null || echo '?')
      head=$(git -C "$REPO" rev-parse HEAD)
      echo "info :$PORT pid $pid, started by this run: $mine, serves build $served (HEAD $head)"
      [ "$mine" = yes ] && [ "$served" = "$head" ] || { echo "FAIL the :$PORT server is not this run's build of HEAD: do not drive it"; ok=0; }
    else
      echo "info nothing listens on :$PORT (run launch, or drive --base https://meatgeekv2-web.vercel.app for the deployed build)"
    fi
    if [ $ok = 1 ]; then echo "doctor: OK"; else echo "doctor: FAIL"; exit 1; fi
    ;;

  api)
    method=${2:?METHOD}; path=${3:?PATH}; body=${4:-}
    args=(-s -w '\nHTTP %{http_code}\n' -X "$method" -H "Authorization: Bearer $(token)" -H 'content-type: application/json')
    [ -n "$body" ] && args+=(--data "$body")
    out=$(curl "${args[@]}" "$(api_base)$path")
    echo "$out"
    [ -n "${VERIFY_EVIDENCE_DIR:-}" ] && printf '%s %s %s\n%s\n\n' "$(date -u +%FT%TZ)" "$method" "$path" "$out" >>"$VERIFY_EVIDENCE_DIR/api.log"
    ;;

  token)
    # For a launcher that hands it to the app (ios.sh); never echo it into a log.
    token
    ;;

  stop)
    need_run
    pidf="$VERIFY_RUN_DIR/state/server.pid"
    [ -f "$pidf" ] || { echo "this run started no server"; exit 0; }
    pid=$(cat "$pidf")
    pkill -TERM -P "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    rm -f "$pidf"
    for _ in $(seq 1 10); do lsof -nP -iTCP:$PORT -sTCP:LISTEN >/dev/null 2>&1 || { echo "stopped; evidence kept in $VERIFY_EVIDENCE_DIR"; exit 0; }; sleep 1; done
    echo "something still listens on :$PORT; it was not started by this run (check lsof), left alone" >&2
    ;;

  *) sed -n 2,10p "$0"; exit 2 ;;
esac
