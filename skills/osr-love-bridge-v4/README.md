# L0 hardware controller

Connect a Windows chat agent to a T-Code v0.3 or v0.4 device over USB serial. The bridge reports the selected COM port and waits for a new request before sending the first positioning command. Each complete stage can play while the rest of a plan arrives.

From the repository root, install the serial dependency into the Python interpreter that the plugin uses.

```powershell
python -m pip install -r skills/osr-love-bridge-v4/requirements.txt
```

**Codex and other local agents.** Load this skill and use its [direct Python interface](SKILL.md#direct-python-interface). The agent chooses the motion and submits its own JSON. It needs a Python tool and the same session ID across messages. Use `--port SIM` to test the protocol.

**OpenCode.** Open this repository in OpenCode v2.2.5. Type `/osr-love-bridge-v4` in a chat, then describe the motion. If you use a virtual environment, set `OSR_LAB_PYTHON` to its Python executable before starting OpenCode. The adapter's planner uses the chat's local model or the Ollama model named by `OSR_LAB_PLANNER_MODEL`. Its default endpoint is `http://127.0.0.1:11434/api/chat`. Set `OSR_LAB_PLANNER_URL` to use another loopback endpoint.

| Command | Behavior |
| --- | --- |
| `/osr-love-bridge-v4 --list-ports` | List detected serial devices. |
| `/osr-love-bridge-v4 --port COM7` | Select a particular port if auto-detection finds multiple candidates. Substitute the actual COM number. |
| `/osr-love-bridge-v4 --status` | Report the connected port, active stage and last commanded position. |
| `/osr-love-bridge-v4 --stop` | Finish the in-flight interval, return to neutral if motion started, then release the port. |
| `/osr-love-bridge-v4 --port SIM` | Exercise the same L0 queue with a software serial sink. |
| `/osr-think on` | Enable model reasoning for the next chat reply and background plan. |
| `/osr-think off` | Return to the default fast, non-thinking mode. |
| `/osr-think` | Show the chat's current reasoning setting. |

The reasoning setting is saved for the current chat. Switching it leaves the current controller program running; it applies to the next turn.

Automatic detection prefers a named controller. With no named controller it selects a single USB serial candidate. It asks for an explicit port if the candidates are ambiguous. The firmware must answer a version query before the bridge accepts physical motion.

The defaults are a 65 mm full-travel estimate, a working range of 1500–9800, an 80-unit maximum frame change and a 150 mm/s speed ceiling. Set `--mm-total` to the measured full stroke of your unit and set `--min-limit`, `--max-limit` and `--speed-override` when connecting. The limits use commanded coordinates and the configured travel. The device does not provide position feedback through this protocol.

For a standalone protocol test, run `python skills/osr-love-bridge-v4/src/osr_bridge_v4.py --port SIM` and exit with Ctrl+C. The six-axis browser preview has its own command, `/osr-motion-lab`.
