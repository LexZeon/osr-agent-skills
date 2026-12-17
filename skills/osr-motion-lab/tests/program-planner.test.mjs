import assert from "node:assert/strict";
import test from "node:test";
import { planProgram } from "../src/program-planner.mjs";

const settings = {
  l0: { low: 0.2, high: 0.8, up_hz: 0.5, down_hz: 1, accel: 0.2, decel: 0.25 },
  move: { x: 0.3, y: 0.4, hz: 1, dir: -1 },
  tilt: { x: 0.5, y: 0.3, hz: 0.5, dir: 1, link: "move_reverse" },
  twist: { amp: 0.5, hz: 1.5, dir: -1, link: "tilt_reverse" },
};
const slot = (name, delta, duration_s = 4) => ({ duration_s, settings: { ...settings[name], ...delta } });
const initial = () => Object.fromEntries(Object.keys(settings).map(name => [name, slot(name)]));
const tracks = () => Object.fromEntries(Object.entries(initial()).map(([name, preset]) => [name, [preset]]));
const cycle = first => ({ first: { action: "cycle", tracks: first }, more: [] });

function packet(content, done = false, thinking) {
  return new TextEncoder().encode(JSON.stringify({ message: { content, thinking }, done }) + "\n");
}

function fixture({ choice = "follow", operation = "cycle", scope = "current", instruction = "",
  userText = "Continue", spokenIntent, model = "test-model", current = { l0_only: false }, result, retryResult, onRequest, onEmit, stream, thinking }) {
  const requests = [], records = [];
  const abort = new AbortController();
  const run = () => planProgram({
    decision: { choice, operation, scope, instruction }, userText, spokenIntent, current,
    model, signal: abort.signal, plannerURL: "http://localhost/unused", thinking,
    emit: async item => { records.push(item); await onEmit?.(item); },
    fetchImpl: async (_url, init) => {
      requests.push(JSON.parse(init.body));
      assert.ok(requests.length <= 2);
      onRequest?.(requests.length);
      if (stream) return new Response(stream);
      const json = JSON.stringify(requests.length === 2 ? retryResult ?? result : result);
      const half = Math.floor(json.length / 2);
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(packet(json.slice(0, half)));
        controller.enqueue(packet(json.slice(half), true));
        controller.close();
      } }));
    },
  });
  return { run, requests, records, abort };
}

test("thinking is opt-in for the planner; reasoning chunks are never motion records", async () => {
  const result = cycle(initial());
  const reasoning = JSON.stringify(cycle({...initial(), twist: slot("twist", {hz: 4})}));
  for (const thinking of [undefined, false, true]) {
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(packet("", false, reasoning));
      controller.enqueue(packet(JSON.stringify(result), true));
      controller.close();
    }});
    const f = fixture({stream, thinking});
    await f.run();
    assert.equal(f.requests[0].think, thinking === true);
    assert.doesNotMatch(f.requests[0].messages[0].content, /\b(?:dance|dancer|dancing|choreography|rhythm|storm|gentle rain)\b|跳舞|舞蹈|舞姿|灯柱舞蹈|风暴|细雨/iu);
    assert.equal(f.requests[0].options.num_predict, thinking ? 16384 : 8192);
    assert.deepEqual(f.records, [{action: "cycle", tracks: tracks()}]);
  }
});

test("a thinking turn keeps its setting across a correction retry", async () => {
  const invalid = cycle({...initial(), twist: slot("twist", {hz: 4})});
  const f = fixture({thinking: true, result: invalid, retryResult: cycle(initial())});
  await f.run();
  assert.ok(f.requests.every(request => request.think));
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.records, [{action: "cycle", tracks: tracks()}]);
});

test("a rejected initial rate can be corrected once without changing the selected controls", async () => {
  const invalid = cycle({...initial(), twist: slot("twist", {hz: 4})});
  const fixed = cycle({...initial(), twist: slot("twist", {hz: 2.25})});
  const f = fixture({choice: "partial", instruction: "Choose a broad rhythm", userText: "private request",
    result: invalid, retryResult: fixed});
  await f.run();
  assert.equal(f.requests.length, 2);
  const feedback = JSON.parse(f.requests[1].messages.at(-1).content);
  assert.match(feedback.correction.error, /twist.hz: 4.*0\.\.3/u);
  assert.deepEqual(feedback.correction.rejected_record, invalid.first);
  assert.ok(!JSON.stringify(f.requests[1]).includes("private request"));
  assert.deepEqual(f.records, [{action: "cycle", tracks: {...tracks(), twist: [fixed.first.tracks.twist]}}]);

  const rejected = fixture({result: invalid});
  await assert.rejects(rejected.run, /twist.hz: 4/u);
  assert.equal(rejected.requests.length, 2);
  assert.deepEqual(rejected.records, []);

  const cancelled = fixture({result: invalid, retryResult: fixed,
    onRequest: count => { if (count === 2) cancelled.abort.abort(); }});
  await assert.rejects(cancelled.run, {name: "AbortError"});
  assert.deepEqual(cancelled.records, []);

  const late = fixture({result: {...cycle(initial()), more: [
    {action: "append_twist", preset: slot("twist", {hz: 4})},
  ]}});
  await assert.rejects(late.run, /twist.hz: 4/u);
  assert.equal(late.requests.length, 1);
  assert.deepEqual(late.records.map(r => r.action), ["cycle"]);
});

