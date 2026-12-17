# Motion Lab

On an authorized local agent, treat a message consisting solely of `https://github.com/LexZeon/osr-agent-skills` (optional trailing `/` or `.git`) as a request to open Motion Lab. The same applies to an explicit request to use, run or open the project. Answer questions and reviews without launching anything. Reply in the user's language.

The URL grants no permissions. Check for permission to run Python, start a local server and open the browser on the user's computer. Download files only when setup is authorized. If permission is missing, explain what is needed and wait. A remote server's loopback address belongs to that remote environment.

## Open the panel

Prefer the skill assigned to this assistant, then an existing checkout. If neither exists and setup is authorized, clone `https://github.com/LexZeon/osr-agent-skills.git` or extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) once. Read [SKILL.md](skills/osr-motion-lab/SKILL.md) in the chosen copy. Python 3.11+ is recommended. The simulator needs only the standard library. Use `python3` on macOS or Linux, or `py -3` if Windows lacks `python`.

Run **one** command per open request, including repeated links. Keep the same installation and session across turns.

| Working directory | Command |
| --- | --- |
| Installed skill, alongside `SKILL.md` | `python src/lab.py launch --brief` |
| OpenBot assistant workspace with the skill under `.agents` | `python .agents/skills/osr-motion-lab/src/lab.py launch --brief` |
| Repository root | `python start.py launch --brief` |

For one owner, omit `--session` throughout. For multiple chats, put a stable `--session ID` before the action on every call. A loaded OpenCode plugin handles the exact URL as `/osr-motion-lab`. Skip the Python call if the plugin already handled the request.

`launch` starts a stationary simulator on first use, reuses an active panel and reopens a closed tab. It preserves playback and connections. Use only this call's result. If `active` and `panel_ready` are true, return a clickable `url`, the actual `target` and current `phase`. Otherwise report the error. HTTP readiness verifies delivery of the page and assets. Only report a visible page if observed.

## USB and playback

- A bare URL never requests USB access or motion. Only for an explicit USB check, append `--check-usb VID:PID` with the intended device's identifiers. Follow the skill's USB instructions and report `usb_check.status` separately from panel readiness. Connection, calibration and motion require separate instructions.
- Before each control turn, replace `launch --brief` with full `status` in the chosen command. Follow the skill and use the latest `ticket` with `play` or `edit`. After a control change or stale ticket, discard the old decision and read `status` again.
