import assert from "node:assert/strict";
import test from "node:test";
import { unpackTurnResponse } from "../src/turn-response.mjs";

const encoder = new TextEncoder();
const sse = { "content-type": "text/event-stream; charset=utf-8" };
const json = { "content-type": "application/json" };
const decision = { choice: "independent", operation: "edit", scope: "current", instruction: "A private choice." };
const prefix = JSON.stringify({ ...decision, reply: "" }).slice(0, -2);

function packet(content, finish_reason = null, delta = {}) {
  return { id: "turn1", choices: [{ index: 0, delta: { ...delta, content }, finish_reason }] };
}

function event(body, newline = "\n") {
  return "data: " + (typeof body === "string" ? body : JSON.stringify(body)) + newline.repeat(2);
}

function packets(wire) {
  return wire.split(/\r?\n\r?\n/).flatMap(block => {
    const data = block.split(/\r?\n/).find(line => line.startsWith("data: "))?.slice(6);
    return !data ? [] : [data === "[DONE]" ? data : JSON.parse(data)];
  });
}

function joined(wire) {
  return packets(wire).map(p => p.choices?.[0]?.delta?.content || "").join("");
}

async function request(content, callbacks) {
  const res = await unpackTurnResponse(new Response(content, { headers: sse }), callbacks);
  return res.text();
}

test("shows a reply prefix while the provider is still generating and commits only at completion", async () => {
  let push;
  const source = new ReadableStream({ start(c) { push = c; } });
  const decisions = [], visible = [];
  const response = await unpackTurnResponse(new Response(source, { headers: sse }), {
    onDecision: d => decisions.push(d), onText: t => visible.push(t),
  });
  const reader = response.body.getReader();
  push.enqueue(encoder.encode(event(packet(prefix + "我"))));
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.equal(joined(first), "我");
  assert.ok(!first.includes(decision.instruction));
  assert.deepEqual(decisions, []);
  push.enqueue(encoder.encode(event(packet('来安排。下句话。"}'))));
  const next = new TextDecoder().decode((await reader.read()).value);
  assert.equal(joined(next), "来安排。");
  push.enqueue(encoder.encode(event(packet(undefined, "stop"))));
  await reader.read();
  assert.deepEqual(decisions, []);
  push.enqueue(encoder.encode(event("[DONE]")));
  push.close();
  await reader.read();
  assert.equal((await reader.read()).done, true);
  assert.deepEqual(visible, ["我", "来安排。"]);
  assert.deepEqual(decisions, [{ ...decision, instruction: "我来安排。" }]);
});

test("decodes CRLF, byte-split UTF-8, model-token-split JSON escapes and surrogate pairs", async () => {
  const usage = { total_tokens: 100 };
  const records = [
    packet("", null, { role: "assistant", reasoning_content: "private" }),
    packet(prefix + '她说\\'), packet('"你好🌍\\uD'), packet("83D"), packet("\\uDE"),
    packet('42\\"。第二句。"}'), packet(undefined, "stop"),
    { choices: [], usage }, "[DONE]",
  ];
  const wire = ": heartbeat\r\n\r\nid: 9\r\nevent: message\r\n" + records.map(p => event(p, "\r\n")).join("");
  const bytes = encoder.encode(wire);
  const source = new ReadableStream({ start(c) {
    for (const value of bytes) c.enqueue(Uint8Array.of(value));
    c.close();
  } });
  const decisions = [];
  const result = await request(source, { onDecision: d => decisions.push(d) });
  assert.equal(joined(result), '她说"你好🌍🙂"。');
  assert.match(result, /^: heartbeat\n\nid: 9\nevent: message\n/);
  assert.doesNotMatch(result, /private|第二句/);
  const decoded = packets(result);
  assert.equal(decoded[0].choices[0].delta.role, "assistant");
  assert.equal(decoded.at(-3).choices[0].finish_reason, "stop");
  assert.deepEqual(decoded.at(-2).usage, usage);
  assert.equal(decoded.at(-1), "[DONE]");
  assert.deepEqual(decisions, [{ ...decision, instruction: joined(result) }]);
});

