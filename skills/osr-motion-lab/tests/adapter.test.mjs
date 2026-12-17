import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import adapter, { applyFollowEnding, parseStartOptions } from "../.opencode/plugins/osr-motion-lab.js";

test("hardware launch options keep connection flags separate from motion controls", () => {
  assert.deepEqual(parseStartOptions(["--hardware", "--port", "SIM", "--mm-total", "65", "--free", "--all"]), {
    hardware: true, launch: ["--hardware", "--port", "SIM", "--mm-total", "65"],
    config: { mode: "free", l0_only: false }, demo: false,
  });
  assert.deepEqual(parseStartOptions(["--semantic", "--demo"]), {
    hardware: false, launch: [], config: { mode: "semantic" }, demo: true,
  });
  for (const tokens of [["--port", "COM3"], ["--hardware", "--port"],
    ["--hardware", "--mm-total", "-1"], ["--hardware", "--mm-total", "Infinity"],
    ["--hardware", "--free", "--semantic"], ["--hardware", "--hardware"]]) {
    assert.throws(() => parseStartOptions(tokens));
  }
});
import { writeThinking } from "../src/thinking.mjs";

test("follow playback uses a whole-program ending grounded in the current message", () => {
  const decision = {choice: "follow", scope: "current", operation: "once", instruction: ""};
  for (const text of ["dance!", "jump", "跳舞吧", "每档4秒", "每3秒换", "Use a 4-second preset and repeat"]) {
    assert.equal(applyFollowEnding({...decision, ending: ""}, text).operation, "cycle", text);
  }
  for (const [text, ending] of [
    ["先做A三秒，再做B两秒然后停", "然后停"], ["做三秒钟X", "三秒钟"], ["重复3次后结束", "3次"],
    ["solo tres segundos", "tres segundos"], ["twenty seconds", "twenty seconds"],
    ["Play until the song ends", "until the song ends"], ["just once", "once"],
  ]) {
    assert.equal(applyFollowEnding({...decision, operation: "cycle", ending}, text).operation, "once", text);
  }
  assert.throws(() => applyFollowEnding({...decision, ending: "five seconds"}, "one minute"), /verified/);
  assert.throws(() => applyFollowEnding(decision, "one minute"), /boundary/);
  for (const operation of ["keep", "stop", "edit"]) {
    assert.equal(applyFollowEnding({...decision, operation, ending: ""}, "current").operation, operation);
  }
});

test("the planner endpoint must stay on loopback", async t => {
  const previous = process.env.OSR_LAB_PLANNER_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.OSR_LAB_PLANNER_URL;
    else process.env.OSR_LAB_PLANNER_URL = previous;
  });
  for (const url of ["https://planner.example/api/chat", "file://localhost/api/chat"]) {
    process.env.OSR_LAB_PLANNER_URL = url;
    await assert.rejects(() => adapter.setup({}), /OSR_LAB_PLANNER_URL/);
  }
});

async function fixture(t) {
  const previous = process.env.LOCALAPPDATA;
  const temporaryProfile = await mkdtemp(join(tmpdir(), "osr-think-adapter-"));
  process.env.LOCALAPPDATA = temporaryProfile;
  t.after(async () => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    await rm(temporaryProfile, {recursive: true, force: true});
  });
  const hooks = new Map();
  const dispose = await adapter.setup({
    storage: {scan: async () => ({entries: [{key: "lab/simulator", value: {}}]})},
    event: {subscribe: () => []},
    command: {transform: async () => {}},
    session: {hook: async (name, callback) => hooks.set(name, callback)},
  });
  t.after(dispose);
  await hooks.get("prompt")({sessionID: "simulator", messageID: "turn-1"});
  return hooks;
}

function request(sessionID, host = "localhost") {
  return {kind: "primary", sessionID, model: {providerID: "local"},
    request: new Request("http://" + host + "/v1/chat/completions", {method: "POST",
      body: JSON.stringify({messages: [
        {role: "system", content: "User-configured assistant persona."},
        {role: "user", content: "Continue our conversation."},
      ]})})};
}

