import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import plugin, { configureThinking, readThinking } from "../src/thinking.mjs";

test("the command persists only the selected chat and never submits a motion turn", async t => {
  const original = process.env.LOCALAPPDATA;
  const temporary = await mkdtemp(join(tmpdir(), "osr-thinking-test-"));
  process.env.LOCALAPPDATA = temporary;
  t.after(async () => {
    if (original === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = original;
    await rm(temporary, { recursive: true, force: true });
  });
  const notifications = [];
  let command;
  const context = {
    command: { transform: async callback => callback({ add: definition => { command = definition; } }) },
    session: { synthetic: async value => notifications.push(value) },
  };
  await plugin.setup(context);
  assert.equal(command.name, "osr-think");
  const run = (sessionID, text = "") => command.execute({ sessionID, prompt: { text } });
  assert.equal(await readThinking("alpha"), false);
  await run("alpha", "on");
  assert.equal(await readThinking("alpha"), true);
  assert.equal(await readThinking("beta"), false);
  await plugin.setup(context);
  await run("alpha");
  assert.match(notifications.at(-1).text, /Thinking ON/);
  await run("alpha", "invalid");
  assert.equal(await readThinking("alpha"), true);
  await run("beta", "--status");
  assert.match(notifications.at(-1).text, /Thinking OFF/);
  await run("alpha", "off");
  assert.equal(await readThinking("alpha"), false);
  assert.ok(notifications.every(item => item.resume === false));
});

test("the request switch preserves independent stopping rules and existing enabled effort", () => {
  const body = { reasoning: { effort: "none", summary: "auto" }, stop: ["<tool_call", "\n<think>"] };
  configureThinking(body, true);
  assert.equal(body.reasoning_effort, "medium");
  assert.equal(body.reasoning.effort, "medium");
  assert.equal(body.reasoning.summary, "auto");
  assert.deepEqual(body.stop, ["<tool_call"]);
  body.reasoning.effort = "high";
  configureThinking(body, true);
  assert.equal(body.reasoning_effort, "high");
  configureThinking(body, false);
  assert.equal(body.reasoning_effort, "none");
  assert.equal(body.reasoning.effort, "none");
  assert.deepEqual(body.stop, ["<tool_call", "\n<think>"]);
});
