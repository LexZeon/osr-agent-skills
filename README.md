<p align="right"><a href="README.zh-CN.md"><kbd>　简体中文　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>Tell an AI “like gentle rain” or “more up and down.” Watch it choose how a machine should move.</strong></p>

Motion Lab is an agent skill for embodied AI research. It lets an agent use the meaning and mood of a conversation to make a mechanical device “dance.” One browser panel controls the six-axis simulator and compatible USB hardware. Codex and other agents can run Motion Lab locally with Python. OpenCode also has ready-made slash commands.

> **Adults only. This project is intended for adults. Minors are prohibited.**

## ⚠️ Disclaimer & Intended Use

**This project is strictly intended for educational, experimental, and recreational "hardware dancing" purposes only.**

Please **DO NOT** use this Agent Skill for any purposes other than making your devices dance. The author takes no responsibility for any unintended scenarios, creative misuses, or physical/digital consequences resulting from how you choose to deploy this local skill. Use at your own risk!


**Send this link to an authorized local agent** to open Motion Lab. Send it alone or add “use this skill” before or after the link.

```text
https://github.com/LexZeon/osr-agent-skills
```

**First time?** A regular chat cannot install a skill from a link alone. If your agent needs permission, tell it “Download this repository, run Python on my computer, start the local server and open the simulator in my browser.” By default, the link opens a stationary simulator on first use and leaves serial ports closed. Send it again to reuse the panel or reopen a closed tab.

