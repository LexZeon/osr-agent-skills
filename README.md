<p align="right"><a href="README.zh-CN.md"><kbd>　简体中文　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>Tell an AI “like gentle rain” or “more up and down.” Watch it choose how a machine should move.</strong></p>

These skills let an agent use the meaning and mood of a conversation to make a mechanical device “dance.” They are tools for embodied AI research. Codex and other agents with local command access can drive the Python controllers directly. OpenCode also has ready-made slash commands. Motion Lab uses one six-axis motion engine for the browser preview and compatible USB hardware.

> **Adults only. This project is intended for adults. Minors are prohibited.**

## ⚠️ Disclaimer & Intended Use

**This project is strictly intended for educational, experimental, and recreational "hardware dancing" purposes only.**

Please **DO NOT** use this Agent Skill for any purposes other than making your devices dance. The author takes no responsibility for any unintended scenarios, creative misuses, or physical/digital consequences resulting from how you choose to deploy this local skill. Use at your own risk!


<p align="center"><a href="#hardware"><b>🔌 Connect a real device</b></a> · <a href="#quick-start">Try the simulator</a> · <a href="https://lexzeon.github.io/osr-agent-skills/"><b>▶ Watch the demo · 2:47</b></a></p>
<p align="center">In Codex, ask it to load <code>osr-motion-lab</code> and open the preview. In OpenCode, type <code>/osr-motion-lab</code>.</p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/"><img src="docs/cover-en.jpg" alt="Watch the chat alongside the live SR6 simulator and its motion traces" width="720"></a></p>

<a id="quick-start"></a>
## 🚀 Start with the simulator

Install Python, download and extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip), and open the folder containing this README in your agent.

| Where you chat | What to do first |
| --- | --- |
| **Codex** or another agent that can read files and run local commands | Say **“Read `skills/osr-motion-lab/SKILL.md`, open my simulator and control it from this chat.”** The agent uses its own model and the Python interface. |
| **OpenCode** | Enter `/osr-motion-lab --demo` to see built-in motion. For conversation, select your [local chat model](#local-model) and enter `/osr-motion-lab --semantic`. |

Now say **“Like gentle rain.”** Then try **“More up and down.”** Watch which parts change. An ongoing motion loops while you chat, until a new one takes over or you stop it.

Use the language selector at the top of the simulator to switch between English and 中文. The preview and its help page remember your choice. You can keep chatting with the agent in either language.

To try the same preview from a terminal, run these lines from the repository root. The first opens a browser. The second plays the built-in demo. Close that session later with `python skills/osr-motion-lab/src/lab.py --session preview close`.

```shell
python skills/osr-motion-lab/src/lab.py --session preview start --open
python skills/osr-motion-lab/src/lab.py --session preview demo
```

<a id="hardware"></a>
## 🔌 Connect a real device

You need a USB T-Code controller that advertises all six position axes (L0, L1, L2, R0, R1 and R2), a data cable, and a calibrated device. The new Motion Lab hardware output uses its existing motion programs, maps them into the controller's advertised working ranges and opens the same browser preview automatically.

1. **Install the Python serial library once.** Run this command in the extracted repository folder.

   ```powershell
   python -m pip install -r skills/osr-love-bridge-v4/requirements.txt
   ```

2. **Connect all six axes.** Power the device according to its instructions and plug its USB cable into the computer. Select your local model and start a new OpenCode chat.

   ```text
   /osr-motion-lab --hardware --mm-total 65
   ```

   Replace 65 with your measured full L0 travel in millimeters. The command checks firmware and axes, selects the serial port automatically, and opens the preview in measurement mode. Add `--port COM7` (your actual port) if multiple ports are detected.
3. **Calibrate, then let the agent choose.** In measurement mode, click **Center all axes** and wait for the centering sequence. Select each axis, adjust its position and save or edit the working limits within the firmware's ranges. Exit measurement to allow automatic motion. Choose Follow intent or Free choice, switch thinking on or off in the panel, and chat as you would with the simulator. Use `--centered` at connection only if you have already confirmed all six calibrated midpoint positions. The physical output applies the same L0 coupling and a bounded command rate. The preview shows commanded positions. The firmware does not supply measured position feedback.
4. **Pause or disconnect.** Click Stop or use `/osr-motion-lab --stop` to hold the last commanded pose. Use `/osr-motion-lab --close` to disconnect and release the serial port. Reenter `/osr-motion-lab` to reopen an already connected preview.

For Codex or other local agents, load [the Motion Lab skill](skills/osr-motion-lab/SKILL.md) and specify the measured travel and hardware target. To exercise the entire six-axis serial output path without connecting a device, use `/osr-motion-lab --hardware --port SIM`.

The new six-axis transport has been verified with a software serial sink. Physical hardware compatibility depends on the firmware and calibration. The [legacy V4 bridge](skills/osr-love-bridge-v4/README.md) remains available for L0-only devices using `/osr-love-bridge-v4`. Use one controller at a time.

## OpenCode preview controls

| In the project chat | What happens |
| --- | --- |
| `/osr-motion-lab --semantic` | The six-axis preview follows your intent. Questions leave the current motion playing. |
| `/osr-motion-lab --free` | The agent can follow, adapt, choose another motion or keep its current one. |
| `/osr-motion-lab --l0-only` · `--all` | Use just the vertical axis in the preview, or enable all six axes. |
| `/osr-motion-lab --stop` | Pause the preview and hold its current pose. |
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
- [Live Bridge V4](skills/osr-love-bridge-v4/README.md) documents device discovery, the vertical working range and how to set the measured stroke length.
- [MIT license](LICENSE) covers the original skill code. The bundled [SR6 emulator and its dependencies](skills/osr-motion-lab/web/vendor/ORIGIN.md) retain their upstream licenses and credits.
