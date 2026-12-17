import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import adapter from "../.opencode/plugins/osr-motion-lab.js";
import { writeThinking } from "../src/thinking.mjs";

const url = "https://github.com/LexZeon/osr-agent-skills";
const sessionID = "test-thread";
const sharedOwner = {profile: "bench_A-2", session: "panel-1234567890abcdef12345678"};

async function fixture(t, active = false, {profile, owner, subscribe = () => [], entries} = {}) {
  const root = await mkdtemp(join(tmpdir(), "motion lab link "));
  const env = {
    OSR_LAB_PACKAGE: root, LOCALAPPDATA: root, OSR_LAB_PLANNER_MODEL: "test-only",
    OSR_LAB_PROFILE: profile ?? "",
    OSR_LAB_PYTHON: process.platform === "win32" ? "python" : "python3",
    OSR_LAB_PLANNER_URL: "http://localhost:11434/api/chat",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  if (profile === undefined) delete process.env.OSR_LAB_PROFILE;
  let dispose;
  t.after(async () => {
    dispose?.();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, {recursive: true, force: true});
  });
  // The adapter spawns only this recording CLI. It has no browser, network or device code.
  if (owner) {
    await mkdir(join(root, "osr-motion-lab"));
    await writeFile(join(root, "osr-motion-lab", "owner.json"), JSON.stringify(owner));
  }
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "lab.py"), `
import json, pathlib, sys
record = pathlib.Path(__file__).with_name("calls")
with record.open("a") as f:
    print(json.dumps(sys.argv[1:]), file=f)
assert sys.argv[1] == "--session" and sys.argv[2] in ("test-thread", "${sharedOwner.session}")
assert sys.argv[3:] in (["status"], ["stop"], ["close"], ["launch"], ["launch", "--profile", "bench_A-2"])
armed = len(sys.argv) == 6 or sys.argv[2] == "${sharedOwner.session}"
live = ${active ? "True" : "False"} or armed
if sys.argv[3] == "status" and not live:
    print('{"active":false}')
else:
    print(json.dumps(dict(active=True, host_version=19, session=sys.argv[2],
        target="hardware" if live else "simulator", mode="free" if live and not armed else "semantic",
        device_profile="bench_A-2" if armed else None, device_connected=live,
        device_ready=live and not armed, device_armed=armed, port="COM3" if live else None,
        l0_only=live and not armed, cycling=live and not armed, panel_ready=True, panel_open=True,
        url="http://127.0.0.1:12345/")))
`);
  const hooks = {}, replies = [], stored = [], removed = [], contexts = [];
  const records = new Map();
  const history = [{type: "user", id: "historical", text: url}];
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected model request"); });
  let command;
  dispose = await adapter.setup({
    storage: {
      scan: async () => ({entries: entries ?? (active ? [{key: "lab/" + sessionID, value: {}}] : [])}),
      set: async (key, value) => { stored.push(key); records.set(key, value); },
      remove: async key => { removed.push(key); records.delete(key); },
    },
    event: {subscribe},
    command: {transform: async register => register({add: item => { command = item; }})},
    session: {
      hook: async (name, fn) => { hooks[name] = fn; },
      synthetic: async message => replies.push(message),
      context: async ({sessionID}) => { contexts.push(sessionID); return history; },
    },
  });
  const calls = async () => (await readFile(join(root, "src", "calls"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line));
  return {hooks, replies, stored, calls, fetch, command, root, history, records, removed, contexts};
}

for (const active of [false, true]) {
  test("a bare repo link launches once in " + (active ? "a playing chat" : "a new chat"), async t => {
    const {hooks, replies, stored, calls, fetch} = await fixture(t, active);
    if (active) await hooks.prompt({sessionID, messageID: "older", prompt: {text: "Hello"}});
    const event = {sessionID, messageID: "link", prompt: {text: active ? url + ".git/" : url}};
    await Promise.all([hooks.prompt(event), hooks.prompt(event)]);
    const tools = {shell: {}};
    await hooks.context({sessionID, tools});
    assert.deepEqual(tools, {});
    const request = new Request("http://localhost/v1/chat/completions", {method: "POST", body: "{}"});
    const next = {kind: "primary", model: {providerID: "local"}, sessionID, request};
    await hooks["http.request"](next);
    assert.equal(next.request, request, "no motion decision for a launch");
    assert.deepEqual(await calls(), [["--session", sessionID, "status"], ["--session", sessionID, "launch"]]);
    assert.deepEqual(stored, active ? [] : ["lab/" + sessionID]);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].resume, false);
    assert.ok(replies[0].text.includes("http://127.0.0.1:12345/"));
    if (active) assert.match(replies[0].text, /COM3.*自由选择.*仅 L0/);
    assert.equal(fetch.mock.callCount(), 0);
  });
}

