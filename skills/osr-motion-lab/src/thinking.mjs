import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const preferences = new Map();

export function validProfileName(name) {
  return typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9_-]{0,249}$/.test(name) &&
    !/^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])$/i.test(name);
}

// Both OpenCode plugins use the same explicit, local opt-in as paired.shared_owner().
export async function readSharedOwner() {
  const override = process.env.OSR_LAB_PROFILE?.trim();
  if (override === "") return null;
  const base = process.env.LOCALAPPDATA || join(homedir(), ".cache");
  if (!isAbsolute(base)) throw new Error("Motion Lab requires an absolute profile directory.");
  const file = join(base, "osr-motion-lab", "owner.json");
  let info;
  try { info = await lstat(file); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
  const expected = join(await realpath(base), "osr-motion-lab", "owner.json");
  if (!info.isFile() || relative(expected, await realpath(file))) {
    throw new Error("Motion Lab owner.json must be a regular local file without links.");
  }
  const text = (await readFile(file, "utf8")).replace(/^\uFEFF/, "");
  let owner;
  try { owner = JSON.parse(text); }
  catch { throw new Error("Invalid Motion Lab owner.json."); }
  // Neither allowed value contains a colon. Extra separators reveal duplicate
  // fields that JSON.parse would otherwise silently overwrite.
  if (!validProfileName(owner?.profile) || typeof owner.session !== "string" ||
      !/^panel-[0-9a-f]{24}$/.test(owner.session) || Object.keys(owner).length !== 2 ||
      text.split(":").length !== 3) {
    throw new Error("Expected a profile and panel session in Motion Lab owner.json.");
  }
  return override === undefined || override === owner.profile ? owner : null;
}

function settingsPath(sessionID) {
  if (typeof sessionID !== "string" || !sessionID) throw new Error("A chat ID is required.");
  const root = join(process.env.LOCALAPPDATA || join(homedir(), ".cache"), "osr-agent-skills", "thinking");
  const name = createHash("sha256").update(sessionID).digest("hex") + ".json";
  return { root, file: join(root, name) };
}

async function retrySharing(operation) {
  // An atomic rename can briefly conflict with a Windows reader of the old file.
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (process.platform !== "win32" || attempt === 5 ||
          !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
      await delay(10 * (attempt + 1));
    }
  }
}

export async function readThinking(sessionID) {
  try {
    const file = settingsPath(sessionID).file;
    const info = await retrySharing(() => stat(file, { bigint: true }));
    const signature = `${info.ino}:${info.mtimeNs}:${info.size}`;
    const cached = preferences.get(file);
    if (cached?.signature === signature) return cached.enabled;
    const value = JSON.parse(await retrySharing(() => readFile(file, "utf8")));
    const enabled = value.enabled === true;
    if (!preferences.has(file) && preferences.size >= 256) {
      preferences.delete(preferences.keys().next().value);
    }
    preferences.set(file, { signature, enabled });
    return enabled;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function writeThinking(sessionID, enabled) {
  if (typeof enabled !== "boolean") throw new Error("Thinking must be on or off.");
  const { root, file } = settingsPath(sessionID);
  await mkdir(root, { recursive: true });
  const temp = join(root, randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify({ enabled }), { flag: "wx", mode: 0o600 });
    await retrySharing(() => rename(temp, file));
  } finally {
    await unlink(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}

// Ollama's OpenAI-compatible endpoint maps medium to enabled for boolean
// thinking models. Preserve a configured positive effort while enabled.
export function configureThinking(body, enabled) {
  const selected = body.reasoning?.effort || body.reasoning_effort;
  const effort = enabled && typeof selected === "string" && selected !== "none" && selected !== "default"
    ? selected : enabled ? "medium" : "none";
  body.reasoning_effort = effort;
  if (body.reasoning) body.reasoning = { ...body.reasoning, effort };
  const stops = typeof body.stop === "string" ? [body.stop] : body.stop || [];
  if (enabled) {
    const filtered = stops.filter(stop => stop !== "\n<think>" && stop !== "<think>");
    if (filtered.length) body.stop = filtered;
    else delete body.stop;
  } else {
    body.stop = [...new Set([...stops, "\n<think>"])];
  }
}

export default {
  id: "osr-think",
  async setup(ctx) {
    const owner = await readSharedOwner();
    await ctx.command.transform(editor => editor.add({
      name: "osr-think",
      description: "Toggle thinking for this motion chat (on / off / status)",
      async execute({ sessionID, prompt }) {
        const panelID = owner?.session ?? sessionID;
        const option = (prompt.text || "").trim().toLowerCase();
        if (option === "on" || option === "off") {
          await writeThinking(panelID, option === "on");
        } else if (option && option !== "status" && option !== "--status") {
          await ctx.session.synthetic({ sessionID, description: "OSR thinking / 思考",
            text: "/osr-think on · /osr-think off · /osr-think", resume: false });
          return;
        }
        const enabled = await readThinking(panelID);
        const text = enabled
          ? "Thinking ON / 思考已开启。Applies to the next motion chat turn and its planner. / 下一轮回复和动作编排生效。"
          : "Thinking OFF / 思考已关闭。Fast mode for the next motion chat turn. / 下一轮使用快速模式。";
        await ctx.session.synthetic({ sessionID, description: "OSR thinking / 思考", text, resume: false });
      },
    }));
  },
};
