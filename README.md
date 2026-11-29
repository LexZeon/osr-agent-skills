<p align="right"><a href="README.zh-CN.md"><kbd>　简体中文　→　</kbd></a></p>

<h1 align="center">OSR Agent Skills</h1>
<p align="center"><strong>Tell an AI “like gentle rain” or “more up and down.” Watch it choose how a machine should move.</strong></p>

These OpenCode skills let an agent use the meaning and mood of a conversation to make a mechanical device “dance.” They are tools for embodied AI research. The live bridge drives a real OSR device up and down over USB. The simulator lets you see what the agent would do with six axes, including tilt and twist.

<p align="center"><a href="#quick-start"><b>Get started</b></a> · <a href="https://lexzeon.github.io/osr-agent-skills/"><b>▶ Watch the English demo · 2:47</b></a></p>
<p align="center"><a href="https://lexzeon.github.io/osr-agent-skills/"><img src="docs/cover-en.jpg" alt="Watch an OpenCode conversation alongside the live SR6 simulator and motion traces" width="720"></a></p>

<a id="quick-start"></a>
## 🚀 Try it in OpenCode

1. Download and extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip), or clone this repository. Open its top-level folder in **OpenCode**. The folder containing this README also contains the two command plugins.
2. **See it move first.** With Python installed, enter `/osr-motion-lab --demo` in a project chat. A browser preview opens with a built-in movement. This first step works without a model or a device.
3. **Let the agent choose.** Select your [local chat model](#local-model), enter `/osr-motion-lab --semantic`, then send **“Like gentle rain.”** Follow up with **“More up and down.”** The model replies first. Its next motion takes over when ready, and you can keep chatting while it plays.
4. **Try a real device on Windows.** Install the serial dependency with `python -m pip install -r skills/osr-love-bridge-v4/requirements.txt`, then plug in your USB T-Code device. In a separate project chat, enter `/osr-love-bridge-v4`. Wait for the port number, then try **“Move up and down a little for three seconds, then return to center.”** Use `/osr-love-bridge-v4 --stop` to end control and release the port.

### Choose where motion goes

| In the project chat | What happens |
| --- | --- |
| `/osr-motion-lab --semantic` | The six-axis preview follows your intent. Questions leave the current motion playing. |
| `/osr-motion-lab --free` | The agent can follow, adapt, choose another motion or keep its current one. |
| `/osr-motion-lab --l0-only` · `--all` | Use just the vertical axis in the preview, or enable all six axes. |
| `/osr-motion-lab --stop` | Pause the preview and hold its current pose. |
| `/osr-love-bridge-v4 --list-ports` · `--status` | List serial ports, or check the physical bridge's current connection. |

The live bridge drives **one axis (L0)**. The demonstrations show the **six-axis simulator**. In the simulator, stroke, translation, tilt and twist can each loop at their own pace. For instance, you can ask for a wider up-and-down motion while keeping the tilt you already like. Both chat modes respect an explicit stop and the selected axes.

<a id="local-model"></a>
### 🧠 Connect a local chat model

Use OpenCode v2.2.5 with a local provider named `local`, Python on your path, and an Ollama model that supports structured JSON output. The preview uses Python's standard library. The physical bridge also uses pyserial.

If your local provider already works, use its model picker. For a fresh setup, run `ollama list` to find the installed model tag. Copy [the example configuration](docs/opencode.example.json) to `opencode.json` at the repository root and replace both occurrences of `YOUR_MODEL` with that tag. If a config already exists, merge the settings. Reopen the project after changing its configuration.

The example sends chat to `http://127.0.0.1:11434/v1`. The background planner uses `http://127.0.0.1:11434/api/chat`. If your local server uses another port, update the chat URL and set `OSR_LAB_PLANNER_URL` to its full local `/api/chat` URL before starting OpenCode.

### 🔍 Explore the project

- [Motion Lab](skills/osr-motion-lab/SKILL.md) documents the four modules, speed curves and how vertical position scales the other axes. These gains govern software output. Mechanical collision clearance depends on the device.
- [Live Bridge V4](skills/osr-love-bridge-v4/README.md) documents device discovery, the vertical working range and how to set the measured stroke length.
- [MIT license](LICENSE) covers the original skill code. The bundled [SR6 emulator and its dependencies](skills/osr-motion-lab/web/vendor/ORIGIN.md) retain their upstream licenses and credits.