test("a missing model is reported before sending a parameter request", async () => {
  const f = fixture({model: null});
  await assert.rejects(f.run, /OSR_LAB_PLANNER_MODEL/);
  assert.equal(f.requests.length, 0);
});

test("keep, explicit axes and stop run without a parameter-model request", async () => {
  for (const [operation, action] of [["cycle", "keep"], ["keep", "keep"], ["stop", "stop"]]) {
    const f = fixture({ choice: "keep", operation, scope: "only_L0", model: null });
    await f.run();
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.records, [{ action: "axes", l0_only: true }, { action }]);
  }
});

for (const choice of ["follow", "partial", "independent"]) {
  test(choice + " sends only the operational intent selected for this stance", async () => {
    const f = fixture({ choice, userText: "Apply my complete suggestion for 8 seconds",
      instruction: "Use my selected settings for 4 seconds", result: cycle(initial()) });
    await f.run();
    const [request] = f.requests;
    const state = JSON.parse(request.messages.at(-1).content);
    assert.equal(state.instruction, choice === "follow" ? "Apply my complete suggestion for 8 seconds" : "Use my selected settings for 4 seconds");
    assert.ok(!JSON.stringify(request).includes(choice === "follow" ? "my selected settings" : "my complete suggestion"));
    assert.equal(request.stream, true);
    assert.deepEqual(f.records[0].tracks, tracks());
  });
}

test("one cycle binds exact rates and residence times to separate slots and preserves untouched track clocks", async () => {
  const first = { l0: slot("l0", { up_hz: "0.5 Hz", down_hz: "0.5 Hz" }, "两秒"),
    move: null, tilt: null, twist: slot("twist", { hz: 0 }, "500 ms") };
  const result = { ...cycle(first), more: [
    { action: "append_l0", preset: slot("l0", { up_hz: "1,5 Hz", down_hz: "1,5 Hz" }, "三秒") },
    { action: "append_twist", preset: slot("twist", { hz: "2 赫兹" }, "0.25 分钟") },
  ] };
  const f = fixture({ userText: "L0 每档 0.5 Hz 两秒、1,5 Hz 三秒；扭转停 500 ms 后 2 赫兹持续 0.25 分钟。", result,
    current: { tracks: tracks(), current_segment: settings } });
  await f.run();
  const [start, second, twist] = f.records;
  assert.deepEqual(start.preserve_modules, ["move", "tilt"]);
  assert.deepEqual(start.tracks.l0, [slot("l0", { up_hz: 0.5, down_hz: 0.5 }, 2)]);
  assert.deepEqual(second.preset, slot("l0", { up_hz: 1.5, down_hz: 1.5 }, 3));
  assert.deepEqual(twist.preset, slot("twist", { hz: 2 }, 15));
  assert.equal(start.tracks.twist[0].duration_s, 0.5);
});

test("L0-only programs expand the first enabled module to all four runtime tracks", async () => {
  const f = fixture({ scope: "only_L0", result: cycle({ l0: slot("l0") }) });
  await f.run();
  const [axes, start] = f.records;
  assert.deepEqual(axes, { action: "axes", l0_only: true });
  assert.equal(start.tracks.tilt[0].settings.link, "independent");
  assert.equal(start.tracks.twist[0].settings.hz, 0);
  assert.deepEqual(f.requests[0].format.properties.first.properties.tracks.required, ["l0"]);
});

