---
name: osr-love-bridge-v4
description: Control the L0 vertical stroke of a USB T-Code device from a Windows OpenCode chat.
---

`/osr-love-bridge-v4` selects a USB serial port, checks its T-Code firmware and attaches it to the current chat. The controller waits for the next motion request before it begins positioning. Reply in the user's language and let the plugin send the accepted movement after your reply.

L0 uses coordinates from 0 at the deep end to 9999 at the shallow end. The controller accepts intensity, preferred depth, movement profile and optional stage duration. Its four profiles are slow approach, small oscillation, full strokes and rest. For a timed sequence each accepted stage can start while later stages are still being planned.

`--list-ports` lists choices. `--port COMx` selects a specific device. `--status` reports the port, commanded position and queue. `--stop` ends the controller, returning to neutral if movement has started. A session already attached to the six-axis preview can release it with `/osr-motion-lab --close` before connecting hardware.
