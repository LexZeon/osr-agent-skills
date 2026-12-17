import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const strings = {};
runInNewContext(readFileSync(new URL("../web/ui-strings.js", import.meta.url), "utf8"), {window: strings});
runInNewContext(readFileSync(new URL("../web/runtime-strings.js", import.meta.url), "utf8"), {window: strings});
const noop = () => {};
class Option {
  constructor(text, value) { Object.assign(this, {textContent: text, value, disabled: false}); }
}
function element() {
  return {
    dataset: {}, validity: {}, parentElement: {dataset: {}},
    classList: {toggle: noop}, style: {setProperty: noop},
    append: noop, setAttribute: noop, insertRow: element, insertCell: element,
    closest() { return this; }, querySelector() { return this; },
    addEventListener(name, listener) { this[name] = listener; },
    replaceChildren(...options) { this.options = options; this.value = options[0].value; },
    get selectedOptions() { return this.options.filter(option => option.value === this.value); },
  };
}

function inventory(...names) {
  return {serial_available: true, auto_port: names.length === 1 ? names[0] : null,
    ports: names.map(device => ({device, likely: true}))};
}

// Run the actual panel's state polls, advancing a virtual clock without WebGL or USB.
async function panel(t, {crypto, language, standby} = {}) {
  const nodes = {};
  const limitInputs = [];
  const el = id => nodes[id] ??= element();
  const document = Object.assign(element(), {
    hidden: false, getElementById: el, querySelectorAll: () => [],
    createElement(tag) {
      const node = element();
      if (tag === "input") {
        node.setCustomValidity = noop;
        node.reportValidity = () => node.valueAsNumber >= node.min && node.valueAsNumber <= node.max;
        Object.defineProperty(node, "valueAsNumber", {get: () => Number(node.value)});
        Object.defineProperty(node.validity, "valid", {get: node.reportValidity});
        limitInputs.push(node);
      }
      return node;
    },
  });
  const select = el("device-port");
  select.replaceChildren(new Option("Auto", "auto"));
  el("measure-axis").options = ["L0", "L1", "L2", "R0", "R1", "R2"].map(axis => new Option(axis, axis));
  const precise = el("measure-value");
  precise.setCustomValidity = noop;
  precise.reportValidity = () => precise.validity.valid;
  precise.validity.valid = true;
  Object.defineProperty(precise, "valueAsNumber", {get: () => Number(precise.value)});
  const state = {host_version: 12, session: "test", target: "simulator", phase: "waiting",
    positions: {}, device_connected: false, device_connecting: false, device_generation: 0, usb_standby: standby};
  let now = 0, poll;
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, [], "refresh may only read state and ports"));
  const locale = {language, t(key, params = {}) {
    const text = strings.OSR_RUNTIME_STRINGS[locale.language]?.[key] ??
      strings.OSR_UI_STRINGS[locale.language]?.[key] ?? key;
    return text.replace(/\{(\w+)\}/g, (match, name) => params[name] ?? match);
  }};
  const window = Object.assign(element(), {crypto, OSRLocale: locale});
  const view = {
    el, select, state, document, window, limitInputs, scans: 0, ports: inventory(),
    stateHeaders: [], portHeaders: [], closes: [], connections: [],
    async advance(ms) {
      now += ms;
      await poll();
      await setImmediate();
    },
  };
  runInNewContext(app, {
    document, Option, AbortSignal: {timeout: noop}, performance: {now: () => now},
    window,
    setTimeout(callback, delay) {
      if (callback.name === "poll") poll = callback;
      else { now += delay; callback(); }
    },
    async fetch(url, options = {}) {
      const {method = "GET", headers} = options;
      if (method === "POST" && url === "./api/measure" && view.measure) {
        view.measure(JSON.parse(options.body));
        return {ok: true, json: async () => ({...state})};
      }
      if (method === "POST" && url === "./api/panel-closed" && crypto?.randomUUID) {
        view.closes.push(options);
        throw Error("Preview closed before its final response");
      }
      if (method === "POST" && url === "./api/stop" && view.afterStop) {
        Object.assign(state, view.afterStop);
        return {ok: true, json: async () => ({...state})};
      }
      if (method === "POST" && url === "./api/connection" && (standby || view.afterConnection)) {
        view.connections.push(JSON.parse(options.body));
        Object.assign(state, {usb_standby: null, ...view.afterConnection});
        return {ok: true, json: async () => ({...state})};
      }
      if (method !== "GET" || !["./api/state", "./api/ports"].includes(url)) unexpected.push({method, url});
      if (url === "./api/state") {
        view.stateHeaders.push(headers);
        if (view.offline) throw Error("Connection lost");
        return {ok: true, json: async () => ({...state})};
      }
      view.portHeaders.push(headers);
      view.scans++;
      const body = view.ports;
      return {ok: true, json: async () => body};
    },
  });
  await setImmediate();
  return view;
}