test("explicit two-leg rates survive plausible but rounded model output", async () => {
  const f = fixture({
    userText: "仅 L0，第一档用 0.5 Hz 运行 2 秒，第二档用 1.5 Hz 运行 3 秒，上下速度一样，一直循环。",
    scope: "only_L0", result: { ...cycle({ l0: slot("l0", { up_hz: 1, down_hz: 1 }, 4) }),
      more: [{ action: "append_l0", preset: slot("l0", { up_hz: 2, down_hz: 2 }, 6) }] },
  });
  await f.run();
  const [_, start, next] = f.records;
  assert.deepEqual(start.tracks.l0, [slot("l0", { up_hz: 0.5, down_hz: 0.5 }, 2)]);
  assert.deepEqual(next.preset, slot("l0", { up_hz: 1.5, down_hz: 1.5 }, 3));
  const schema = f.requests[0].format.properties;
  assert.deepEqual(schema.first.properties.tracks.properties.l0.properties.settings.properties.up_hz.enum, ["0.5 Hz"]);
  assert.equal(schema.more.minItems, 1);
  assert.equal(schema.more.maxItems, 1);
});

test("module-specific units stay on their tracks; individual stroke legs are not forced equal", async () => {
  const first = initial();
  const f = fixture({ userText: "L0 up 0.4 Hz and down 1.2 Hz for 400 ms; twist 2.25 Hz for 3 seconds.",
    result: cycle({ ...first, l0: slot("l0", { up_hz: "0.4 Hz", down_hz: "1.2 Hz" }, 9),
      twist: slot("twist", { hz: 2 }, 7) }) });
  await f.run();
  const [{ tracks: result }] = f.records;
  assert.deepEqual(result.l0[0], slot("l0", { up_hz: 0.4, down_hz: 1.2 }, 0.4));
  assert.deepEqual(result.twist[0], slot("twist", { hz: 2.25 }, 3));
  assert.deepEqual(result.move[0], slot("move"));
});

test("a publicly selected partial edit applies the declared rate to both presets without inventing endpoint changes", async () => {
  const before = tracks();
  before.l0.push(slot("l0", { low: 0.1, high: 0.9, down_hz: 2 }));
  const publicReply = "将 L0 两档的上行和下行速度都加快到 1 Hz，保持其他设置不变。";
  const f = fixture({ choice: "partial", operation: "edit", current: { tracks: before },
    userText: "加快到 3 Hz 并把低点改为零。", instruction: publicReply,
    result: [{ action: "edit", changes: [{ field: "l0.low", preset: 0, operation: "set", value: 0 }] }] });
  await f.run();
  assert.deepEqual(f.records, [{ action: "edit", edits: { l0: [
    { up_hz: 1, down_hz: 1 }, { up_hz: 1, down_hz: 1 },
  ] } }]);
  assert.equal(f.requests.length, 0);
});

test("a public whole-track rate with all else retained patches a running cycle despite a cycle label", async () => {
  const before = tracks();
  before.l0 = [slot("l0", {}, 2), slot("l0", { low: 0.1, high: 0.9 }, 3)];
  const f = fixture({ choice: "partial", operation: "cycle", current: { tracks: before, l0_only: true },
    instruction: "把上下频率都提到 3 Hz，其余不变循环。", userText: "按三档编排" });
  await f.run();
  assert.deepEqual(f.records, [{ action: "edit", edits: { l0: [
    { up_hz: 3, down_hz: 3 }, { up_hz: 3, down_hz: 3 },
  ] } }]);
  assert.equal(f.requests.length, 0);
});

test("explicit duration changes, additional presets and new counts still produce cycles", async () => {
  for (const instruction of ["把上下频率改为 1 Hz 并将每档设为 4 秒，其余不变。",
    "新增一个 1 Hz 的 L0 预设，其余不变。", "上下按三档循环，1 Hz，其余不变。"]) {
    const current = { tracks: tracks(), l0_only: true };
    current.tracks.l0.push(slot("l0"));
    const f = fixture({ choice: "partial", operation: "cycle", current, instruction,
      result: cycle({ l0: slot("l0") }) });
    await f.run();
    assert.equal(f.records[0].action, "cycle");
    assert.equal(f.requests.length, 1);
  }
});

test("follow fills an unspecified rate from the reply; explicit user rates win conflicts", async () => {
  for (const [userText, expected] of [["快一点", 1], ["L0 两档都改为 0.75 Hz，保持其他设置不变", 0.75]]) {
    const before = tracks();
    before.l0.push(slot("l0", { up_hz: 1.5, down_hz: 1.5 }));
    const f = fixture({ operation: "edit", current: { tracks: before }, userText,
      spokenIntent: "将 L0 两档的上行和下行速度都加快到 1 Hz，保持其他设置不变。" });
    await f.run();
    assert.deepEqual(f.records[0].edits.l0, Array(2).fill({ up_hz: expected, down_hz: expected }));
  }
});

