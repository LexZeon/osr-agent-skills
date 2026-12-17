import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import adapter from "../.opencode/plugins/osr-motion-lab.js";

const url = "https://github.com/LexZeon/osr-agent-skills";
const sessionID = "test-thread";

async function fixture(t, active = false) {
  const root = await mkdtemp(join(tmpdir(), "motion lab link "));
  const env = {
    OSR_LAB_PACKAGE: root, LOCALAPPDATA: root, OSR_LAB_PLANNER_MODEL: "test-only",
    OSR_LAB_PYTHON: process.platform === "win32" ? "python" : "python3",
    OSR_LAB_PLANNER_URL: "http://localhost:11434/api/chat",
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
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
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "lab.py"), `
import json, pathlib, sys
record = pathlib.Path(__file__).with_name("calls")
with record.open("a") as f:
    print(json.dumps(sys.argv[1:]), file=f)
assert sys.argv[1:3] == ["--session", "test-thread"]
assert sys.argv[3:] in (["status"], ["launch"])
live = ${active ? "True" : "False"}
if sys.argv[3] == "status" and not live:
    print('{"active":false}')
else:
    print(json.dumps(dict(active=True, host_version=99, session=sys.argv[2],
        target="hardware" if live else "simulator", mode="free" if live else "semantic",
        device_connected=live, device_ready=live, port="COM3" if live else None,
        l0_only=live, cycling=live, panel_ready=True, panel_open=True,
        url="http://127.0.0.1:12345/")))
`);
  const hooks = {}, replies = [], stored = [];
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw Error("Unexpected model request"); });
  let command;
  dispose = await adapter.setup({
    storage: {
      scan: async () => ({entries: active ? [{key: "lab/" + sessionID, value: {}}] : []}),
      set: async key => stored.push(key),
    },
    event: {subscribe: () => []},
    command: {transform: async register => register({add: item => { command = item; }})},
    session: {
      hook: async (name, fn) => { hooks[name] = fn; },
      synthetic: async message => replies.push(message),
      context: async () => [{type: "user", id: "historical", text: url}],
    },
  });
  const calls = async () => (await readFile(join(root, "src", "calls"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line));
  return {hooks, replies, stored, calls, fetch, command, root};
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

test("questions, code, other URLs, attachments and non-user data do not launch", async t => {
  const {hooks, replies, calls} = await fixture(t);
  for (const text of ["What is " + url, url + " 解释一下", url + "?q=x", url + "/issues",
    url + "\n--hardware", "`" + url + "`", "https://github.com/other/osr-agent-skills"]) {
    await hooks.prompt({sessionID, messageID: text, prompt: {text}});
  }
  for (const field of ["files", "agents", "skills"]) {
    await hooks.prompt({sessionID, messageID: field, prompt: {text: url, [field]: [{}]}});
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
