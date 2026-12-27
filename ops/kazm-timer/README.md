# KAZM tape timer

Fires the tape recorder from a systemd timer on a box we control, instead of
relying on GitHub's cron delivery.

## Why

GitHub's scheduled-workflow delivery for this repository is not reliable. Two of
the four daily slots in `kazm-tape-recorder.yml` were routinely never delivered,
and then delivery stopped outright three times in four days:

| gap | window |
|---|---|
| 17.0 h | 2026-11-30 09:24Z → 12-01 02:22Z |
| 23.3 h | 2026-12-01 03:30Z → 12-02 02:48Z |
| 20.4 h | 2026-12-02 03:55Z → 12-03 00:18Z |

Those are the three longest gaps in the last 100 scheduled runs. The cost, in
captured airtime:

| | coverage | tapes |
|---|---|---|
| 2026-11-28 | 11.00 h | 2 |
| 2026-11-29 | 11.00 h | 2 |
| 2026-11-30 | 5.50 h | 1 |
| 2026-12-01 | 5.50 h | 1 (dispatched by hand) |
| 2026-12-02 | 5.50 h | 1 |

**44 h captured out of a possible 132 h.** Nothing was wrong with the recorder:
every run that actually started banked a full 19800 s, under all four `mmr-ci`
runner registrations. The jobs were never started.

## What it does, and what it deliberately does not

The timer **dispatches the existing workflow**. It does not record audio itself.

That is the important design decision, and the reason is the transcriber:
`kazm-transcriber.yml` triggers on `workflow_run` of the recorder. A tape
recorded and uploaded by some other route would stop being transcribed, and
nothing would appear to fail. Dispatching keeps one code path for block
identity, the archive guard, release upload, the manifest and the transcriber
chain — and targets exactly what is broken, which is *delivery of the schedule*,
not Actions itself. Hand-dispatched run 500 proved that path end to end.

It follows that this does **not** help if GitHub Actions is down altogether.
That has not been the failure we have seen.

The workflow's own `schedule:` trigger is left in place as a free fallback. If
both fire, the second run computes its own block and the recorder's archive
guard stands it down when that block already holds at least as much tape, so
running both is harmless.

## Where to install it

Any host that is always on and can reach `api.github.com`. It does **not** have
to be an Actions runner — the recording still happens wherever the `mmr-ci`
registration that picks the job up is running. One host only: two timers would
just double-dispatch.

**Prefer a host that is not the one serving the `mmr-ci` runners.** Worth
knowing when choosing: `mmr-ci-01` through `mmr-ci-04` are four separate runner
*registrations*, and as of 2026-12-03 all four were answering from a single
machine — 26 of 26 sampled jobs across all four workflows reported the same
hostname. So those names say nothing about hardware redundancy, and a timer
installed on that same machine shares fate with the thing it dispatches: if the
host goes down, the timer stops firing and the recording would not have happened
anyway. That is still strictly better than the GitHub scheduler, which is what
has actually been dropping airtime — but it is not isolation, and this file
should not pretend otherwise.

The same single-host fact is why `$RUNNER_TEMP` matters in the recorder's
archive guard: the four registrations run as four different users on one
machine, so a fixed path like `/tmp/manifest-check.json` created by one of them
is unwritable for the other three. That was diagnosed as a per-machine
difference at the time; it was not.

## Install

```sh
git clone https://github.com/chelstein/mellowmountainradio.git
cd mellowmountainradio
sudo ops/kazm-timer/install.sh
```

Then create the token file. The installer will not do this, and will tell you
it is missing rather than leave a timer that cannot work:

```sh
sudo install -d -m 0700 /etc/kazm-timer
sudo install -m 0600 /dev/null /etc/kazm-timer/token
sudo $EDITOR /etc/kazm-timer/token     # paste the PAT, nothing else
```

### The token

A fine-grained personal access token, scoped to **`chelstein/mellowmountainradio`
only**, with one permission:

- **Actions: Read and write** — needed to POST a `workflow_dispatch`.

Nothing else. No `contents`, no `packages`, no org scope. The token cannot push
code, publish a release or read any other repository; the most it can do is
start a workflow in this one.

Give it an expiry you will notice. When it expires the script exits 1 with
`GitHub refused the token`, and the recorder falls back to whatever GitHub's own
schedule delivers — which is the problem this timer exists to solve, so an
expired token is a silent return to 5 h days unless you are watching the unit.

The token is read from the file at each firing, never put in the unit's
environment (`systemctl show` prints `Environment=` values to anyone who can run
it) and never passed as a command-line argument (process arguments are
world-readable through `/proc`). It reaches `curl` through a `--config` document
on a pipe.

## Verify

```sh
systemctl list-timers kazm-tape.timer
systemctl cat kazm-tape.timer
journalctl -u kazm-tape.service --since today
```

A good firing logs two lines:

```
2026-12-03T07:01:00Z kazm-timer: dispatched kazm-tape-recorder.yml on main for 19800s (attempt 1)
2026-12-03T07:01:05Z kazm-timer: newest workflow_dispatch run is #512
```

The second line matters. A `204` means GitHub accepted the request, not that a
run exists; if the run cannot be confirmed the script logs
`WARNING: accepted, but could not confirm a run`, which is the failure this
timer exists to make visible rather than hide.

