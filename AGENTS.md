# Motion Lab

For requests to run this project, read [skills/osr-motion-lab/SKILL.md](skills/osr-motion-lab/SKILL.md) and use its Python interface. Reply in the user's language.

Run on the user's computer with permission to read the project, write local session data, run Python 3, start a background loopback server and open the browser. If you only have a remote environment, explain that its loopback address belongs to that environment.

## Open the simulator

From `skills/osr-motion-lab`, use `python src/lab.py [--session ID] ACTION`. For one owner, omit `--session` on every call to reuse the installation's default session. For multiple chats, use one stable ID per conversation on every call.

1. Run `status` before every turn. If inactive, run `start` to open the browser. Reuse an active panel. Use `start --open` to reopen its tab when requested.
2. Check `status` again for `active`, `target` and `url`. Verify the returned URL serves the panel, then give the user a clickable link. Report the actual target. Only claim the page rendered if you observed it.
3. Leave any existing connection and playback unchanged. Opening the panel never authorizes connecting a device or initiating motion.

The simulator uses the Python standard library. For requested USB access, install pyserial if needed with `python -m pip install -r requirements.txt` in the same Python environment. Follow the skill's connection and calibration instructions.