test("an empty inventory recovers and preserves explicit port and travel across replug", async t => {
  const view = await panel(t);
  const {el, select} = view;
  assert.equal(el("device-ports-status").textContent, "device.ports.empty");
  assert.equal(el("device-connect").disabled, true);
  el("device-travel").value = "63.5";
  view.ports = inventory("COM3");
  await view.advance(2999);
  assert.equal(view.scans, 1);
  await view.advance(1);
  assert.equal(view.scans, 2);
  assert.equal(select.options[1].value, "COM3");
  assert.equal(el("device-connect").disabled, false);
  select.value = "COM3";
  select.change();
  view.ports = inventory("COM4");
  await view.advance(3000);
  assert.equal(select.value, "COM3");
  assert.equal(select.selectedOptions[0].disabled, true);
  assert.equal(el("device-connect").disabled, true);
  view.ports = inventory("COM3", "COM4");
  await view.advance(3000);
  assert.equal(select.value, "COM3");
  assert.equal(el("device-connect").disabled, false);
  assert.equal(el("device-travel").value, "63.5");
});

test("a failed scan blocks stale choices and recovers without a manual refresh", async t => {
  const view = await panel(t);
  view.ports = inventory("COM3");
  await view.advance(3000);
  const port = view.select.options[1];
  view.ports = null;
  await view.advance(3000);
  assert.equal(view.el("device-ports-status").textContent, "device.ports.failed");
  assert.equal(view.el("device-connect").disabled, true);
  view.ports = inventory("COM3");
  await view.advance(3000);
  assert.equal(view.select.options[1], port, "unchanged options stay in place");
  assert.equal(view.el("device-ports-status").textContent, "");
  assert.equal(view.el("device-connect").disabled, false);
});

test("suspend scans while hidden, connecting or connected and ignore a late inventory", async t => {
  const view = await panel(t);
  view.document.hidden = true;
  view.document.visibilitychange();
  await view.advance(3000);
  view.document.hidden = false;
  view.document.visibilitychange();
  view.state.device_connecting = true;
  await view.advance(3000);
  assert.equal(view.scans, 1);
  view.state.device_connecting = false;
  let finish;
  view.ports = new Promise(resolve => { finish = resolve; });
  await view.advance(3000);
  await view.advance(3000);
  assert.equal(view.scans, 2, "only one scan may be pending");
  Object.assign(view.state, {target: "hardware", device_connected: true, device_generation: 1});
  await view.advance(3000);
  finish(inventory("COM9"));
  await setImmediate();
  await view.advance(3000);
  assert.equal(view.scans, 2);
  assert.equal(view.select.options.length, 1, "stale COM9 must not replace the current list");
  view.ports = inventory("COM3");
  Object.assign(view.state, {target: "simulator", device_connected: false, device_generation: 2});
  await view.advance(32);
  assert.equal(view.scans, 3, "rescan on disconnect");
  assert.equal(view.select.options[1].value, "COM3");
});

test("only a matching, available port shows a past handshake and its local time", async t => {
  const view = await panel(t, {language: "en"});
  const {el, select, state, window} = view;
  const note = el("device-usb-check");
  view.ports = inventory("COM3");
  await view.advance(3000);
  assert.equal(note.hidden, true, "enumeration alone is not a communication check");
  state.usb_check = {status: "verified", port: "COM3", firmware: "TCode v0.3",
    axes: ["L0", "L1", "L2", "R0", "R1", "R2"], checked_at: 1720000000};
  await view.advance(32);
  assert.equal(note.hidden, false);
  const date = new Date(1720000000000);
  assert.equal(el("usb-check-heading").textContent, "Last communication check · " + date.toLocaleString("en"));
  assert.equal(el("usb-check-details").textContent, "COM3 · TCode v0.3 · L0 L1 L2 R0 R1 R2");
  assert.match(el("usb-check-result").textContent, /port was released.*No connection.*did not center/);
  assert.equal(el("device-state").textContent, "Simulator output");
  window.OSRLocale.language = "zh";
  window["osr-language-change"]();
  assert.equal(el("usb-check-heading").textContent, "最近一次通信检查 · " + date.toLocaleString("zh-CN"));
  assert.match(el("usb-check-result").textContent, /握手成功.*串口已释放.*未连接.*未执行回中/);
  view.ports = inventory("COM3", "COM4");
  await view.advance(3000);
  assert.equal(note.hidden, true, "ambiguous automatic selection");
  select.value = "COM3";
  select.change();
  assert.equal(note.hidden, false);
  select.value = "COM4";
  select.change();
  assert.equal(note.hidden, true);
  select.value = "COM3";
  select.change();
  view.ports = inventory("COM4");
  await view.advance(3000);
  assert.equal(note.hidden, true, "unplugged explicit port");
  view.ports = inventory("COM3");
  await view.advance(3000);
  assert.equal(note.hidden, false);
  view.ports = null;
  await view.advance(3000);
  assert.equal(note.hidden, true, "stale list after a scan error");
  view.ports = inventory("COM3");
  await view.advance(3000);
  assert.equal(note.hidden, false);
  state.device_connecting = true;
  await view.advance(32);
  assert.equal(note.hidden, true);
  Object.assign(state, {target: "hardware", device_connected: true, device_connecting: false});
  await view.advance(32);
  assert.equal(note.hidden, true);
});

