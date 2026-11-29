/* Motion Lab host for the bundled SR6 simulator. */
(() => {
  "use strict";
  const el = id => document.getElementById(id);
  const {t} = window.OSRLocale;
  const axes = ["L0", "L1", "L2", "R0", "R1", "R2"];
  const definitions = [
    {track: "l0", axes: ["L0"], color: "#a6e5d1"},
    {track: "move", axes: ["L2", "L1"], color: "#e6ba88"},
    {track: "tilt", axes: ["R1", "R2"], color: "#aca8ef"},
    {track: "twist", axes: ["R0"], color: "#8ec8ea"},
  ];
  const samples = [];
  const timeWindow = 4000;
  let lastState = null;
  let sending = false;
  let disconnected = false;
  let savedRange = null;
  let commandError = null;
  let editCounter = 0;
  const queue = [];
  let previousTCode = "";
  let simulator = null;
  let cameraStart;
  let centerStart;

  try {
    simulator = new window.OSREmulator(el("viewport"), {model: "SR6"});
    simulator.renderer.setClearColor(0x20272d);
    cameraStart = simulator.camera.position.clone();
    centerStart = simulator.controls.target.clone();
  } catch (error) {
    simulator = null;
    console.error(t("error.webgl"), error);
    el("reset-view").disabled = true;
  }

  el("reset-view").addEventListener("click", () => {
    if (!simulator) return;
    const {clientWidth: width, clientHeight: height} = el("viewport");
    const offset = cameraStart.clone().sub(centerStart).multiplyScalar(Math.max(1, .9 * height / width));
    simulator.controls.target.copy(centerStart);
    simulator.camera.position.copy(centerStart).add(offset);
    simulator.camera.updateProjectionMatrix();
    simulator.controls.update();
  });

  const formatPair = (axes, positions) => axes.map(key => String(positions[key]).padStart(4, "0")).join(" / ");
  const traces = definitions.map(definition => {
    const panel = document.createElement("article");
    panel.className = "trace";
    const header = document.createElement("header");
    const title = document.createElement("h3");
    const axis = document.createElement("span");
    header.append(title, axis);
    const canvas = document.createElement("canvas");
    const value = document.createElement("output");
    value.textContent = "—";
    const preset = document.createElement("p");
    preset.className = "track-preset";
    preset.hidden = true;
    panel.append(header, canvas, value, preset);
    el("traces").append(panel);
    return {...definition, title, axis, canvas, value, preset};
  });

  function plot(trace) {
    const {canvas, axes} = trace;
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelsX = Math.round(width * ratio), pixelsY = Math.round(height * ratio);
    if (canvas.width !== pixelsX || canvas.height !== pixelsY) {
      canvas.width = pixelsX;
      canvas.height = pixelsY;
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const centerX = width / 2, centerY = height / 2;
    const paired = axes.length === 2;
    const radius = Math.min(centerX, centerY) - 3;
    ctx.lineWidth = 1;
    ctx.strokeStyle = "#354047";
    ctx.beginPath();
    ctx.moveTo(paired ? centerX - radius : 2, centerY);
    ctx.lineTo(paired ? centerX + radius : width - 2, centerY);
    if (paired) {
      ctx.moveTo(centerX, centerY - radius);
      ctx.lineTo(centerX, centerY + radius);
      ctx.moveTo(centerX + radius, centerY);
      ctx.arc(centerX, centerY, radius, 0, 2 * Math.PI);
    }
    ctx.stroke();
    if (!samples.length) return;
    const last = samples[samples.length - 1];
    ctx.beginPath();
    let x, y;
    for (const s of samples) {
      if (paired) {
        x = centerX + (s.positions[axes[0]] / 9999 * 2 - 1) * radius;
        y = centerY - (s.positions[axes[1]] / 9999 * 2 - 1) * radius;
      } else {
        x = 3 + (1 - (last.time - s.time) / timeWindow) * (width - 6);
        y = 3 + (1 - s.positions[axes[0]] / 9999) * (height - 6);
      }
      if (s === samples[0]) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = trace.color;
    ctx.lineWidth = 1.8;
    ctx.stroke();
    ctx.fillStyle = trace.color;
    ctx.beginPath();
    ctx.arc(x, y, 2.7, 0, 2 * Math.PI);
    ctx.fill();
  }

  function enableInputs(enabled) {
    for (const id of ["mode-controls", "only-l0", "demo", "stop", "measure-enter", "measure-exit", "manual-controls"]) {
      el(id).disabled = !enabled;
    }
    for (const row of limitRows) {
      row.low.disabled = row.high.disabled = !enabled;
    }
    if (!enabled) el("thinking").disabled = true;
    if (!enabled) el("center-all").disabled = el("centering-stop").disabled = true;
  }
  function renderFeedback() {
    el("measure-feedback").textContent = savedRange ? t("measure.saved", savedRange) : "";
    el("error").hidden = !commandError;
    el("error").textContent = commandError
      ? t("error.command", {detail: t(commandError.key, commandError.params)}) : "";
  }
  function reportCoordinate(input) {
    input.setCustomValidity("");
    if (!input.validity.valid) input.setCustomValidity(t("error.coordinateRange", {min: input.min, max: input.max}));
    return input.reportValidity();
  }
  const limitRows = axes.map(axis => {
    const row = el("limit-list").insertRow();
    const heading = document.createElement("th");
    heading.scope = "row";
    row.append(heading);
    const inputs = Array.from({length: 2}, () => {
      const input = document.createElement("input");
      input.type = "number";
      input.required = true;
      input.min = 0;
      input.max = 9999;
      input.step = 1;
      row.insertCell().append(input);
      return input;
    });
    const [low, high] = inputs;
    function saveLimits() {
      if (!reportCoordinate(low) || !reportCoordinate(high)) return;
      command("measure", {action: "limits", axis, low: low.valueAsNumber, high: high.valueAsNumber});
    }
    inputs.forEach(input => {
      input.addEventListener("change", saveLimits);
      input.addEventListener("keydown", e => { if (e.key === "Enter") input.blur(); });
    });
    return {axis, heading, low, high};
  });

  function renderControlLabels(state) {
    const hardware = state.target === "hardware";
    const hardwareOffline = hardware && !state.device_connected;
    const measuring = state.measurement?.active;
    const centering = state.device_centering === true;
    const ready = state.device_ready === true;
    el("stage-title").textContent = t(hardware ? "hardware.stage" : "stage.title");
    el("controls-title").textContent = t(measuring ? hardware ? "hardware.calibration" : "measure.title" : hardware ? "hardware.controls" : "controls.title");
    el("measure-exit").textContent = t(hardware ? "hardware.finishCalibration" : "measure.exit");
    el("demo").querySelector("[data-i18n]").textContent = t(hardware ? "hardware.demo" : "playback.demo");
    el("limits-caption").textContent = t(hardware ? "hardware.limits" : "limits.caption");
    const notice = el("hardware-notice");
    notice.hidden = !hardware;
    if (hardware) {
      notice.dataset.connected = String(!hardwareOffline && !disconnected);
      const key = hardwareOffline && state.device_error ? "hardware.failed" : hardwareOffline || disconnected ? "hardware.disconnected" : "hardware.connected";
      const message = t(key, {port: state.port || t("hardware.unknownPort")});
      if (el("hardware-status").textContent !== message) el("hardware-status").textContent = message;
      el("hardware-display-note").textContent = t(ready ? "hardware.commanded" : "hardware.uncentered");
    }
    el("measure-enter").textContent = t(hardware ? state.phase === "playing" ? "hardware.stopToCalibrate" : "hardware.enterCalibration" : state.phase === "playing" ? "measure.stopToEnter" : "measure.enter");
    const center = el("hardware-centering");
    center.hidden = !hardware || !measuring;
    if (!center.hidden) {
      const centeringKey = state.centering_phase === "auxiliary" ? "hardware.centeringAux" : state.centering_phase === "stroke" ? "hardware.centeringStroke" : "hardware.centering";
      const message = t(hardwareOffline || disconnected ? "hardware.offline" : centering ? centeringKey : ready ? "hardware.ready" : "hardware.centerRequired");
      const status = el("hardware-centering-status");
      if (status.textContent !== message) status.textContent = message;
      el("center-all").textContent = t(centering ? "hardware.centeringButton" : "hardware.centerAll");
      el("centering-stop").hidden = !centering;
    }
    const hint = el("hardware-limits-note");
    hint.hidden = !hardware || !measuring || !ready || centering;
    if (!hint.hidden) {
      const axis = state.measurement.axis;
      const [min, max] = state.device_ranges?.[axis] || state.measurement.limits[axis];
      const message = t("hardware.limitHint", {min, max});
      if (hint.textContent !== message) hint.textContent = message;
    }
    const note = el("thinking-note");
    const message = t(typeof state.thinking === "boolean" ? "thinking.nextTurn" : "thinking.reopen");
    if (note.textContent !== message) note.textContent = message;
    note.hidden = false;
  }

  function applyControls(state) {
    const measure = state.measurement;
    const active = Boolean(measure?.active);
    el("controls-title").closest(".controls").classList.toggle("is-measuring", active);
    el("measure-exit").hidden = !active;
    el("measure-enter").hidden = !measure || active;
    el("manual-controls").hidden = el("measure-limits").hidden = !active;
    const hardware = state.target === "hardware";
    el("mode-controls").hidden = el("demo").closest(".playback").hidden = active;
    el("only-l0").checked = state.l0_only;
    for (const radio of document.querySelectorAll("input[name=mode]")) radio.checked = radio.value === state.mode;
    const hardwareOffline = state.target === "hardware" && !state.device_connected;
    enableInputs(!hardwareOffline);
    const centerAndCalibrate = hardware && active;
    const centering = state.device_centering === true;
    el("center-all").disabled = !centerAndCalibrate || hardwareOffline || centering;
    el("centering-stop").disabled = !centerAndCalibrate || hardwareOffline || !centering;
    if (centerAndCalibrate && (state.device_ready !== true || centering || hardwareOffline)) {
      el("manual-controls").disabled = el("measure-exit").disabled = el("only-l0").disabled = true;
      for (const row of limitRows) row.low.disabled = row.high.disabled = true;
    }
    const thinking = el("thinking");
    thinking.disabled = typeof state.thinking !== "boolean";
    thinking.checked = state.thinking === true;
    if (!active) return;
    const axis = el("measure-axis");
    axis.value = measure.axis;
    for (const option of axis.options) option.disabled = state.l0_only && option.value !== "L0";
    el("measure-live").checked = measure.live;
    const [lo, hi] = hardware ? measure.limits[measure.axis] : [0, 9999];
    const range = el("measure-range"), precise = el("measure-value");
    range.min = precise.min = lo;
    range.max = precise.max = hi;
    el("measure-min").textContent = lo;
    el("measure-max").textContent = hi;
    range.value = measure.value;
    if (document.activeElement !== precise) precise.value = measure.value;
    for (const {axis, low, high} of limitRows) {
      const bounds = measure.limits[axis];
      const [min, max] = hardware ? state.device_ranges?.[axis] || bounds : [0, 9999];
      low.min = high.min = min;
      low.max = high.max = max;
      if (document.activeElement !== low) low.value = bounds[0];
      if (document.activeElement !== high) high.value = bounds[1];
    }
  }

  function motionLabels(settings, radii) {
    if (!settings) return "";
    const labels = ["up_hz", "down_hz", "hz"].flatMap(key => {
      const points = settings[key]?.points;
      return Array.isArray(points) && points.length ? [t("trace." + key, {seconds: points.at(-1).t_s})] : [];
    });
    for (const axis of ["x", "y"]) {
      if (Number.isFinite(settings[axis]?.per_s) && Number.isFinite(radii?.[axis])) {
        labels.push(t("trace.radius", {axis: axis.toUpperCase(), current: radii[axis].toFixed(2), target: settings[axis].to}));
      }
    }
    if (settings.hz === 0 && Number.isFinite(settings.angle_deg)) labels.push(t("trace.angle", {angle: settings.angle_deg}));
    return labels.join(" · ");
  }

  function update(state) {
    if (!state.positions) throw Error(t("error.response"));
    disconnected = false;
    const now = performance.now();
    const initial = !lastState || lastState.session !== state.session;
    if (initial) {
      samples.length = 0;
      previousTCode = "";
    }
    // A measurement packet commands a single axis. If the browser misses
    // intervening packets, restore the other axes from the latest snapshot.
    if (simulator && (initial || (state.measurement?.active && state.frames > lastState.frames + 1))) {
      const missed = axes.filter(a => initial || !state.tcode.includes(a));
      if (missed.length) simulator.write(missed.map(a => a + String(state.positions[a]).padStart(4, "0") +
        (initial ? "I1" : "I80")).join(" ") + "\n");
    }
    if (simulator && state.tcode && state.tcode !== previousTCode) {
      simulator.write(state.tcode.trim() + "\n");
      previousTCode = state.tcode;
    }
    if (!samples.length || state.phase === "playing" || lastState?.phase === "playing" ||
        state.measurement?.active || lastState?.measurement?.active) {
      samples.push({time: now, positions: state.positions});
      while (samples.length > 1 && now - samples[0].time > timeWindow) samples.shift();
    }
    renderPlayback(state);
    renderControlLabels(state);
    if (!sending) applyControls(state);
    lastState = state;
  }

  function renderPlayback(state) {
    const cycling = state.cycling && state.phase === "playing";
    const hardwareOffline = state.target === "hardware" && !state.device_connected;
    for (const trace of traces) {
      trace.value.textContent = formatPair(trace.axes, state.positions);
      const index = state.track_indices?.[trace.track];
      let label = "";
      if (cycling && state.l0_only && trace.track !== "l0") {
        label = t("trace.disabled");
      } else if (cycling && Number.isInteger(index)) {
        label = t("trace.preset", {index: index + 1, total: state.track_lengths[trace.track], seconds: state.track_durations[trace.track]});
      }
      if (state.phase === "playing" && (!state.l0_only || trace.track === "l0")) {
        label = [label, motionLabels(state.current_segment?.[trace.track], state.current_radii?.[trace.track])].filter(Boolean).join(" · ");
      }
      if (trace.preset.textContent !== label) trace.preset.textContent = label;
      trace.preset.hidden = !label;
      plot(trace);
    }
    const statusLabel = t(hardwareOffline ? "hardware.offline" : cycling ? "playback.loop" : "playback." + state.phase);
    if (el("status").textContent !== statusLabel) el("status").textContent = statusLabel;
    el("status").parentElement.dataset.phase = hardwareOffline ? "disconnected" : state.phase;
    let viewportLabel = statusLabel;
    if (!hardwareOffline && !cycling && Number.isInteger(state.segment_index)) {
      const index = state.segment_index + 1;
      if (state.phase === "playing") {
        viewportLabel = t("playback.segment", {index, seconds: state.current_segment.duration_s});
      } else if (state.phase === "holding") {
        const final = state.sealed && state.segment_index + 1 === state.segment_count;
        viewportLabel = t(final ? "playback.finished" : "playback.pending", {index});
      }
    }
    if (el("segment").textContent !== viewportLabel) el("segment").textContent = viewportLabel;
  }

  function showDisconnected() {
    const message = t("playback.disconnected");
    el("status").textContent = el("segment").textContent = message;
    el("status").parentElement.dataset.phase = "disconnected";
    if (lastState?.target === "hardware") renderControlLabels(lastState);
  }

  // Repaint labels from the cached state. Do not replay a frame, send a command
  // or rewrite the user's input when they change the interface language.
  function renderLocaleLabels() {
    if (!simulator) el("view-hint").textContent = t("error.webgl");
    for (const trace of traces) {
      const module = t("trace." + trace.track);
      trace.title.textContent = module;
      trace.axis.textContent = trace.axes.length === 2
        ? t("trace.axes", {x: trace.axes[0], y: trace.axes[1]}) : trace.axes[0];
      trace.canvas.setAttribute("aria-label", t("trace.name", {module}));
    }
    for (const {axis, heading, low, high} of limitRows) {
      heading.textContent = t("axis.option." + axis);
      low.setAttribute("aria-label", t("measure.lowerLabel", {axis}));
      high.setAttribute("aria-label", t("measure.upperLabel", {axis}));
    }
    for (const input of document.querySelectorAll('input[type="number"]')) {
      if (input.validity.customError) input.setCustomValidity(t("error.coordinateRange", {min: input.min, max: input.max}));
    }
    if (lastState) {
      renderPlayback(lastState);
      renderControlLabels(lastState);
    }
    if (disconnected) showDisconnected();
    renderFeedback();
  }

  async function poll() {
    let delay = document.hidden ? 350 : 32;
    const atStart = sending ? -1 : editCounter;
    try {
      const response = await fetch("./api/state", {cache: "no-store"});
      if (!response.ok) throw Error(String(response.status));
      const state = await response.json();
      if (atStart === editCounter && !sending) update(state);
    } catch (error) {
      if (atStart === editCounter && !sending) {
        disconnected = true;
        showDisconnected();
        enableInputs(false);
        delay = 800;
      }
    }
    setTimeout(poll, delay);
  }
  let nextSliderAt = 0;
  const slider = item => item?.route === "measure" && item.payload.action === "position";
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const serverErrors = new Map([
    ["指令坐标须为 0～9999 的整数。", "error.coordinates"],
    ["无效的模拟器轴限位设置。", "error.limits"],
    ["请先进入测量模式。", "error.measureFirst"],
    ["无效的测量轴。", "error.axis"],
    ["滑动即发送须选开或关。", "error.live"],
    ["目前只使用 L0。", "error.l0"],
    ["测量轴已切换，请重试。", "error.axisChanged"],
    ["未知的测量操作。", "error.measureAction"],
    ["预览选项已变更，本轮编排已取消。", "error.controlsChanged"],
    ["测量模式中，自动编排已暂停。", "error.manual"],
    ["Invalid preview setting", "error.setting"],
    ["Invalid thinking setting", "error.thinkingSetting"],
    ["Unknown preview setting", "error.unknownSetting"],
    ["This setting has been superseded", "error.superseded"],
    ["This stop has been superseded", "error.stopSuperseded"],
    ["Calibrated L0 range is too narrow for the configured speed ceiling.", "error.hardwareSpeedRange"],
    ["Complete hardware centering before measuring or starting motion.", "error.hardwareCenterRequired"],
    ["Centering is already running.", "error.hardwareCenterRunning"],
  ]);
  const hardwareErrors = [
    [/^Calibrated range for ([LR][012]) exceeds the device's D2 bounds\.$/, "error.hardwareBounds"],
    [/^Calibrated range for ([LR][012]) excludes the current commanded position\.$/, "error.hardwarePosition"],
    [/^Calibrated range for ([LR][012]) violates the current L0 coupling envelope\.$/, "error.hardwareCoupling"],
    [/^Invalid working range for ([LR][012])\.$/, "error.hardwareRange"],
    [/^The range for ([LR][012]) must include its midpoint\.$/, "error.hardwareMidpoint"],
  ];
  function knownError(message) {
    if (serverErrors.has(message)) return {key: serverErrors.get(message)};
    if (typeof message !== "string") return null;
    for (const [pattern, key] of hardwareErrors) {
      const match = pattern.exec(message);
      if (match) return {key, params: {axis: match[1]}};
    }
    return null;
  }
  async function flush() {
    sending = true;
    savedRange = commandError = null;
    renderFeedback();
    while (queue.length) {
      if (slider(queue[0]) && nextSliderAt > performance.now()) await wait(nextSliderAt - performance.now());
      const item = queue.shift();
      if (slider(item)) nextSliderAt = performance.now() + 45;
      try {
        const response = await fetch("./api/" + item.route, {
          method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify(item.payload),
        });
        const body = await response.json().catch(() => null);
        if (!response.ok || !body?.positions) {
          const known = knownError(body?.error);
          commandError = known || {key: response.ok ? "error.response" : "error.http", params: {status: response.status}};
          if (body?.error && !known) console.warn(body.error);
          renderFeedback();
          continue;
        }
        if (item.payload.action === "limits" || ["lower", "upper"].includes(item.payload.action)) {
          const [lo, hi] = body.measurement.limits[item.payload.axis];
          savedRange = {axis: item.payload.axis, low: lo, high: hi};
          renderFeedback();
        }
        if (!queue.length) sending = false;
        update(body);
      } catch (error) {
        commandError = {key: "error.connection"};
        console.warn(t(commandError.key), error);
        renderFeedback();
      }
    }
    sending = false;
  }
  function command(route, payload) {
    ++editCounter;
    const item = {route, payload};
    const tail = queue[queue.length - 1];
    if (slider(item) && slider(tail) && item.payload.axis === tail.payload.axis) queue[queue.length - 1] = item;
    else queue.push(item);
    if (!sending) void flush();
  }
  for (const radio of document.querySelectorAll("input[name=mode]")) {
    radio.addEventListener("change", () => command("config", {mode: radio.value}));
  }
  el("only-l0").addEventListener("change", e => command("config", {l0_only: e.target.checked}));
  el("thinking").addEventListener("change", e => {
    if (!e.target.disabled) command("thinking", {enabled: e.target.checked});
  });
  el("demo").addEventListener("click", () => command("demo", {}));
  el("stop").addEventListener("click", () => command("stop", {}));
  const manual = (action, extra = {}) => command("measure", {action, ...extra});
  el("center-all").addEventListener("click", e => {
    e.currentTarget.disabled = true;
    manual("center_all");
  });
  el("centering-stop").addEventListener("click", e => {
    e.currentTarget.disabled = true;
    command("stop", {});
  });
  el("measure-enter").addEventListener("click", () => manual("enter"));
  el("measure-exit").addEventListener("click", () => manual("exit"));
  el("measure-axis").addEventListener("change", e => manual("axis", {axis: e.target.value}));
  el("measure-live").addEventListener("change", e => manual("live", {value: e.target.checked}));
  const range = el("measure-range"), precise = el("measure-value");
  precise.required = true;
  function setManualValue(value) {
    range.value = precise.value = value;
    manual("position", {axis: el("measure-axis").value, value});
  }
  range.addEventListener("input", () => setManualValue(range.valueAsNumber));
  precise.addEventListener("change", () => { if (reportCoordinate(precise)) setManualValue(precise.valueAsNumber); });
  precise.addEventListener("keydown", e => { if (e.key === "Enter") precise.blur(); });
  for (const action of ["send", "center", "upper", "lower"]) {
    el("measure-" + action).addEventListener("click", () => {
      const extra = {axis: el("measure-axis").value};
      if (action !== "center") {
        if (!reportCoordinate(precise)) return;
        extra.value = precise.valueAsNumber;
      }
      manual(action, extra);
    });
  }
  window.addEventListener("osr-language-change", renderLocaleLabels);
  renderLocaleLabels();
  poll();
})();