test("short use requests accept either order and reuse the launcher without warming the planner", async t => {
  const {hooks, replies, calls, fetch} = await fixture(t, true);
  const prompts = [
    "使用这个 skills：" + url, url + "\r\n使用这个skill。", "使用这个技能\n" + url + ".git/",
    "Use this skill, " + url + "!", url + "   USE THIS SKILLS", url + "，use it！",
  ];
  for (const [i, text] of prompts.entries()) {
    const message = {sessionID, messageID: String(i), prompt: {text}};
    await Promise.all([hooks.prompt(message), hooks.prompt(message)]);
    await hooks.prompt(message);
    await hooks.prompt({sessionID, messageID: "hello-" + i, prompt: {text: "你好"}});
  }
  assert.deepEqual((await calls()).map(row => row.slice(2)), prompts.flatMap(() => [["status"], ["launch"]]));
  assert.equal(replies.length, prompts.length);
  assert.equal(fetch.mock.callCount(), 0);
});

test("questions, code, other URLs, attachments and non-user data do not launch", async t => {
  const {hooks, replies, calls} = await fixture(t);
  for (const text of ["What is " + url, url + " 解释一下", url + "?q=x", url + "/issues",
    url + "\n--hardware", "`" + url + "`", "https://github.com/other/osr-agent-skills",
    "使用这个技能？" + url, url + " use it?", "use it " + url + "?ref=x",
    url + " 使用这个技能 --profile bench_A-2", "使用这个 skill：" + url + "/issues",
    "使用这个 skill " + url + "\n" + url, "use it " + url + " use it", "use it `" + url + "`",
    "```text\n" + url + "\n使用这个技能\n```", "Can I use this skill " + url]) {
    await hooks.prompt({sessionID, messageID: text, prompt: {text}});
  }
  for (const field of ["files", "attachments", "agents", "skills"]) {
    await hooks.prompt({sessionID, messageID: field, prompt: {text: url, [field]: [{}]}});
    await hooks.prompt({sessionID, messageID: field, prompt: {text: url + " use it"}, [field]: [{}]});
  }
  for (const role of ["tool", "system", "assistant"]) {
    await hooks.prompt({sessionID, messageID: role, role, prompt: {text: url}});
    await hooks.prompt({sessionID, messageID: role, metadata: {source: role}, prompt: {text: url}});
  }
  await hooks.context({sessionID, tools: {}, messages: [{role: "user", content: url}]});
  await assert.rejects(calls(), {code: "ENOENT"});
  assert.deepEqual(replies, []);
});

test("a failed launch cannot produce a success receipt or activate the planner", async t => {
  const {hooks, root, replies, stored} = await fixture(t);
  await writeFile(join(root, "src", "lab.py"), 'print(\'{"active":false}\')\n');
  await assert.rejects(hooks.prompt({sessionID, messageID: "failed", prompt: {text: url}}));
  assert.deepEqual(replies, []);
  assert.deepEqual(stored, []);
});

test("the .git and slash forms and the bare command share the same launcher", async t => {
  const {hooks, command, calls} = await fixture(t, true);
  await hooks.prompt({sessionID, messageID: "git", prompt: {text: url + ".git"}});
  await hooks.prompt({sessionID, messageID: "slash", prompt: {text: url + "/"}});
  await command.execute({sessionID, prompt: {text: ""}});
  assert.deepEqual((await calls()).map(row => row.slice(2)),
    [["status"], ["launch"], ["status"], ["launch"], ["status"], ["launch"]]);
});