test("missing fields and unsuccessful checks never imply a current connection", async t => {
  const view = await panel(t, {language: "en"});
  const {el, state} = view;
  const note = el("device-usb-check");
  view.ports = inventory("COM3");
  await view.advance(3000);
  for (const status of ["unavailable", "ambiguous", "busy", "failed", "connected", "skipped"]) {
    state.usb_check = {status, port: status === "connected" ? "COM3" : undefined};
    await view.advance(32);
    assert.equal(note.hidden, false);
    assert.equal(el("usb-check-heading").textContent, "Last communication check");
    assert.equal(el("usb-check-result").textContent, strings.OSR_RUNTIME_STRINGS.en["device.check." + status]);
    assert.equal(el("device-state").textContent, "Simulator output");
    assert.equal(el("device-connect").disabled, false);
  }
  for (const check of [{status: "verified"}, {}, {status: "other"}, null, undefined]) {
    state.usb_check = check;
    await view.advance(32);
    assert.equal(note.hidden, true);
  }
});

test("each page uses one unique ID only on state polls and unregisters on pagehide", async t => {
  let count = 0;
  const crypto = {randomUUID: () => "00000000-0000-4000-8000-00000000000" + ++count};
  const first = await panel(t, {crypto});
  const second = await panel(t, {crypto});
  await first.advance(3000);
  await first.advance(3000);
  assert.equal(count, 2);
  const id = first.stateHeaders[0]["X-OSR-Panel"];
  assert.ok(id);
  assert.notEqual(id, second.stateHeaders[0]["X-OSR-Panel"]);
  assert.equal(first.stateHeaders.length, 3);
  assert.ok(first.stateHeaders.every(headers => headers["X-OSR-Panel"] === id));
  assert.ok(first.portHeaders.every(headers => !headers?.["X-OSR-Panel"]));
  assert.equal(first.closes.length, 0);
  first.window.pagehide();
  await setImmediate();
  assert.equal(second.closes.length, 0);
  assert.equal(first.closes.length, 1);
  const [request] = first.closes;
  assert.equal(request.headers["Content-Type"], "application/json");
  assert.equal(request.keepalive, true);
  assert.deepEqual(JSON.parse(request.body), {panel_id: id});
});

test("pages without randomUUID still poll and never send a close request", async t => {
  const view = await panel(t, {crypto: {}});
  await view.advance(3000);
  assert.equal(view.scans, 2);
  assert.equal(view.stateHeaders.length, 2);
  assert.ok(view.stateHeaders.every(headers => !headers?.["X-OSR-Panel"]));
  view.window.pagehide?.();
  assert.equal(view.closes.length, 0);
});

const standby = {port: "COM3", firmware: "TCode v0.3", axes: ["L0", "L1", "L2", "R0", "R1", "R2"]};

