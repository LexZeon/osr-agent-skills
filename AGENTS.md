# Motion Lab

If the user asks to use, run or open this repository, start Motion Lab as described below. In an assistant with this skill installed, a message consisting solely of `https://github.com/LexZeon/osr-agent-skills` also opens the panel. For an overview, review or code question, inspect the files and answer without launching anything. Reply in the user's language.

## First use

1. Work on the user's computer with permission to read and write local files, run Python, start a background loopback server and open the browser. If you have only a remote environment, explain that its loopback address belongs to that environment.
2. Prefer the copy of `osr-motion-lab` already assigned to this assistant. Otherwise reuse the local checkout. Only if both are missing and setup was requested, clone `https://github.com/LexZeon/osr-agent-skills.git` or extract the [source ZIP](https://github.com/LexZeon/osr-agent-skills/archive/refs/heads/main.zip) once. Read the installed [SKILL.md](skills/osr-motion-lab/SKILL.md).
3. Use one entry point throughout. An installed skill runs `python src/lab.py` from the skill directory. In a repository checkout run `python start.py` from the root. Substitute the installed entry point in the commands below when applicable. Use `python3` on macOS or Linux, or `py -3` if Windows lacks `python`. Python 3.11+ is recommended. The simulator needs no extra packages.
4. Check `active`, `target`, `panel_ready` and `url`. Give the user a clickable link and report the actual target. A true `panel_ready` verifies that the page and required assets were served over HTTP. Only report a visible page if you observed it.

For one owner, omit `--session` throughout to reuse the installation's default session. For multiple chats, pass a stable `--session ID` per conversation starting with the first call.

## Later turns

- Read `python start.py status` first. Reuse the panel and session. Use `python start.py --open` to reopen the tab on request. Opening the panel leaves existing playback and connections unchanged. Never start motion or connect hardware just because the user opened the project.
- Follow the skill for control requests. Use the latest `ticket` with `play` or `edit`. After a control change or stale ticket, discard the old decision and read `status` again.
- Only for requested USB access, install pyserial if needed with `python -m pip install -r skills/osr-motion-lab/requirements.txt` in the same environment. Follow the skill's connection and calibration steps.