test("handles localized plain text and preserves a decimal split across events", async () => {
  for (const [pieces, expected] of [
    [["Je garde 0.", "5 Hz. Ensuite."], "Je garde 0.5 Hz."],
    [["我", "来。", "下一句。"], "我来。"],
    [["はい。", "次です。"], "はい。"],
  ]) {
    const messages = [packet(prefix), ...pieces.map(s => packet(s)), packet('"}', "stop"), "[DONE]"];
    assert.equal(joined(await request(messages.map(m => event(m)).join(""))), expected);
  }
});

test("opt-in thinking is visible independently of the reply and operational decision", async () => {
  const thought = '{"intent":"stop","scope":"only_L0","reply":"Private reasoning"}';
  const answer = JSON.stringify({reply: "I will continue.", intent: "keep", scope: "current"});
  const records = [
    packet("", null, {role: "assistant", reasoning_content: thought, tool_calls: [{id: "private"}]}),
    packet("", null, {reasoning: "Other trace"}),
    packet(answer, "stop"),
    "[DONE]",
  ];
  for (const thinking of [false, true]) {
    const decisions = [], visible = [];
    const result = await request(records.map(item => event(item)).join(""), {
      thinking, onDecision: item => decisions.push(item), onText: item => visible.push(item),
    });
    assert.equal(joined(result), "I will continue.");
    const decoded = packets(result);
    assert.equal(decoded[0].choices[0].delta.reasoning_content, thinking ? thought : undefined);
    assert.equal(decoded[1].choices[0].delta.reasoning, thinking ? "Other trace" : undefined);
    assert.equal(decoded[0].choices[0].delta.tool_calls, undefined);
    assert.deepEqual(visible, ["I will continue."]);
    assert.deepEqual(decisions, [{choice: "keep", operation: "keep", scope: "current", instruction: ""}]);
  }
  const response = await unpackTurnResponse(new Response(JSON.stringify({choices: [{
    index: 0, finish_reason: "stop", message: {role: "assistant", content: answer, reasoning_content: thought},
  }]}), {headers: json}), {thinking: true});
  const {choices} = await response.json();
  assert.equal(choices[0].message.content, "I will continue.");
  assert.equal(choices[0].message.reasoning_content, thought);
});

test("non-stream JSON preserves conversation text on keep and removes private metadata", async () => {
  const keep = { ...decision, operation: "keep", choice: "keep", instruction: "" };
  const reply = "Ça continue. Tu veux les détails ?";
  const message = { role: "assistant", content: JSON.stringify({ ...keep, reply }), reasoning: "hidden" };
  const packet = { choices: [{ index: 0, message, logprobs: { private: true }, finish_reason: "stop" }] };
  const decisions = [];
  const res = await unpackTurnResponse(new Response(JSON.stringify(packet), { headers: { ...json, etag: "original" } }), {
    onDecision: d => decisions.push(d),
  });
  assert.equal(res.headers.get("etag"), null);
  assert.deepEqual((await res.json()).choices[0], {
    index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop",
  });
  assert.deepEqual(decisions, [keep]);
});

test("streams with reply anywhere in the object and hides all metadata after it", async () => {
  for (const order of [
    ["choice", "operation", "reply", "scope", "instruction"],
    ["choice", "instruction", "operation", "reply", "scope"],
    ["reply", "choice", "scope", "instruction", "operation"],
    ["scope", "reply", "operation", "instruction", "choice"],
  ]) {
    const content = Object.fromEntries(order.map(k => [k, k === "reply" ? "好。下一句。" : decision[k]]));
    const raw = JSON.stringify(content);
    const firstEnd = raw.indexOf("好") + 1;
    const decisions = [], visible = [];
    const events = [packet(raw.slice(0, firstEnd)), packet(raw.slice(firstEnd)), packet(undefined, "stop"), "[DONE]"];
    const output = await request(events.map(p => event(p)).join(""), {
      onDecision: d => decisions.push(d), onText: t => visible.push(t),
    });
    assert.deepEqual(visible, ["好", "。"]);
    assert.equal(packets(output)[0].choices[0].delta.content, "好");
    assert.equal(joined(output), "好。");
    assert.ok(!output.includes(decision.instruction));
    assert.deepEqual(decisions, [{ ...decision, instruction: "好。" }]);
  }
});