test("a held port stays read-only while simulation runs and can be released independently", async t => {
  const view = await panel(t, {language: "zh", standby});
  const {el, window, state, select} = view;
  assert.equal(el("device-standby").hidden, false);
  assert.equal(el("device-state").textContent, "真机已连接 · 只读");
  assert.equal(el("standby-details").textContent, "COM3 · TCode v0.3 · L0 L1 L2 R0 R1 R2");
  assert.match(el("standby-note").textContent, /输出已锁定.*模拟器.*实测.*毫米.*校准/);
  assert.equal(el("standby-release").textContent, "释放串口");
  assert.equal(el("device-ports-status").textContent, "");
  assert.equal(el("device-connect").disabled, false, "the held port needs no inventory match");
  assert.equal(el("device-travel").disabled, false);
  assert.equal(el("standby-release").disabled, false);
  assert.equal(el("center-all").disabled, true);
  assert.equal(el("demo").hidden, false);
  assert.match(el("output-scope").textContent, /^模拟器/);
  state.phase = "playing";
  state.usb_check = {status: "verified", port: "COM3"};
  view.ports = inventory("COM3", "COM7");
  await view.advance(3000);
  assert.equal(el("device-usb-check").hidden, true);
  assert.deepEqual(select.options.map(option => option.value), ["auto", "COM3"]);
  window.OSRLocale.language = "en";
  window["osr-language-change"]();
  assert.equal(el("device-state").textContent, "Device connected · Read-only");
  assert.match(el("standby-note").textContent, /locked.*simulator.*millimeters/);
  assert.equal(el("standby-release").textContent, "Release port");
  assert.deepEqual(view.connections, []);
  view.afterConnection = {usb_check: null};
  await el("standby-release").click();
  assert.deepEqual(view.connections, [{action: "disconnect"}]);
  assert.equal(el("device-standby").hidden, true);
  assert.equal(el("device-state").textContent, "Simulator output");
  assert.equal(el("status").textContent, "Playing");
  assert.deepEqual(select.options.map(option => option.value), ["auto", "COM3", "COM7"]);
});

test("only the held device can enter calibration and a positive travel is required", async t => {
  for (const selected of ["auto", "COM3"]) {
    const view = await panel(t, {language: "en", standby});
    const {el, select} = view;
    view.ports = null;
    await view.advance(3000);
    assert.equal(el("device-connect").disabled, false);
    assert.equal(el("device-connect").textContent, "Connect and calibrate");
    const travel = el("device-travel");
    travel.reportValidity = travel.setCustomValidity = noop;
    const submit = () => el("device-form").submit({preventDefault: noop});
    travel.valueAsNumber = 0;
    submit();
    travel.valueAsNumber = 64.5;
    select.value = "COM7";
    submit();
    assert.deepEqual(view.connections, []);
    select.value = selected;
    view.afterConnection = {target: "hardware", port: "COM3", device_connected: true, device_ready: false};
    submit();
    await setImmediate();
    assert.deepEqual(view.connections, [{action: "connect", port: "COM3", mm_total: 64.5}]);
    assert.equal(el("device-standby").hidden, true);
    assert.equal(el("device-state").textContent, "Calibration required");
  }
});

test("loss of a held connection restores the failed communication check", async t => {
  const view = await panel(t, {language: "zh", standby});
  Object.assign(view.state, {usb_standby: null, usb_check: {status: "failed", port: "COM3"}});
  await view.advance(32);
  assert.equal(view.el("device-standby").hidden, true);
  assert.equal(view.el("device-usb-check").hidden, false);
  assert.equal(view.el("usb-check-result").textContent, "未能验证设备通信。");
  assert.equal(view.el("device-connect").disabled, true);
  assert.deepEqual(view.connections, []);
});

const pairedDevice = {
  target: "hardware", port: "COM3", device_connected: true, device_profile: "local",
  device_armed: true, device_ready: false, device_centering: false, mm_total: null,
  measurement: {active: false}, travel_ceiling_mm: 180, profile_max_offset: 240,
};

