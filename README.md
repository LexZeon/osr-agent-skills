<p align="right"><a href="README.zh-CN.md"><kbd>　简体中文　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>Tell an AI “like gentle rain” or “more up and down.” Watch it choose how a machine should move.</strong></p>

These skills let an agent use the meaning and mood of a conversation to make a mechanical device “dance.” They are tools for embodied AI research. Codex and other agents with local command access can drive the Python controllers directly. OpenCode also has ready-made slash commands. The USB bridge moves a real OSR device up and down. The simulator shows six axes, including tilt and twist.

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

You need a Windows PC, an OSR controller with T-Code v0.3 or v0.4 firmware, and a USB data cable. This bridge operates the vertical axis, **L0**.

1. **Install the Python serial library once.** Run this command in the extracted repository folder.

   ```powershell
   python -m pip install -r skills/osr-love-bridge-v4/requirements.txt
   ```

2. **Connect the device.** Power it as directed by its manufacturer and plug its USB data cable into the PC. Start a separate chat for the device. In **Codex**, say **“Read `skills/osr-love-bridge-v4/SKILL.md`, connect my USB device and wait for my next message.”** In **OpenCode**, select your local model and enter `/osr-love-bridge-v4`. Wait for the bridge to identify the firmware and report the actual COM port.
3. **Send the first motion.** In the same chat, try **“Move up and down a little for three seconds, then return to center.”** To check the port and current stage, ask your agent for the bridge status. In OpenCode, the command is `/osr-love-bridge-v4 --status`.
4. **End the session.** Tell your agent **“Stop and release the device,”** or enter `/osr-love-bridge-v4 --stop` in OpenCode. If motion has started, the bridge returns to neutral before releasing the port.

**If automatic detection needs a port**, ask your agent to list the ports, or enter `/osr-love-bridge-v4 --list-ports` in OpenCode. If your controller appears as `COM7`, tell the agent to use COM7, or enter `/osr-love-bridge-v4 --port COM7`. If the list is empty, check **Device Manager → Ports (COM & LPT)** and the controller's USB serial driver. The bridge uses 65 mm as its default full-travel estimate. Supply your measured travel at connection with `--mm-total`. [Hardware reference](skills/osr-love-bridge-v4/README.md)

## OpenCode preview controls

| In the project chat | What happens |
| --- | --- |
| `/osr-motion-lab --semantic` | The six-axis preview follows your intent. Questions leave the current motion playing. |
| `/osr-motion-lab --free` | The agent can follow, adapt, choose another motion or keep its current one. |
| `/osr-motion-lab --l0-only` · `--all` | Use just the vertical axis in the preview, or enable all six axes. |
| `/osr-motion-lab --stop` | Pause the preview and hold its current pose. |
| `/osr-think on` · `/osr-think off` | Enable thinking or return to fast mode for the next reply and motion plan. |
| `/osr-think` | Show the thinking preference for the current chat. |

Thinking is off by default. This preference is saved separately for each chat and works with both the simulator and the live L0 bridge. Switching it leaves the current motion running. Thinking requires a compatible local model and can increase response and planning time. Models that always reason may still use a minimal thinking level in fast mode.

The live bridge drives **one axis (L0)**. The demonstrations show the **six-axis simulator**. In the simulator, stroke, translation, tilt and twist can each loop at their own pace. For instance, you can ask for a wider up-and-down motion while keeping the tilt you already like. Both chat modes respect an explicit stop and the selected axes.

<a id="local-model"></a>
### 🧠 Connect a local model in OpenCode

This setup is for the OpenCode adapter. Codex or another agent that builds its own motion plans can use the Python interface directly. The adapter was tested on OpenCode v2.2.5 with a provider named `local` and an Ollama model that supports structured JSON output.

If your local provider already works, use its model picker. For a fresh setup, run `ollama list` to find the installed model tag. Copy [the example configuration](docs/opencode.example.json) to `opencode.json` at the repository root and replace both occurrences of `YOUR_MODEL` with that tag. If a config already exists, merge the settings. Reopen the project after changing its configuration.

The example sends chat to `http://127.0.0.1:11434/v1`. The background planner uses `http://127.0.0.1:11434/api/chat`. If your local server uses another port, update the chat URL and set `OSR_LAB_PLANNER_URL` to its full local `/api/chat` URL before starting OpenCode.

### 🔍 Explore the project

- [Motion Lab](skills/osr-motion-lab/SKILL.md) documents the four modules, speed curves and how vertical position scales the other axes. These gains govern software output. Mechanical collision clearance depends on the device.
- [Live Bridge V4](skills/osr-love-bridge-v4/README.md) documents device discovery, the vertical working range and how to set the measured stroke length.
- [MIT license](LICENSE) covers the original skill code. The bundled [SR6 emulator and its dependencies](skills/osr-motion-lab/web/vendor/ORIGIN.md) retain their upstream licenses and credits.
