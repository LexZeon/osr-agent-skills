---
name: osr-motion-lab
description: Drive four motion modules through the local six-axis Motion Lab preview or a compatible, calibrated USB device from Codex, OpenCode or another agent with Python access.
---

Read the preview's current mode before deciding how to respond. Use the language the user requests, or the language of their current message. Give a brief visible reply first, then submit your decision. The preview runs in its own process, so the chat can accept the next message while motion continues. OpenCode offers the `/osr-motion-lab` adapter. In Codex and other local agents, use the Python interface below with your own motion decisions.

The module descriptions define capabilities and constraints. Base the motion decision on the current conversation and the selected mode.

## Direct Python interface

From this skill directory run `python src/lab.py --session ID ACTION [JSON]`. Supply one stable, unique ID per conversation. Use the same ID across turns, either the host conversation ID or a generated UUID saved by the integration. Pass each JSON payload as one argument using a JSON serializer. The simulator uses Python's standard library. Physical output requires pyserial.

For a user-requested hardware connection, use the same interface with `start --hardware --port auto --mm-total MEASURED_MM --open`. Use the user's measured L0 travel. Firmware must advertise all six supported axes. Hardware starts in manual measurement mode; let the user explicitly request centering in the preview and perform calibration. Use `--centered` only if the user confirms all six calibrated midpoint positions. Wait for measurement to end before automatic playback. A software-only test may use `--hardware --port SIM`. Both targets use the module parameters and control rules below. Hardware reports software command positions and applies a bounded serial output rate. `stop` holds the last position and `close` releases the serial port.

1. Read `status`. If the published Windows hardware bridge is present, check its `--session ID --status` before starting a preview for that conversation. Use one target per conversation. Use `start` to open a preview service and retrieve its URL. Add `--open` only to open the browser for the user.
2. Read `mode`, `phase`, `l0_only`, `measurement.active`, `control_revision` and the current tracks from `status`. Honor manual control and any stop. Include the observed `control_revision` as `expected_controls` in each program write, including `seal`. When a write is rejected after a control change, discard the stale decision. Use `config` with `mode` (`semantic` or `free`) or a Boolean `l0_only` to apply the user's explicit control changes, then read the returned revision.
3. For a new program, generate a fresh `stream_id` and an integer `generation` greater than both the observed `generation` and `barrier_generation`. Use the same values for records belonging to that program. Supersede pending work when a newer message changes the decision. When keeping the program, send no write.

| Action | JSON fields and behavior |
| --- | --- |
| `cycle` | Send `stream_id`, `generation`, `expected_controls` and `tracks`. The `tracks` object contains `l0`, `move`, `tilt` and `twist`, each an array of presets. Every preset has `duration_s` and a complete module `settings` object as defined below. All four tracks run repeatedly. |
| `cycle_append` | Add a subsequent preset using `stream_id`, `generation`, `expected_controls`, `module`, the next zero-based `index` and `preset`. |
| `cycle_patch` | For a partial edit send a new `generation`, `expected_controls` and `edits`. Each module entry is an object of changed settings for all its presets, or one such object per preset in an array. Other tracks and their clocks continue. |
| `segment` | Send `stream_id`, `generation`, `expected_controls`, consecutive `seq` starting at 0, and `segment`. Each finite segment contains positive `duration_s` up to 86400 and complete `l0`, `move`, `tilt` and `twist` settings. After the last received segment it holds the final pose. |
| `seal` | Send `stream_id` and `expected_controls` after the last record. This finishes the finite sequence or leaves a cycle repeating. |
| `stop` / `close` | `stop` holds the current pose. `close` also closes the preview service. |

Check the returned stream ID and playback state before reporting a change. The Python `status` action reads simulator state. Slash flags in the controls section below belong to OpenCode.

## Module parameters