test("paired hardware waits for chat, centers and loops without entering calibration", async t => {
  const view = await panel(t, {language: "zh"});
  const {el, state, window} = view;
  Object.assign(state, pairedDevice);
  await view.advance(32);
  assert.equal(el("output-scope").textContent, "真机 · COM3 · 六轴");
  assert.equal(el("status").textContent, "等待聊天动作指令");
  assert.match(el("hardware-display-note").textContent, /第一条动作指令.*慢速回中.*空载.*无遮挡/);
  assert.match(el("profile-limit").textContent, /六轴.*中点.*±240/);
  assert.match(el("device-connected-travel-label").textContent, /限速计算.*上界/);
  assert.equal(el("device-connected-travel").textContent, "180 毫米（未实测）");
  assert.equal(el("device-travel").value, undefined);
  assert.equal(el("device-form").hidden, true);
  assert.equal(el("mode-controls").hidden, false);
  assert.equal(el("measure-enter").hidden, false);
  assert.equal(el("measure-enter").textContent, "慢速回中并测量");
  for (const id of ["demo", "manual-controls", "hardware-centering"]) {
    assert.equal(el(id).hidden, true, id);
  }
  window.OSRLocale.language = "en";
  window["osr-language-change"]();
  assert.equal(el("device-state").textContent, "Waiting for a motion request");
  assert.match(el("hardware-display-note").textContent, /chat.*slowly center.*unloaded.*clear/);
  assert.equal(el("device-connected-travel").textContent, "180 mm (unmeasured)");
  assert.deepEqual(view.connections, []);
  Object.assign(state, {device_centering: true, device_armed: false, phase: "playing", cycling: true});
  await view.advance(32);
  assert.equal(el("status").textContent, "Centering slowly");
  assert.equal(el("segment").textContent, "Centering slowly");
  assert.equal(el("hardware-centering").hidden, true, "no manual controls while auto-centering");
  assert.equal(el("stop").disabled, false);
  assert.equal(el("device-disconnect").disabled, false);
  Object.assign(state, {device_centering: false, device_ready: true, tcode: "L05000I80"});
  await view.advance(32);
  assert.equal(el("status").textContent, "Looping");
  assert.equal(el("device-state").textContent, "Ready · Limited range");
  assert.match(el("hardware-display-note").textContent, /feedback is unavailable/);
  assert.equal(el("demo").hidden, true);
  assert.equal(el("measure-enter").hidden, false);
  assert.equal(el("measure-enter").disabled, false);
  assert.equal(el("output-code").textContent, "L05000I80");
  view.offline = true;
  await view.advance(32);
  assert.equal(el("status").textContent, "Preview reconnecting…");
  assert.equal(el("device-state").textContent, "Status unknown");
  assert.equal(el("output-code").textContent, "—");
  assert.match(el("hardware-display-note").textContent, /Motion may continue/);
  assert.equal(el("stop").disabled, false);
  view.offline = false;
  await view.advance(800);
  assert.equal(el("status").textContent, "Looping");
  assert.equal(el("output-code").textContent, "L05000I80");
  assert.deepEqual(view.connections, []);
  state.device_connected = false;
  await view.advance(32);
  assert.equal(el("status").textContent, "Device disconnected");
  assert.equal(el("profile-limit").textContent, "");
  assert.equal(el("output-code").textContent, "—");
});

test("full-range profiles show the reported ranges and preserve speed bounds and live measurement", async t => {
  const view = await panel(t, {language: "zh"});
  const {el, state, window} = view;
  const limits = {L0: [0, 9999], L1: [1200, 8800], L2: [2200, 7800],
    R0: [100, 9900], R1: [200, 9800], R2: [300, 9700]};
  const measure = {active: false, axis: "L0", limits, value: 5000, live: true};
  Object.assign(state, pairedDevice, {profile_full_range: true, profile_max_offset: null,
    measurement: measure, device_ranges: limits});
  await view.advance(32);
  assert.equal(el("hardware-status").textContent, "真机已连接 · 六轴全范围 · COM3");
  assert.equal(el("status").textContent, "等待聊天动作指令");
  assert.equal(el("profile-limit").textContent, "");
  assert.equal(el("device-connected-travel").textContent, "180 毫米（未实测）");
  Object.assign(state, {device_armed: false, device_centering: true, phase: "playing", cycling: true});
  await view.advance(32);
  assert.equal(el("status").textContent, "正在慢速回中");
  Object.assign(state, {device_centering: false, device_ready: true});
  await view.advance(32);
  assert.equal(el("status").textContent, "正在循环播放");
  assert.equal(el("device-state").textContent, "已就绪 · 六轴全范围");
  assert.equal(el("measure-enter").disabled, false);
  const requests = [];
  view.measure = command => {
    requests.push(command);
    if (command.action === "enter") {
      measure.active = true;
      Object.assign(state, {phase: "measuring", cycling: false});
    } else if (command.action === "axis") {
      measure.axis = command.axis;
    } else if (command.action === "position") {
      measure.value = command.value;
      state.positions[command.axis] = 5100;
      state.tcode = command.axis + "5100I50";
    } else if (command.action === "exit") {
      measure.active = false;
      state.phase = "holding";
    }
  };
  el("measure-enter").click();
  await setImmediate();
  assert.equal(el("controls-title").textContent, "真机测量 · 六轴全范围");
  assert.match(el("hardware-limits-note").textContent, /0～9999.*单步.*L0 联动/);
  window.OSRLocale.language = "en";
  window["osr-language-change"]();
  assert.equal(el("device-state").textContent, "Hardware measurement · Full device range");
  assert.equal(el("device-connected-travel").textContent, "180 mm (unmeasured)");
  for (const [axis, [low, high]] of Object.entries(limits)) {
    el("measure-axis").change({target: {value: axis}});
    await setImmediate();
    assert.equal(el("measure-range").min, low);
    assert.equal(el("measure-range").max, high);
    assert.match(el("hardware-limits-note").textContent, /Speed and step limits.*L0 linkage/);
    el("measure-range").valueAsNumber = 6100;
    el("measure-range").input();
    await setImmediate();
    assert.deepEqual(requests.at(-1), {action: "position", axis, value: 6100});
    assert.equal(el("measure-output").textContent, "COM3 · " + axis + " · Target 6100 · Sent 5100");
  }
  el("measure-exit").click();
  await setImmediate();
  assert.equal(el("device-state").textContent, "Ready · Full device range");
  assert.equal(el("manual-controls").hidden, true);
  assert.equal(el("measure-output").hidden, true);
  assert.equal(el("stop").disabled, false);
  assert.equal(el("device-disconnect").disabled, false);
  assert.deepEqual(view.connections, []);
});

