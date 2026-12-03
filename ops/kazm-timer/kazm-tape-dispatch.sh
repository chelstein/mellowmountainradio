#!/usr/bin/env bash
#
# Fire the KAZM tape recorder workflow at a real wall-clock time.
#
# Why this exists: GitHub's cron delivery for this repository is unreliable. Of
# the four daily slots in kazm-tape-recorder.yml, two were routinely never
# delivered, and between 2026-11-30 and 2026-12-03 delivery stopped three times
# for 17.0 h, 23.3 h and 20.4 h -- the three longest gaps on record. Four days
# running closed with one tape instead of two, 44 h captured out of a possible
# 132 h. Nothing was wrong with the recorder: every run that actually started
# banked a full 19800 s. The jobs were simply never started.
#
# This script does not re-implement recording. It asks GitHub to run the SAME
# workflow the schedule would have run, from a timer we control. That keeps one
# code path for block identity, the archive guard, the release upload and the
# manifest -- and, critically, keeps the transcriber working: it triggers on
# `workflow_run` of the recorder, so a tape recorded and uploaded by some other
# route would stop being transcribed without anything appearing to fail.
#
# Safe to run alongside the workflow's own `schedule:` trigger. If both fire,
# the second run computes its own block and the recorder's archive guard stands
# it down when that block already holds at least as much tape. The schedule is
# deliberately left in place as a free fallback.
#
# Configuration is by environment variable, all optional; the defaults are
# right for this repository. The token is read from a file, never from the
# environment, because `systemctl show` prints Environment= values.

set -uo pipefail

REPO="${KAZM_REPO:-chelstein/mellowmountainradio}"
WORKFLOW="${KAZM_WORKFLOW:-kazm-tape-recorder.yml}"
REF="${KAZM_REF:-main}"
DURATION="${KAZM_DURATION:-19800}"
TOKEN_FILE="${KAZM_TOKEN_FILE:-/etc/kazm-timer/token}"
TRIES="${KAZM_TRIES:-5}"
# Overridable so this script can be exercised against a stub API, and so the
# retry backoff can be shortened in a test. Nothing in normal operation sets
# either one.
API_BASE="${KAZM_API_BASE:-https://api.github.com}"
BACKOFF_BASE="${KAZM_BACKOFF_BASE:-15}"

log() { printf '%s kazm-timer: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }

if [ ! -r "$TOKEN_FILE" ]; then
  log "FATAL: no readable token file at $TOKEN_FILE (see ops/kazm-timer/README.md)"
  exit 1
fi
TOKEN=$(tr -d ' \t\r\n' < "$TOKEN_FILE")
if [ -z "$TOKEN" ]; then
  log "FATAL: token file $TOKEN_FILE is empty"
  exit 1
fi

API="${API_BASE}/repos/${REPO}/actions/workflows/${WORKFLOW}"
BODY=$(printf '{"ref":"%s","inputs":{"duration":"%s"}}' "$REF" "$DURATION")

# The token reaches curl through a --config document on a pipe, never as an
# argument. Process arguments are world-readable through /proc for the life of
# the process, so `-H "Authorization: Bearer ..."` would expose the token to
# every account on the box. printf is a bash builtin, so the token is never in
# any process's argv, and nothing is written to disk.
gh_post() {
  curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
    --max-time 60 \
    --request POST \
    --header 'Accept: application/vnd.github+json' \
    --header 'X-GitHub-Api-Version: 2022-11-28' \
    --data "$BODY" \
    --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN") \
    "${API}/dispatches" 2>/dev/null
}

gh_latest_dispatch() {
  curl --silent --show-error --max-time 30 \
    --header 'Accept: application/vnd.github+json' \
    --header 'X-GitHub-Api-Version: 2022-11-28' \
    --config <(printf 'header = "Authorization: Bearer %s"\n' "$TOKEN") \
    "${API}/runs?event=workflow_dispatch&per_page=1" 2>/dev/null
}

attempt=0
while :; do
  attempt=$((attempt + 1))
  code=$(gh_post)

  case "$code" in
    204)
      log "dispatched ${WORKFLOW} on ${REF} for ${DURATION}s (attempt ${attempt})"
      # A 204 means GitHub accepted the request, not that a run exists. Say
      # which it is rather than leaving the log ambiguous: a dispatch that is
      # accepted and then produces no run is the failure this timer is meant to
      # make visible, not hide.
      sleep 5
      run=$(gh_latest_dispatch \
        | tr ',' '\n' \
        | grep -m1 '"run_number"' \
        | tr -cd '0-9')
      if [ -n "$run" ]; then
        log "newest workflow_dispatch run is #${run}"
      else
        log "WARNING: accepted, but could not confirm a run; check Actions"
      fi
      exit 0
      ;;
    401 | 403)
      log "FATAL: GitHub refused the token (HTTP ${code}). Not retrying: a"
      log "       retry cannot fix a bad or expired token. Mint a new one per"
      log "       ops/kazm-timer/README.md and write it to ${TOKEN_FILE}."
      exit 1
      ;;
    404)
      log "FATAL: ${REPO} or ${WORKFLOW} not found (HTTP 404). Either the token"
      log "       cannot see the repository, or the workflow file was renamed."
      exit 1
      ;;
    422)
      log "FATAL: GitHub rejected the request (HTTP 422). Usually ref '${REF}'"
      log "       does not exist, or the workflow has no workflow_dispatch"
      log "       input named 'duration'. Not retrying."
      exit 1
      ;;
    *)
      # 000 is curl failing to complete the request at all: DNS, TLS, no route.
      # 5xx is GitHub. Both are worth retrying; a lost dispatch is a lost block.
      if [ "$attempt" -ge "$TRIES" ]; then
        log "FATAL: giving up after ${attempt} attempts (last HTTP ${code}).
       This block will not be recorded unless the workflow's own schedule
       happens to deliver it."
        exit 1
      fi
      backoff=$((attempt * BACKOFF_BASE))
      log "HTTP ${code} on attempt ${attempt}; retrying in ${backoff}s"
      sleep "$backoff"
      ;;
  esac
done