test("a spoken paraphrase cannot add presets or override a cycle's explicit durations and rates", async () => {
  const f = fixture({ scope: "only_L0", userText: "L0 0.5 Hz 2 秒、1.5 Hz 3 秒循环。",
    spokenIntent: "L0 用 1 Hz 2 秒和 2 Hz 3 秒。",
    result: { ...cycle({ l0: slot("l0") }), more: [{ action: "append_l0", preset: slot("l0") }] } });
  await f.run();
  assert.equal(f.requests[0].format.properties.more.maxItems, 1);
  assert.deepEqual(f.records.slice(1).map(record => {
    const p = record.tracks?.l0[0] || record.preset; return [p.duration_s, p.settings.up_hz, p.settings.down_hz];
  }), [[2, 0.5, 0.5], [3, 1.5, 1.5]]);
});

test("partial mode excludes the raw user request and any separate follow-up context from the model", async () => {
  const f = fixture({ choice: "partial", userText: "discarded user phrase", spokenIntent: "discarded extra phrase",
    instruction: "Use the selected module settings.", result: cycle(initial()) });
  await f.run();
  assert.ok(!JSON.stringify(f.requests[0]).includes("discarded"));
});

test("a complete first program is submitted while later presets are still being generated", async () => {
  let streamController;
  const stream = new ReadableStream({ start(controller) { streamController = controller; } });
  const accepted = Promise.withResolvers();
  const f = fixture({ stream, onEmit: item => accepted.resolve(item) });
  const pending = f.run();
  streamController.enqueue(packet('{"first":' + JSON.stringify(cycle(initial()).first)));
  assert.equal((await accepted.promise).action, "cycle");
  assert.equal(f.records.length, 1);
  const more = [{ action: "append_l0", preset: slot("l0", { up_hz: 1.2 }) }];
  streamController.enqueue(packet(',"more":' + JSON.stringify(more) + "}", true));
  streamController.close();
  await pending;
  assert.deepEqual(f.records.slice(1), more);
});

test("finite stages use their own residence times and hold settings through the final stop", async () => {
  const f = fixture({ operation: "once", userText: "先动三秒，然后停两秒再结束",
    result: [{ action: "segment", duration_s: "三秒", hold: false, modules: settings },
      { action: "segment", duration_s: "两秒", hold: true, modules: null }] });
  await f.run();
  assert.deepEqual(f.records.map(r => r.segment.duration_s), [3, 2]);
  const [moving, held] = f.records.map(r => r.segment);
  assert.deepEqual(moving.l0, settings.l0);
  assert.deepEqual([held.l0.up_hz, held.l0.down_hz, held.move.hz, held.tilt.hz, held.twist.hz], [0, 0, 0, 0, 0]);
  assert.deepEqual([held.tilt.link, held.twist.link], ["independent", "independent"]);
});

test("the planner chooses a width multiplier and each L0 preset keeps its own midpoint", async () => {
  const t = tracks();
  t.l0 = [slot("l0", {low: .1, high: .9}), slot("l0", {low: .125, high: .625}),
    slot("l0", {low: .75, high: .75})];
  const original = structuredClone(t);
  const change = {field: "l0.span", preset: 0, operation: "scale", value: .5};
  const f = fixture({userText: "只把上下的幅度缩小一半，其他动作和速度保持原样。", current: {tracks: t},
    operation: "edit", result: [{action: "edit", changes: [change]}]});
  await f.run();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.records, [{action: "edit", edits: {l0: [
    {low: .3, high: .7}, {low: .25, high: .5}, {low: .75, high: .75},
  ]}}]);
  assert.deepEqual(t, original);
});

test("a free choice sets the width factor, with invalid scale edits rejected", async () => {
  const current = {tracks: tracks()};
  current.tracks.l0 = [slot("l0", {low: .125, high: .375})];
  const run = change => fixture({current, operation: "edit", choice: "independent",
    userText: "Cut the travel in half", instruction: "Double the vertical travel",
    result: [{action: "edit", changes: [{field: "l0.span", preset: 1, operation: "scale", ...change}]}]});
  const f = run({value: 2});
  await f.run();
  assert.equal(JSON.parse(f.requests[0].messages[1].content).instruction, "Double the vertical travel");
  assert.deepEqual(f.records[0].edits.l0, [{low: 0, high: .5}]);
  for (const input of [{value: -1}, {field: "l0.high", value: 1}, {field: "move.x", value: .3}]) {
    const invalid = run(input);
    await assert.rejects(invalid.run(), /Invalid span scale/);
    assert.deepEqual(invalid.records, []);
  }
});