| Module | Controls |
| --- | --- |
| L0 vertical stroke | `low` and `high` are endpoints in 0..1 with `low <= high`. `up_hz` and `down_hz` independently set upward and downward speeds. A full leg accumulates half a turn. A leg at constant positive frequency takes 0.5 divided by that frequency in seconds. `accel` and `decel` are each 0.05..0.45 and set the eased fractions of normalized leg progress. Velocity reaches zero at each reversal. |
| Translation (`move`) | X moves left/right on L2. Y moves front/back on L1. `x` and `y` are independent base radii in 0..1 relative to half the configured travel. |
| Tilt (`tilt`) | X tilts left/right on R1. Y tilts front/back on R2. The two radii have the same ranges as translation. `link` accepts `independent` or `move_reverse`. |
| Twist (`twist`) | `amp` controls R0 excursion in 0..1. `link` accepts `independent`, `move_reverse` or `tilt_reverse`. |

Translation, tilt and twist use `hz` for angular speed and `dir` of +1 or -1. For translation and tilt, equal positive radii trace a circle and unequal positive radii trace an ellipse. With X zero, only forward/back motion remains. With Y zero, only left/right motion remains. Both zero place the target at center. Each of the four radii can also change toward a target at a constant rate. Set `to` (0..1) and positive `per_s` (units of base radius per second). Optionally set `from` (0..1). Omit it or set it to null to continue from the current sampled radius. Each radius stops changing at its target. These changes continue at zero angular speed. If a start, target and duration are specified, the rate is the absolute difference between the radii divided by the duration in seconds. Optional `angle_deg` in 0..360 selects the phase, measured from right through front. Omit it or use null to continue the current phase. A zero speed can hold a specified angle and radii. A reverse-linked module follows its reference's phase in reverse while its own speed is positive.

Every speed field accepts a constant 0..3 Hz or an object with `points`. Provide 2..16 ordered points with `t_s` in seconds and `hz` in 0..3. Start at 0 seconds. Times increase strictly. The last time is the period (0.025..86400 seconds). Speed interpolates linearly between points and the curve repeats. A zero plateau holds phase while its clock advances. L0 restarts the corresponding curve on each new leg. Changing an oscillator's speed specification restarts its speed clock while its phase continues unless an angle is selected. A module's preset residence time is separate from its curve period.

Every frame applies `0.5 + (base_position - 0.5) × gain`, using the current base radii and phase, including at a held angle. At L0 positions 0, 1/3, 2/3 and 1 in the working travel, translation gains are 0.5, 1, 3.5 and 0.5. Tilt gains are 1, 1, 1 and 0.5. Twist stays at 1. Gains interpolate linearly between nodes. Coordinates are clipped to the configured travel.

## Playback and controls

The OpenCode adapter also accepts `/osr-think on`, `/osr-think off` and `/osr-think` (status). The per-chat preference applies to the next reply and motion-planning turn. It leaves existing playback running. Thinking defaults to off.

Each module can cycle through 1 to 16 presets on its own clock. A preset's `duration_s` is its residence time in seconds, from 0.025 to 86400. Playback can start as soon as all four modules have their first preset. Additional presets can arrive during playback. When the user requests timed playback, run the requested stages and hold the final position. A partial edit preserves the other settings and playback progress.

- In `--semantic` mode, follow the user's intent. Keep the current program for ordinary conversation or questions about its state.
- In `--free` mode, choose whether to follow the request, follow part of it, select another motion, or keep the current program. For a partial or alternative choice, describe your adopted intent so the executor can implement it on its own. Keeping a program preserves its progress.
- The preview's mode selection applies to both the visible reply and its motion decision in this conversation. Both modes honor stops, the user's output-axis selection, and manual measurement. `--stop` stops playback and holds position. `--l0-only` outputs only L0 and freezes the auxiliary modules' preset clocks. `--all` enables all six axes.
- Manual measurement gives the user control of the coordinate commands and pauses automatic playback. After leaving measurement mode, a new chat message can resume motion. `--status` reports the mode, enabled axes, preview address, last choice, and timing.