test("reply-first chat streams the first sentence and releases the rest once keep is confirmed", async () => {
  const keep = { ...decision, operation: "keep", choice: "keep", instruction: "" };
  const raw = JSON.stringify({ reply: "Ciao! Tutto bene?", ...keep });
  const split = raw.indexOf("Ciao!") + 5;
  const result = await request([
    packet(raw.slice(0, split)), packet(raw.slice(split)), packet(undefined, "stop"), "[DONE]",
  ].map(p => event(p)).join(""));
  assert.equal(packets(result)[0].choices[0].delta.content, "Ciao!");
  assert.equal(joined(result), "Ciao! Tutto bene?");
});

test("all compact choices decode to the existing backend contract, with early visible text", async () => {
  const choices = [["keep", "keep", "keep"], ["stop", "follow", "stop"]];
  for (const choice of ["follow", "partial", "independent"]) {
    for (const op of ["cycle", "edit", "once"]) choices.push([choice + "_" + op, choice, op]);
  }
  for (const [intent, choice, operation] of choices) {
    const reply = "我来。还有一句。";
    const scope = "only_L0", instruction = operation === "keep" ? "" : "Private plan";
    const raw = JSON.stringify({ intent, reply, scope, instruction });
    const end = raw.indexOf("我") + 1;
    const decisions = [];
    const wire = [packet(raw.slice(0, end)), packet(raw.slice(end)), packet(undefined, "stop"), "[DONE]"]
      .map(p => event(p)).join("");
    const result = await request(wire, { onDecision: d => decisions.push(d) });
    assert.equal(packets(result)[0].choices[0].delta.content, "我");
    assert.equal(joined(result), operation === "keep" ? reply : "我来。");
    const adopted = ["partial", "independent"].includes(choice) ? "我来。" : "";
    assert.deepEqual(decisions, [{ choice, operation, scope, instruction: adopted }]);
    assert.ok(!result.includes("Private plan"));
  }
});

test("semantic ending evidence reaches the executor and stays out of the public reply", async () => {
  const content = JSON.stringify({reply: "Claro.", ending: "tres segundos", intent: "follow_once", scope: "current"});
  const wire = [packet(content), packet(undefined, "stop"), "[DONE]"].map(p => event(p)).join("");
  const decisions = [];
  const output = await request(wire, {onDecision: d => decisions.push(d)});
  assert.equal(joined(output), "Claro.");
  assert.equal(decisions[0].ending, "tres segundos");
  assert.ok(!output.includes("tres segundos"));
});

test("compact intent can follow the reply in a non-stream response", async () => {
  const content = JSON.stringify({ reply: "Hello. Next.", instruction: "", scope: "current", intent: "keep" });
  const packet = { choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] };
  const decisions = [];
  const out = await unpackTurnResponse(new Response(JSON.stringify(packet), { headers: json }), {
    onDecision: d => decisions.push(d),
  });
  assert.equal((await out.json()).choices[0].message.content, "Hello. Next.");
  assert.deepEqual(decisions, [{ choice: "keep", operation: "keep", scope: "current", instruction: "" }]);
});

test("the planner gets the public one-sentence choice even when a legacy hidden instruction just says edit", async () => {
  const chosen = "将 L0 两档的上行和下行速度都加快到 1 Hz，保持其他设置不变。";
  for (const schema of [
    { intent: "partial_edit" },
    { intent: "partial_edit", instruction: "edit" },
    { choice: "partial", operation: "edit", instruction: "edit" },
  ]) {
    const raw = JSON.stringify({ reply: chosen + "额外一行，未向用户显示。", scope: "current", ...schema });
    const segments = [raw.slice(0, 20), raw.slice(20)].map(text => event(packet(text)));
    const decisions = [];
    const result = await request(segments.join("") + event(packet(undefined, "stop")) + event("[DONE]"), {
      onDecision: d => decisions.push(d),
    });
    assert.equal(joined(result), chosen);
    assert.deepEqual(decisions, [{ choice: "partial", operation: "edit", scope: "current", instruction: chosen }]);
  }
});