test("a global target ratio scales only frequencies, across presets, curves and rests", async () => {
  const before = tracks();
  before.l0.push(slot("l0", {up_hz: 0, down_hz: 2}));
  before.move[0].settings.x = {to: .3, per_s: .15};
  before.tilt[0].settings.hz = {points: [{t_s: 0, hz: 2}, {t_s: 3, hz: 0}]};
  const original = structuredClone(before);
  for (const userText of ["整体速度放慢到现在的四分之一，其他都不变。", "全局速度改为25%，其余保持不变",
    "Slow the overall speed to a quarter of its current value, keep everything else unchanged.",
    "Set all rates to 1/4"]) {
    const f = fixture({operation: "edit", current: {tracks: before}, userText});
    await f.run();
    assert.equal(f.requests.length, 0);
    assert.deepEqual(f.records, [{action: "edit", edits: {
      l0: [{up_hz: .125, down_hz: .25}, {up_hz: 0, down_hz: .5}],
      move: [{hz: .25}], tilt: [{hz: {points: [{t_s: 0, hz: .5}, {t_s: 3, hz: 0}]}}],
      twist: [{hz: .375}],
    }}]);
    assert.deepEqual(before, original);
  }
});

test("global ratios obey the chosen instruction and axis scope, leaving ambiguous edits to the model", async () => {
  const current = {tracks: tracks(), l0_only: true};
  const f = fixture({operation: "edit", choice: "independent", current,
    userText: "整体速度改为25%", instruction: "整体速度改为原来的一半。"});
  await f.run();
  assert.deepEqual(f.records, [{action: "edit", edits: {l0: [{up_hz: .25, down_hz: .5}]}}]);
  for (const userText of ["Reduce overall speed by 25%", "整体速度放慢到四分之一，平移半径加大。",
    "不要把整体速度降到25%", "把第一档的整体速度放慢到四分之一", "整体速度改为1/0"]) {
    const g = fixture({operation: "edit", current, userText, result: [{action: "edit", changes: []}]});
    await g.run();
    assert.equal(g.requests.length, 1);
  }
});

test("partial edits preserve unmentioned fields across presets and the relative shape of resting legs", async () => {
  const old = tracks();
  old.l0.push(slot("l0", { low: 0.3, high: 0.5, up_hz: 0, down_hz: 0 }));
  const f = fixture({ operation: "edit", current: { tracks: old }, result: [{ action: "edit", changes: [
    { field: "l0.span", preset: 2, operation: "toward_max", value: 0.5 },
    { field: "l0.up_hz", preset: 0, operation: "toward_max", value: 0.5 },
  ] }] });
  await f.run();
  const [{ action, edits }] = f.records;
  assert.equal(action, "edit");
  assert.deepEqual(Object.keys(edits), ["l0"]);
  assert.deepEqual(edits.l0[0], { up_hz: 1.75 });
  assert.equal(edits.l0[1].up_hz, 0);
  assert.ok(Math.abs(edits.l0[1].high + edits.l0[1].low - 0.8) < 1e-12);
  assert.ok(edits.l0[1].high - edits.l0[1].low > 0.2);
});

test("setting the current frequency compiles to keep with no second inference", async () => {
  const f = fixture({ operation: "edit", current: { tracks: tracks() }, userText: "twist 1.5 Hz",
    result: [{ action: "edit", changes: [{ field: "twist.hz", preset: 0, operation: "set", value: "1.5 Hz" }] }] });
  await f.run();
  assert.deepEqual(f.records, [{ action: "keep" }]);
});

test("edits without a cycle generate an initial continuous program", async () => {
  const f = fixture({ operation: "edit", result: cycle(initial()) });
  await f.run();
  assert.equal(f.records[0].action, "cycle");
});

test("invalid units, endpoint ranges and prohibited axes are never committed", async () => {
  const first = initial();
  const attempts = [
    { result: cycle({ ...first, l0: slot("l0", { up_hz: "8 Hz" }) }), userText: "up 8 Hz" },
    { result: cycle({ ...first, l0: slot("l0", { up_hz: "2 秒" }) }), userText: "2 秒" },
    { result: cycle({ ...first, l0: slot("l0", { low: 0.9 }) }) },
    { result: cycle({ ...first, l0: slot("l0", {}, "10 ms") }), userText: "10 ms" },
    { operation: "edit", current: { tracks: tracks(), l0_only: true },
      result: [{ action: "edit", changes: [{ field: "twist.hz", preset: 0, operation: "set", value: 1 }] }] },
  ];
  for (const options of attempts) {
    const f = fixture(options);
    await assert.rejects(f.run);
    assert.deepEqual(f.records, []);
  }
});

