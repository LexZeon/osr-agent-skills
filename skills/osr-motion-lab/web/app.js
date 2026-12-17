/* Motion Lab host for the bundled SR6 simulator. */
(() => {
  "use strict";
  const el = id => document.getElementById(id);
  const {t} = window.OSRLocale;
  const panelId = window.crypto?.randomUUID?.();
  const panelHeaders = panelId ? {"X-OSR-Panel": panelId} : undefined;
  if (panelId) {
    window.addEventListener("pagehide", () => {
      void fetch("./api/panel-closed", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({panel_id: panelId}), keepalive: true,
      }).catch(() => {});
    });
  }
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
  let copyResult = "";
  let connectionAction = null;
  let connectionError = null;
  let portList = [];
  let autoPort;
  let standbyPort = null;
  let portsRequested = false;
  let portsLoading = false;
  let scanInFlight = false;
  let nextPortScan = 0;
  const portScanInterval = 3000;
  let portsError = false;
  let serialAvailable = null;
  let editCounter = 0;
  const queue = [];
  let previousTCode = "";
  let simulator = null;
  let cameraStart;
  let centerStart;

  try {
    simulator = new window.OSREmulator(el("viewport"), {model: "SR6"});
    simulator.renderer.setClearColor(0x161e26);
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
  const readouts = axes.map(axis => {
    const card = document.createElement("div");
    card.className = "axis-readout";
    card.dataset.axis = axis;
    const header = document.createElement("div");
    header.className = "axis-heading";
    const label = document.createElement("span");
    const value = document.createElement("span");
    value.className = "axis-value";
    value.textContent = "—";
    header.append(label, value);
    const rail = document.createElement("div");
    rail.className = "axis-rail";
    rail.setAttribute("aria-hidden", "true");
    const limits = document.createElement("div");
    limits.className = "axis-range";
    limits.textContent = "—";
    card.append(header, rail, limits);
    el("axis-monitor").append(card);
    return {axis, card, label, value, rail, limits};
  });

  function renderMonitor(state) {
    const offline = state.profile_error || state.target === "hardware" && (!state.device_connected || disconnected);
    const frame = offline ? "" : state.tcode?.trim() || "";
    for (const {axis, card, value, rail, limits} of readouts) {
      const range = state.measurement?.limits?.[axis];
      const position = state.positions[axis];
      const hasPosition = !offline && Number.isFinite(position) &&
        (state.target !== "hardware" || state.device_ready || frame.includes(axis));
      setText(value, hasPosition ? String(position).padStart(4, "0") : "—");
      setText(limits, range ? t("monitor.range", {low: range[0], high: range[1]}) : "—");
      rail.style.setProperty("--from", (range?.[0] ?? 0) / 99.99 + "%");
      rail.style.setProperty("--to", (range?.[1] ?? 9999) / 99.99 + "%");
      rail.style.setProperty("--target", hasPosition ? position / 99.99 + "%" : "-100%");
      card.dataset.muted = String(state.l0_only && axis !== "L0");
      card.dataset.selected = String(state.measurement?.active === true && axis === state.measurement.axis);
    }
    if (el("output-code").textContent !== (frame || "—")) el("output-code").textContent = frame || "—";
    el("copy-frame").disabled = !frame;
  }

  el("copy-frame").addEventListener("click", async () => {
    const frame = lastState?.tcode?.trim();
    if (!frame) return;
    try {
      await navigator.clipboard.writeText(frame);
      copyResult = "monitor.copied";
    } catch {
      copyResult = "monitor.copyUnavailable";
    }
    el("copy-feedback").textContent = t(copyResult);
  });

  const devicePort = el("device-port");
  const deviceTravel = el("device-travel");
  const deviceRanges = axes.map(axis => {
    const label = document.createElement("dt");
    label.textContent = axis;
    const value = document.createElement("dd");
    el("device-ranges").append(label, value);
    return {axis, value};
  });

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function renderPortOptions() {
    const current = devicePort.value;
    const automatic = devicePort.options[0];
    const resolved = standbyPort || autoPort;
    automatic.textContent = resolved ? t("device.ports.auto", {port: resolved}) : t("device.auto");
    // A port held by the host can disappear from the OS inventory.
    if (standbyPort) {
      devicePort.replaceChildren(automatic, new Option(standbyPort, standbyPort));
      devicePort.value = current === standbyPort ? current : "auto";
      return;
    }
    const options = portList.map(port => {
      const description = port.description && port.description !== port.device && port.description !== "n/a";
      const label = description ? `${port.device} · ${port.description}` :
        port.likely ? t("device.ports.likely", {port: port.device}) : port.device;
      return new Option(label, port.device);
    });
    // Keep the user's choice explicit if the device was unplugged between scans.
    if (current !== "auto" && !portList.some(port => port.device === current)) {
      const missing = new Option(t("device.ports.missing", {port: current}), current);
      missing.disabled = true;
      options.unshift(missing);
    }
    devicePort.replaceChildren(automatic, ...options);
    devicePort.value = current;
  }

  function portSelectionIssue() {
    if (!portsRequested || portsLoading || portsError) return "";
    if (devicePort.value !== "auto") {
      return devicePort.selectedOptions[0]?.disabled ? t("device.portMissing", {detail: devicePort.value}) : "";
    }
    if (!portList.length) return t("device.ports.empty");
    if (autoPort === null) {
      const candidates = portList.filter(port => port.likely).map(port => port.device);
      return candidates.length > 1
        ? t("device.portAmbiguous", {detail: candidates.join(", ")})
        : t("device.ports.choose");
    }
    return "";
  }

  function usbDetails(info) {
    const names = Array.isArray(info.axes) ? axes.filter(axis => info.axes.includes(axis)).join(" ") : "";
    return [info.port, info.firmware, names].filter(item => typeof item === "string" && item).join(" · ");
  }

  const checkStatuses = new Set(["verified", "unavailable", "ambiguous", "busy", "failed", "connected", "skipped"]);
  let lastCheckKey;
  function renderUsbCheck(check) {
    const note = el("device-usb-check");
    const selected = devicePort.value === "auto" ? autoPort : devicePort.value;
    const matched = selected && selected === check?.port && serialAvailable && !portsLoading &&
      !portsError && portList.some(port => port.device === selected);
    if (!checkStatuses.has(check?.status) ||
        (["verified", "connected"].includes(check.status) && !matched)) {
      note.hidden = true;
      return;
    }
    note.hidden = false;
    const language = window.OSRLocale.language;
    const key = JSON.stringify([language, check]);
    if (key === lastCheckKey) return;
    lastCheckKey = key;
    const date = new Date(check.checked_at * 1000);
    const time = Number.isFinite(check.checked_at) && Number.isFinite(date.getTime())
      ? date.toLocaleString(language === "zh" ? "zh-CN" : "en") : "";
    setText(el("usb-check-heading"), [t("device.check.title"), time].filter(Boolean).join(" · "));
    setText(el("usb-check-details"), usbDetails(check));
    setText(el("usb-check-result"), t("device.check." + check.status));
  }

  function pairedPhase(state) {
    if (state?.target !== "hardware" || !state.device_connected || state.port === "SIM" ||
        !state.device_profile || state.profile_error) return "";
    if (state.device_centering) return "centering";
    if (state.device_ready) return "ready";
    return state.device_armed && !state.measurement?.active ? "armed" : "paused";
  }

  function pairedRangeLabel(state, measuring) {
    if (state.profile_full_range && state.profile_measured) return measuring ? "manualMeasured" : "measured";
    if (state.profile_full_range === true) return measuring ? "manualFull" : "full";
    return measuring ? "manual" : "limited";
  }

  function renderDeviceConnection(state) {
    const hardware = state?.target === "hardware";
    const open = hardware && state.device_connected;
    const paired = pairedPhase(state);
    const available = state?.host_version >= 8 && !disconnected;
    const held = !hardware && state?.usb_standby?.port ? state.usb_standby : null;
    if (standbyPort !== (held?.port ?? null)) {
      standbyPort = held?.port ?? null;
      renderPortOptions();
    }
    const action = connectionAction || (state?.device_connecting ? "connect" : null);
    const editing = available && !action && !sending;
    const status = el("device-state");
    let key = "simulator";
    if (disconnected) key = "unknown";
    else if (action === "connect") key = "connecting";
    else if (action === "disconnect") key = "disconnecting";
    else if (state?.profile_error) key = "pairFailed";
    else if (held) key = "standby";
    else if (paired) key = paired === "ready" ? pairedRangeLabel(state, state.measurement?.active) : paired;
    else if (open) key = !state.device_ready ? "calibration" : state.measurement?.active ? "measuring" : "ready";
    else if (hardware) key = "offline";
    if (status.dataset.state !== key) status.dataset.state = key;
    setText(status, state ? t("device.status." + key) : "");
    let summary = "";
    if (disconnected || action || state?.profile_error) {
      summary = t("device.status." + key);
    } else if (state) {
      const target = !hardware ? t("scope.simulator") : state.port === "SIM" ? t("scope.serial") :
        t("scope.device", {port: state.port || t("hardware.unknownPort")});
      const scope = t(state.l0_only && !state.device_centering ? "scope.single" : "scope.all");
      summary = hardware && !open ? target : target + " · " + scope;
    }
    setText(el("output-scope"), summary);
    const failure = el("profile-error");
    failure.hidden = !state?.profile_error || disconnected;
    setText(failure, failure.hidden ? "" : t("device.profile.error", {detail: state.profile_error}));
    el("device-form").hidden = open || Boolean(state?.profile_error);
    el("device-details").hidden = !hardware;
    if (hardware) {
      setText(el("device-firmware"), state.firmware || "—");
      if (state.device_profile && state.profile_full_range && state.firmware_timed === true) {
        setText(el("device-connected-travel-label"), t("device.profile.timing"));
        setText(el("device-connected-travel"), t("device.profile.firmwareTimed"));
      } else {
        const ceiling = state.device_profile && !Number.isFinite(state.mm_total);
        const travel = ceiling ? state.travel_ceiling_mm : state.mm_total;
        setText(el("device-connected-travel-label"), t(ceiling ? "device.profile.ceiling" : "device.travel"));
        setText(el("device-connected-travel"), Number.isFinite(travel)
          ? t(ceiling ? "device.profile.estimate" : "device.measuredValue", {travel}) : "—");
      }
      el("device-range-details").hidden = !open || !state.device_ranges;
      for (const {axis, value} of deviceRanges) {
        const range = state.device_ranges?.[axis];
        setText(value, range ? `${range[0]}–${range[1]}` : "—");
      }
    }
    el("device-standby").hidden = !held || !available;
    if (held) {
      setText(el("standby-details"), usbDetails(held));
      setText(el("standby-note"), t("device.standby.note"));
      setText(el("standby-release"), t("device.standby.release"));
    }
    el("standby-release").disabled = !held || !editing;
    devicePort.disabled = !editing || (!held && serialAvailable === false);
    deviceTravel.disabled = devicePort.disabled;
    el("device-refresh").hidden = Boolean(held);
    el("device-refresh").disabled = !editing || scanInFlight;
    const issue = held ? "" : portSelectionIssue();
    const connect = el("device-connect");
    connect.disabled = !editing || Boolean(state?.profile_error) || (!held && (!portsRequested || portsLoading || portsError ||
      serialAvailable === false || Boolean(issue)));
    setText(connect, t(action === "connect" ? "device.connectingButton" : held ? "device.standby.connect" : "device.connect"));
    const disconnect = el("device-disconnect");
    disconnect.hidden = !hardware && !state?.profile_error;
    disconnect.disabled = !editing || disconnect.hidden;
    setText(disconnect, t(action === "disconnect" ? "device.disconnectingButton" : open ? "device.disconnect" : "device.returnToSimulator"));
    el("device-update-note").hidden = !state || state.host_version >= 8;
    const note = portsLoading ? t("device.ports.scanning") : portsError ? t("device.ports.failed") :
      serialAvailable === false ? t("device.ports.unavailable") : issue;
    setText(el("device-ports-status"), available && !held ? note : "");
    renderUsbCheck(available && !held && !state.device_connected && !action ? state.usb_check : null);
    const feedback = el("device-feedback");
    feedback.hidden = !connectionError;
    let message = "";
    if (connectionError?.key === "device.cancelled") message = t(connectionError.key);
    else if (connectionError) message = t("device.commandError", {
      detail: connectionError.detail || t(connectionError.key, connectionError.params),
    });
    setText(feedback, message);
  }

  function canScanPorts() {
    return lastState?.host_version >= 8 && !disconnected && !document.hidden &&
      !lastState.profile_error && !lastState.device_connected && !lastState.device_connecting && !connectionAction && !sending;
  }

  async function refreshDevicePorts(background = false) {
    if (scanInFlight || !canScanPorts()) return;
    const {session, device_generation: generation} = lastState;
    const current = () => canScanPorts() && lastState.session === session &&
      lastState.device_generation === generation;
    scanInFlight = true;
    portsLoading = !background;
    nextPortScan = performance.now() + portScanInterval;
    if (!background) connectionError = null;
    renderDeviceConnection(lastState);
    try {
      const response = await fetch("./api/ports", {cache: "no-store", signal: AbortSignal.timeout?.(8000)});
      if (!response.ok) throw Error(String(response.status));
      const body = await response.json();
      if (!current()) return;
      if (!Array.isArray(body?.ports)) throw Error(t("error.response"));
      const ports = body.ports.filter(port => typeof port?.device === "string" && port.device);
      let automatic = body.auto_port;
      if (automatic === undefined) {
        const candidates = ports.filter(port => port.likely);
        automatic = candidates.length === 1 ? candidates[0].device : null;
      }
      const changed = !portsRequested || automatic !== autoPort ||
        JSON.stringify(ports) !== JSON.stringify(portList);
      portsRequested = true;
      portsError = false;
      serialAvailable = body.serial_available !== false;
      if (changed) {
        portList = ports;
        autoPort = automatic;
        renderPortOptions();
        if (["device.ports.empty", "device.portMissing", "device.portAmbiguous"].includes(connectionError?.key)) {
          connectionError = null;
        }
      }
    } catch {
      if (current()) portsError = true;
    } finally {
      scanInFlight = portsLoading = false;
      renderDeviceConnection(lastState);
    }
  }

  async function changeConnection(action, options = {}) {
    if (connectionAction || !lastState || disconnected || sending || lastState.device_connecting) return;
    const atStart = ++editCounter;
    connectionAction = action;
    connectionError = null;
    renderDeviceConnection(lastState);
    applyControls(lastState);
    try {
      const response = await fetch("./api/connection", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({action, ...options}), signal: AbortSignal.timeout?.(15000),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || !body?.positions) {
        const known = knownDeviceError(body?.error);
        connectionError = known || (body?.error ? {detail: body.error} : {
          key: response.ok ? "error.response" : "error.http", params: {status: response.status},
        });
      } else if (atStart === editCounter && !sending) {
        ++editCounter;
        update(body);
      }
    } catch {
      connectionError = {key: "error.connection"};
    } finally {
      connectionAction = null;
      renderDeviceConnection(lastState);
      if (!sending && !disconnected) applyControls(lastState);
    }
  }

  el("device-refresh").addEventListener("click", () => refreshDevicePorts());
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) nextPortScan = 0;
  });
  devicePort.addEventListener("change", () => {
    connectionError = null;
    renderDeviceConnection(lastState);
  });
  el("device-disconnect").addEventListener("click", () => changeConnection("disconnect"));
  el("standby-release").addEventListener("click", () => {
    if (standbyPort) return changeConnection("disconnect");
  });
  deviceTravel.addEventListener("input", () => deviceTravel.setCustomValidity(""));
  el("device-form").addEventListener("submit", event => {
    event.preventDefault();
    if (el("device-connect").disabled) return;
    if (standbyPort && devicePort.value !== "auto" && devicePort.value !== standbyPort) return;
    const measured = deviceTravel.valueAsNumber;
    if (!Number.isFinite(measured) || measured <= 0) {
      deviceTravel.setCustomValidity(t("device.invalidTravel"));
      deviceTravel.reportValidity();
      return;
    }
    void changeConnection("connect", {port: standbyPort || devicePort.value, mm_total: measured});
  });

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
      manual("limits", {axis, low: low.valueAsNumber, high: high.valueAsNumber});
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
    const softwareSerial = hardware && state.port === "SIM";
    const paired = pairedPhase(state);
    const full = paired && state.profile_full_range === true;
    const measured = full && state.profile_measured === true;
    const measuring = state.measurement?.active;
    const calibration = hardware && !paired;
    const centering = state.device_centering === true;
    const ready = state.device_ready === true;
    el("stage-title").textContent = t(softwareSerial ? "hardware.simStage" : hardware ? "hardware.stage" : "stage.title");
    el("controls-title").textContent = t(measuring ? paired ? "device.status." + pairedRangeLabel(state, true) :
      calibration && !softwareSerial ? "hardware.calibration" : "measure.title" :
      hardware && !softwareSerial ? "hardware.controls" : "controls.title");
    el("measure-exit").textContent = t(calibration ? "hardware.finishCalibration" : "measure.exit");
    el("demo").querySelector("[data-i18n]").textContent = t(hardware && !softwareSerial ? "hardware.demo" : "playback.demo");
    el("limits-caption").textContent = t(hardware ? "hardware.limits" : "limits.caption");
    const notice = el("hardware-notice");
    notice.hidden = !hardware;
    const limited = paired && !full && !disconnected && Number.isInteger(state.profile_max_offset);
    const l0 = measured && !disconnected && state.measurement?.limits?.L0;
    setText(el("profile-limit"), l0 ? t("device.profile.measured", {low: l0[0], high: l0[1]}) :
      limited ? t("device.profile.limit", {offset: state.profile_max_offset}) : "");
    if (hardware) {
      notice.dataset.connected = String(!hardwareOffline && !disconnected);
      const key = disconnected ? "hardware.unknownState" :
        softwareSerial ? hardwareOffline ? "hardware.simOffline" : "hardware.sim" :
        hardwareOffline && state.device_error ? "hardware.failed" : hardwareOffline ? "hardware.disconnected" :
        measured ? "hardware.connectedMeasured" : full ? "hardware.connectedFull" : "hardware.connected";
      const message = t(key, {port: state.port || t("hardware.unknownPort")});
      if (el("hardware-status").textContent !== message) el("hardware-status").textContent = message;
      const note = disconnected ? "hardware.retryStop" : hardwareOffline || softwareSerial ? "" :
        paired && centering && measuring ? "device.profile.centeringManual" :
        paired && paired !== "ready" ? "device.profile." + paired :
        ready ? "hardware.commanded" : "hardware.uncentered";
      setText(el("hardware-display-note"), note ? t(note) : "");
    }
    const playing = state.phase === "playing";
    const entry = calibration ? playing ? "hardware.stopToCalibrate" : "hardware.enterCalibration" :
      paired && !ready ? "device.profile.enter" : playing ? "measure.stopToEnter" : "measure.enter";
    setText(el("measure-enter"), t(entry));
    const center = el("hardware-centering");
    center.hidden = !hardware || !measuring || disconnected;
    if (!center.hidden) {
      const centeringKey = state.centering_phase === "auxiliary" ? "hardware.centeringAux" : state.centering_phase === "stroke" ? "hardware.centeringStroke" : "hardware.centering";
      const message = t(hardwareOffline ? "hardware.offline" : centering ? centeringKey :
        paired ? "device.profile.centerHint" : ready ? "hardware.ready" : "hardware.centerRequired");
      const status = el("hardware-centering-status");
      if (status.textContent !== message) status.textContent = message;
      el("center-all").textContent = t(centering ? "hardware.centeringButton" : "hardware.centerAll");
      el("centering-stop").hidden = !centering;
    }
    const hint = el("hardware-limits-note");
    hint.hidden = !hardware || !measuring || !ready || centering;
    const output = el("measure-output");
    output.hidden = hint.hidden || disconnected || hardwareOffline || softwareSerial;
    if (!output.hidden) {
      const {axis, value, live} = state.measurement;
      const sent = state.tcode?.trim() ? state.positions[axis] : "—";
      setText(output, t(live ? "measure.output" : "measure.outputManual",
        {port: state.port, axis, target: value, sent}));
    }
    if (!hint.hidden) {
      const axis = state.measurement.axis;
      const [low, high] = state.measurement.limits[axis];
      const [min, max] = ((!paired || full) && state.device_ranges?.[axis]) || [low, high];
      const message = t(measured ? "device.profile.measuredHint" :
        full && state.firmware_timed === true ? "device.profile.firmwareHint" :
        full ? "device.profile.fullHint" : paired ? "device.profile.manualHint" : "hardware.limitHint",
        {low, high, min, max});
      if (hint.textContent !== message) hint.textContent = message;
    }
    const note = el("thinking-note");
    const message = t(typeof state.thinking === "boolean" ? "thinking.nextTurn" : "thinking.reopen");
    if (note.textContent !== message) note.textContent = message;
    note.hidden = false;
  }

  function applyControls(state) {
    const measure = state.measurement;
    const paired = Boolean(pairedPhase(state));
    const fixedLimits = paired && state.profile_full_range !== true;
    const active = Boolean(measure?.active);
    el("controls-title").closest(".controls").classList.toggle("is-measuring", active);
    el("measure-exit").hidden = !active;
    el("measure-enter").hidden = !measure || active;
    el("manual-controls").hidden = !active;
    el("measure-limits").hidden = !active || fixedLimits;
    el("measure-lower").hidden = el("measure-upper").hidden = fixedLimits;
    const hardware = state.target === "hardware";
    el("mode-controls").hidden = active;
    el("demo").closest(".playback").hidden = active;
    el("demo").hidden = active || paired;
    el("only-l0").checked = state.l0_only;
    for (const radio of document.querySelectorAll("input[name=mode]")) radio.checked = radio.value === state.mode;
    const hardwareOffline = hardware && !state.device_connected;
    const connecting = connectionAction === "connect" || state.device_connecting;
    const switching = Boolean(connectionAction || connecting);
    enableInputs(!hardwareOffline && !switching && !state.profile_error);
    if (connecting) el("stop").disabled = false;
    const canCenter = hardware && active && !state.profile_error;
    const centering = state.device_centering === true;
    el("measure-lower").disabled = el("measure-upper").disabled =
      fixedLimits || !active || switching || hardware && (!state.device_ready || centering || hardwareOffline);
    if (paired) {
      el("demo").disabled = true;
      if (centering) el("measure-enter").disabled = true;
      if (fixedLimits) for (const row of limitRows) row.low.disabled = row.high.disabled = true;
    }
    el("center-all").disabled = !canCenter || hardwareOffline || centering || switching;
    el("centering-stop").disabled = !canCenter || hardwareOffline || !centering || switching;
    if (hardware && active && (state.device_ready !== true || centering || hardwareOffline)) {
      el("manual-controls").disabled = el("measure-exit").disabled = el("only-l0").disabled = true;
      for (const row of limitRows) row.low.disabled = row.high.disabled = true;
    }
    const thinking = el("thinking");
    thinking.disabled = typeof state.thinking !== "boolean" || switching;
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
    const newOutput = !lastState || lastState.session !== state.session ||
      lastState.target !== state.target || lastState.port !== state.port ||
      lastState.device_connected !== state.device_connected ||
      lastState.device_generation !== state.device_generation || lastState.frames > state.frames;
    if (newOutput) {
      connectionError = null;
      samples.length = 0;
      previousTCode = "";
      copyResult = "";
      el("copy-feedback").textContent = "";
      if (state.device_connected && Number.isFinite(state.mm_total)) deviceTravel.value = state.mm_total;
    }
    // A measurement packet commands a single axis. If the browser misses
    // intervening packets, restore the other axes from the latest snapshot.
    if (simulator && (newOutput || (state.measurement?.active && state.frames > lastState.frames + 1))) {
      const missed = axes.filter(a => newOutput || !state.tcode.includes(a));
      if (missed.length) simulator.write(missed.map(a => a + String(state.positions[a]).padStart(4, "0") +
        (newOutput ? "I1" : "I80")).join(" ") + "\n");
    }
    if (simulator && state.tcode && state.tcode !== previousTCode) {
      simulator.write(state.tcode.trim() + "\n");
      previousTCode = state.tcode;
    }
    if (!samples.length || state.phase === "playing" || lastState?.phase === "playing" ||
        state.measurement?.active || lastState?.measurement?.active || state.device_centering || lastState?.device_centering) {
      samples.push({time: now, positions: state.positions});
      while (samples.length > 1 && now - samples[0].time > timeWindow) samples.shift();
    }
    renderPlayback(state);
    renderMonitor(state);
    renderControlLabels(state);
    renderDeviceConnection(state);
    if (!sending) applyControls(state);
    lastState = state;
    // Enumerate only. A newly visible USB port never starts a connection or playback.
    if (newOutput) nextPortScan = 0;
    if (now >= nextPortScan && canScanPorts()) {
      void refreshDevicePorts(portsRequested);
    }
  }

  function renderPlayback(state) {
    const hardwareOffline = Boolean(state.profile_error) || state.target === "hardware" && !state.device_connected;
    const paired = pairedPhase(state);
    const pending = paired && paired !== "ready";
    const playing = !hardwareOffline && !pending && state.phase === "playing";
    const cycling = state.cycling && playing;
    for (const trace of traces) {
      setText(trace.value, formatPair(trace.axes, state.positions));
      const index = state.track_indices?.[trace.track];
      let label = "";
      if (cycling && state.l0_only && trace.track !== "l0") {
        label = t("trace.disabled");
      } else if (cycling && Number.isInteger(index)) {
        label = t("trace.preset", {index: index + 1, total: state.track_lengths[trace.track], seconds: state.track_durations[trace.track]});
      }
      if (playing && (!state.l0_only || trace.track === "l0")) {
        label = [label, motionLabels(state.current_segment?.[trace.track], state.current_radii?.[trace.track])].filter(Boolean).join(" · ");
      }
      if (trace.preset.textContent !== label) trace.preset.textContent = label;
      trace.preset.hidden = !label;
      plot(trace);
    }
    const statusLabel = t(state.profile_error ? "device.profile.locked" : hardwareOffline ? "hardware.offline" :
      pending ? "device.status." + paired : cycling ? "playback.loop" : "playback." + state.phase);
    if (el("status").textContent !== statusLabel) el("status").textContent = statusLabel;
    el("status").parentElement.dataset.phase = hardwareOffline ? "disconnected" : pending ? paired : state.phase;
    let viewportLabel = statusLabel;
    if (!hardwareOffline && !pending && !cycling && Number.isInteger(state.segment_index)) {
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
    if (lastState?.target === "hardware") {
      renderControlLabels(lastState);
      renderMonitor(lastState);
    }
    renderDeviceConnection(lastState);
  }

  // Repaint labels from the cached state. Do not replay a frame, send a command
  // or rewrite the user's input when they change the interface language.
  function renderLocaleLabels() {
    if (!simulator) el("view-hint").textContent = t("error.webgl");
    for (const {axis, label} of readouts) label.textContent = t("axis.option." + axis);
    el("copy-feedback").textContent = copyResult ? t(copyResult) : "";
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
    for (const input of document.querySelectorAll('input[type="number"]:not(#device-travel)')) {
      if (input.validity.customError) input.setCustomValidity(t("error.coordinateRange", {min: input.min, max: input.max}));
    }
    if (deviceTravel.validity.customError) deviceTravel.setCustomValidity(t("device.invalidTravel"));
    renderPortOptions();
    renderDeviceConnection(lastState);
    if (lastState) {
      renderPlayback(lastState);
      renderMonitor(lastState);
      renderControlLabels(lastState);
    }
    if (disconnected) showDisconnected();
    renderFeedback();
  }

  async function poll() {
    let delay = document.hidden ? 350 : 32;
    const atStart = sending ? -1 : editCounter;
    try {
      const response = await fetch("./api/state", {
        headers: panelHeaders, cache: "no-store", signal: AbortSignal.timeout?.(3000),
      });
      if (!response.ok) throw Error(String(response.status));
      const state = await response.json();
      if (atStart === editCounter && !sending) update(state);
    } catch (error) {
      if (atStart === editCounter && !sending) {
        disconnected = true;
        showDisconnected();
        enableInputs(false);
        el("stop").disabled = !lastState;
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
  const deviceErrors = [
    [/^Serial port (.+?) is busy or access was denied\.$/, "device.portBusy"],
    [/^could not open port ['"](.+?)['"].*(?:PermissionError|Access is denied|Device or resource busy|拒绝访问)/i, "device.portBusy"],
    [/^Connection cancelled\.$/, "device.cancelled"],
    [/^Measured full L0 travel must be positive\.$/, "device.invalidTravel"],
    [/^未发现 USB 串口/, "device.ports.empty"],
    [/^未找到串口 (.+?)。/, "device.portMissing"],
    [/^发现多个候选串口（(.+?)）/, "device.portAmbiguous"],
    [/^(.+?) 未返回 T-Code v0\.3\/v0\.4/, "device.firmwareMissing"],
    [/^Device did not advertise all six position axes\. (.+)$/, "device.axesMissing"],
  ];
  function knownDeviceError(message) {
    if (typeof message !== "string") return null;
    for (const [pattern, key] of deviceErrors) {
      const match = pattern.exec(message);
      if (match) return {key, params: {detail: match[1]}};
    }
    return knownError(message);
  }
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
    renderDeviceConnection(lastState);
    while (queue.length) {
      if (slider(queue[0]) && nextSliderAt > performance.now()) await wait(nextSliderAt - performance.now());
      const item = queue.shift();
      if (slider(item)) nextSliderAt = performance.now() + 45;
      try {
        const response = await fetch("./api/" + item.route, {
          method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify(item.payload), signal: AbortSignal.timeout?.(3000),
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
    renderDeviceConnection(lastState);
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
  function stopOutput() {
    queue.length = 0;
    command("stop", {});
  }
  el("stop").addEventListener("click", stopOutput);
  function manual(action, extra = {}) {
    if (!lastState || disconnected || connectionAction || lastState.device_connecting || lastState.profile_error) return;
    if (lastState.target === "hardware" && !lastState.device_connected) return;
    if (pairedPhase(lastState)) {
      if (["limits", "lower", "upper"].includes(action) &&
          (lastState.profile_full_range !== true || !lastState.measurement?.active)) return;
      if (lastState.device_centering || (!lastState.device_ready && !["enter", "center_all"].includes(action))) return;
    }
    command("measure", {action, ...extra});
  }
  el("center-all").addEventListener("click", e => {
    e.currentTarget.disabled = true;
    manual("center_all");
  });
  el("centering-stop").addEventListener("click", e => {
    e.currentTarget.disabled = true;
    stopOutput();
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