test("three-field decisions dispatch independent exactly as displayed and send no duplicate instructions for follow or keep", async () => {
  for (const [intent, expected] of [["independent_once", "I choose this."], ["follow_cycle", ""], ["keep", ""], ["stop", ""]]) {
    const payload = JSON.stringify({ intent, reply: "I choose this.", scope: "only_L0" });
    const decisions = [];
    await request(event(packet(payload, "stop")) + event("[DONE]"), { onDecision: d => decisions.push(d) });
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].instruction, expected);
    assert.equal(decisions[0].scope, "only_L0");
  }
});

test("truncated, ambiguous, invalid, empty or oversized turns never issue a decision", async () => {
  const complete = prefix + '好。"}';
  for (const records of [
    [packet(complete), "[DONE]"], [packet(complete)], ["[DONE]"],
    [packet(prefix + "好", "stop")], [packet(complete, "length")],
    [packet(prefix + '"}', "stop")], [packet(prefix + '\\u200b"}', "stop")],
    [packet(prefix + '<tool_call>private</tool_call>"}', "stop")],
    [packet(prefix + 'ok","choice":"follow"}', "stop")],
    [packet('{"reply":"yes","scope":"current","operation":"edit","instruction":"x","scope":"current"}', "stop")],
    [packet('{"reply":"yes","operation":"keep"}', "stop")],
    [packet('{"reply":"yes","intent":"partial_stop","instruction":"","scope":"current"}', "stop")],
    [packet('{"reply":"yes","intent":"keep","instruction":"","intent":"stop","scope":"current"}', "stop")],
    [packet('{"reply":"yes","intent":"keep","instruction":"","operation":"edit","scope":"current"}', "stop")],
    [packet(JSON.stringify({ ...decision, choice: "follow", operation: "keep", reply: "OK." }), "stop")],
    [packet(JSON.stringify({ ...decision, choice: "keep", operation: "edit", reply: "OK." }), "stop")],
    [packet(prefix.replace('"independent"', '"oops"') + 'yes"}', "stop")],
    [packet(prefix + '\\uD83C"}', "stop")], [packet(prefix + '\\uD83Cx"}', "stop")],
    [packet(" ".repeat(33000))],
  ]) {
    const decisions = [];
    await assert.rejects(request(records.map(r => event(r)).join(""), { onDecision: d => decisions.push(d) }));
    assert.deepEqual(decisions, []);
  }
});

test("normal EOF after a stop works for providers omitting DONE", async () => {
  const decisions = [];
  assert.equal(joined(await request(event(packet(prefix + '好。"}', "stop")).trimEnd(), {
    onDecision: d => decisions.push(d),
  })), "好。");
  assert.deepEqual(decisions, [{ ...decision, instruction: "好。" }]);
});

test("provider errors and cancellation after first visible token suppress the pending decision", async () => {
  const decisions = [];
  const callbacks = { onDecision: d => decisions.push(d) };
  const upstreamError = event({ error: { message: "service unavailable" } });
  const errorWire = event(packet(prefix + 'OK"}', "stop")) + upstreamError + event("[DONE]");
  assert.ok((await request(errorWire, callbacks)).includes(upstreamError));
  assert.deepEqual(decisions, []);
  const failed = new Response("down", { status: 503 });
  assert.equal(await unpackTurnResponse(failed, callbacks), failed);
  let reason, push;
  const body = new ReadableStream({ start(c) { push = c; }, cancel(r) { reason = r; } });
  const res = await unpackTurnResponse(new Response(body, { headers: sse }), callbacks);
  const reader = res.body.getReader();
  push.enqueue(encoder.encode(event(packet(prefix + "O"))));
  await reader.read();
  await reader.cancel("user interrupted");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reason, "user interrupted");
  assert.deepEqual(decisions, []);
});
