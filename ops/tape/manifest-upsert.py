#!/usr/bin/env python3
"""Add or replace one block in rewind-manifest.json, in place.

Lifted verbatim out of the recorder's "Commit and push manifest" step so the
segment-salvage step can write an index entry the same way. Two copies of
manifest-merge logic in one workflow is how the index gets corrupted: one copy
learns about a field and the other does not, and the player reads whichever
tape was written by the copy that forgot. There is one copy, and it is this.

Run from the repository root (it reads and writes ./rewind-manifest.json).

Usage:
  manifest-upsert.py URL DATE START [REC_START [ACTUAL [COMPLETE]]]

  URL        download URL of the tape asset
  DATE       YYYY-MM-DD, Arizona
  START      the 6-hour grid slot (0, 6, 12, 18)
  REC_START  Arizona second-of-day the audio begins; defaults to START * 3600
  ACTUAL     measured duration in seconds; omitted or 0 writes no durationSec
  COMPLETE   "true" when the tape holds a full block; anything else marks it
             truncated
"""
import sys, json
from datetime import datetime, timezone, timedelta

url       = sys.argv[1]
date_str  = sys.argv[2]
start_h   = int(sys.argv[3])
rec_start = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4] else start_h * 3600
actual    = int(sys.argv[5]) if len(sys.argv) > 5 and sys.argv[5].isdigit() else 0
complete  = (len(sys.argv) > 6 and sys.argv[6] == "true")

# start is the 6-hour grid slot this tape is FILED under. recStart is
# the Arizona second-of-day the audio actually begins, and with
# durationSec it is the only honest statement of what the tape covers:
# a trigger three hours late files under start=0 and covers 03:00-08:30.
# The player already treats recStart as its time base and falls back to
# start * 3600 only when it is absent, so do not read start as coverage.
new_block = {"url": url, "date": date_str, "start": start_h, "recStart": rec_start}
# Extra keys only; the player reads url/date/start/recStart and ignores
# the rest. A truncated block says so in the index itself, so anyone
# mining these tapes later can tell a gap in the recording from a gap
# in the broadcast.
if actual:
    new_block["durationSec"] = actual
if not complete:
    new_block["truncated"] = True

with open("rewind-manifest.json") as f:
    manifest = json.load(f)

cutoff_str = (datetime.now(timezone.utc) - timedelta(days=14)).strftime("%Y-%m-%d")
kept = [b for b in manifest.get("blocks", []) if b.get("date", "") >= cutoff_str]
kept = [b for b in kept if not (b["date"] == date_str and b["start"] == start_h)]
kept.append(new_block)
kept.sort(key=lambda b: (b["date"], b["start"]))

manifest["ok"]     = True
manifest["blocks"] = kept

with open("rewind-manifest.json", "w") as f:
    json.dump(manifest, f, indent=2)
    f.write("\n")

print(f"[tape] manifest updated: {len(kept)} block(s)")
