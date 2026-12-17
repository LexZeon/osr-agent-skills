import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import plugin, { configureThinking, readThinking, readSharedOwner } from "../src/thinking.mjs";

async function localOwnerFile(t) {
  const original = process.env.LOCALAPPDATA;
  const profile = process.env.OSR_LAB_PROFILE;
  const temporary = await mkdtemp(join(tmpdir(), "osr-thinking-test-"));
  process.env.LOCALAPPDATA = temporary;
  delete process.env.OSR_LAB_PROFILE;
  t.after(async () => {
    if (original === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = original;
    if (profile === undefined) delete process.env.OSR_LAB_PROFILE;
    else process.env.OSR_LAB_PROFILE = profile;
    await rm(temporary, { recursive: true, force: true });
  });
  const directory = join(temporary, "osr-motion-lab");
  await mkdir(directory);
  return join(directory, "owner.json");
}

test("shared session files require two unique valid fields and honor local overrides", async t => {
  const file = await localOwnerFile(t);
  const owner = {profile: "desk_1", session: "panel-0123456789abcdef12345678"};
  assert.equal(await readSharedOwner(), null);
  for (const raw of [
    "[", "null", "{}", JSON.stringify({...owner, extra: true}), JSON.stringify({profile: "missing-session"}),
    JSON.stringify({...owner, session: owner.session.toUpperCase()}), JSON.stringify({...owner, session: "panel-ab"}),
    JSON.stringify({...owner, session: owner.session + "0"}), JSON.stringify({...owner, session: [owner.session]}),
    ...["../path", "--profile", "CON", "NUL", "COM3", "a".repeat(251), "", 123].map(profile =>
      JSON.stringify({...owner, profile})),
    '{"profile":"other","profile":"desk_1","session":"' + owner.session + '"}',
  ]) {
    await writeFile(file, raw);
    await assert.rejects(readSharedOwner, /owner\.json/);
  }
  await writeFile(file, "\uFEFF" + JSON.stringify(owner, null, 2));
  assert.deepEqual(await readSharedOwner(), owner);
  process.env.OSR_LAB_PROFILE = owner.profile;
  assert.deepEqual(await readSharedOwner(), owner);
  for (const profile of ["", "other"]) {
    process.env.OSR_LAB_PROFILE = profile;
    assert.equal(await readSharedOwner(), null);
  }
});

test("the shared thinking command keeps notifications in the requesting conversation", async t => {
  const file = await localOwnerFile(t);
  const session = "panel-0123456789abcdef12345678";
  await writeFile(file, JSON.stringify({session, profile: "desk"}));
  const replies = [];
  let command;
  await plugin.setup({
    command: {transform: async register => register({add: item => { command = item; }})},
    session: {synthetic: async message => replies.push(message)},
  });
  await command.execute({sessionID: "alpha", prompt: {text: "on"}});
  assert.equal(await readThinking(session), true);
  assert.equal(await readThinking("alpha"), false);
  await command.execute({sessionID: "beta", prompt: {text: "status"}});
  assert.match(replies.at(-1).text, /Thinking ON/);
  await command.execute({sessionID: "beta", prompt: {text: "off"}});
  assert.equal(await readThinking(session), false);
  assert.deepEqual(replies.map(item => item.sessionID), ["alpha", "beta", "beta"]);
});

test("the command persists only the selected chat and never submits a motion turn", async t => {
  await localOwnerFile(t);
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
