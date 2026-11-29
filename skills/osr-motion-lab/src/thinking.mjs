import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

function settingsPath(sessionID) {
  if (typeof sessionID !== "string" || !sessionID) throw new Error("A chat ID is required.");
  const root = join(process.env.LOCALAPPDATA || join(homedir(), ".cache"), "osr-agent-skills", "thinking");
  const name = createHash("sha256").update(sessionID).digest("hex") + ".json";
  return { root, file: join(root, name) };
}

export async function readThinking(sessionID) {
  try {
    const value = JSON.parse(await readFile(settingsPath(sessionID).file, "utf8"));
    return value.enabled === true;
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
    await rename(temp, file);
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
    await ctx.command.transform(editor => editor.add({
      name: "osr-think",
      description: "Toggle thinking for this motion chat (on / off / status)",
      async execute({ sessionID, prompt }) {
        const option = (prompt.text || "").trim().toLowerCase();
        if (option === "on" || option === "off") {
          await writeThinking(sessionID, option === "on");
        } else if (option && option !== "status" && option !== "--status") {
          await ctx.session.synthetic({ sessionID, description: "OSR thinking / 思考",
            text: "/osr-think on · /osr-think off · /osr-think", resume: false });
          return;
        }
        const enabled = await readThinking(sessionID);
        const text = enabled
          ? "Thinking ON / 思考已开启。Applies to the next motion chat turn and its planner. / 下一轮回复和动作编排生效。"
          : "Thinking OFF / 思考已关闭。Fast mode for the next motion chat turn. / 下一轮使用快速模式。";
        await ctx.session.synthetic({ sessionID, description: "OSR thinking / 思考", text, resume: false });
      },
    }));
  },
};