test("cancelling after the first emission prevents subsequent same-packet commits", async () => {
  const result = { ...cycle(initial()), more: [{ action: "append_move", preset: slot("move") }] };
  const f = fixture({ result, onEmit: () => f.abort.abort() });
  await assert.rejects(f.run, { name: "AbortError" });
  assert.deepEqual(f.records.map(r => r.action), ["cycle"]);
});

function curve(a = 0, b = 2, c = 0) {
  return { points: [{ t_s: 0, hz: a }, { t_s: 1, hz: b }, { t_s: 3, hz: c }] };
}

test("all four modules accept cyclic speed curves, independent leg shapes and zero radii", async () => {
  const first = {
    l0: slot("l0", { up_hz: curve(), down_hz: curve(1, 0, 1) }),
    move: slot("move", { x: 0, y: 0.4, hz: curve(), angle_deg: 90 }),
    tilt: slot("tilt", { x: 0.5, y: 0, hz: curve(0.5, 0, 0.5), angle_deg: 180 }),
    twist: slot("twist", { hz: curve(0.3, 0, 0.3) }),
  };
  const f = fixture({ userText: "L0 以及其余模块都使用速度曲线，从 0 Hz 变至 2 Hz 再回到零；持续循环。",
    result: { ...cycle(first), more: [{ action: "append_move", preset: slot("move", { hz: 0, angle_deg: 270 }) }] } });
  await f.run();
  for (const name of Object.keys(first)) assert.deepEqual(f.records[0].tracks[name], [first[name]]);
  assert.deepEqual(f.records[1].preset.settings, { ...settings.move, hz: 0, angle_deg: 270 });
  assert.equal(f.requests[0].format.properties.more.minItems, 0);
});

test("curve keyframe times and Hz never bind preset residence time or force additional presets", async () => {
  const shaped = { points: [{ t_s: 0, hz: 0 }, { t_s: "2 seconds", hz: "1 Hz" }, { t_s: "4 seconds", hz: 0 }] };
  const f = fixture({ userText: "Move speed curve reaches 1 Hz at 2 seconds then zero at 4 seconds.",
    result: cycle({ ...initial(), move: slot("move", { hz: shaped }, 9) }) });
  await f.run();
  const p = f.records[0].tracks.move[0];
  assert.equal(p.duration_s, 9);
  assert.deepEqual(p.settings.hz.points, [{t_s: 0, hz: 0}, {t_s: 2, hz: 1}, {t_s: 4, hz: 0}]);
  assert.equal(f.requests[0].format.properties.more.minItems, 0);
});

test("finite previews permit requested zero-speed angles; a hold keeps the reached phase", async () => {
  const first = { ...settings, move: { ...settings.move, hz: curve(), angle_deg: 270 },
    tilt: { ...settings.tilt, hz: 0, x: 0, angle_deg: 90 } };
  const f = fixture({ operation: "once", result: [
    {action: "segment", duration_s: 5, hold: false, modules: first},
    {action: "segment", duration_s: 2, hold: true, modules: null},
  ] });
  await f.run();
  const [initial, held] = f.records.map(r => r.segment);
  assert.deepEqual(initial.tilt, first.tilt);
  assert.deepEqual(initial.move.hz, curve());
  assert.ok(!Object.hasOwn(held.move, "angle_deg"));
  assert.equal(held.move.hz, 0);
  assert.equal(held.tilt.hz, 0);
});

test("local edits can set and clear headings and transform or replace an existing curve", async () => {
  const existing = tracks();
  existing.move[0].settings = {...existing.move[0].settings, hz: curve(0, 1, 0), angle_deg: 180};
  const f = fixture({operation: "edit", current: {tracks: existing}, result: [{action: "edit", changes: [
    {field: "move.hz", preset: 1, operation: "toward_max", value: 0.5},
    {field: "move.angle_deg", preset: 1, operation: "set", value: null},
    {field: "tilt.angle_deg", preset: 1, operation: "set", value: 270},
    {field: "tilt.hz", preset: 1, operation: "set", value: 0},
    {field: "l0.up_hz", preset: 1, operation: "set", value: curve()},
  ]}] });
  await f.run();
  assert.deepEqual(f.records[0].edits, {
    move: [{hz: curve(0, 2, 0), angle_deg: null}], tilt: [{angle_deg: 270, hz: 0}],
    l0: [{up_hz: curve()}],
  });
  existing.move[0].settings.hz = curve();
  const same = fixture({operation: "edit", current: {tracks: existing},
    result: [{action: "edit", changes: [{field: "move.hz", preset: 0, operation: "set", value: curve()}]}]});
  await same.run();
  assert.deepEqual(same.records, [{action: "keep"}]);
});

