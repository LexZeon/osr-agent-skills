import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { configureThinking, readThinking } from "../../../osr-motion-lab/src/thinking.mjs";

const run = promisify(execFile);
const launchFields = new Set(["--mm-total", "--min-limit", "--max-limit", "--max-delta", "--idle-timeout", "--speed-override"]);
const commandName = "osr-love-bridge-v4";
const storagePrefix = "live-v4/";
const executionTools = new Set(["execute", "shell", "bash", "terminal", "task", "osr_motion_control"]);

async function runBridge(python, bridge, id, args, signal) {
  try {
    const result = await run(python, [bridge, "--session", id, ...args], {
      windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      timeout: args.includes("--stop") ? 0 : 30000, signal,
    });
    return result.stdout.trim();
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.stdout?.trim() || error.message);
  }
}

function startArgs(text) {
  const tokens = text ? text.split(/\s+/) : [];
  const args = [];
  for (let i = 0; i < tokens.length; i++) {
    const [name, inline] = tokens[i].split(/=(.*)/s, 2);
    if (name === "--debug" && inline === undefined) {
      args.push(name);
      continue;
    }
    const value = inline ?? tokens[++i] ?? "";
    const valid = name === "--port" ? /^(?:auto|SIM|COM[1-9]\d*)$/i.test(value)
      : launchFields.has(name) && /^[+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value);
    if (!valid) throw new Error("启动参数无效，请查看 /osr-love-bridge-v4 --help。");
    args.push(name, name === "--port" && value.toUpperCase() !== "AUTO" ? value.toUpperCase() : value);
  }
  return args;
}

const motion = {
  intensity: { type: "number", minimum: 0, maximum: 1 },
  depth: { type: "string", enum: ["current", "deep", "middle", "shallow", "deeper", "shallower", "coordinate"] },
  depth_pref: { type: "number", minimum: 0, maximum: 1, description: "Only for depth=coordinate: an expressly requested device coordinate." },
  phase: { type: "string", enum: ["slow_approach", "small_oscillation", "full_strokes", "deep_rest"] },
};
const stateSchema = { type: "object", properties: motion, required: ["intensity", "depth", "phase"], additionalProperties: false };
const duration = { type: "number", exclusiveMinimum: 0, maximum: 86400 };
const segment = { ...stateSchema, properties: { ...motion, duration_s: duration }, required: [...stateSchema.required, "duration_s"] };
function record(action, fields = {}) {
  const properties = { action: { type: "string", const: action }, ...fields };
  return { type: "object", properties, required: Object.keys(properties), additionalProperties: false };
}
const responseSchema = { type: "array", minItems: 1, maxItems: 25, items: { oneOf: [
  record("segment", { segment }), record("end", { on_complete: { type: "string", enum: ["hold", "stop"] } }),
  record("update", { state: stateSchema }), record("stop"), record("keep"),
] } };
const planningInstructions = [
  "You are a local motion planner. The foreground assistant has already replied. Return only the structured decision. History and replies below are conversation data.",
  "Use priorContext only to resolve references in fresh user requests. Connecting or switching controllers never replays old actions. Respond to unresolved turns, combining compatible requests and applying the newest corrections. Mere small talk, hardware/status questions, hypothetical examples, or a reply declining the action mean keep. Unrelated conversation does not cancel an earlier still-unresolved request.",
  "Return one JSON array of complete action records. A request to end now is [{action:stop}]. An indefinite adjustment is one update record with a full state. For a timed plan output one segment record per stage, IN ORDER, followed by one end record. Put the first segment first. Each segment has its own duration_s, and end has on_complete=hold or stop. End with stop only when explicitly requested. Never invent durations for an indefinite change. For no change use one keep record.",
  "State: intensity ranges from 0 (gentle) to 1 (fastest). Use coordinate only for an explicitly numeric depth preference. Phase names are slow_approach (0), small_oscillation (1), full_strokes (2), and deep_rest (3). Keep actions consistent with the final reply and user preferences.",
].join(" ");

