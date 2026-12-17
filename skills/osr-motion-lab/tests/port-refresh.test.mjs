import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";

const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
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
async function panel(t) {
  const nodes = {};
  const el = id => nodes[id] ??= element();
  const document = Object.assign(element(), {
    hidden: false, getElementById: el, createElement: element, querySelectorAll: () => [],
  });
  const select = el("device-port");
  select.replaceChildren(new Option("Auto", "auto"));
  const state = {host_version: 12, session: "test", target: "simulator", phase: "waiting",
    positions: {}, device_connected: false, device_connecting: false, device_generation: 0};
  let now = 0, poll;
  const unexpected = [];
  t.after(() => assert.deepEqual(unexpected, [], "refresh may only read state and ports"));
  const view = {
    el, select, state, document, scans: 0, ports: inventory(),
    async advance(ms) {
      now += ms;
      await poll();
      await setImmediate();
    },
  };
  runInNewContext(app, {
    document, Option, AbortSignal: {timeout: noop}, performance: {now: () => now},
    window: {addEventListener: noop, OSRLocale: {t: key => key}},
    setTimeout(callback) { poll = callback; },
    async fetch(url, {method = "GET"} = {}) {
      if (method !== "GET" || !["./api/state", "./api/ports"].includes(url)) unexpected.push({method, url});
      if (url === "./api/state") return {ok: true, json: async () => ({...state})};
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