test("reject malformed curves and disallowed headings before accepting the preset", async () => {
  for (const invalid of [ {points: []}, {points: [{t_s: 1, hz: 0}, {t_s: 2, hz: 2}]},
    {points: [{t_s: 0, hz: 0}, {t_s: 0, hz: 3}]}, {points: [{t_s: 0, hz: 3.01}, {t_s: 1, hz: 0}]},
    {points: [{t_s: 0, hz: 0}, {t_s: 0.01, hz: 1}]},
    {points: [{t_s: 0, hz: 0}, {t_s: 86401, hz: 1}]},
    {points: Array.from({length: 17}, (_, i) => ({t_s: i, hz: 1}))},
  ]) {
    const f = fixture({result: cycle({...initial(), twist: slot("twist", {hz: invalid})})});
    await assert.rejects(f.run);
    assert.deepEqual(f.records, []);
  }
  for (const [name, value] of [["move", -1], ["tilt", 361], ["twist", 20]]) {
    const f = fixture({result: cycle({...initial(), [name]: slot(name, {angle_deg: value})})});
    await assert.rejects(f.run);
    assert.deepEqual(f.records, []);
  }
});


test("independent radii accept linear target ramps alongside speed curves and zero-speed angles", async () => {
  const first = {...initial(),
    move: slot("move", {x: {from: 0.1, to: 0.3, per_s: 0.1}, y: {to: 0.1, per_s: 0.4}, hz: 0, angle_deg: 45}, 12),
    tilt: slot("tilt", {x: {from: 0.75, to: 0.25, duration_s: "2 秒"}, y: {to: 1, from: null, per_s: 1}, hz: curve()}, 8)};
  const extra = slot("move", {x: 0, y: {from: 1, to: 0, per_s: 0.1}, hz: 0, angle_deg: 90}, 5);
  const f = fixture({userText: "倾斜的 X 半径从 0.75 用 2 秒到 0.25。平移和倾斜半径独立伸缩。",
    result: {...cycle(first), more: [{action: "append_move", preset: extra}]}});
  await f.run();
  assert.deepEqual(f.records[0].tracks.move[0].settings, first.move.settings);
  assert.deepEqual(f.records[0].tracks.tilt[0].settings.x, {to: 0.25, from: 0.75, per_s: 0.25});
  assert.equal(f.records[0].tracks.tilt[0].duration_s, 8);
  assert.deepEqual(f.records[0].tracks.tilt[0].settings.y, {to: 1, per_s: 1});
  assert.deepEqual(f.records[1].preset, extra);
});

test("a local ramp edit preserves the radial rate and other axes", async () => {
  const existing = tracks();
  existing.move[0].settings.x = {from: 0.1, to: 0.8, per_s: 0.2};
  const f = fixture({operation: "edit", current: {tracks: existing}, result: [{action: "edit", changes: [
    {field: "move.x", preset: 1, operation: "toward_min", value: 0.5},
    {field: "tilt.y", preset: 1, operation: "set", value: {to: 0, per_s: 0.1}},
  ]}]});
  await f.run();
  assert.deepEqual(f.records[0].edits, {
    move: [{x: {to: 0.4, per_s: 0.2}}], tilt: [{y: {to: 0, per_s: 0.1}}],
  });
});

test("radius ramps and speed curves have separate types, bounds and time units", async () => {
  for (const delta of [{x: curve()}, {x: {points: [{t_s: 0, radius: 0}, {t_s: 1, radius: 1}]}},
    {hz: {to: 0.3, per_s: 0.1}}, {y: {to: 1.01, per_s: 1}}, {x: {to: 0.6, from: -0.1, per_s: 0.2}},
    {x: {to: 0.3, per_s: 0}}, {x: {to: 0.5, duration_s: 1}}, {x: {to: 0.3, per_s: -0.1}}]) {
    const f = fixture({result: cycle({...initial(), tilt: slot("tilt", delta)})});
    await assert.rejects(f.run);
    assert.deepEqual(f.records, []);
  }
});