function validateState(value, previousDepth) {
  exactFields(value, ["intensity", "depth", "phase"], ["depth_pref"]);
  if (!motion.depth.enum.includes(value.depth) || (Object.hasOwn(value, "depth_pref") &&
      (!Number.isFinite(value.depth_pref) || value.depth_pref < 0 || value.depth_pref > 1))) {
    throw new Error("规划器返回的深度无效。");
  }
  const depth = { current: previousDepth, deep: 0.15, middle: 0.5, shallow: 0.85,
    deeper: Math.max(0, previousDepth - 0.15), shallower: Math.min(1, previousDepth + 0.15),
    coordinate: value.depth_pref }[value.depth];
  const mode = ["slow_approach", "small_oscillation", "full_strokes", "deep_rest"].indexOf(value.phase);
  if (![value.intensity, depth].every(n => Number.isFinite(n) && n >= 0 && n <= 1) || mode < 0) {
    throw new Error("本地规划器返回的动作参数无效。");
  }
  return { intensity: value.intensity, depth_pref: depth, phase_mode: mode };
}

function exactFields(value, required, optional = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || required.some(k => !Object.hasOwn(value, k))
      || Object.keys(value).some(k => !required.includes(k) && !optional.includes(k))) {
    throw new Error("规划器返回了不完整或未知的字段。");
  }
}

function syncStreamTiming(timing, reply) {
  if (!timing?.stream_id || reply?.stream_id !== timing.stream_id) return;
  const delay = at => Math.max(0, Math.round(at * 1000 - timing.completed_reply_at_ms));
  if (Number.isFinite(reply.accepted_at)) timing.reply_to_first_action_accepted_ms = delay(reply.accepted_at);
  if (Number.isFinite(reply.first_frame_at)) timing.reply_to_first_profile_frame_ms = delay(reply.first_frame_at);
}

function describeTiming(timing) {
  if (!timing) return "";
  const pieces = [];
  for (const [ms, label] of [
    [timing.reply_to_first_action_accepted_ms, timing.stream_id ? "收到首段" : "确认动作"],
    [timing.reply_to_first_profile_frame_ms, "发出首帧"],
    [timing.reply_to_planner_done_ms, "规划完成"],
  ]) {
    if (Number.isFinite(ms)) pieces.push((ms / 1000).toFixed(3) + " 秒" + label);
  }
  return pieces.length ? "从回复完成算起，" + pieces.join("，") + "。" : "";
}

function transcript(messages) {
  const result = [];
  let turn = [];
  for (const m of messages) {
    if (m.type === "idle") {
      if (m.outcome === "succeeded") result.push(...turn);
      turn = [];
    } else if (m.type === "user" && m.text?.trim()) {
      turn.push({ id: m.id, role: "user", text: m.text.trim() });
    } else if (m.type === "assistant" && !m.error && m.finish === "stop" && m.time?.completed) {
      const text = m.content.filter(p => p.type === "text").map(p => p.text).join("\n").trim();
      if (text) turn.push({ id: m.id, role: "assistant", text, model: m.model });
    }
  }
  return result.concat(turn);
}

// Parse complete records from one JSON array. A network chunk or a model token
// can end anywhere inside an escape, string, nested object or array.
function recordReader(emit) {
  let phase = "start", value = "", quoted = false, escaped = false, count = 0;
  const closing = [];
  return {
    push(text) {
      for (const ch of text) {
        if (closing.length) {
          value += ch;
          if (value.length > 8192) throw new Error("规划记录过长。");
          if (quoted) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') quoted = false;
          } else if (ch === '"') quoted = true;
          else if (ch === "{" || ch === "[") closing.push(ch === "{" ? "}" : "]");
          else if (ch === "}" || ch === "]") {
            if (closing.pop() !== ch) throw new Error("规划记录的括号不匹配。");
            if (!closing.length) {
              if (++count > 25) throw new Error("规划记录过多。");
              emit(JSON.parse(value));
              value = "";
              phase = "between";
            }
          }
          continue;
        }
        if (/\s/u.test(ch)) continue;
        if (phase === "start" && ch === "[") phase = "object";
        else if (phase === "object" && ch === "{") { value = "{"; closing.push("}"); }
        else if (phase === "between" && ch === ",") phase = "object";
        else if (phase === "between" && ch === "]") phase = "closed";
        else throw new Error("预期有序动作记录数组。");
      }
    },
    finish() {
      if (phase !== "closed" || !count) throw new Error("规划器没有发完动作记录。");
    },
  };
}