test("paired full range uses measured L0 limits and can widen them within D2", async t => {
  const view = await panel(t, {language: "zh"});
  const {el, state, window, limitInputs} = view;
  const device = Object.fromEntries(el("measure-axis").options.map(({value}) => [value, [100, 9900]]));
  const limits = {...device};
  const measure = {active: true, axis: "L0", limits, value: 5000, live: false};
  Object.assign(state, pairedDevice, {device_ranges: device, measurement: measure,
    profile_full_range: true, profile_max_offset: null, firmware_timed: true, travel_ceiling_mm: null,
    device_centering: true, device_armed: false, phase: "measuring"});
  const requests = [];
  view.measure = command => {
    requests.push(command);
    const {action, axis, value} = command;
    if (action === "position") measure.value = value;
    if (action === "lower") limits[axis] = [value, limits[axis][1]];
    if (action === "upper") limits[axis] = [limits[axis][0], value];
    if (action === "limits") limits[axis] = [command.low, command.high];
    state.profile_measured = limits.L0[0] !== 100 || limits.L0[1] !== 9900;
  };
  await view.advance(32);
  const [low, high] = limitInputs;
  assert.equal(low.disabled, true);
  assert.equal(el("measure-lower").disabled, true);
  Object.assign(state, {device_centering: false, device_ready: true});
  await view.advance(32);
  assert.equal(el("measure-limits").hidden, false);
  assert.equal(low.disabled, false);
  for (const [action, value] of [["lower", 1800], ["upper", 8200]]) {
    const button = el("measure-" + action);
    assert.equal(button.hidden, false);
    assert.equal(button.disabled, false);
    el("measure-value").value = value;
    el("measure-value").change();
    await setImmediate();
    button.click();
    await setImmediate();
    assert.deepEqual(requests.at(-1), {action, axis: "L0", value});
  }
  assert.equal(el("measure-range").min, 1800);
  assert.equal(el("measure-range").max, 8200);
  assert.equal(el("measure-value").max, 8200);
  assert.equal(el("hardware-status").textContent, "真机已连接 · 测量范围 · COM3");
  assert.match(el("profile-limit").textContent, /L0 联动.*1800～8200/);
  assert.match(el("hardware-limits-note").textContent, /1800～8200.*100～9900/);
  assert.equal(low.min, 100);
  assert.equal(high.max, 9900);
  low.value = 0;
  low.change();
  assert.equal(requests.length, 4, "cannot widen beyond the device bounds");
  low.value = 500;
  low.change();
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "limits", axis: "L0", low: 500, high: 8200});
  assert.equal(el("measure-range").min, 500);
  window.OSRLocale.language = "en";
  window["osr-language-change"]();
  assert.equal(el("device-state").textContent, "Hardware measurement · Measured range");
  assert.match(el("profile-limit").textContent, /500–8200/);
  assert.match(el("hardware-limits-note").textContent, /500–8200.*100–9900/);
  assert.equal(el("device-connected-travel").textContent, "Simulator sync · Device execution");
  low.value = 100;
  high.value = 9900;
  high.change();
  await setImmediate();
  assert.equal(el("measure-range").max, 9900);
  assert.equal(el("profile-limit").textContent, "");
  assert.equal(el("device-state").textContent, "Hardware measurement · Full device range");
  assert.deepEqual(view.connections, []);
});

