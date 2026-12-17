<p align="right"><a href="README.zh-CN.md"><kbd>　简体中文　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>Tell an AI “like gentle rain” or “more up and down.” Watch it choose how a machine should move.</strong></p>

Motion Lab is an agent skill for embodied AI research. It lets an agent use the meaning and mood of a conversation to make a mechanical device “dance.” One browser panel controls the six-axis simulator and compatible USB hardware. Codex and other agents can run Motion Lab locally with Python. OpenCode also has ready-made slash commands.

> **Adults only. This project is intended for adults. Minors are prohibited.**

## ⚠️ Disclaimer & Intended Use

**This project is strictly intended for educational, experimental, and recreational "hardware dancing" purposes only.**

Please **DO NOT** use this Agent Skill for any purposes other than making your devices dance. The author takes no responsibility for any unintended scenarios, creative misuses, or physical/digital consequences resulting from how you choose to deploy this local skill. Use at your own risk!


**Paste this into a local agent** with permission to download files, run Python, start a local server and open your browser.

```text
Use https://github.com/LexZeon/osr-agent-skills
```

**For agents** · Follow [AGENTS.md](AGENTS.md) for setup and [the Motion Lab skill](skills/osr-motion-lab/SKILL.md) for subsequent turns. A request to use this repository opens the simulator and returns its link. Connecting hardware and starting motion are separate actions.

<p align="center"><a href="#hardware"><b>🔌 Connect a real device</b></a> · <a href="#quick-start">Try the simulator</a> · <a href="https://lexzeon.github.io/osr-agent-skills/"><b>▶ Watch the demo · 2:47</b></a></p>
<p align="center">Already in the project in OpenCode? Type <code>/osr-motion-lab</code>.</p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/"><img src="docs/cover-en.jpg" alt="Watch the chat alongside the live SR6 simulator and its motion traces" width="720"></a></p>

<a id="quick-start"></a>
## 🚀 Start with the simulator

We recommend Python 3.11 or later. The simulator needs no extra packages. On a new computer, you or your agent can run `git clone https://github.com/LexZeon/osr-agent-skills.git` or extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) once. Open the folder containing this README and keep using it across messages.

**Upgrading?** Stop playback in the old controller, disconnect the device to release the serial port, then close the old preview and controller. Open the extracted [new release](https://github.com/LexZeon/osr-agent-skills/releases/latest) in your agent. If you installed skills separately, replace `osr-motion-lab` and remove the obsolete single-axis skill. Reopen Motion Lab and look for **OSR device**.

| Where you chat | What to do first |
| --- | --- |
| **Codex** or another agent that can read files and run local commands | Ask it to **open Motion Lab**. It can use its own model and the Python interface. |
| **OpenBot** | [Assign the skill to your assistant once](#openbot). Then send just the repository URL to open or find its panel. |
| **OpenCode** | Select your [local chat model](#local-model) and enter `/osr-motion-lab`. To try built-in motion, click **Play demo** in the panel. |

Now say **“Like gentle rain.”** Then try **“More up and down.”** Watch which parts change. Motion loops by default, even with one preset. You can ask questions while it plays. The loop continues until you stop it or a new plan takes over. For a finite sequence, specify a total duration, a repetition count or an ending.

Use the language selector at the top of the simulator to switch between English and 中文. The preview and its help page remember your choice. You can keep chatting with the agent in either language.

<a id="openbot"></a>
### OpenBot

1. Open the assistant's **Skills** settings. In the skill marketplace, paste the URL below, select `osr-motion-lab` and assign it to the assistant you plan to chat with. An unconfigured assistant may just summarize the repository.
2. Start a new topic with that assistant and send this line by itself.

```text
https://github.com/LexZeon/osr-agent-skills
```

3. Open the returned link. Repeating the URL reuses the panel and preserves playback. The shortcut leaves USB disconnected on first launch. [Connect a device](#hardware) separately.

If your model skips the skill or quotes an old status, add this rule to **that assistant's instructions**. It applies only to this exact message.

```text
When the entire user message is https://github.com/LexZeon/osr-agent-skills, run python .agents/skills/osr-motion-lab/src/lab.py start --brief once from this assistant's workspace, even for repeated links. If active and panel_ready are true, return the new result's clickable URL, target and phase in the user's language. Otherwise report the error. Leave USB and playback unchanged. For Motion Lab controls, follow .agents/skills/osr-motion-lab/SKILL.md.
```

The two OpenBot skill folders under `.agents` and `.claude` share one default panel per assistant. Keep using that assistant for follow-up requests. If you see **SIM**, the serial connection is simulated. Only `physical_device_connected: true` in the brief result indicates an open physical connection.

### From a terminal

Run this from the repository root. Use `python3 start.py` on macOS or Linux, or `py -3 start.py` if Windows cannot find `python`.

```shell
python start.py
```

The first launch opens the panel. Check `active`, `target` and `url`. A true `panel_ready` means the server served the page and required assets over HTTP. If the tab is missing, open the returned `url` or run `python start.py --open`. Repeating the original command returns `"reused": true` without opening a new tab.

Check `python start.py status` before each turn. Use `python start.py --no-open` to skip the browser, `python start.py stop` to hold the current pose or `python start.py close` to end the session.

- **One owner**, including an OpenBot installation without stable chat IDs, can omit `--session` on every call. All such calls share one panel keyed to the skill directory, even after the calling process restarts.
- **Multiple chats** need a separate, stable `--session ID` before the action in every command. Keep the same ID throughout each conversation. OpenCode handles this automatically.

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

**Check the connection first.** In Codex, ask “Load Motion Lab and check my USB device without moving it.” The agent can report the port, firmware and six axis ranges without a travel measurement. A temporary check releases the port. An existing connection returns its stored device information. [Motion Lab commands](skills/osr-motion-lab/SKILL.md#direct-python-interface)

**Port busy or access denied?** If another session controls the device, use **Disconnect** in its panel. Close any other controller or serial monitor using the port, then click **Refresh** and retry.

Firmware and six-axis range queries were verified on a USB TCode v0.3 controller. Motion and calibration were tested using the software serial sink.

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

The demonstrations show the six-axis simulator. Stroke, translation, tilt and twist can each loop at their own pace. For instance, you can ask for a wider up-and-down motion while keeping the tilt you already like. Both chat modes respect an explicit stop and the selected axes.

<a id="local-model"></a>
### 🧠 Connect a local model in OpenCode

This setup is for the OpenCode adapter. Codex or another agent that builds its own motion plans can use the Python interface directly. The adapter was tested on OpenCode v2.2.5 with a provider named `local` and an Ollama model that supports structured JSON output.

If your local provider already works, use its model picker. For a fresh setup, run `ollama list` to find the installed model tag. Copy [the example configuration](docs/opencode.example.json) to `opencode.json` at the repository root and replace both occurrences of `YOUR_MODEL` with that tag. If a config already exists, merge the settings. Reopen the project after changing its configuration.

The example sends chat to `http://127.0.0.1:11434/v1`. The background planner uses `http://127.0.0.1:11434/api/chat`. If your local server uses another port, update the chat URL and set `OSR_LAB_PLANNER_URL` to its full local `/api/chat` URL before starting OpenCode.

### 🔍 Explore the project

- [Motion Lab](skills/osr-motion-lab/SKILL.md) documents the four modules, speed curves and how vertical position scales the other axes. These gains govern software output. Mechanical collision clearance depends on the device.
- [MIT license](LICENSE) covers the original skill code. The bundled [SR6 emulator and its dependencies](skills/osr-motion-lab/web/vendor/ORIGIN.md) retain their upstream licenses and credits.