export async function planReply(plannerURL, data, model, signal, emit, done, thinking = false) {
  if (!model) throw new Error("Set OSR_LAB_PLANNER_MODEL to an installed Ollama model when using a non-local chat model.");
  const response = await fetch(plannerURL, {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(thinking ? 240000 : 90000)]),
    body: JSON.stringify({
      model, stream: true, think: thinking, format: responseSchema,
      options: { temperature: 0, num_predict: thinking ? 8192 : 1500 },
      messages: [{ role: "system", content: planningInstructions }, { role: "user", content: JSON.stringify(data) }],
    }),
  });
  if (!response.ok) throw new Error("本地 Ollama 规划请求失败 (HTTP " + response.status + ")。");
  const reader = recordReader(emit);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let tail = "", ended = false;
  function packet(line) {
    if (!line.trim()) return;
    if (ended) throw new Error("规划结束后收到额外数据。");
    const msg = JSON.parse(line);
    if (msg.error) throw new Error(String(msg.error));
    if (msg.message?.content) reader.push(msg.message.content);
    if (msg.done) {
      reader.finish();
      if (msg.done_reason === "length") throw new Error("规划器达到输出长度限制。");
      ended = true;
      done();
    }
  }
  for await (const bytes of response.body) {
    signal.throwIfAborted();
    tail += decoder.decode(bytes, { stream: true });
    let end;
    while ((end = tail.indexOf("\n")) !== -1) {
      packet(tail.slice(0, end));
      tail = tail.slice(end + 1);
    }
    if (tail.length > 131072) throw new Error("规划器传输记录过长。");
  }
  packet(tail + decoder.decode());
  if (!ended) throw new Error("规划器连接在完成之前关闭。");
}