test("firmware timing replaces the travel estimate without implying measured device speed", async t => {
  const view = await panel(t, {language: "zh"});
  const {el, state, window} = view;
  const limits = Object.fromEntries(el("measure-axis").options.map(({value}) => [value, [0, 9999]]));
  Object.assign(state, pairedDevice, {
    profile_full_range: true, profile_max_offset: null, firmware_timed: true, travel_ceiling_mm: null,
    device_ready: true, device_armed: false, phase: "measuring", device_ranges: limits,
    measurement: {active: true, axis: "L0", limits, value: 6200, live: true},
    tcode: "L05500I50", positions: {L0: 5500},
  });
  await view.advance(32);
  assert.equal(el("device-connected-travel-label").textContent, "播放时序");
  assert.equal(el("device-connected-travel").textContent, "模拟器同步 · 设备执行");
  assert.match(el("hardware-limits-note").textContent, /0～9999.*L0 联动.*未读取真机速度反馈/);
  assert.doesNotMatch(el("hardware-limits-note").textContent, /单步|限速|毫米/);
  assert.match(el("measure-output").textContent, /目标 6200 · 已发指令 5500/);
  window.OSRLocale.language = "en";
  window["osr-language-change"]();
  assert.equal(el("device-connected-travel-label").textContent, "Playback timing");
  assert.equal(el("device-connected-travel").textContent, "Simulator sync · Device execution");
  assert.match(el("hardware-limits-note").textContent, /no speed feedback/);
  assert.doesNotMatch(el("hardware-limits-note").textContent, /step limits| mm/);
  assert.equal(el("measure-output").textContent, "COM3 · L0 · Target 6200 · Sent 5500");
  Object.assign(state, {firmware_timed: false, travel_ceiling_mm: 180});
  await view.advance(32);
  assert.equal(el("device-connected-travel").textContent, "180 mm (unmeasured)");
  assert.match(el("hardware-limits-note").textContent, /step limits/);
  assert.deepEqual(view.connections, []);
});

test("stop and disconnect are available during paired centering", async t => {
  const view = await panel(t, {language: "zh"});
  const {el, state} = view;
  Object.assign(state, pairedDevice, {device_armed: false, device_centering: true});
  await view.advance(32);
  view.afterStop = {device_centering: false, device_armed: true, phase: "stopped"};
  el("stop").click();
  await setImmediate();
  assert.equal(state.device_centering, false);
  assert.equal(el("status").textContent, "等待聊天动作指令");
  view.afterConnection = {target: "simulator", device_connected: false, device_profile: "", device_armed: false};
  await el("device-disconnect").click();
  assert.deepEqual(view.connections, [{action: "disconnect"}]);
  assert.equal(el("device-state").textContent, "模拟器输出");
  assert.equal(el("hardware-notice").hidden, true);
  assert.equal(el("device-details").hidden, true);
  assert.equal(el("device-form").hidden, false);
  assert.equal(el("demo").hidden, false);
  assert.equal(el("demo").disabled, false);
  assert.equal(el("measure-enter").hidden, false);
  assert.equal(el("measure-enter").disabled, false);
});

test("failed pairing reports the cause and never advertises live output", async t => {
  const view = await panel(t, {language: "en"});
  const {el, state, window} = view;
  Object.assign(state, {profile_error: "Identity mismatch", device_profile: "local", device_armed: true});
  await view.advance(32);
  assert.equal(el("profile-error").hidden, false);
  assert.match(el("profile-error").textContent, /paired device.*Identity mismatch/);
  assert.equal(el("hardware-notice").hidden, true);
  assert.equal(el("device-state").textContent, "Pairing failed");
  assert.equal(el("status").textContent, "Playback locked");
  assert.equal(el("device-disconnect").hidden, false);
  assert.equal(el("device-disconnect").disabled, false);
  assert.equal(el("measure-enter").disabled, true);
  assert.equal(el("demo").disabled, true);
  window.OSRLocale.language = "zh";
  window["osr-language-change"]();
  assert.match(el("profile-error").textContent, /连接失败.*Identity mismatch/);
  view.afterConnection = {profile_error: "", device_profile: ""};
  await el("device-disconnect").click();
  assert.deepEqual(view.connections, [{action: "disconnect"}]);
  assert.equal(el("device-state").textContent, "模拟器输出");
  assert.equal(el("device-disconnect").hidden, true);
  assert.equal(el("measure-enter").disabled, false);
  Object.assign(state, {target: "hardware",
    device_connected: true, device_armed: false, mm_total: 64.5});
  await view.advance(32);
  assert.equal(el("profile-error").hidden, true);
  assert.equal(el("device-state").textContent, "待校准");
  assert.equal(el("device-connected-travel-label").textContent, "L0 实测满行程");
  assert.equal(el("device-connected-travel").textContent, "64.5 毫米");
});

