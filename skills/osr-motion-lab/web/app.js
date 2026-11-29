/* Motion Lab host for the bundled SR6 simulator. */
(() => {
  "use strict";
  const el = id => document.getElementById(id);
  const phaseLabel = {waiting: "等待动作", playing: "正在播放", holding: "保持位置", stopped: "已停止", measuring: "正在测量"};
  const axisNames = {L0: "上下", L1: "前后平移", L2: "左右平移", R0: "扭转", R1: "左右倾斜", R2: "前后倾斜"};
  const definitions = [
    {name: "上下", track: "l0", axes: ["L0"], color: "#a6e5d1"},
    {name: "平移", track: "move", axes: ["L2", "L1"], color: "#e6ba88"},
    {name: "倾斜", track: "tilt", axes: ["R1", "R2"], color: "#aca8ef"},
    {name: "扭转", track: "twist", axes: ["R0"], color: "#8ec8ea"},
  ];
  const samples = [];
  const timeWindow = 4000;
  let lastState = null;
  let sending = false;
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
    console.error("SR6 WebGL preview", error);
    el("view-hint").textContent = "3D 预览不可用，可在下方查看动作轨迹。";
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
    title.textContent = definition.name;
    const axis = document.createElement("span");
    axis.textContent = definition.axes.length === 2
      ? "X 左右 " + definition.axes[0] + " / Y 前后 " + definition.axes[1] : definition.axes[0];
    header.append(title, axis);
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label", definition.name + "轨迹");
    const value = document.createElement("output");
    value.textContent = "—";
    const preset = document.createElement("p");
    preset.className = "track-preset";
    preset.hidden = true;
    panel.append(header, canvas, value, preset);
    el("traces").append(panel);
    return {...definition, canvas, value, preset};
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
  }
  function showError(message) {
    el("error").hidden = !message;
    el("error").textContent = message;
  }
  const limitRows = Object.entries(axisNames).map(([axis, name]) => {
    const row = el("limit-list").insertRow();
    const heading = document.createElement("th");
    heading.scope = "row";
    heading.textContent = axis + " · " + name;
    row.append(heading);
    const inputs = ["下限", "上限"].map(label => {
      const input = document.createElement("input");
      input.type = "number";
      input.required = true;
      input.min = 0;
      input.max = 9999;
      input.step = 1;
      input.setAttribute("aria-label", axis + label);
      row.insertCell().append(input);
      return input;
    });
    const [low, high] = inputs;
    function saveLimits() {
      if (!low.reportValidity() || !high.reportValidity()) return;
      command("measure", {action: "limits", axis, low: low.valueAsNumber, high: high.valueAsNumber});
    }
    inputs.forEach(input => {
      input.addEventListener("change", saveLimits);
      input.addEventListener("keydown", e => { if (e.key === "Enter") input.blur(); });
    });
    return {axis, low, high};
  });

  function applyControls(state) {
    const measure = state.measurement;
    const active = Boolean(measure?.active);
    el("controls-title").textContent = active ? "测量模式" : "预览控制";
    el("controls-title").closest(".controls").classList.toggle("is-measuring", active);
    el("measure-exit").hidden = !active;
    el("measure-enter").hidden = !measure || active;
    el("measure-enter").textContent = state.phase === "playing" ? "停止播放并测量" : "进入测量模式";
    el("manual-controls").hidden = el("measure-limits").hidden = !active;
    el("mode-controls").hidden = el("demo").closest(".playback").hidden = active;
    el("only-l0").checked = state.l0_only;
    for (const radio of document.querySelectorAll("input[name=mode]")) radio.checked = radio.value === state.mode;
    enableInputs(true);
    if (!active) return;
    const axis = el("measure-axis");
    axis.value = measure.axis;
    for (const option of axis.options) option.disabled = state.l0_only && option.value !== "L0";
    el("measure-live").checked = measure.live;
    el("measure-range").value = measure.value;
    if (document.activeElement !== el("measure-value")) el("measure-value").value = measure.value;
    for (const {axis, low, high} of limitRows) {
      const bounds = measure.limits[axis];
      if (document.activeElement !== low) low.value = bounds[0];
      if (document.activeElement !== high) high.value = bounds[1];
    }
  }

  function motionLabels(settings, radii) {
    if (!settings) return "";
    const names = {up_hz: "上行速度", down_hz: "下行速度", hz: "速度"};
    const labels = Object.entries(names).flatMap(([key, name]) => {
      const points = settings[key]?.points;
      return Array.isArray(points) && points.length ? [name + "曲线 " + points.at(-1).t_s + " 秒"] : [];
    });
    for (const axis of ["x", "y"]) {
      if (Number.isFinite(settings[axis]?.per_s) && Number.isFinite(radii?.[axis])) {
        labels.push(axis.toUpperCase() + " 半径 " + radii[axis].toFixed(2) + " / 目标 " + settings[axis].to);
      }
    }
    if (settings.hz === 0 && Number.isFinite(settings.angle_deg)) labels.push("定角 " + settings.angle_deg + "°");
    return labels.join(" · ");
  }

  function update(state) {
    if (!state.positions) throw Error("未收到模拟器坐标。");
    const now = performance.now();
    const initial = !lastState || lastState.session !== state.session;
    if (initial) {
      samples.length = 0;
      previousTCode = "";
    }
    // A measurement packet commands a single axis. If the browser misses
    // intervening packets, restore the other axes from the latest snapshot.
    if (simulator && (initial || (state.measurement?.active && state.frames > lastState.frames + 1))) {
      const missed = Object.keys(axisNames).filter(a => initial || !state.tcode.includes(a));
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
    const cycling = state.cycling && state.phase === "playing";
    for (const trace of traces) {
      trace.value.textContent = formatPair(trace.axes, state.positions);
      const index = state.track_indices?.[trace.track];
      let label = "";
      if (cycling && state.l0_only && trace.track !== "l0") {
        label = "仅 L0 · 已停用";
      } else if (cycling && Number.isInteger(index)) {
        label = `预设 ${index + 1}/${state.track_lengths[trace.track]} · ${state.track_durations[trace.track]} 秒`;
      }
      if (state.phase === "playing" && (!state.l0_only || trace.track === "l0")) {
        label = [label, motionLabels(state.current_segment?.[trace.track], state.current_radii?.[trace.track])].filter(Boolean).join(" · ");
      }
      if (trace.preset.textContent !== label) trace.preset.textContent = label;
      trace.preset.hidden = !label;
      plot(trace);
    }
    const statusLabel = cycling ? "正在循环播放" : phaseLabel[state.phase] || state.phase;
    if (el("status").textContent !== statusLabel) el("status").textContent = statusLabel;
    el("status").parentElement.dataset.phase = state.phase;
    let viewportLabel = statusLabel;
    if (!cycling && Number.isInteger(state.segment_index)) {
      const number = "第 " + (state.segment_index + 1) + " 段";
      if (state.phase === "playing") {
        viewportLabel = number + " · 正在播放（共 " + state.current_segment.duration_s + " 秒）";
      } else if (state.phase === "holding") {
        const final = state.sealed && state.segment_index + 1 === state.segment_count;
        viewportLabel = number + "已播完 · " + (final ? "保持位置" : "等待下一段");
      }
    }
    if (el("segment").textContent !== viewportLabel) el("segment").textContent = viewportLabel;
    if (!sending) applyControls(state);
    lastState = state;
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
      el("status").textContent = "模拟器连接已断开";
      el("segment").textContent = "模拟器连接已断开";
      el("status").parentElement.dataset.phase = "disconnected";
      enableInputs(false);
      delay = 800;
    }
    setTimeout(poll, delay);
  }
  let nextSliderAt = 0;
  const slider = item => item?.route === "measure" && item.payload.action === "position";
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  async function flush() {
    sending = true;
    el("measure-feedback").textContent = "";
    showError("");
    while (queue.length) {
      if (slider(queue[0]) && nextSliderAt > performance.now()) await wait(nextSliderAt - performance.now());
      const item = queue.shift();
      if (slider(item)) nextSliderAt = performance.now() + 45;
      try {
        const response = await fetch("./api/" + item.route, {
          method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify(item.payload),
        });
        const body = await response.json();
        if (!response.ok) throw Error(body.error || "状态码 " + response.status);
        if (item.payload.action === "limits" || ["lower", "upper"].includes(item.payload.action)) {
          const [lo, hi] = body.measurement.limits[item.payload.axis];
          el("measure-feedback").textContent = item.payload.axis + " 范围已保存 " + lo + "–" + hi;
        }
        if (!queue.length) sending = false;
        update(body);
      } catch (error) {
        showError("操作未完成。" + error.message);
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
  el("demo").addEventListener("click", () => command("demo", {}));
  el("stop").addEventListener("click", () => command("stop", {}));
  const manual = (action, extra = {}) => command("measure", {action, ...extra});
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
  precise.addEventListener("change", () => { if (precise.reportValidity()) setManualValue(precise.valueAsNumber); });
  precise.addEventListener("keydown", e => { if (e.key === "Enter") precise.blur(); });
  for (const action of ["send", "center", "upper", "lower"]) {
    el("measure-" + action).addEventListener("click", () => {
      const extra = {axis: el("measure-axis").value};
      if (action !== "center") {
        if (!precise.reportValidity()) return;
        extra.value = precise.valueAsNumber;
      }
      manual(action, extra);
    });
  }
  poll();
})();
