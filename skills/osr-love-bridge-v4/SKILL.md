---
name: osr-love-bridge-v4
description: Control the L0 vertical stroke of a USB T-Code device from Codex, OpenCode or another local agent on Windows. Also supports an isolated software test port.
---

The bridge controls one physical axis on Windows. The separate `osr-motion-lab` skill provides the six-axis browser preview with free/follow modes and manual measurement. Use the user's selected target. Respond in the user's language before sending the accepted motion. The controller runs independently while the conversation continues. OpenCode registers `/osr-love-bridge-v4`. Codex and other agents can plan directly and use the Python interface below.

L0 uses coordinates from 0 at the deep end to 9999 at the shallow end. The controller accepts intensity, preferred depth, movement profile and optional stage duration. Its four profiles are slow approach, small oscillation, full strokes and rest. For a timed sequence each accepted stage can start while later stages are still being planned.

## Direct Python interface

Run `python src/osr_bridge_v4.py --session ID [options]` from this skill directory. Use the same unique conversation ID across turns. Use a fresh ID and `--port SIM` for testing. The software sink uses no serial connection. Physical serial output requires pyserial from `requirements.txt`.

1. Read `--status`. If the companion simulator is present, also run its `src/lab.py --session ID status` before attaching hardware. An active simulator, including manual measurement, owns the conversation until it closes. Keep each agent session attached to one target.
2. On the user's request to connect, use `--open-console --wait-for-first-response --port auto` on Windows. For automated tests use `SIM`. Use `--list-ports` to list choices or `--port COMx` for a specific port. Check the returned `active`, `version`, and `port`. Physical ports must answer a T-Code v0.3/v0.4 query. No positioning command is sent until a new valid motion arrives.
3. Send JSON as a single serialized argument. Honor a stop immediately using `--stop`, including while a plan is being produced. Discard pending records on a newer, superseding decision. A decision to keep current motion needs no command.

| Option | JSON fields and behavior |
| --- | --- |
| `--update-json STATE` | A continuous state has `intensity` and `depth_pref` in 0..1, integer `phase_mode` in 0..3 in the profile order above, and `timestamp` in Unix seconds. Lower `depth_pref` means deeper. |
| `--plan-json PLAN` | A finite plan has `timestamp`, `segments` and `on_complete` (`hold` or `stop`). Each segment has `intensity`, `depth_pref`, `phase_mode` and positive `duration_s`. Up to 24 stages may total at most 86400 seconds. |
| `--stream-json EVENT` | Choose a fresh `stream_id` and one `timestamp` newer than the preceding command. Every record carries both, a consecutive `seq` starting at 0, and `action`. For `segment`, include a `segment` object as above. The first complete segment can start immediately. Finish with `end` and `on_complete`. A `cancel` record closes the stream to additions and holds after accepted stages. |

`--status` reports the latest commanded position, queue and acknowledged sequence. A completed finite plan with `hold` stays at its last position. A `stop` ending or `--stop` returns to neutral if movement started and releases the port. After stopping, verify that `active` is false. A later physical connection requires a new user request.
