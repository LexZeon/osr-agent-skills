import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readThinking, configureThinking, readSharedOwner, validProfileName } from "../../src/thinking.mjs";

const run = promisify(execFile);
const commandName = "osr-motion-lab";
const repositoryURL = /https:\/\/github\.com\/LexZeon\/osr-agent-skills(?:\.git)?\/?/;
const useSkill = /^(?:使用\s*这个\s*(?:skills?|技能)|use\s+(?:this\s+skills?|it))$/iu;
function isRepositoryPrompt(event) {
  const {prompt, role, metadata} = event;
  if (typeof prompt?.text !== "string" ||
      [role, prompt.role, metadata?.role].some(value => value !== undefined && value !== "user") ||
      ["assistant", "tool", "system", "synthetic"].includes(metadata?.source) ||
      [event, prompt].some(p => p.files?.length || p.attachments?.length || p.agents?.length || p.skills?.length)) {
    return false;
  }
  const text = prompt.text.trim();
  const link = repositoryURL.exec(text);
  if (!link) return false;
  if (text === link[0]) return true;
  // Permit exactly one short instruction on one side. Keep question marks,
  // code delimiters and unrelated URL parameters out of the launch path.
  const before = text.slice(0, link.index).replace(/[\s，,、：:；;。.!！]+$/u, "");
  const after = text.slice(link.index + link[0].length)
    .replace(/^[\s，,、：:；;。.!！]+/u, "").replace(/[\s，,、：:；;。.!！]+$/u, "");
  return before ? !after && useSkill.test(before) : useSkill.test(after);
}
const hostVersion = 19;
const panelVersion = state => state.host_version >= hostVersion ? "v0.12.5" : "旧版预览";
function pairingError(state, profile) {
  if (state.profile_error) return state.profile_error;
  if (profile && (state.target !== "hardware" || !state.port || state.port === "SIM" ||
      !state.device_connected || state.device_profile !== profile)) {
    return "未连接指定的本机设备。";
  }
  return "";
}
const awaitingMotion = state => state.target === "hardware" && state.port !== "SIM" &&
  state.device_connected && state.device_armed === true && !state.profile_error && !state.device_connecting &&
  !state.device_centering && !state.measurement?.active;
const targetLabel = state => state.usb_standby ? "模拟器 · 真机 " + state.usb_standby.port + " 只读连接 · 运动输出已锁定"
  : state.target !== "hardware" ? "模拟器 · 未连接真机"
  : state.port === "SIM" ? "模拟串口 · 未连接真机"
  : state.device_centering ? "真机 " + state.port + " 正在回中"
  : awaitingMotion(state) ? "真机已连接 · 等待第一条动作指令 · " + state.port
  : "真机 " + state.port + (!state.device_connected ? " 已断开" : !state.device_ready
    ? " 已连接 · 待校准" : state.measurement?.active ? " 手动测量中" : " 已就绪");
export function parseStartOptions(tokens) {
  const config = {}, launch = [];
  let hardware = false, demo = false;
  const seen = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const flag = tokens[i];
    if (seen.has(flag)) throw new Error("Duplicate option: " + flag);
    seen.add(flag);
    switch (flag) {
      case "--hardware": hardware = true; launch.push(flag); break;
      case "--centered": launch.push(flag); break;
      case "--port":
      case "--mm-total": {
        const value = tokens[++i];
        if (!value || value.startsWith("--") ||
            (flag === "--mm-total" && (!Number.isFinite(Number(value)) || Number(value) <= 0))) {
          throw new Error("Invalid value for " + flag);
        }
        launch.push(flag, value);
        break;
      }
      case "--free": config.mode = "free"; break;
      case "--semantic": config.mode = "semantic"; break;
      case "--l0-only": config.l0_only = true; break;
      case "--all": config.l0_only = false; break;
      case "--demo": demo = true; break;
      default: throw new Error("Unknown Motion Lab option: " + flag);
    }
  }
  if ((seen.has("--free") && seen.has("--semantic")) || (seen.has("--all") && seen.has("--l0-only"))) {
    throw new Error("Choose one motion mode and one axis scope.");
  }
  if (launch.length && !hardware) throw new Error("Use --hardware with device connection options.");
  return { hardware, launch, config, demo };
}
const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];
const moduleNames = ["l0", "move", "tilt", "twist"];
const values = (...items) => ({type: "string", enum: items});
const decisions = ["keep", "stop", ...["follow", "partial", "independent"].flatMap(
  choice => ["cycle", "edit", "once"].map(operation => choice + "_" + operation))];
const turnFields = {
  intent: values(...decisions), reply: {type: "string"},
  scope: values("current", "only_L0", "all_axes"),
};
const turnFormat = {type: "json_schema", json_schema: {name: "motion_turn", strict: true,
  schema: {type: "object", properties: turnFields, required: Object.keys(turnFields), additionalProperties: false}}};
const semanticIntents = decisions.filter(intent =>
  intent === "keep" || intent === "stop" || intent.startsWith("follow_"));