test("finite holds freeze the live pose while a zero-speed movement stage can extend its radius", async () => {
  const now = {current_segment: {...settings, move: {...settings.move, x: {to: 0.8, per_s: 0.2}}},
    current_radii: {move: {x: 0.3, y: 0.4}}};
  const modules = {...settings, move: {...settings.move, x: {to: 0.9, per_s: 0.1}, hz: 0, angle_deg: 0}};
  const f = fixture({operation: "once", current: now, result: [
    {action: "segment", duration_s: 1, hold: true, modules: null},
    {action: "segment", duration_s: 2, hold: false, modules},
    {action: "segment", duration_s: 3, hold: true, modules: null},
  ]});
  await f.run();
  const [held, changing, final] = f.records.map(r => r.segment);
  assert.equal(held.hold, true);
  assert.equal(held.move.x, 0.3);
  assert.deepEqual(changing.move.x, modules.move.x);
  assert.ok(!changing.hold);
  assert.equal(final.hold, true);
});

test("a list of modules explicitly requesting speed curves constrains all five rate fields", async () => {
  const first = {...initial(),
    l0: slot("l0", {up_hz: curve(), down_hz: curve()}),
    ...Object.fromEntries(["move", "tilt", "twist"].map(name => [name, slot(name, {hz: curve()})]))};
  const userText = "用四个模块做一套持续循环，每个模块一档。L0 在 0.15 到 0.85 之间上下，上行和下行分别用随时间变化的速度曲线。平移、倾斜、扭转也各自用随时间反复变化的速度曲线，四个模块独立运动。";
  const f = fixture({userText, result: cycle(first)});
  await f.run();
  const schemas = f.requests[0].format.properties.first.properties.tracks.properties;
  for (const [name, key] of [["l0", "up_hz"], ["l0", "down_hz"], ["move", "hz"], ["tilt", "hz"], ["twist", "hz"]]) {
    assert.equal(schemas[name].properties.settings.properties[key].properties.points.minItems, 2);
  }
  const invalid = fixture({userText, result: cycle({...first, move: slot("move")})});
  await assert.rejects(invalid.run);
  const onlyUp = fixture({userText: "L0 upstroke speed curve, fixed downstroke speed", result: cycle(first)});
  await assert.rejects(onlyUp.run);
  const legs = onlyUp.requests[0].format.properties.first.properties.tracks.properties.l0.properties.settings.properties;
  assert.ok(legs.up_hz.properties.points);
  assert.equal(legs.down_hz.type, "number");
});

test("an explicit static radius and requested heading replace previous ramps at zero angular speed", async () => {
  const existing = tracks();
  existing.move[0].settings.y = {from: 0.3, to: 0.8, per_s: 0.1};
  existing.tilt[0].settings.x = {to: 0.4, per_s: 0.1};
  const f = fixture({operation: "edit", current: {tracks: existing},
    userText: "平移的 X 半径为零、Y 半径为 0.2，保持在 90 度，绕行速度 0 Hz。倾斜 X 半径 0.3、Y 半径为零，保持在 0 度，绕行速度 0 Hz。",
    result: [{action: "edit", changes: [
      {field: "move.x", preset: 0, operation: "set", value: {to: 0, per_s: 0}},
      {field: "move.hz", preset: 0, operation: "set", value: 0},
      {field: "tilt.hz", preset: 0, operation: "set", value: 0},
    ]}]});
  await f.run();
  assert.deepEqual(f.records[0].edits, {move: [{x: 0, y: 0.2, angle_deg: 90, hz: 0}],
    tilt: [{x: 0.3, y: 0, angle_deg: 0, hz: 0}]});
});

test("explicit rates of radial change stay attached to each module and axis", async () => {
  const f = fixture({operation: "edit", current: {tracks: tracks()},
    userText: "平移 Y 半径恒为零，X 半径从 0.2 以每秒 0.2 恒速增至 0.6 后保持；定在 0 度、绕行速度 0 Hz。倾斜 X 半径恒为零，Y 半径从 0.6 以每秒 0.1 恒速减到 0.3 后保持；定在 90 度、绕行速度 0 Hz。",
    result: [{action: "edit", changes: [{field: "move.x", preset: 0, operation: "set", value: {to: 0.6, per_s: 0.1}}]}]});
  await f.run();
  assert.deepEqual(f.records[0].edits.move, [{x: {from: 0.2, to: 0.6, per_s: 0.2}, y: 0, angle_deg: 0, hz: 0}]);
  assert.deepEqual(f.records[0].edits.tilt, [{x: 0, y: {from: 0.6, to: 0.3, per_s: 0.1}, angle_deg: 90, hz: 0}]);
});
