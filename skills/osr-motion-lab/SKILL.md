---
name: osr-motion-lab
description: Control four motion modules in an OpenCode chat and preview their six axes in the local SR6 simulator.
---

`/osr-motion-lab` opens the local simulator for this chat. Reply in the language the user explicitly requests. Otherwise, use the language of their current message. Make the motion decision as you compose the reply. The user sees your text first. The background executor receives your decision after the reply finishes. The current program continues until a new program takes over, timed playback ends, or the user stops it.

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

Each module can cycle through 1 to 16 presets on its own clock. A preset's `duration_s` is its residence time in seconds, from 0.025 to 86400. Playback can start as soon as all four modules have their first preset. Additional presets can arrive during playback. When the user requests timed playback, run the requested stages and hold the final position. A partial edit preserves the other settings and playback progress.

- In `--semantic` mode, follow the user's intent. Keep the current program for ordinary conversation or questions about its state.
- In `--free` mode, choose whether to follow the request, follow part of it, select another motion, or keep the current program. For a partial or alternative choice, describe your adopted intent so the executor can implement it on its own. Keeping a program preserves its progress.
- The preview's mode selection applies to both the visible reply and its motion decision in this conversation. Both modes honor stops, the user's output-axis selection, and manual measurement. `--stop` stops playback and holds position. `--l0-only` outputs only L0 and freezes the auxiliary modules' preset clocks. `--all` enables all six axes.
- Manual measurement gives the user control of the coordinate commands and pauses automatic playback. After leaving measurement mode, a new chat message can resume motion. `--status` reports the mode, enabled axes, preview address, last choice, and timing.