test("a local profile selects the paired host for both link and bare command without starting motion", async t => {
  const {hooks, command, calls, replies, fetch} = await fixture(t, false, {profile: " bench_A-2 "});
  await hooks.prompt({sessionID, messageID: "link", prompt: {text: url}});
  await command.execute({sessionID, prompt: {text: ""}});
  assert.deepEqual((await calls()).map(row => row.slice(2)), [
    ["status"], ["launch", "--profile", "bench_A-2"], ["status"], ["launch", "--profile", "bench_A-2"],
  ]);
  for (const reply of replies) {
    assert.match(reply.text, /v0\.12\.5.*真机已连接 · 等待第一条动作指令.*COM3.*六轴/);
    assert.doesNotMatch(reply.text, /待校准|测量中/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("malformed local profile names never reach launch", async t => {
  const {hooks, calls, replies} = await fixture(t, false, {profile: "--hardware"});
  await assert.rejects(hooks.prompt({sessionID, messageID: "link", prompt: {text: url}}), /OSR_LAB_PROFILE/);
  assert.deepEqual(await calls(), [["--session", sessionID, "status"]]);
  assert.deepEqual(replies, []);
});

test("only explicitly attached chats share a panel and deleting a chat never closes it", async t => {
  let sendDeletion;
  const subscribe = async function* () {
    yield await new Promise(resolve => { sendDeletion = resolve; });
  };
  const {hooks, command, calls, records, replies, fetch, removed} = await fixture(t, false, {
    owner: sharedOwner, subscribe, profile: sharedOwner.profile, entries: [
      {key: "lab/legacy", value: {profile: sharedOwner.profile}},
      {key: "lab/another", value: {profile: "other", sharedSession: sharedOwner.session}},
      {key: "lab/previous", value: {profile: sharedOwner.profile, sharedSession: "panel-aaaaaaaaaaaaaaaaaaaaaaaa"}},
    ],
  });
  const ordinaryTurn = async id => {
    const tools = {shell: {}};
    await hooks.prompt({sessionID: id, messageID: "message", prompt: {text: "Hello"}});
    await hooks.context({sessionID: id, tools});
    assert.deepEqual(tools, {shell: {}});
  };
  for (const id of ["unrelated", "legacy", "another", "previous"]) await ordinaryTurn(id);
  await assert.rejects(calls(), {code: "ENOENT"});
  await hooks.prompt({sessionID, messageID: "link", prompt: {text: url}});
  await command.execute({sessionID: "chat-two", prompt: {text: ""}});
  assert.deepEqual([...records.keys()], ["lab/" + sessionID, "lab/chat-two"]);
  sendDeletion({type: "session.deleted", data: {sessionID}});
  for (let i = 0; i < 100 && !removed.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(removed, ["lab/" + sessionID]);
  await ordinaryTurn(sessionID);
  await command.execute({sessionID: "chat-two", prompt: {text: "--status"}});
  await command.execute({sessionID: "chat-two", prompt: {text: "--stop"}});
  assert.equal(replies.at(-1).sessionID, "chat-two");
  assert.ok(replies.some(reply => reply.sessionID === sessionID));
  assert.deepEqual([...records.keys()], ["lab/chat-two"]);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(await calls(), [
    ["status"], ["launch", "--profile", sharedOwner.profile],
    ["status"], ["launch", "--profile", sharedOwner.profile],
    ["status"], ["status"], ["stop"],
  ].map(args => ["--session", sharedOwner.session, ...args]));
});

test("a restored owner chat reads only its matching shared panel", async t => {
  const {hooks, calls, contexts} = await fixture(t, false, {owner: sharedOwner, entries: [
    {key: "lab/" + sessionID, value: {profile: sharedOwner.profile, sharedSession: sharedOwner.session}},
  ]});
  await hooks.prompt({sessionID, messageID: "next", prompt: {text: "当前状态？"}});
  const tools = {shell: {}};
  await hooks.context({sessionID, tools});
  assert.deepEqual(tools, {});
  assert.deepEqual(await calls(), [["--session", sharedOwner.session, "status"]]);
  assert.deepEqual(contexts, [sessionID]);
});

for (const profile of ["", "bench_A-2"]) {
  test("an explicit " + (profile ? "different" : "empty") + " profile keeps independent chats", async t => {
    const {hooks, calls} = await fixture(t, false, {owner: {...sharedOwner, profile: "owner"}, profile});
    await hooks.prompt({sessionID, messageID: "link", prompt: {text: url}});
    assert.deepEqual(await calls(), [
      ["--session", sessionID, "status"],
      ["--session", sessionID, "launch", ...(profile ? ["--profile", profile] : [])],
    ]);
  });
}

test("a pairing failure or unexpected simulator never arms the planner", async t => {
  const {hooks, root, replies, stored, fetch} = await fixture(t, false, {profile: "bench_A-2"});
  for (const [id, status] of Object.entries({
    failed: {profile_error: "USB mismatch"},
    fallback: {target: "simulator"},
    different: {target: "hardware", port: "COM3", device_connected: true, device_profile: "other"},
  })) {
    const result = {active: true, host_version: 19, session: sessionID, panel_ready: true,
      url: "http://127.0.0.1:12345/", ...status};
    await writeFile(join(root, "src", "lab.py"), "print(" + JSON.stringify(JSON.stringify(result)) + ")");
    await hooks.prompt({sessionID, messageID: id, prompt: {text: url}});
    assert.match(replies.at(-1).text, /配对未完成.*动作编排已暂停.*127\.0\.0\.1/);
    const launchTools = {shell: {}};
    await hooks.context({sessionID, tools: launchTools});
    assert.deepEqual(launchTools, {});
    await hooks.prompt({sessionID, messageID: "next-" + id, prompt: {text: "开始循环"}});
    const tools = {shell: {}};
    await hooks.context({sessionID, tools});
    assert.deepEqual(tools, {shell: {}});
  }
  assert.deepEqual(stored, []);
  assert.equal(fetch.mock.callCount(), 0);
});

test("disconnect, pairing errors, centering and measurement all keep automatic playback paused", async t => {
  const {hooks, fetch, calls} = await fixture(t, false, {profile: "bench_A-2"});
  await hooks.prompt({sessionID, messageID: "link", prompt: {text: url}});
  for (const [key, change] of Object.entries({
    lost: {target: "simulator", device_profile: null, device_connected: false},
    error: {profile_error: "USB mismatch"},
    manual: {measurement: {active: true, axis: "L0"}, positions: {L0: 5000}},
    centering: {device_centering: true},
    calibration: {device_armed: false},
  })) {
    fetch.mock.mockImplementation(async () => Response.json({
      active: true, host_version: 19, session: sessionID, target: "hardware", mode: "semantic",
      device_profile: "bench_A-2", device_connected: true, device_ready: false, device_armed: true,
      port: "COM3", ...change,
    }));
    const text = "请开始循环";
    await hooks.prompt({sessionID, messageID: key, prompt: {text}});
    await hooks.context({sessionID, tools: {}});
    const event = {kind: "primary", sessionID, model: {providerID: "local"},
      request: new Request("http://localhost/v1/chat/completions", {method: "POST",
        body: JSON.stringify({messages: [{role: "user", content: text}]})})};
    await hooks["http.request"](event);
    const body = await event.request.json();
    assert.deepEqual(body.response_format.json_schema.schema.properties.intent.enum, ["keep"], key);
  }
  assert.deepEqual((await calls()).map(row => row.slice(2)), [["status"], ["launch", "--profile", "bench_A-2"]]);
});

for (const shared of [false, true]) test(
  "the first request reaches the four-module planner after the spoken reply " + (shared ? "(shared)" : "(independent)"),
  async t => {
  let finish;
  const subscribe = async function* () {
    yield await new Promise(resolve => { finish = resolve; });
  };
  const panelID = shared ? sharedOwner.session : sessionID;
  const {hooks, history, root, calls, fetch, replies, records, contexts} = await fixture(t, false, {
    subscribe, ...(shared ? {owner: sharedOwner} : {profile: "bench_A-2"}),
  });
  if (shared) await writeThinking(panelID, true);
  for (const file of ["turn-response.mjs", "program-planner.mjs"]) {
    const source = new URL("../src/" + file, import.meta.url);
    await writeFile(join(root, "src", file), "export * from " + JSON.stringify(source.href));
  }
  const urlBase = "http://127.0.0.1:12345";
  const sessionDir = join(root, "osr-motion-lab", createHash("sha256").update(panelID).digest("hex").slice(0, 32));
  await mkdir(sessionDir, {recursive: true});
  await writeFile(join(sessionDir, "preview.json"), JSON.stringify({session: panelID, key: "test", url: urlBase}));
  const state = {
    active: true, session: panelID, host_version: 19, target: "hardware", mode: shared ? "free" : "semantic",
    device_profile: "bench_A-2", device_connected: true, device_ready: false, device_armed: true, port: "COM3",
    control_revision: 1, barrier_generation: 0, l0_only: false, measurement: {active: false},
  };
  const settings = {
    l0: {low: 0.49, high: 0.51, up_hz: 0.2, down_hz: 0.2, accel: 0.3, decel: 0.3},
    move: {x: 0.01, y: 0.01, hz: 0.2, dir: 1},
    tilt: {x: 0.01, y: 0.01, hz: 0.2, dir: 1, link: "independent"},
    twist: {amp: 0.01, hz: 0.2, dir: 1, link: "independent"},
  };
  const tracks = Object.fromEntries(Object.entries(settings).map(([name, values]) =>
    [name, {duration_s: 2, settings: values}]));
  const writes = [], plans = [];
  fetch.mock.mockImplementation(async (input, options) => {
    const path = new URL(input).pathname;
    if (path === "/api/chat") {
      plans.push(JSON.parse(options.body));
      const content = JSON.stringify({first: {action: "cycle", tracks}, more: []});
      return new Response(JSON.stringify({message: {content}, done: true}) + "\n");
    }
    if (options.method === "POST") {
      const data = JSON.parse(options.body);
      writes.push({path, data});
      if (path === "/api/cycle") state.stream_id = data.stream_id;
      if (path === "/api/seal") state.sealed = true;
    }
    return Response.json(state);
  });
  await hooks.prompt({sessionID, messageID: "link", prompt: {text: "使用这个技能 " + url}});
  const text = "请让六轴小幅循环";
  const reply = "好，开始小幅循环。";
  history.push({type: "user", id: "natural", text});
  await hooks.prompt({sessionID, messageID: "natural", prompt: {text}});
  await hooks.context({sessionID, tools: {}});
  const event = {kind: "primary", sessionID, model: {providerID: "local"},
    request: new Request("http://localhost/v1/chat/completions", {method: "POST",
      body: JSON.stringify({messages: [{role: "system", content: "Custom persona."}, {role: "user", content: text}]})})};
  await hooks["http.request"](event);
  const body = await event.request.clone().json();
  assert.match(body.messages[0].content, /Custom persona\./);
  assert.equal(body.reasoning_effort, shared ? "medium" : "none");
  if (shared) {
    const intents = body.response_format.json_schema.schema.properties.intent.enum;
    for (const choice of ["follow_cycle", "partial_cycle", "independent_cycle", "keep"]) {
      assert.ok(intents.includes(choice), choice);
    }
  }
  assert.ok(body.response_format.json_schema.schema.properties.intent.enum.includes("follow_cycle"));
  assert.match(body.messages.at(-1).content, /"device_armed":true/);
  event.response = Response.json({choices: [{index: 0, finish_reason: "stop", message: {
    role: "assistant", content: JSON.stringify({reply, ending: "", intent: "follow_cycle", scope: "current"}),
  }}]});
  await hooks["http.response"](event);
  assert.equal((await event.response.json()).choices[0].message.content, reply);
  assert.deepEqual([plans, writes], [[], []]);
  history.push({type: "assistant", id: "spoken", finish: "stop", time: {completed: Date.now()},
    content: [{type: "text", text: reply}]});
  finish({type: "session.execution.succeeded", data: {sessionID}});
  for (let i = 0; i < 200 && !state.sealed && replies.length === 1; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(replies.length, 1, replies[1]?.text);
  assert.equal(replies[0].sessionID, sessionID);
  assert.deepEqual([...records.keys()], ["lab/" + sessionID]);
  assert.equal(records.get("lab/" + sessionID).sharedSession, shared ? panelID : undefined);
  assert.ok(contexts.length >= 2 && contexts.every(id => id === sessionID));
  assert.equal(plans.length, 1);
  assert.equal(plans[0].think, shared);
  assert.equal(JSON.parse(plans[0].messages.at(-1).content).instruction, text);
  assert.deepEqual(writes.map(item => item.path), ["/api/cycle", "/api/seal"]);
  assert.deepEqual(Object.keys(writes[0].data.tracks), Object.keys(settings));
  assert.equal(writes[0].data.stream_id, writes[1].data.stream_id);
  assert.ok((await calls()).every(row => row[1] === panelID));
  assert.deepEqual((await calls()).map(row => row.slice(2)), [["status"], ["launch", "--profile", "bench_A-2"]]);
});