**For local agents** · Follow [AGENTS.md](AGENTS.md) for setup and [SKILL.md](skills/osr-motion-lab/SKILL.md) for controls. Use the assigned skill or run `python start.py launch --reply en` at the repository root. Forward the returned Markdown line unchanged. USB access requires a [paired profile](#paired) or [read-only authorization](#usb-standby). The link never starts motion.

<p align="center"><a href="#hardware"><b>🔌 Connect a real device</b></a> · <a href="#quick-start">Try the simulator</a> · <a href="https://lexzeon.github.io/osr-agent-skills/"><b>▶ Watch the demo · 2:47</b></a></p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/"><img src="docs/cover-en.jpg" alt="Watch the chat alongside the live SR6 simulator and its motion traces" width="720"></a></p>

<a id="quick-start"></a>
## 🚀 Start with the simulator

We recommend Python 3.11 or later. The simulator needs no extra packages.

| Where you chat | What to do first |
| --- | --- |
| **Codex** or another local agent | Send the link above or ask it to **open Motion Lab**. It can plan motion with its own model. |
| **OpenBot** | [Assign the skill to your assistant once](#openbot), then send the link in a new topic. |
| **OpenCode** | Open the project and select your [local model](#local-model). The plugin treats the link alone or with “use this skill”, “use this skills” or “use it” as `/osr-motion-lab`. |

Now say **“Like gentle rain.”** Then try **“More up and down.”** Watch which parts change. Motion loops by default, even with one preset. You can ask questions while it plays. The loop continues until you stop it or a new plan takes over. For a finite sequence, specify a total duration, a repetition count or an ending.

Use the language selector at the top of the simulator to switch between English and 中文. The preview and its help page remember your choice. You can keep chatting with the agent in either language.

<a id="openbot"></a>
### OpenBot

In the assistant's **Skills** settings, open the marketplace, paste the repository URL and assign `osr-motion-lab` to the assistant you use. Start a new topic with that assistant, send the URL by itself and open the returned link. Keep using the same assistant. Its `.agents` and `.claude` copies share one default panel.

If the model skips the skill or gives an old status, add this rule to **that assistant's instructions**.

```text
Motion Lab is installed. When authorized, open or refresh for https://github.com/LexZeon/osr-agent-skills alone (optional trailing / or .git) or with just “use this skill”, “use this skills”, “use it”, “使用这个技能”, “使用这个 skill” or “使用这个 skills” on either side. Skip questions, code and attachments. Reuse the same session even during playback. Run one command from this assistant's workspace on each such turn:

python .agents/skills/osr-motion-lab/src/lab.py launch --reply en

Return the new line with its clickable URL, sample time and frame count. Playback can change between messages. Never reuse a previous result. If the call fails, report the error. Skip browsing, cloning, installation and file edits. For other OSR requests, follow .agents/skills/osr-motion-lab/SKILL.md.
```

### From a terminal

Run `git clone https://github.com/LexZeon/osr-agent-skills.git` or extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) once. Run the following command from the folder containing this README. Use `python3` on macOS or Linux, or `py -3` if Windows cannot find `python`.

```shell
python start.py launch --reply en
```

For an installed skill, run `python src/lab.py launch --reply en` from its directory. The command returns one Markdown line with the panel link and live status. Open that link if no tab appears. Use `--reply zh-CN` for Chinese or replace `--reply en` with `--brief` for concise JSON.

Read the full output of `python start.py status` before each control request. Add `--no-open` to the launch command to skip the browser. Use `python start.py stop` to hold the current pose or `python start.py close` to end the session.

- **One owner**, including an OpenBot installation without stable chat IDs, can omit `--session` on every call. All such calls share one panel keyed to the skill directory, even after the calling process restarts.
- **Multiple chats** need a separate, stable `--session ID` before the action in every command. Keep the same ID throughout each conversation. OpenCode handles this automatically.

**Upgrading?** Stop playback, disconnect the device and close the old preview and controller. Open the extracted [new release](https://github.com/LexZeon/osr-agent-skills/releases/latest) in your agent. If you installed skills separately, replace `osr-motion-lab` and remove the obsolete single-axis skill.

<a id="hardware"></a>
## 🔌 Connect a real device

**Connect from the same Motion Lab panel.** The simulator and hardware use all six axes by default. Switch on **L0 only** for vertical output. The device must still be a calibrated USB T-Code controller reporting all six axes (L0, L1, L2, R0, R1 and R2).

1. **Install the Python serial library once.** Run this command in the extracted repository folder.

   ```powershell
   python -m pip install -r skills/osr-motion-lab/requirements.txt
   ```

2. **Connect from the preview.** Power the device according to its instructions and plug in the USB data cable. In Codex, ask the agent to open Motion Lab in this chat. In OpenCode, enter `/osr-motion-lab`. While the panel is visible and disconnected, **OSR device** refreshes its port list every three seconds. Select **Auto detect** or your USB serial port and enter **Measured L0 full travel** in millimeters. Click **Connect OSR** to check the firmware and six-axis ranges and enter measurement mode. A returning USB port never triggers reconnection or playback.
3. **Calibrate.** Click **Center all axes** and wait for the centering sequence. Set the working limits within each device-reported range, then click **Finish calibration** to allow automatic motion. The preview displays commanded positions. Live output uses the L0 coupling and bounded command rate.
4. **Stop or disconnect.** **Stop** (or `/osr-motion-lab --stop`) holds the last commanded pose. **Disconnect** releases the serial port and returns to the simulator in the same tab. `/osr-motion-lab --close` closes the preview host and releases its port.

**Port busy or access denied?** If another session controls the device, use **Disconnect** in its panel. Close any other controller or serial monitor using the port, then click **Refresh** and retry.

<a id="paired"></a>
### Optional paired hardware for chat

To let **one local assistant** reconnect a known controller, install the serial library above and save a private UTF-8 JSON object as `%LOCALAPPDATA%\osr-motion-lab\profiles\NAME.json` (or `~/.cache/osr-motion-lab/profiles/NAME.json` without `LOCALAPPDATA`). Replace `NAME` with a local name. Keep the file outside the repository. Use exactly these [six fields](skills/osr-motion-lab/src/paired.py).

| Fields | What to enter |
| --- | --- |
| `usb`, `identity`, `firmware` | USB `VID:PID` with four hex digits per ID, the exact D0 response line without its newline, and the D1 string `TCode v0.3` or `TCode v0.4`. |
| `travel_ceiling_mm` | A verified positive upper bound on L0 travel over the **full D2 range**. Motion Lab uses it to limit the command rate. It does not measure travel or replace the measured value for manual calibration. |
| `max_offset`, `max_step` | Integer limits in controller units for each axis. Offset from center is 1–1000 and change per playback frame is 1–20. Use verified device limits. If unknown, stay in the simulator. |

```shell
python start.py launch --profile NAME --reply en
```

For OpenBot, add `--profile NAME` to the [assistant's launch command](#openbot). For OpenCode, set `OSR_LAB_PROFILE=NAME` in its environment before opening it. The link and bare command then use that profile. Choose only one of `--profile`, `--attach-usb` and `--check-usb`.

**Wait for the connected status.** Motion Lab checks for a single matching controller, identity, firmware and all six axis ranges. A pairing error blocks playback. Repeating the link reuses the connection and panel, whether idle or playing. The first motion request starts slow centering before playback. **Entering measurement mode can also start centering** if needed. After centering, the live slider moves the selected axis within the profile limits. It leaves calibration unchanged.

The measurement slider shows the port, axis, target and last sent command. Turn off **Send while dragging** to stage a target, then choose **Send position**. A stationary target needs no duplicate writes. In read-only standby the slider still controls the simulator.

Run `python start.py status --brief` twice in the same session. Look for `target=hardware`, `physical_device_connected=true` and increasing `frames` during movement. These count commands. Check the actual movement separately. Use the panel's **Stop** to hold without waiting for chat processing, then **Disconnect** to release USB before switching agents. Remove the profile option or environment variable to disable pairing on future launches.

We tested a fresh OpenBot topic with a USB TCode v0.3 controller. We verified six-axis serial output, an in-place change to L0, continuous playback through a status request and repeated launch, stopping, manual measurement on all six axes and centering. The controller provided no measured position feedback.

<a id="usb-standby"></a>
### Optional read-only USB connection

After installing the serial library, you can authorize **one local assistant** to connect when you send the link. Add `--attach-usb VID:PID` to the launch command in [that assistant's instructions](#openbot). Replace `VID:PID` with your USB vendor and product IDs, each four hexadecimal digits. For a one-time connection, run this command from the repository root.

```shell
python start.py launch --reply en --attach-usb VID:PID
```

Motion Lab enters **read-only standby** only if exactly one port matches and firmware (D1) and six axis ranges (D2) are verified. Hardware output stays locked while the simulator continues its current loop. For hardware playback, manually enter measured L0 travel in millimeters, click **Connect and calibrate** and complete calibration.

Sending the link again with that instruction reuses the port. Click **Release port** or run `disconnect` in the same session to release it. Replugging the device does not reconnect it automatically. Remove the option from the assistant's instructions to restore the default shortcut.

For a temporary check, use `--check-usb VID:PID` in place of `--attach-usb VID:PID`. It releases any port it opens. The two options are mutually exclusive.

In [`--brief` JSON](skills/osr-motion-lab/SKILL.md#usb-access), `usb_check.status=standby` means `physical_device_connected=true` while `target=simulator`. **SIM** indicates a software serial simulator.

## OpenCode controls for the simulator and hardware

| In the project chat | What happens |
| --- | --- |
| `/osr-motion-lab` · `/osr-motion-lab --status` | Open this chat's panel or check the current output target and preview address. |
| `/osr-motion-lab --semantic` | Follow your intent. Questions leave the current motion playing. |
| `/osr-motion-lab --free` | The agent can follow, adapt, choose another motion or keep its current one. |
| `/osr-motion-lab --l0-only` · `--all` | Use just the vertical axis or enable all six axes. |
| `/osr-motion-lab --stop` | Stop playback and hold the current pose. |
| `/osr-motion-lab --close` | Close this preview and release its USB device, if connected. |
| `/osr-think on` · `/osr-think off` | Enable thinking or return to fast mode for the next reply and motion plan. |
| `/osr-think` | Show the thinking preference for the current chat. |

Thinking is off by default. The **Thinking** switch in the preview is synchronized with the OpenCode command and saved separately for each chat. It works in simulator and hardware modes. Switching it leaves the current motion running. Thinking requires a compatible local model and can increase response and planning time. Models that always reason may still use a minimal thinking level in fast mode.

The demonstrations show the six-axis simulator. Stroke, translation, tilt and twist can each loop at their own pace. Both chat modes respect an explicit stop and the selected axes.

<a id="local-model"></a>
### 🧠 Connect a local model in OpenCode

This setup is for the OpenCode adapter. Codex or another agent that builds its own motion plans can use the Python interface directly. The adapter was tested on OpenCode v2.2.5 with a provider named `local` and an Ollama model that supports structured JSON output.

If your local provider already works, use its model picker. For a fresh setup, run `ollama list` to find the installed model tag. Copy [the example configuration](docs/opencode.example.json) to `opencode.json` at the repository root and replace both occurrences of `YOUR_MODEL` with that tag. If a config already exists, merge the settings. Reopen the project after changing its configuration.

The example sends chat to `http://127.0.0.1:11434/v1`. The background planner uses `http://127.0.0.1:11434/api/chat`. If your local server uses another port, update the chat URL and set `OSR_LAB_PLANNER_URL` to its full local `/api/chat` URL before starting OpenCode.

### 🔍 Explore the project

- [Motion Lab](skills/osr-motion-lab/SKILL.md) documents the four modules, speed curves and how vertical position scales the other axes. These gains govern software output. Mechanical collision clearance depends on the device.
- [MIT license](LICENSE) covers the original skill code. The bundled [SR6 emulator and its dependencies](skills/osr-motion-lab/web/vendor/ORIGIN.md) retain their upstream licenses and credits.