// Explicit instructions to preserve the whole program also apply in free mode.
// A request to preserve the OTHER fields during an edit is a different control.
function requestsUnchangedPlayback(text) {
  if (/(?:^|[。！？.!?；;，,\s])(?:停(?:下|住|止)?|stop(?: playback)?)(?:[。！？.!?；;，,\s]|$)/iu.test(text)) return false;
  const clauses = text.trim().replace(/[。！？.!?]+$/u, "").split(/[。！？.!?；;\n]/u);
  const last = clauses.at(-1)?.trim();
  return /^(?:请|先|就)?(?:动作保持(?:现状|原样|不变)|保持(?:当前|现有|原有)动作(?:不变|原样)?|(?:不要|别)(?:改|改变|更改|调整)动作)$/u.test(last) ||
    /^(?:(?:please|just)\s+)?(?:keep (?:the |our )?(?:current (?:motion|movement|settings|program)|(?:motion|movement|playback|settings) (?:unchanged|as (?:they are|it is)))|(?:do not|don't) change (?:the |our )?(?:motion|movement|program|settings))$/iu.test(last);
}
// A readout or whole-program hold preserves the user's axis checkbox. An
// explicit axis command in a separate clause may still change the output mask.
function scopeForReadout(text, holding) {
  const asksSelection = /(?:哪个|哪些|什么)(?:轴|模式|方式)|(?:哪些|哪几)(?:根|个)?轴|\b(?:which|what)\s+(?:axes|axis|mode|setting)\b/iu.test(text);
  if (!holding && !asksSelection) return null;
  const clauses = text.match(/[^。！？.!?；;\n]+[?？]?/gu) || [];
  for (const clause of clauses) {
    if (/[?？]\s*$/u.test(clause) || /(?:请问|是否|是不是|哪个|哪些)|\b(?:which|whether|are we|is it)\b/iu.test(clause)) continue;
    if (/(?:只用|只要|只使用|仅(?:启用|使用|允许)?|只允许)\s*L0|\bonly (?:use |enable |allow )?L0\b/iu.test(clause)) return "only_L0";
    if (/(?:开放|启用|允许|开启|恢复)(?:所有|全部|六)(?:的)?轴|\b(?:enable|allow|use) all (?:six )?axes\b/iu.test(clause)) return "all_axes";
  }
  return "current";
}
// The model identifies the user's ending in their own language. Preset timing
// belongs to the planner and cannot supply a whole-program ending here.
export function applyFollowEnding(value, userText) {
  const { ending, ...decision } = value;
  if (!["cycle", "once"].includes(decision.operation)) return decision;
  if (typeof ending !== "string") throw new Error("The model did not specify the playback boundary.");
  const quote = ending.trim();
  if (quote && !userText.normalize("NFC").includes(quote.normalize("NFC"))) {
    throw new Error("The playback ending could not be verified against the request.");
  }
  return {...decision, operation: quote ? "once" : "cycle"};
}
const modePolicy = {
  free: "Current mode: FREE CHOICE. Use your existing persona and the conversation to choose follow, partial, independent, or keep. Choose intent first, then write a reply that matches it. For keep, leave playback unchanged and avoid promising any adjustments. A refusal to change the program is keep. Only choose stop for an explicit request to halt playback. Your visible answer expresses your choice. A repeating motion you choose plays across chat turns until replaced or stopped. Each preset duration controls when that module loops or switches. Use the matching _cycle for ongoing movement, _edit for changes to a loop, or _once when you choose a finite ending.",
  semantic: "Current mode: FOLLOW. Choose the intent, then write the matching reply. A change to one or more settings while preserving the rest is follow_edit. Use keep only when no playback change is requested. Start motion with follow_cycle by default; it plays across chat turns until replaced or stopped. After reply, set ending to the shortest exact quote from the current user's message that explicitly limits the WHOLE program to a duration, count, final hold or ending event. When there is no such wording use the empty string. Timing a preset, ramp, or repeating interval is internal to the loop; leave ending empty. Do not invent an ending. For an empty ending choose follow_cycle to start, or follow_edit to change a loop. For a stated ending choose follow_once. Use keep for questions and stop for immediate stops.",
};
const decisionGuide = [
  "Address the user of the motion controller. The live target field identifies hardware or simulation. Decide what you want to do. Keep the reply and intent consistent. Set scope last.",
  "intent: keep = leave playback as it is (including ordinary chat or questions); stop = the user explicitly asks to halt playback. A smaller or slower movement still plays. A request for a repeating movement takes a _cycle intent. A change to settings in an existing loop takes _edit. A finite sequence takes _once.",
  "For a movement join the choice and operation with an underscore. An isolated change to a field with other settings preserved takes _edit. Use keep when the whole program continues. Honor explicit stops, axis controls and manual measurement in either mode.",
  "reply: use the latest user's language unless they request a different one. For a motion request briefly describe your intention in ordinary words. Leave numeric settings, units and percentages out of the reply. Parameters are chosen later. Use future intent, never claim the change already happened. For questions answer directly, with measured values if useful. When asked which mode is active, name the mode selected in the preview in the user's language.",
  "scope: only_L0 when the user explicitly restricts playback to L0; all_axes when the user explicitly enables all axes; current otherwise. Editing L0 while preserving other modules keeps the current scope.",
  "For follow, stick to what the user asked and leave any unspecified settings open. For a partial or independent choice, your visible reply is the precise action instruction. State the actual change you choose in one sentence. The executor will get that sentence verbatim.",
  "Module speeds can be constants or repeating time/Hz curves. L0 uses separate upward and downward speeds and eases to zero at reversal. Move and tilt each have independent X (left/right) and Y (front/back) radii, a rotational speed, direction and optional angle in degrees: 0 points right, 90 points forward. Each X/Y radius independently stays fixed or changes at a constant rate toward a target. It can keep changing at zero angular speed. Zero speed holds phase. Twist has rotational speed, excursion, direction and optional coupling.",
].join("\n");

async function runPython(python, script, id, args, signal) {
  try {
    const result = await run(python, ["-B", script, "--session", id, ...args], {
      windowsHide: true, encoding: "utf8", env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      timeout: 25000, signal,
    });
    return JSON.parse(result.stdout.trim());
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.stdout?.trim() || error.message);
  }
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

export default {
  id: commandName,
  async setup(ctx) {
    const project = import.meta.url.startsWith("file:")
      ? fileURLToPath(new URL("../../", import.meta.url)) : process.cwd();
    const candidates = process.env.OSR_LAB_PACKAGE ? [resolve(process.env.OSR_LAB_PACKAGE)] :
      [project, join(project, ".opencode", "runtime", "osr-motion-lab-v11"), join(project, "skills", commandName)];
    const root = candidates.find(path => existsSync(join(path, "src", "lab.py")));
    if (!root) throw new Error("Cannot find Motion Lab. Set OSR_LAB_PACKAGE to the directory containing SKILL.md and src/lab.py.");
    const python = process.env.OSR_LAB_PYTHON || (process.platform === "win32" ? "python" : "python3");
    // Only the installed host can opt in to a paired device, never the message.
    const owner = await readSharedOwner();
    const deviceProfile = owner?.profile ?? process.env.OSR_LAB_PROFILE?.trim();
    // The panel owns the preview, serial connection and thinking preference.
    // Conversation IDs still own the transcript, turn state and notifications.
    const panelFor = id => owner?.session ?? id;
    const plannerURL = new URL(process.env.OSR_LAB_PLANNER_URL || "http://127.0.0.1:11434/api/chat");
    if (!["http:", "https:"].includes(plannerURL.protocol) || !loopbackHosts.includes(plannerURL.hostname) ||
        plannerURL.username || plannerURL.password) {
      throw new Error("OSR_LAB_PLANNER_URL must be an HTTP(S) endpoint on localhost.");
    }
    const plannerModel = model => process.env.OSR_LAB_PLANNER_MODEL?.trim() ||
      (model?.providerID === "local" ? model.id : undefined);
    const invoke = (id, action, payload, signal) => runPython(python, join(root, "src", "lab.py"), id,
      [action, ...(payload === undefined ? [] : [JSON.stringify(payload)])], signal);
    async function previewWriter(chat) {
      const base = process.env.LOCALAPPDATA || join(homedir(), ".cache");
      const id = createHash("sha256").update(chat.panelID).digest("hex").slice(0, 32);
      const path = join(base, "osr-motion-lab", id, "preview.json");
      let server;
      try { server = JSON.parse(await readFile(path, "utf8")); } catch { /* Older preview host. */ }
      if (!server?.key || server.session !== chat.panelID || !chat.previewURL ||
          new URL(chat.previewURL).origin !== server.url || new URL(server.url).hostname !== "127.0.0.1") {
        return (action, payload) => invoke(chat.panelID, action, payload);
      }
      return async (action, payload) => {
        const response = await fetch(new URL("/api/" + action, server.url), {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
          headers: {"Content-Type": "application/json", "X-Preview-Key": server.key},
          body: JSON.stringify(payload),
        });
        const state = await response.json();
        if (!response.ok || state.session !== chat.panelID) throw new Error(state.error || "模拟器未接受本次更新。");
        return state;
      };
    }
    const key = id => "lab/" + id;
    const chats = new Map();
    const lifetime = new AbortController();
    const commands = new Map();
    const shortcuts = new Map();
    function create(id, record = {}) {
      const chat = { id, panelID: panelFor(id), checkpoint: record.checkpoint || "", profile: record.profile || "",
        excluded: new Set(record.excluded), inputs: new Set(),
        latest: null, job: null, dispatch: null, ready: false, error: "", timing: null, submitted: 0, firstText: null, previewURL: null };
      chats.set(id, chat);
      return chat;
    }
    const persist = chat => ctx.storage.set(key(chat.id), {
      checkpoint: chat.checkpoint, profile: chat.profile, excluded: [...chat.excluded],
      ...(owner && {sharedSession: chat.panelID}),
    });
    for (const item of (await ctx.storage.scan({ prefix: "lab/", limit: 1000 })).entries) {
      // Never redirect a previously independent chat into a new owner's panel.
      if (item.value.sharedSession !== owner?.session || (owner && item.value.profile !== owner.profile)) continue;
      create(item.key.slice(4), item.value);
    }
    async function readPreview(chat, signal, includeTracks = false) {
      // Read the current configuration directly from this conversation's loopback preview.
      if (chat.previewURL) {
        try {
          const timeout = AbortSignal.timeout(800);
          const reply = await fetch(new URL(includeTracks ? "api/state?tracks=1" : "api/state", chat.previewURL), {
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: "error", cache: "no-store",
          });
          if (reply.ok) {
            const state = await reply.json();
            if (state.session === chat.panelID) return state;
          }
        } catch { signal?.throwIfAborted(); }
      }
      const state = await invoke(chat.panelID, "status", undefined, signal);
      chat.previewURL = state.active ? state.url : null;
      return state;
    }
    function cancel(chat) {
      if (!chat) return;
      chat.job?.abort();
      chat.ready = false;
    }
    async function forget(chat) {
      if (!chat) return;
      cancel(chat);
      shortcuts.delete(chat.id);
      chats.delete(chat.id);
      await ctx.storage.remove(key(chat.id));
    }
    async function plan(chat, job) {
      const { signal } = job;
      const latest = chat.latest;
      await chat.dispatch?.catch(() => {});
      signal.throwIfAborted();
      const [current, history] = await Promise.all([
        readPreview(chat, signal, true), ctx.session.context({ sessionID: chat.id }),
      ]);
      signal.throwIfAborted();
      if (!current.active) { await forget(chat); return; }
      const messages = transcript(history);
      const final = messages.at(-1);
      if (!final || final.role !== "assistant" || final.id !== history.findLast(m => m.type === "assistant")?.id
          || final.id === chat.checkpoint || messages.findLast(m => m.role === "user")?.id !== latest) return;
      if (pairingError(current, chat.profile) || current.measurement?.active ||
          (current.target === "hardware" && !current.device_connected) ||
          current.barrier_generation >= chat.submitted) {
        chat.checkpoint = final.id;
        chat.error = "";
        await persist(chat);
        return;
      }
      const selected = chat.decision;
      if (!selected || selected.turnID !== latest) throw new Error("本轮没有收到完整的前台决定。");
      if (current.mode !== selected.mode || current.control_revision !== selected.controls) return;
      const userText = messages.findLast(m => m.role === "user" && m.id === latest).text;
      const decision = selected.mode === "semantic" ? applyFollowEnding(selected.value, userText) : selected.value;
      chat.lastDecision = decision;
      const send = await previewWriter(chat);
      const writePreview = (action, payload) => send(action, {...payload, expected_controls: selected.controls});
      const completed = history.findLast(m => m.id === final.id).time.completed;
      const timing = { submitted_to_text_ms: chat.firstText === null ? null : chat.firstText - chat.submitted,
        completed_reply_at_ms: completed, first_segment_ms: null, first_frame_ms: null, planner_done_ms: null };
      chat.timing = timing;
      let streamID = randomUUID();
      const generation = Math.max(chat.submitted, 1 + (current.generation || 0), 1 + (current.barrier_generation || 0));
      let queue = Promise.resolve(), steps = 0, terminal = "", hasAxes = false, accepted = false, processing = true;
      let trackLengths = null;
      let failure;
      const active = () => processing && !signal.aborted && chats.get(chat.id) === chat && chat.latest === latest;
      async function checkpoint() {
        if (chats.get(chat.id) !== chat) return;
        chat.checkpoint = final.id;
        await persist(chat);
      }
      function sync(state) {
        if (state.stream_id !== streamID) return;
        if (Number.isFinite(state.accepted_at)) timing.first_segment_ms = Math.round(state.accepted_at * 1000 - completed);
        if (Number.isFinite(state.first_frame_at)) timing.first_frame_ms = Math.round(state.first_frame_at * 1000 - completed);
      }
      function enqueue(action, payload) {
        queue = queue.then(async () => {
          if (!active()) return;
          const reply = await writePreview(action, payload);
          sync(reply);
          if (["segment", "cycle", "cycle_patch"].includes(action) && !accepted) {
            accepted = true;
            chat.timingStream = streamID;
            await checkpoint();
          }
        });
        void queue.catch(error => { failure = error; });
      }
      function receive(item) {
        if (!active()) throw new Error("规划已取消。");
        if (failure) throw failure;
        if (terminal || !item || typeof item !== "object") throw new Error("动作记录顺序无效。");
        const action = item.action;
        if (action === "edit" && !steps && !trackLengths && current.cycling) {
          if (current.host_version >= 4) {
            streamID = current.stream_id;
            enqueue("cycle_patch", { generation, edits: item.edits });
          } else {
            // An already playing v3 host can accept complete lists without being restarted.
            const tracks = structuredClone(current.tracks);
            for (const [name, rows] of Object.entries(item.edits)) {
              rows.forEach((fields, i) => Object.assign(tracks[name][i].settings, fields));
            }
            enqueue("cycle", { stream_id: streamID, generation, tracks });
            enqueue("seal", { stream_id: streamID });
          }
          terminal = "edit";
        } else if (action === "cycle" && !steps && !trackLengths) {
          if (!item.tracks || Object.keys(item.tracks).length !== 4 ||
              !moduleNames.every(name => Array.isArray(item.tracks[name]) && item.tracks[name].length === 1)) {
            throw new Error("循环开始时需包含四个模块各自的第一项。");
          }
          trackLengths = Object.fromEntries(moduleNames.map(name => [name, 1]));
          const payload = { stream_id: streamID, generation, tracks: item.tracks };
          if (item.preserve_modules?.length) {
            if (current.host_version >= 5) payload.preserve_modules = item.preserve_modules;
            else for (const name of item.preserve_modules) payload.tracks[name] = current.tracks[name];
          }
          enqueue("cycle", payload);
        } else if (trackLengths && typeof action === "string" && action.startsWith("append_")) {
          const module = action.slice(7);
          if (!moduleNames.includes(module) || !item.preset || Object.keys(item).length !== 2 || trackLengths[module] >= 16) {
            throw new Error("循环预设无效或超过模块数量上限。");
          }
          enqueue("cycle_append", { stream_id: streamID, generation, module, index: trackLengths[module]++, preset: item.preset });
        } else if (action === "segment" && !trackLengths) {
          if (!item.segment || Object.keys(item).length !== 2 || steps >= 24) throw new Error("动作段无效。");
          enqueue("segment", { stream_id: streamID, generation, seq: steps++, segment: item.segment });
        } else if (action === "axes" && !hasAxes && !steps && !trackLengths && typeof item.l0_only === "boolean" && Object.keys(item).length === 2) {
          hasAxes = true;
          enqueue("config", { l0_only: item.l0_only, generation });
        } else if (Object.keys(item).length === 1 && (steps || trackLengths ? action === "end" : ["keep", "stop"].includes(action))) {
          terminal = action;
        } else throw new Error("动作记录无效。");
      }
      async function transact() {
        try {
          const {planProgram} = await import(pathToFileURL(join(root, "src", "program-planner.mjs")).href);
          await planProgram({decision, current, userText, spokenIntent: final.text,
            model: plannerModel(final.model) || chat.requestModel, signal, emit: receive, plannerURL,
            thinking: selected.thinking});
          timing.planner_done_ms = Date.now() - completed;
          // The final transport packet certifies the complete movement array.
          if (!terminal && (trackLengths || steps)) terminal = "end";
          if (!terminal) throw new Error("规划尚未结束。");
          if (terminal === "end") enqueue("seal", { stream_id: streamID });
          if (terminal === "stop") enqueue("stop", { generation });
          await queue;
          if (active()) { await checkpoint(); chat.error = ""; }
        } catch (error) {
          if (!active()) throw error;
          const live = await readPreview(chat, signal);
          if (live.control_revision === selected.controls && !live.measurement?.active && live.barrier_generation <= generation) throw error;
          await checkpoint();
          chat.error = "";
        } finally {
          processing = false;
          await queue.catch(() => {});
          if (steps || trackLengths) {
            const live = await readPreview(chat);
            sync(live);
            if (live.stream_id === streamID) {
              if (!live.sealed) await writePreview("seal", {stream_id: streamID}).catch(() => {});
              if (!accepted) await checkpoint();
            }
          }
        }
      }
      const task = transact();
      chat.dispatch = task;
      try { await task; } finally { if (chat.dispatch === task) chat.dispatch = null; }
    }
    function schedule(chat) {
      if (!chat?.latest || !chat.ready || chat.job || lifetime.signal.aborted || !chats.has(chat.id)) return;
      chat.ready = false;
      const job = new AbortController();
      chat.job = job;
      void plan(chat, job).catch(error => {
        if (job.signal.aborted) return;
        chat.error = error.message;
        void ctx.session.synthetic({ sessionID: chat.id, description: "模拟动作规划未完成", text: error.message, resume: false }).catch(() => {});
      }).finally(() => {
        if (chat.job === job) chat.job = null;
        schedule(chat);
      });
    }
    // Match only the incoming user draft, never history, tool results or provider messages.
    await ctx.session.hook("prompt", async event => {
      const {sessionID, messageID} = event;
      const previous = shortcuts.get(sessionID);
      if (messageID && isRepositoryPrompt(event)) {
        if (previous?.messageID === messageID) return previous.pending;
        const active = chats.get(sessionID);
        if (active) {
          cancel(active);
          active.latest = active.decision = active.requestID = null;
        }
        const pending = queueCommand({sessionID, prompt: {text: ""}}, messageID);
        shortcuts.set(sessionID, {messageID, pending});
        try { await pending; }
        catch (error) {
          if (shortcuts.get(sessionID)?.pending === pending) shortcuts.delete(sessionID);
          throw error;
        }
        return;
      }
      if (previous) {
        await previous.pending.catch(() => {});
        shortcuts.delete(sessionID);
      }
      const chat = chats.get(sessionID);
      if (!chat) return;
      cancel(chat);
      chat.latest = messageID;
      chat.submitted = Date.now();
      chat.firstText = null;
      chat.keepExplicit = false;
      chat.userText = "";
      chat.decision = null;
      chat.requestID = null;
      chat.lastDecision = null;
      chat.replyContext = "";
      chat.thinking = readThinking(chat.panelID);
      chat.timingStream = null;
      chat.timing = null;
      chat.error = "";
      chat.inputs.add(messageID);
      await chat.thinking;
    });
    function setControls(chat, state) {
      const profile = state.phase === "playing" ? state.current_segment?.l0 : null;
      const legSeconds = (hz, fraction = 1) => typeof hz === "number" && hz > 0 ? Number((0.5 * fraction / hz).toFixed(4)) : null;
      const manual = state.measurement?.active;
      const unavailable = pairingError(state, chat.profile) || state.device_connecting || (state.target === "hardware" &&
        (!state.device_connected || state.device_centering ||
          (state.device_ready === false && !awaitingMotion(state))));
      const snapshot = {
        mode: state.mode, allowed_axes: state.l0_only ? ["L0"] : ["L0", "L1", "L2", "R0", "R1", "R2"],
        target: state.target || "simulator",
        device_connecting: Boolean(state.device_connecting),
        ...(state.target === "hardware" ? {device_connected: state.device_connected,
          device_ready: state.device_ready, device_armed: Boolean(awaitingMotion(state)), port: state.port} : {}),
        playback: state.phase, measurement: manual
          ? {manual: true, automatic_playback_paused: true, axis: state.measurement.axis, position: state.positions[state.measurement.axis]}
          : {manual: false},
        current_vertical_stroke_L0: profile ? {
          lower_endpoint_percent: profile.low * 100, upper_endpoint_percent: profile.high * 100,
          up_hz: profile.up_hz, down_hz: profile.down_hz,
          up_leg_seconds: legSeconds(profile.up_hz), down_leg_seconds: legSeconds(profile.down_hz),
          speed_at_reversal: 0, acceleration_percent_of_normalized_leg_progress: Math.round(profile.accel * 100),
          decelerates_to_zero_before_each_reversal: true,
          deceleration_percent_of_normalized_leg_progress: Math.round(profile.decel * 100),
          up_deceleration_seconds: legSeconds(profile.up_hz, profile.decel),
          down_deceleration_seconds: legSeconds(profile.down_hz, profile.decel),
        } : null,
      };
      chat.mode = state.mode;
      chat.manual = Boolean(manual || unavailable);
      chat.unavailable = Boolean(unavailable);
      chat.armed = Boolean(awaitingMotion(state));
      chat.controls = state.control_revision;
      snapshot.modules = state.current_segment || null;
      snapshot.current_base_radii = state.current_radii || null;
      chat.replyContext = "Current motion controller readings: " + JSON.stringify(snapshot);
    }
    await ctx.session.hook("context", async event => {
      // A prompt hook cannot consume the user turn. The command has already
      // reported its result, including pairing failures before chat activation.
      if (shortcuts.has(event.sessionID)) {
        for (const name of Object.keys(event.tools)) delete event.tools[name];
        return;
      }
      const chat = chats.get(event.sessionID);
      if (!chat) return;
      const turnID = chat.latest;
      const [state, history] = await Promise.all([readPreview(chat), ctx.session.context({sessionID: chat.id})]);
      if (chat.latest !== turnID) return;
      if (!state.active) { await forget(chat); return; }
      if (state.host_version < hostVersion) {
        const migrated = await runPython(python, join(root, "src", "lab.py"), chat.panelID, ["start", "--no-open"]);
        if (migrated.host_version < 6) throw new Error("旧版预览正播放或测量。结束后输入 /osr-motion-lab 可更新。");
        chat.previewURL = migrated.url;
        Object.assign(state, migrated);
      }
      const latestUser = history.findLast(message => message.type === "user" && message.id === turnID);
      chat.userText = latestUser?.text || "";
      chat.keepExplicit = requestsUnchangedPlayback(chat.userText);
      for (const name of Object.keys(event.tools)) delete event.tools[name];
      setControls(chat, state);


    });
    await ctx.session.hook("http.request", async event => {
      const chat = chats.get(event.sessionID);
      if (event.kind !== "primary" || !chat?.latest || event.model?.providerID !== "local") return;
      const url = new URL(event.request.url);
      if (!loopbackHosts.includes(url.hostname) || !url.pathname.endsWith("/chat/completions")) return;
      const turnID = chat.latest;
      const [body, current, thinking] = await Promise.all([event.request.clone().json(),
        chat.previewURL ? readPreview(chat) : null, chat.thinking]);
      if (current && !current.active) return;
      if (current && chat.latest === turnID) setControls(chat, current);
      if (chat.latest !== turnID) return;
      chat.requestModel = body.model;
      // Include the simulator contract alongside the configured agent's instructions.
      const system = body.messages?.find(message => message.role === "system");
      const activeMode = modePolicy[chat.mode];
      const contract = [decisionGuide, activeMode, chat.unavailable ?
        "The device is not ready. Use the reported connection and calibration state. Keep automatic playback paused." : chat.armed ?
        "The paired device is connected and waiting for the first motion request. Plan motion only when requested. Keep it stationary during questions and ordinary chat." : chat.manual &&
        "Manual measurement is active. Answer the user in this mode and keep automatic playback paused."].filter(Boolean).join("\n");
      if (system && typeof system.content === "string") system.content += "\n\n" + contract;
      else if (system && Array.isArray(system.content)) system.content.push({type: "text", text: contract});
      else body.messages.unshift({role: "system", content: contract});
      // The changing readings belong to this turn. Keeping the system prefix stable
      // also lets a local provider reuse its prompt cache between consecutive turns.
      const user = body.messages.findLast(message => message.role === "user");
      const userText = typeof user?.content === "string" ? user.content :
        (Array.isArray(user?.content) ? user.content.filter(part => part.type === "text").map(part => part.text).join("\n") : "");
      if (user && chat.replyContext) {
        const note = "<simulator_readings>" + chat.replyContext + "</simulator_readings>\n\n";
        if (typeof user.content === "string") user.content = note + user.content;
        else if (Array.isArray(user.content)) user.content.unshift({type: "text", text: note});
      }
      delete body.tools;
      delete body.tool_choice;
      delete body.parallel_tool_calls;
      const stops = typeof body.stop === "string" ? [body.stop] : body.stop || [];
      body.stop = [...new Set([...stops, "<execute", "<tool_call", "<function_call>"])];
      configureThinking(body, thinking);
      const headers = new Headers(event.request.headers);
      body.response_format = structuredClone(turnFormat);
      const original = chat.userText || userText;
      if (chat.mode === "semantic") {
        body.temperature = 0;
        const schema = body.response_format.json_schema.schema;
        schema.properties = {intent: values(...semanticIntents), reply: schema.properties.reply,
          ending: {type: "string"}, scope: schema.properties.scope};
        schema.required = Object.keys(schema.properties);
      }
      const holding = chat.keepExplicit || requestsUnchangedPlayback(original);
      const readoutScope = chat.manual ? "current" : scopeForReadout(original, holding);
      if (readoutScope) body.response_format.json_schema.schema.properties.scope = values(readoutScope);
      if (chat.manual || holding) {
        body.response_format.json_schema.schema.properties.intent = values("keep");
      }
      chat.requestID = randomUUID();
      chat.decision = null;
      headers.set("x-osr-motion-turn", turnID);
      headers.set("x-osr-motion-request", chat.requestID);
      headers.set("x-osr-motion-thinking", thinking ? "1" : "0");
      headers.delete("content-length");
      event.request = new Request(event.request, { headers, body: JSON.stringify(body) });
    });
    await ctx.session.hook("http.response", async event => {
      const chat = chats.get(event.sessionID);
      const turnID = event.request.headers.get("x-osr-motion-turn");
      if (event.kind !== "primary" || !turnID || !chat) return;
      const requestID = event.request.headers.get("x-osr-motion-request");
      const thinking = event.request.headers.get("x-osr-motion-thinking") === "1";
      const mode = chat.mode;
      const controls = chat.controls;
      const {unpackTurnResponse} = await import(pathToFileURL(join(root, "src", "turn-response.mjs")).href);
      event.response = await unpackTurnResponse(event.response, {thinking, onDecision(value) {
        if (chats.get(chat.id) === chat && chat.latest === turnID && chat.requestID === requestID) {
          chat.decision = {turnID, mode, controls, value, thinking};
        }
      }});
    });
    const types = ["session.text.delta", "session.inbox.cancelled", "session.execution.started",
      "session.execution.interrupted", "session.execution.failed", "session.execution.succeeded", "session.deleted"];
    async function watch() {
      for await (const event of ctx.event.subscribe({ types, signal: lifetime.signal })) {
        const chat = chats.get(event.data?.sessionID);
        if (!chat) continue;
        switch (event.type) {
          case "session.text.delta":
            if (chat.submitted && chat.firstText === null && String(event.data.delta || "").trim()) chat.firstText = Date.now();
            break;
          case "session.inbox.cancelled":
            chat.excluded.add(event.data.inboxID);
            chat.inputs.delete(event.data.inboxID);
            await persist(chat);
            break;
          case "session.execution.started":
            cancel(chat);
            break;
          case "session.execution.succeeded":
            chat.ready = true;
            chat.inputs.clear();
            schedule(chat);
            break;
          case "session.deleted":
            await forget(chat);
            if (!owner) void invoke(chat.panelID, "close").catch(() => {});
            break;
          default:
            cancel(chat);
            for (const id of chat.inputs) chat.excluded.add(id);
            chat.inputs.clear();
            await persist(chat);
        }
      }
    }
    void watch().catch(error => { if (!lifetime.signal.aborted) console.error("Motion lab events:", error.message); });
    async function execute({ sessionID: id, prompt }, shortcutID) {
      const input = prompt.text.trim();
      const tokens = input ? input.split(/\s+/) : [];
      const tell = (description, text = description) => ctx.session.synthetic({ sessionID: id, description, text, resume: false });
      if (input === "--help" || input === "-h") {
        await tell("动作模拟器用法", "/osr-motion-lab 打开模拟器。/osr-motion-lab --hardware --mm-total <实测行程毫米数> 连接六轴真机并打开测量模式（可用 --port COMx 指定端口）。--centered 仅用于已确认全部轴在中位的设备。--semantic 跟随语义，--free 自由选择，--l0-only 仅 L0，--all 全部轴。--demo 播放示例，--stop 暂停保位，--status 查看状态，--close 关闭并释放设备。");
        return;
      }
      const chat = chats.get(id);
      const panelID = panelFor(id);
      if (input === "--close" || input === "--stop") {
        for (const attached of chats.values()) {
          if (attached.panelID !== panelID) continue;
          cancel(attached);
          attached.latest = null;
        }
      }
      if (input === "--close") {
        await forget(chat);
        await invoke(panelID, "close");
        await tell("动作模拟器已关闭");
        return;
      }
      const current = await invoke(panelID, "status");
      if (input === "--status") {
        if (!current.active) { await forget(chat); await tell("本聊天的模拟器未启动"); return; }
        const timing = chat?.timing;
        if (timing && current.stream_id && chat.timingStream === current.stream_id && Number.isFinite(current.first_frame_at)) {
          timing.first_frame_ms = Math.round(current.first_frame_at * 1000 - timing.completed_reply_at_ms);
        }
        const values = [["发送到首字", timing?.submitted_to_text_ms], ["回复完成到首段", timing?.first_segment_ms],
          [current.target === "hardware" && current.port !== "SIM" ? "回复完成到串口首帧" : "回复完成到模拟首帧", timing?.first_frame_ms], ["回复完成到规划完成", timing?.planner_done_ms]];
        const details = values.filter(([, ms]) => Number.isFinite(ms)).map(([name, ms]) => name + " " + (ms / 1000).toFixed(2) + " 秒");
        const decision = chat?.lastDecision;
        if (decision) {
          const choices = {follow: "采纳", partial: "部分采纳", independent: "另选", keep: "维持"};
          details.push("前台决定 " + choices[decision.choice] + " (" + decision.operation + ")");
          if (["partial", "independent"].includes(decision.choice) && decision.instruction) details.push("采用意图 " + decision.instruction);
        }
        if (chat?.error) details.push(chat.error);
        const issue = pairingError(current, chat?.profile ?? owner?.profile);
        await tell("动作模拟器状态", [panelVersion(current), issue ? "配对未完成 · " + issue : targetLabel(current),
          current.mode === "free" ? "自由选择" : "跟随语义", current.l0_only ? "仅 L0" : "六轴",
          current.measurement?.active ? "手动测量中" : current.cycling ? "各模块循环中" : current.phase,
          ...details, current.url].filter(Boolean).join(" · "));
        return;
      }
      if (input === "--stop") {
        if (current.active) await invoke(panelID, "stop");
        await tell(current.target === "hardware" ? "动作已暂停 · 保持最后指令位置" : "模拟动作已暂停");
        return;
      }
      const options = parseStartOptions(tokens);
      const profile = !tokens.length ? deviceProfile || "" : options.hardware ? "" : owner?.profile || chat?.profile || "";
      let state = current;
      if (!current.active || current.host_version < hostVersion || options.hardware || !tokens.length) {
        const launch = !tokens.length || (owner && !options.hardware);
        const args = launch ? ["launch"] : ["start", "--open", ...options.launch];
        if (launch && profile) {
          if (!validProfileName(profile)) {
            throw new Error("OSR_LAB_PROFILE 需要已配对的本机配置名，限 1–250 个英文字母、数字、下划线和连字符，不能以连字符开头。");
          }
          args.push("--profile", profile);
        }
        state = await runPython(python, join(root, "src", "lab.py"), panelID, args);
      }
      if (state.host_version < 6) throw new Error("这个预览仍在运行旧版动作或手动测量。结束后再输入 /osr-motion-lab 更新。");
      if (state.panel_ready === false) throw new Error("面板资源检查失败，请使用完整的技能目录。" + state.panel_error);
      if (!tokens.length && (!state.active || !state.panel_ready || state.session !== panelID || !state.url)) {
        throw new Error("未能确认本聊天的 Motion Lab 面板，请重试。");
      }
      const needsLink = state.browser_opened === false;
      const issue = pairingError(state, profile);
      if (issue) {
        if (chat) {
          cancel(chat);
          chat.latest = null;
          chat.profile = profile;
          await persist(chat);
        }
        await tell("配对未完成", ["配对未完成", issue, "动作编排已暂停。请检查连接和本机配置后重试。", state.url]
          .filter(Boolean).join(" · "));
        return;
      }
      if (!chats.has(id) || !current.active) {
        cancel(chat);
        const previous = shortcutID ? [] : transcript(await ctx.session.context({ sessionID: id }));
        // An empty local request loads the model while the user opens the preview.
        const recentModel = previous.findLast(message => message.model)?.model;
        const model = plannerModel(recentModel);
        if (tokens.length && model) void fetch(plannerURL, { method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [], stream: false }),
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(90000)]),
        }).then(reply => reply.arrayBuffer()).catch(() => {});
        const attached = create(id, { profile, checkpoint: shortcutID || previous.at(-1)?.id || "" });
        await persist(attached);
      } else if (chat.profile !== profile) {
        chat.profile = profile;
        await persist(chat);
      }
      chats.get(id).previewURL = state.url;
      const {config, demo} = options;
      if (Object.keys(config).length || demo) {
        const attached = chats.get(id);
        cancel(attached);
        attached.latest = null;
        if (Object.keys(config).length) state = await invoke(panelID, "config", config);
        if (demo) state = await invoke(panelID, "demo");
      }
      await tell("OSR 六轴控制面板", [
        panelVersion(state), targetLabel(state),
        state.mode === "free" ? "自由选择" : "跟随语义", state.l0_only ? "仅 L0" : "六轴",
        needsLink ? "浏览器未自动打开，请点击链接" : "", state.url,
        state.target !== "hardware" ? "可在 OSR 设备面板连接真机。" :
          !state.device_connected ? "请在面板重新连接设备。" :
          state.measurement?.active ? "请在面板确认回中并完成校准。" : "可在此聊天直接发送下一句话。",
      ].filter(Boolean).join(" · "));
    }
    async function queueCommand(input, shortcutID) {
      const id = panelFor(input.sessionID);
      const pending = Promise.resolve(commands.get(id)).catch(() => {}).then(() => execute(input, shortcutID));
      commands.set(id, pending);
      try { await pending; } finally { if (commands.get(id) === pending) commands.delete(id); }
    }
    await ctx.command.transform(editor => editor.add({
      name: commandName, description: "打开 OSR 六轴控制面板，模拟或连接真机",
      execute: input => queueCommand(input),
    }));
    return () => {
      lifetime.abort();
      for (const chat of chats.values()) cancel(chat);
    };
  },
};