To fire one by hand:

```sh
sudo systemctl start kazm-tape.service
journalctl -u kazm-tape.service -n 20 --no-pager
```

That records a real 5h30m tape. Only do it when you want a tape.

## Schedule

`01:01, 07:01, 13:01, 19:01 UTC` = `18:01, 00:01, 06:01, 12:01` Arizona — the
same grid the workflow's cron uses. Stated in UTC because Arizona keeps no DST,
so fixed UTC times track the blocks all year and the box's own timezone cannot
shift them.

`AccuracySec=1s` and `RandomizedDelaySec=0` are deliberate: systemd defaults to
a one-minute window and some distributions add random spread, and the recorder's
own schedule comment is explicit that every minute later is airtime lost off the
front of the block.

`Persistent=true` means a firing missed while the box was down runs once when it
comes back, rather than being skipped. Safe because the recorder computes its
block from the time it actually starts and the archive guard stands down a run
whose block is already covered.

## Configuration

All optional; the defaults are right for this repository.

| variable | default | |
|---|---|---|
| `KAZM_REPO` | `chelstein/mellowmountainradio` | |
| `KAZM_WORKFLOW` | `kazm-tape-recorder.yml` | |
| `KAZM_REF` | `main` | |
| `KAZM_DURATION` | `19800` | seconds; a full block |
| `KAZM_TOKEN_FILE` | `/etc/kazm-timer/token` | |
| `KAZM_TRIES` | `5` | POST attempts before giving up |
| `KAZM_API_BASE` | `https://api.github.com` | for testing against a stub |
| `KAZM_BACKOFF_BASE` | `15` | seconds, multiplied by attempt number |

## Remove

```sh
sudo systemctl disable --now kazm-tape.timer
sudo rm -f /etc/systemd/system/kazm-tape.timer /etc/systemd/system/kazm-tape.service
sudo rm -f /usr/local/bin/kazm-tape-dispatch.sh
sudo rm -rf /etc/kazm-timer          # removes the token
sudo systemctl daemon-reload
```

The workflow's own schedule keeps running throughout, so removing the timer
returns things to exactly how they were — including the dropped slots.

## What this does not fix

- **A runner dying mid-recording.** Separate problem, separate fix, and that fix
  took three goes, because there are two different kill modes and the first two
  attempts each only answered one of them.

  *Cancellation delivered to a live runner.* PR #202 moved the
  measure/upload/manifest steps onto `always()` so they would run afterwards.
  They do — but `GITHUB_TOKEN` is revoked when a run is cancelled, so the upload
  then failed with HTTP 401 and the audio was measured and discarded anyway (run
  511, 2026-12-08: 17317s on disk, thrown away). PR #204 put that right by
  authenticating the upload with `TAPE_UPLOAD_TOKEN`, a repository secret, which
  cancellation does not revoke. **That salvage does nothing until the secret is
  actually set** — see the comments on those steps in
  `.github/workflows/kazm-tape-recorder.yml`.

  *Runner shutdown signal.* Nothing above helps here: the runner process is
  going away, so the `always()` steps are skipped outright rather than run with
  a dead token, and no token fixes a step that never executes. Runs 499, 510,
  517 and 539 all died this way. The recorder now writes the block as 15-minute
  segments and uploads each one to the block's release while the recording is
  still running, so the audio is off the box before anything can kill it, and a
  kill costs the segment in flight instead of the whole block.

  Reassembling them is deliberately a manual job — the recipe is in the comment
  on the record step in `.github/workflows/kazm-tape-recorder.yml`. An automatic
  version of it was written and then removed: four review rounds found eight
  real defects in it, two of which could have overwritten a finished recording
  with a fragment, against none in the segmented recording itself. The recovery
  is rare, the segments keep for a fortnight, and the scheduled watch reports a
  killed run within hours, so a person deciding with the specifics in front of
  them is worth more here than unattended code running on every recording.

  What is still lost: up to 15 minutes at the point of the kill, and everything
  if the box dies before its first segment lands.
- **GitHub Actions being unavailable.** The dispatch would fail too. It retries
  five times with increasing backoff and then logs that the block will not be
  recorded.
- **Whatever stops the runner service inside the 06:00–07:00Z hour.** Still
  unexplained, and still a question for the box rather than for this repository.
  Four recordings have been killed by a shutdown signal in that hour, and never
  outside it:

  | run | date       | registration | killed at   |
  |-----|------------|--------------|-------------|
  | 499 | 2026-12-01 | `mmr-ci-03`  | 06:15:36Z   |
  | 510 | 2026-12-08 | `mmr-ci-03`  | 06:04:33Z   |
  | 517 | 2026-12-13 | `mmr-ci-02`  | 06:27:36Z   |
  | 539 | 2026-12-22 | `mmr-ci-02`  | 06:33:19Z   |

  It is not one bad registration — two of them have been hit — and it is not
  every day, since recordings have also run straight through that hour
  untouched. A 6:00 `OnCalendar` with up to an hour of `RandomizedDelaySec`,
  which is the default shape of `apt-daily-upgrade.timer`, brackets all four
  times and would fire only on days with something to install.
  `systemctl list-timers --all` and `journalctl -u unattended-upgrades` around
  that window on the runner host are where to look.
