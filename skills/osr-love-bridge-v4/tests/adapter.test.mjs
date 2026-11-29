import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeThinking } from "../../osr-motion-lab/src/thinking.mjs";
import adapter, { planReply } from "../.opencode/plugins/osr-love-bridge-v4.js";

function request(sessionID, host = "localhost") {
  return {
    kind: "primary", sessionID, model: { providerID: "local" },
    request: new Request("http://" + host + "/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [], reasoning_effort: "none" }),
    }),
  };
}

test("the hardware chat uses the thinking setting for the turn that started", async t => {
  const originalAppData = process.env.LOCALAPPDATA;
  const folder = await mkdtemp(join(tmpdir(), "osr-v4-thinking-"));
  process.env.LOCALAPPDATA = folder;
  t.after(async () => {
    if (originalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = originalAppData;
    await rm(folder, { recursive: true });
  });
  const hooks = new Map();
  const id = "sim-hardware";
  const dispose = await adapter.setup({
    storage: { scan: async () => ({ entries: [{ key: "live-v4/" + id, value: {} }] }) },
    event: { subscribe: () => [] },
    command: { transform: async () => {} },
    session: { hook: async (name, callback) => hooks.set(name, callback) },
  });
  t.after(dispose);
  const prompt = messageID => hooks.get("prompt")({ sessionID: id, messageID });
  async function foreground(sessionID = id) {
    const event = request(sessionID);
    await hooks.get("http.request")(event);
    return event.request.json();
  }

  await prompt("first");
  assert.equal((await foreground()).reasoning_effort, "none");
  await writeThinking(id, true);
  assert.equal((await foreground()).reasoning_effort, "none");
  await prompt("second");
  const enabled = await foreground();
  assert.equal(enabled.reasoning_effort, "medium");
  assert.ok((enabled.stop || []).every(stop => !stop.includes("<think>")));
  await writeThinking(id, false);
  assert.equal((await foreground()).reasoning_effort, "medium");
  await prompt("third");
  assert.equal((await foreground()).reasoning_effort, "none");
  for (const event of [request("ordinary"), request(id, "example.invalid")]) {
    const untouched = event.request;
    await hooks.get("http.request")(event);
    assert.equal(event.request, untouched);
  }
});

test("planner ignores reasoning tokens and submits only complete action records", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls.push(JSON.parse(init.body));
    const messages = [
      { message: { thinking: '[{"action":"stop"}]' } },
      { message: { content: '[{"action":"keep"}]' }, done: true, done_reason: "stop" },
    ];
    return new Response(messages.map(msg => JSON.stringify(msg) + "\n").join(""));
  });
  for (const thinking of [false, true]) {
    const records = [];
    let done = false;
    await planReply("http://localhost/api/chat", {}, "test-model", new AbortController().signal,
      item => records.push(item), () => { done = true; }, thinking);
    assert.deepEqual(records, [{ action: "keep" }]);
    assert.ok(done);
  }
  assert.equal(calls[0].think, false);
  assert.equal(calls[1].think, true);
  assert.ok(calls[1].options.num_predict > calls[0].options.num_predict);
  assert.deepEqual(calls[0].format, calls[1].format);
});
