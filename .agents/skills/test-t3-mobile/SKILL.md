---
name: test-t3-mobile
description: Test T3 Code's native iOS and Android app on a local simulator or emulator through the workspace AgentDevice CLI. Use for mobile verification, native-client builds, Metro launch, and mobile pairing against isolated development state.
---

# Test T3 Mobile

## Open the device

Boot an iOS simulator or Android emulator on this machine and drive it with the
workspace AgentDevice CLI, stored in `agent_device_command`:

```bash
agent_device_command="node scripts/node_modules/agent-device/bin/agent-device.mjs"
```

Pass the device selection flags it needs as the Bash array
`agent_device_target_args` on every operation, and use its `screenshot` command
to inspect the screen. If no simulator or emulator is available, report the
blocker and stop verification.

## Use an isolated backend

Reuse this task's healthy backend. Otherwise run `vp run dev` from the
repository root, retain its terminal session, and read the actual backend port
from the dev-runner output. Use the worktree's ignored `.t3` state. Never run
against `~/.t3/userdata`. The Browser panel is not required for this workflow.

Test with meaningful project and thread data. Read the shared
[SQLite fixture reference](../test-t3-app/references/sqlite-fixtures.md) only
when inspecting or seeding SQLite. Stop the test server before fixture writes.

## Launch T3 Code Dev

From the checkout being tested on the selected device host, run:

```bash
vp run mobile:install <ios|android> <device-id>
```

This installs the dev client for the checkout's native fingerprint: from the
device, the local cache, or the shared cache in seconds, building once only
when no machine has that fingerprint yet: in the `Mobile Dev Client` workflow
on Blacksmith when HEAD is pushed and `gh` may dispatch it (the command waits),
otherwise here (5-15 minutes, logged to the file it names). The device id may be omitted when exactly one device is booted. It
prints one JSON line; on failure it names the next command. Mobile verification
includes that step unless the user prohibits it.

Start `vp run dev:client` from `apps/mobile`, or reuse a healthy Metro belonging
to this checkout. Open its printed development-client URL with AgentDevice
`open com.t3tools.t3code.dev <url>` and `agent_device_target_args`.
The device must be able to reach both Metro and the isolated backend.
Append `&disableAutoLaunch=1&disableFab=1` to the development-client URL query
when developer chrome would obscure screenshots or taps; the SDK 58 dev client
applies these preferences before the app loads.

## Pair and verify

Take the pairing URL the backend printed at startup (`pairingUrl:`), with its
origin replaced by one the device can reach: `http://127.0.0.1:<server-port>`
on iOS or `http://10.0.2.2:<server-port>` on Android for a backend on the
device host, or a remote backend's reachable origin. Open T3 Code Dev's existing
pairing route with AgentDevice:

```bash
"$agent_device_command" open com.t3tools.t3code.dev \
  "t3code-dev://connections/new?pairingUrl=<url-encoded pairing URL>&autoConnect=1" \
  "${agent_device_target_args[@]}"
```

The token is single-use; restart the backend for a fresh one.

Confirm the intended projects appear, exercise the affected flow, and capture
evidence. Actually inspect the screenshots as a user using
the feature—check layout, visual hierarchy, touch ergonomics, and flow—and
iterate on anything that feels off until you are satisfied before handing back.
Retain the app and environment while iterating. At teardown, remove
the disposable connection, close the AgentDevice session, and stop only your
backend and Metro processes.

## Accessibility audit

For mobile UI changes, run the local `mobile:audit` CLI on the touched screens
with the session's AgentDevice launcher:

```bash
vp run mobile:audit capture --platform <ios|android> --screen <name> \
  --out /tmp/mobile-audit/after --agent-device "$agent_device_command" \
  -- "${agent_device_target_args[@]}"

# Compare against a base capture (exits non-zero on regressions):
vp run mobile:audit compare --before /tmp/mobile-audit/before \
  --after /tmp/mobile-audit/after --out /tmp/mobile-audit/diff \
  --fail-on-regression

# Or annotate a single capture when there is no baseline:
vp run mobile:audit report --dir /tmp/mobile-audit/after \
  --out /tmp/mobile-audit/report
```

Attach the generated `report.md` summary and annotated PNG(s) to your response
to the user (embedded by absolute file path) and to the PR description (uploaded
via `ghdrop` or forge assets; never commit generated audit artifacts).