test("paired measurement centers first, streams all six axes and keeps limits read-only", async t => {
  const view = await panel(t, {language: "zh"});
  const {el, state, window} = view;
  const axis = el("measure-axis");
  const limits = Object.fromEntries(axis.options.map(({value}) => [value, [4740, 5260]]));
  const measure = {active: false, axis: "L0", limits, value: 5000, live: true};
  Object.assign(state, pairedDevice, {measurement: measure, profile_max_offset: 260,
    device_ranges: {L0: [0, 9999]}});
  const requests = [];
  view.measure = command => {
    requests.push(command);
    switch (command.action) {
      case "enter":
      case "center_all":
        Object.assign(state, {phase: "measuring", device_ready: false, device_centering: true, device_armed: false});
        measure.active = true;
        break;
      case "axis": Object.assign(measure, {axis: command.axis, value: 5000}); break;
      case "position": case "send": measure.value = command.value; break;
      case "live": measure.live = command.value; break;
      case "center": measure.value = 5000; break;
      case "exit": measure.active = false; state.phase = "holding"; break;
    }
  };
  await view.advance(32);
  el("measure-enter").click();
  await setImmediate();
  assert.deepEqual(requests, [{action: "enter"}]);
  assert.equal(el("status").textContent, "正在慢速回中");
  assert.match(el("hardware-display-note").textContent, /完成后可测量真机/);
  assert.equal(el("measure-output").hidden, true);
  assert.equal(el("manual-controls").disabled, true);
  assert.equal(el("center-all").disabled, true);
  assert.equal(el("centering-stop").disabled, false);
  const drag = value => {
    el("measure-range").valueAsNumber = value;
    el("measure-range").input();
  };
  drag(5100);
  assert.equal(requests.length, 1, "nothing is sent before centering finishes");
  Object.assign(state, {device_centering: false, device_ready: true});
  await view.advance(32);
  assert.equal(el("manual-controls").disabled, false);
  assert.equal(el("manual-controls").hidden, false);
  assert.equal(el("measure-exit").disabled, false);
  assert.equal(el("measure-range").min, 4740);
  assert.equal(el("measure-range").max, 5260);
  assert.match(el("hardware-limits-note").textContent, /4740～5260.*不会改写/);
  assert.equal(el("measure-output").hidden, false);
  assert.match(el("measure-output").textContent, /L0 · 目标 5000 · 已发指令/);
  assert.equal(el("measure-limits").hidden, true);
  for (const id of ["measure-lower", "measure-upper"]) {
    assert.equal(el(id).hidden, true);
    assert.equal(el(id).disabled, true);
    el(id).click();
  }
  assert.equal(requests.length, 1, "no calibration writes");
  window.OSRLocale.language = "en";
  window["osr-language-change"]();
  assert.match(el("hardware-limits-note").textContent, /4740–5260.*unchanged/);
  assert.equal(el("device-state").textContent, "Hardware measurement · Limited range");
  for (const option of axis.options) {
    axis.value = option.value;
    axis.change({target: axis});
    await setImmediate();
    assert.deepEqual(requests.at(-1), {action: "axis", axis: option.value});
    drag(5070);
    drag(5090);
    drag(5100);
    await setImmediate();
    assert.deepEqual(requests.at(-1), {action: "position", axis: option.value, value: 5100});
  }
  const precise = el("measure-value");
  precise.value = 4980;
  precise.change();
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "position", axis: "R2", value: 4980});
  el("measure-live").change({target: {checked: false}});
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "live", value: false});
  drag(4850);
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "position", axis: "R2", value: 4850});
  assert.match(el("measure-output").textContent, /R2 · Target 4850 · Sent .*Manual send/);
  el("measure-send").click();
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "send", axis: "R2", value: 4850});
  el("measure-center").click();
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "center", axis: "R2"});
  el("center-all").click({currentTarget: el("center-all")});
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "center_all"});
  assert.equal(el("manual-controls").disabled, true);
  Object.assign(state, {device_centering: false, device_ready: true});
  await view.advance(32);
  el("measure-exit").click();
  await setImmediate();
  assert.deepEqual(requests.at(-1), {action: "exit"});
  assert.equal(el("manual-controls").hidden, true);
  assert.equal(el("measure-enter").disabled, false);
  assert.equal(el("demo").hidden, true);
});
