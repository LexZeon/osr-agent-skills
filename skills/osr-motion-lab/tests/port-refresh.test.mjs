import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const strings = {};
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
  const el = id => nodes[id] ??= element();
  const document = Object.assign(element(), {
    hidden: false, getElementById: el, createElement: element, querySelectorAll: () => [],
  });
  const select = el("device-port");
  select.replaceChildren(new Option("Auto", "auto"));
  const state = {host_version: 12, session: "test", target: "simulator", phase: "waiting",
    positions: {}, device_connected: false, device_connecting: false, device_generation: 0, usb_standby: standby};
  let now = 0, poll;
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, [], "refresh may only read state and ports"));
  const locale = {language, t: key => strings.OSR_RUNTIME_STRINGS[locale.language]?.[key] ?? key};
  const window = Object.assign(element(), {crypto, OSRLocale: locale});
  const view = {
    el, select, state, document, window, scans: 0, ports: inventory(),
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
    setTimeout(callback) { poll = callback; },
    async fetch(url, options = {}) {
      const {method = "GET", headers} = options;
      if (method === "POST" && url === "./api/panel-closed" && crypto?.randomUUID) {
        view.closes.push(options);
        throw Error("Preview closed before its final response");
      }
      if (method === "POST" && url === "./api/connection" && standby) {
        view.connections.push(JSON.parse(options.body));
        Object.assign(state, {usb_standby: null, ...view.afterConnection});
        return {ok: true, json: async () => ({...state})};
      }
      if (method !== "GET" || !["./api/state", "./api/ports"].includes(url)) unexpected.push({method, url});
      if (url === "./api/state") {
        view.stateHeaders.push(headers);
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