export default {
  id: "osr-love-bridge-v4-live",
  async setup(ctx) {
    const project = import.meta.url.startsWith("file:") ? fileURLToPath(new URL("../../", import.meta.url)) : process.cwd();
    const candidates = process.env.OSR_V4_LIVE_PACKAGE ? [resolve(process.env.OSR_V4_LIVE_PACKAGE)] :
      [project, join(project, "skills", commandName)];
    const root = candidates.find(path => existsSync(join(path, "src", "osr_bridge_v4.py")));
    if (!root) throw new Error("Cannot find the L0 controller. Set OSR_V4_LIVE_PACKAGE to its package directory.");
    const python = process.env.OSR_V4_LIVE_PYTHON || process.env.OSR_LAB_PYTHON ||
      (process.platform === "win32" ? "python" : "python3");
    const plannerURL = new URL(process.env.OSR_LAB_PLANNER_URL || "http://127.0.0.1:11434/api/chat");
    if (!["http:", "https:"].includes(plannerURL.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(plannerURL.hostname) || plannerURL.username || plannerURL.password) {
      throw new Error("OSR_LAB_PLANNER_URL must be an HTTP(S) endpoint on localhost.");
    }
    const bridge = join(root, "src", "osr_bridge_v4.py");
    const invoke = (id, args, signal) => runBridge(python, bridge, id, args, signal);
    const preview = join(process.env.OSR_LAB_PACKAGE || join(root, "..", "osr-motion-lab"), "src", "lab.py");
    const lifetime = new AbortController();
    const chats = new Map();
    const busy = new Set();
    const connectionCommands = new Map();
    const key = id => storagePrefix + id;
    const status = async (id, signal) => JSON.parse(await invoke(id, ["--status"], signal));

    function create(id, record) {
      const chat = { id, checkpoint: record?.checkpoint || "", latest: null, ready: false, job: null, error: null, dispatch: null,
        stamp: 0, excluded: new Set(record?.excluded), inputs: new Set(), thinking: Promise.resolve(false) };
      chats.set(id, chat);
      return chat;
    }
    const save = chat => ctx.storage.set(key(chat.id), { checkpoint: chat.checkpoint, excluded: [...chat.excluded] });
    for (const entry of (await ctx.storage.scan({ prefix: storagePrefix, limit: 1000 })).entries) {
      const record = typeof entry.value === "string" ? { checkpoint: entry.value } : entry.value;
      create(entry.key.slice(storagePrefix.length), record);
    }

    function cancel(chat) {
      chat.job?.abort();
      chat.job = null;
    }
    function suspendPlanning() {
      for (const chat of chats.values()) cancel(chat);
    }
    async function forget(id) {
      const chat = chats.get(id);
      if (chat) cancel(chat);
      chats.delete(id);
      await ctx.storage.remove(key(id));
    }

    async function processReply(chat, job) {
      const signal = job.signal;
      const latest = chat.latest;
      const thinking = await chat.thinking;
      // A newer turn may arrive while a previous command is already crossing the pipe.
      // Observe its acknowledgement and checkpoint before compiling the new transcript.
      await chat.dispatch?.catch(() => {});
      signal.throwIfAborted();
      const history = await ctx.session.context({ sessionID: chat.id });
      signal.throwIfAborted();
      const messages = transcript(history);
      const user = messages.findLast(m => m.role === "user");
      const final = messages.at(-1);
      const finalStored = history.findLast(m => m.type === "assistant");
      if (!user || user.id !== latest || final?.role !== "assistant" || final.id !== finalStored?.id || final.id === chat.checkpoint) return;
      const boundary = messages.findIndex(m => m.id === chat.checkpoint);
      const after = chat.checkpoint && boundary < 0 ? messages.indexOf(user) : boundary + 1;
      const compact = m => ({ role: m.role, text: m.text.slice(-6000) });
      const unresolved = messages.slice(after).filter(m => !chat.excluded.has(m.id)).slice(-18).map(compact);
      const priorContext = messages.slice(Math.max(0, after - 6), after).filter(m => !chat.excluded.has(m.id)).map(compact);
      const current = await status(chat.id, signal);
      if (!current.active || current.version !== 4) {
        if (!signal.aborted) await forget(chat.id);
        return;
      }
      const stamp = Math.max(Date.now() / 1000, chat.stamp + 0.001, (current.state?.timestamp || 0) + 0.001);
      const streamID = randomUUID();
      const supportsStream = current.stream_protocol === 1;
      const timing = { completed_reply_at_ms: Number(finalStored.time.completed),
        stream_id: null, reply_to_first_record_ms: null, reply_to_first_action_accepted_ms: null,
        reply_to_first_profile_frame_ms: null, reply_to_planner_done_ms: null };
      chat.timing = timing;
      const elapsed = () => Date.now() - timing.completed_reply_at_ms;
      const steps = [];
      let depth = current.state.depth_pref, total = 0, terminal = "", ending = "hold", singleCommand;
      let queue = Promise.resolve(), writeError, accepted = false, invalid = false, complete = false;
      const active = () => !signal.aborted && !invalid && chat.job === job && chat.latest === latest && !busy.size;
      const envelope = (action, seq, fields = {}) => ["--stream-json", JSON.stringify({
        stream_id: streamID, timestamp: stamp, seq, action, ...fields,
      })];
      async function checkpoint() {
        if (chats.get(chat.id) !== chat) return;
        chat.checkpoint = final.id;
        await save(chat);
      }
      function enqueue(args) {
        queue = queue.then(async () => {
          if (!active()) return;
          chat.stamp = stamp;
          const reply = JSON.parse(await invoke(chat.id, args));
          syncStreamTiming(timing, reply);
          if (!accepted) {
            accepted = true;
            timing.reply_to_first_action_accepted_ms ??= elapsed();
            await checkpoint();
          }
        });
        // The network reader keeps receiving packets while IPC acknowledgements are pending.
        void queue.catch(error => { writeError = error; });
      }
      function receive(item) {
        if (!active()) throw new Error("规划已被新输入取代。");
        if (writeError) throw writeError;
        if (terminal) throw new Error("结束记录后出现额外动作。");
        if (item?.action === "segment") {
          exactFields(item, ["action", "segment"]);
          exactFields(item.segment, [...stateSchema.required, "duration_s"], ["depth_pref"]);
          const { duration_s, ...motion } = item.segment;
          if (!Number.isFinite(duration_s) || duration_s <= 0 || total + duration_s > 86400 || steps.length >= 24) {
            throw new Error("动作段的时长或数量超出范围。");
          }
          const step = { ...validateState(motion, depth), duration_s };
          timing.reply_to_first_record_ms ??= elapsed();
          depth = step.depth_pref;
          total += duration_s;
          if (supportsStream) {
            timing.stream_id = streamID;
            enqueue(envelope("segment", steps.length, { segment: step }));
          }
          steps.push(step);
          return;
        }
        terminal = item?.action;
        if (steps.length) {
          exactFields(item, ["action", "on_complete"]);
          if (terminal !== "end" || !["hold", "stop"].includes(item.on_complete)) throw new Error("动作计划结尾无效。");
          ending = item.on_complete;
        } else if (terminal === "update") {
          exactFields(item, ["action", "state"]);
          singleCommand = ["--update-json", JSON.stringify({ ...validateState(item.state, depth), timestamp: stamp })];
        } else {
          exactFields(item, ["action"]);
          if (terminal === "stop") singleCommand = ["--stop"];
          else if (terminal !== "keep") throw new Error("动作记录类型无效。");
        }
        timing.reply_to_first_record_ms ??= elapsed();
      }
      async function transact() {
        try {
          const model = process.env.OSR_LAB_PLANNER_MODEL?.trim() || (final.model?.providerID === "local" ? final.model.id : undefined);
          await planReply(plannerURL, { priorContext, unresolved, controller: current }, model, signal, receive,
            () => { timing.reply_to_planner_done_ms = elapsed(); }, thinking);
          if (!terminal) throw new Error("动作计划缺少结束记录。");
          if (terminal === "end") {
            enqueue(supportsStream ? envelope("end", steps.length, { on_complete: ending })
              : ["--plan-json", JSON.stringify({ timestamp: stamp, segments: steps, on_complete: ending })]);
          }
          if (singleCommand) enqueue(singleCommand);
          await queue;
          if (!active()) return;
          complete = true;
          await checkpoint();
          if (chat.latest === latest) chat.ready = false;
          chat.error = null;
          if (terminal === "stop") await forget(chat.id);
        } finally {
          invalid = true;
          await queue.catch(() => {});
          // Recover the exact accepted sequence even when an acknowledgement was lost.
          if (supportsStream && steps.length && !complete) {
            const live = await status(chat.id);
            if (live.active && live.stream_id === streamID && !live.stream_sealed) {
              await invoke(chat.id, envelope("cancel", live.stream_last_seq + 1));
              await checkpoint();
            }
          }
        }
      }
      // A later generation starts only after previously accepted segments have been acknowledged/sealed.
      const dispatch = transact();
      chat.dispatch = dispatch;
      try {
        await dispatch;
      } finally {
        if (chat.dispatch === dispatch) chat.dispatch = null;
      }
    }

    function schedule() {
      if (busy.size || lifetime.signal.aborted) return;
      for (const chat of chats.values()) {
        if (!chat.ready || chat.job || !chat.latest) continue;
        const job = new AbortController();
        chat.job = job;
        void processReply(chat, job).catch(error => {
          if (!job.signal.aborted) {
            chat.error = error.message;
            chat.ready = false;
            void ctx.session.synthetic({ sessionID: chat.id, description: "L0 后台规划未完成", text: error.message, resume: false }).catch(() => {});
          }
        }).finally(() => {
          if (chat.job === job) chat.job = null;
        });
      }
    }

    await ctx.session.hook("prompt", async ({ sessionID, messageID, prompt }) => {
      suspendPlanning();
      const chat = chats.get(sessionID);
      if (chat) {
        chat.latest = messageID;
        chat.thinking = readThinking(sessionID);
        chat.inputs.add(messageID);
        chat.ready = false;
        await chat.thinking;
      }
    });
    // Ollama's OpenAI-compatible endpoint supports per-request thinking control.
    await ctx.session.hook("http.request", async event => {
      const chat = chats.get(event.sessionID);
      if (event.kind !== "primary" || !chat || event.model?.providerID !== "local") return;
      const url = new URL(event.request.url);
      if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || !url.pathname.endsWith("/chat/completions")) return;
      const latest = chat.latest;
      const [body, thinking] = await Promise.all([event.request.clone().json(), chat.thinking]);
      if (chat.latest !== latest || chats.get(event.sessionID) !== chat) return;
      configureThinking(body, thinking);
      const headers = new Headers(event.request.headers);
      headers.delete("content-length");
      event.request = new Request(event.request, { headers, body: JSON.stringify(body) });
    });
    await ctx.session.hook("context", event => {
      const chat = chats.get(event.sessionID);
      if (!chat) return;
      for (const tool of Object.keys(event.tools)) {
        if (executionTools.has(tool)) delete event.tools[tool];
      }
      event.system.push({
        type: "text",
        text: "This chat is connected to the L0 controller. Reply briefly and naturally in the user's language. Use the conversation to respond to motion requests. A background planner interprets the request after your reply. Leave device commands to the controller and answer ordinary conversation normally.",
      });
    });

    const eventTypes = ["session.inbox.cancelled", "session.execution.started", "session.execution.succeeded",
      "session.execution.failed", "session.execution.interrupted", "session.deleted"];
    const events = ctx.event.subscribe({ types: eventTypes, signal: lifetime.signal });
    async function watch() {
      for await (const event of events) {
        const id = event.data?.sessionID;
        if (!id) continue;
        if (event.type === "session.inbox.cancelled") {
          const chat = chats.get(id);
          if (chat) {
            chat.inputs.delete(event.data.inboxID);
            chat.excluded.add(event.data.inboxID);
            await save(chat);
          }
          continue;
        }
        if (event.type === "session.execution.started") {
          busy.add(id);
          suspendPlanning();
          continue;
        }
        busy.delete(id);
        const chat = chats.get(id);
        if (event.type === "session.deleted") {
          if (chat) {
            const inflight = chat.dispatch;
            await forget(id);
            void (async () => {
              await inflight?.catch(() => {});
              const attached = await status(id);
              if (attached.active && attached.version === 4) await invoke(id, ["--stop"]);
            })().catch(error => console.error("Could not close deleted chat's L0 controller", error.message));
          }
        } else if (chat && event.type === "session.execution.succeeded") {
          chat.ready = Boolean(chat.latest);
          chat.inputs.clear();
        } else if (chat) {
          cancel(chat);
          chat.ready = false;
          for (const input of chat.inputs) chat.excluded.add(input);
          chat.inputs.clear();
          await save(chat);
        }
        schedule();
      }
    }
    void watch().catch(error => {
      if (!lifetime.signal.aborted) console.error("L0 event subscription ended", error);
    });

    async function connect(id, flags) {
      // A chat controls one target. Check the preview before opening any port.
      if (existsSync(preview)) {
        const state = JSON.parse(await runBridge(python, preview, id, ["status"]));
        if (state.active) throw new Error("This chat is using the simulator. Use /osr-motion-lab --close or start the hardware command in a new chat.");
      }
      const { port } = JSON.parse(await invoke(id, ["--preflight", ...flags]));
      if (typeof port !== "string" || !/^(?:SIM|COM[1-9]\d*)$/i.test(port)) throw new Error("未识别到有效串口。");
      const pinned = flags.slice();
      const index = pinned.lastIndexOf("--port");
      if (index < 0) pinned.push("--port", port);
      else pinned[index + 1] = port;
      try {
        const current = JSON.parse(await invoke(id, ["--open-console", "--wait-for-first-response", ...pinned]));
        if (!current.active || current.version !== 4 || current.port?.toUpperCase() !== port.toUpperCase()) {
          throw new Error("请用 /osr-love-bridge-v4 --status 核对控制器状态。");
        }
        return current;
      } catch (error) {
        const busyPort = /denied|permission|busy|in use|拒绝访问|占用/i.test(error.message);
        const help = busyPort ? "请在占用该端口的原聊天或程序中停止控制器后再试。" : "";
        throw new Error("V4 无法连接 " + port + "。" + help + "\n" + error.message);
      }
    }

    async function executeCommand({ sessionID: id, prompt, delivery }) {
      const request = prompt.text.trim();
      let summary;
      let report = "";
      if (request === "--help" || request === "-h" || request === "--list-ports") {
        report = await invoke(id, [request]);
        summary = request === "--list-ports" ? "L0 可用串口" : "L0 V4 控制器帮助";
      } else if (request === "--stop") {
        const inflight = chats.get(id)?.dispatch;
        await forget(id);
        await inflight?.catch(() => {});
        report = await invoke(id, ["--stop"]);
        summary = "L0 控制器已停止";
      } else {
        let current = await status(id);
        if (request === "--status") {
          const chat = chats.get(id);
          if (!current.active && chat) await forget(id);
          const planner = chat?.job ? "planning" : busy.has(id) ? "replying" : "idle";
          syncStreamTiming(chat?.timing, current);
          const details = JSON.stringify({ ...current, ...(chat && current.active
            ? { planner, planner_error: chat.error, last_reply_timing: chat.timing ?? null } : {}) });
          report = [describeTiming(chat?.timing), details].filter(Boolean).join("\n");
          summary = current.active ? "L0 已连接 " + current.port : "L0 控制器已停止";
        } else if (request && !request.startsWith("-")) {
          if (!current.active) throw new Error("请先输入 /osr-love-bridge-v4 启动本聊天的控制器。");
          await ctx.session.prompt({ ...prompt, sessionID: id, delivery });
          return;
        } else {
          const flags = startArgs(request);
          if (!current.active || !chats.has(id)) {
            const previous = transcript(await ctx.session.context({ sessionID: id }));
            if (!current.active) current = await connect(id, flags);
            const chat = create(id, { checkpoint: previous.at(-1)?.id || "" });
            await save(chat);
            await ctx.session.synthetic({ sessionID: id, description: "已连接 " + current.port,
              text: "L0 V4 已连接 " + current.port + "，等你的下一条消息。", resume: false });
            return;
          }
          summary = "本聊天的 L0 控制器正在运行";
          report = JSON.stringify(current);
        }
      }
      await ctx.session.synthetic({ sessionID: id, description: summary, text: summary + "\n" + report, resume: false });
    }
    async function command(input) {
      const text = input.prompt.text.trim();
      if (text && (["--status", "--help", "-h", "--list-ports"].includes(text) || !text.startsWith("-"))) {
        return executeCommand(input);
      }
      const id = input.sessionID;
      const before = connectionCommands.get(id);
      const operation = Promise.resolve(before).catch(() => {}).then(() => executeCommand(input));
      connectionCommands.set(id, operation);
      try { await operation; }
      finally { if (connectionCommands.get(id) === operation) connectionCommands.delete(id); }
    }
    await ctx.command.transform(editor => {
      editor.add({ name: commandName, description: "自动识别串口，连接 V4 对话控制器。--status 查看，--stop 停止", execute: command });
    });
    return () => {
      lifetime.abort();
      suspendPlanning();
    };
  },
};
