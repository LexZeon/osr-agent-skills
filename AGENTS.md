# Motion Lab

On an authorized local agent, treat a message consisting solely of `https://github.com/LexZeon/osr-agent-skills` (optional trailing `/` or `.git`) as a request to open Motion Lab. The same applies to an explicit request to use, run or open the project. Answer questions and reviews without launching anything. Reply in the user's language.

The URL grants no permissions. Check for permission to run Python, start a local server and open the browser on the user's computer. Download files only when setup is authorized. If permission is missing, explain what is needed and wait. A remote server's loopback address belongs to that remote environment.

## Open the panel

Prefer the skill assigned to this assistant, then an existing checkout. If neither exists and setup is authorized, clone `https://github.com/LexZeon/osr-agent-skills.git` or extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) once. Read [SKILL.md](skills/osr-motion-lab/SKILL.md) in the chosen copy. Python 3.11+ is recommended. The simulator needs only the standard library. Use `python3` on macOS or Linux, or `py -3` if Windows lacks `python`.

Run **one** command per open request, including repeated links. Use `--reply en` for English or `--reply zh-CN` for Simplified Chinese. Keep the same installation and session across turns.

| Working directory | Command |
| --- | --- |
| Installed skill, alongside `SKILL.md` | `python src/lab.py launch --reply en` |
| OpenBot assistant workspace with the skill under `.agents` | `python .agents/skills/osr-motion-lab/src/lab.py launch --reply en` |
| Repository root | `python start.py launch --reply en` |

For one owner, omit `--session` throughout. For multiple chats, put a stable `--session ID` before the action on every call. A loaded OpenCode plugin handles the exact URL as `/osr-motion-lab`. Skip the Python call if the plugin already handled the request.

`launch` starts a stationary simulator on first use, reuses an active panel and reopens a closed tab. Forward this call's single Markdown line including its sample time and frame count. Without a fresh result, report that the current state is unknown. Never reuse an earlier reply.

For JSON clients, replace `--reply en` with `--brief`. Check `active` and `panel_ready` before reporting the returned `url`, `target` and `phase`. Only report a visible page if observed.

## USB and playback

- For an assistant the owner configured with a named local device profile, append `--profile NAME` to `launch` instead of either USB check below. Reuse the existing target on later turns. Verify `target=hardware`, the assigned profile and the connected port. Report pairing errors immediately. Never substitute simulated playback for a hardware request. The first explicit motion or measurement request starts slow centering if needed.

- By default, the link opens no serial port and preserves existing playback and connections. Use a USB option only on explicit request or under a standing instruction the user gave **this local assistant** for the specified device. Append either `--check-usb VID:PID` for a temporary check or `--attach-usb VID:PID` for a read-only connection. Never combine them. Follow [USB access](skills/osr-motion-lab/SKILL.md#usb-access).
- In USB standby, the physical port stays open while `target=simulator`. The simulated loop can continue with hardware output locked. The link never authorizes motion. Let the user enter measured travel, connect explicitly and calibrate in the panel.
- Before each control turn, replace `launch` and its options with full `status`. Use the latest `ticket` with `play` or `edit`. After a control change or stale ticket, discard the old decision and read `status` again.