test("the native turn keeps the configured persona, and cannot select two conflicting operations", async t => {
  const hooks = await fixture(t);
  const event = request("simulator");
  await hooks.get("http.request")(event);
  const body = await event.request.json();
  assert.match(body.messages[0].content, /User-configured assistant persona/);
  assert.doesNotMatch(body.messages[0].content, /\b(?:dance|dancer|dancing|choreography|rhythm|storm|gentle rain)\b|跳舞|舞蹈|舞姿|灯柱舞蹈|风暴|细雨/iu);
  assert.equal(body.messages.at(-1).content, "Continue our conversation.");
  const format = body.response_format.json_schema.schema;
  assert.deepEqual(format.required, ["intent", "reply", "scope"]);
  assert.deepEqual(Object.keys(format.properties), format.required);
  assert.ok(format.properties.intent.enum.includes("independent_cycle"));
  assert.ok(!format.properties.intent.enum.includes("follow_keep"));
  assert.equal(event.request.headers.get("x-osr-motion-turn"), "turn-1");
});

test("another conversation or provider keeps its original request", async t => {
  const hooks = await fixture(t);
  for (const event of [request("ordinary"), request("simulator", "example.invalid")]) {
    const original = event.request;
    await hooks.get("http.request")(event);
    assert.equal(event.request, original);
  }
});

test("thinking is sampled once per turn and remains attached through the reply", async t => {
  const hooks = await fixture(t);
  await writeThinking("simulator", true);
  let event = request("simulator");
  await hooks.get("http.request")(event);
  assert.equal((await event.request.json()).reasoning_effort, "none");
  assert.equal(event.request.headers.get("x-osr-motion-thinking"), "0");

  await hooks.get("prompt")({sessionID: "simulator", messageID: "turn-2"});
  await writeThinking("simulator", false);
  event = request("simulator");
  event.request = new Request(event.request, {body: JSON.stringify({
    messages: [{role: "user", content: "Continue."}],
    stop: ["custom", "\n<think>"], reasoning: {effort: "none"},
  })});
  await hooks.get("http.request")(event);
  const body = await event.request.json();
  assert.equal(body.reasoning_effort, "medium");
  assert.equal(body.reasoning.effort, "medium");
  assert.ok(body.stop.includes("custom") && body.stop.includes("<execute"));
  assert.ok(!body.stop.includes("\n<think>"));
  assert.equal(event.request.headers.get("x-osr-motion-thinking"), "1");

  event.response = new Response(JSON.stringify({choices: [{
    index: 0, finish_reason: "stop", message: {
      role: "assistant", reasoning: "The current motion continues.",
      content: JSON.stringify({reply: "Continuing.", intent: "keep", scope: "current"}),
    },
  }]}), {headers: {"content-type": "application/json"}});
  await hooks.get("http.response")(event);
  const {choices} = await event.response.json();
  assert.equal(choices[0].message.reasoning, "The current motion continues.");
  assert.equal(choices[0].message.content, "Continuing.");

  await hooks.get("prompt")({sessionID: "simulator", messageID: "turn-3"});
  event = request("simulator");
  await hooks.get("http.request")(event);
  const next = await event.request.json();
  assert.equal(next.reasoning_effort, "none");
  assert.ok(next.stop.includes("\n<think>"));
});

test("an explicit hold applies in free mode; protecting the other fields still allows editing", async t => {
  const hooks = await fixture(t);
  for (const [text, held] of [
    ["我们先聊聊。现在模拟器开着哪个模式？动作保持现状。", true],
    ["只把低点设为 0.22。其余设置保持不变。", false],
    ["停止。动作保持现状。", false],
  ]) {
    const event = request("simulator");
    event.request = new Request(event.request, {body: JSON.stringify({messages: [{role: "user", content: text}]})});
    await hooks.get("http.request")(event);
    const {response_format: format} = await event.request.json();
    assert.equal(format.json_schema.schema.properties.intent.enum.length === 1, held);
  }
});

test("reading the web axis selection keeps it while a separate explicit axis command can take effect", async t => {
  const hooks = await fixture(t);
  for (const [text, scope] of [
    ["请直接用中文说，现在网页只允许哪个轴输出？动作保持现状。", "current"],
    ["现在是否只允许 L0？动作保持现状。", "current"],
    ["只用 L0。动作保持现状。", "only_L0"],
    ["开放全部轴。动作保持现状。", "all_axes"],
    ["Which axes are enabled?", "current"],
  ]) {
    const event = request("simulator");
    event.request = new Request(event.request, {body: JSON.stringify({messages: [{role: "user", content: text}]})});
    await hooks.get("http.request")(event);
    const {response_format: format} = await event.request.json();
    assert.deepEqual(format.json_schema.schema.properties.scope.enum, [scope]);
  }
});
