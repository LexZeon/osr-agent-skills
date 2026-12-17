import { cycleReader, moduleGuide, recordReader } from "./program-format.mjs";

const object = (properties, required = Object.keys(properties)) => ({
  type: "object", properties, required, additionalProperties: false,
});
const number = (minimum, maximum) => ({ type: "number", minimum, maximum });
const choice = (...values) => ({ type: "string", enum: values });
const array = (items, minItems, maxItems) => ({ type: "array", items, minItems, maxItems });
const record = (action, fields) => object({ action: { type: "string", const: action }, ...fields });
const unit = number(0, 1);
const hz = number(0, 3);
const radius = number(0, 1);
const angle = number(0, 360);
const knotTime = number(0, 86400);
const dir = { type: "integer", enum: [-1, 1] };
const orbit = { x: radius, y: radius, hz, dir, angle_deg: angle };
const fields = {
  l0: { low: unit, high: unit, up_hz: hz, down_hz: hz, accel: number(0.05, 0.45), decel: number(0.05, 0.45) },
  move: orbit, tilt: { ...orbit, link: choice("independent", "move_reverse") },
  twist: { amp: unit, hz, dir, link: choice("independent", "move_reverse", "tilt_reverse") },
};
const names = Object.keys(fields);
const stationary = {
  l0: { low: 0.5, high: 0.5, up_hz: 0, down_hz: 0, accel: 0.2, decel: 0.2 },
  move: { x: 0, y: 0, hz: 0, dir: 1 },
  tilt: { x: 0, y: 0, hz: 0, dir: 1, link: "independent" },
  twist: { amp: 0, hz: 0, dir: 1, link: "independent" },
};

function assert(valid, message) {
  if (!valid) throw new Error(message);
}

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validate(value, spec, label) {
  const valid = spec.enum ? spec.enum.includes(value) :
    Number.isFinite(value) && value >= spec.minimum && value <= spec.maximum;
  const expected = spec.enum ? spec.enum.join(", ") : spec.minimum + ".." + spec.maximum;
  assert(valid, "Invalid " + label + ": " + JSON.stringify(value) + " (expected " + expected + ")");
  return value;
}

// Unit references let one model response assign exact values to individual tracks,
// presets and stroke legs. Free/partial decisions only expose their own instruction.
function chineseNumber(text) {
  const [integer, fraction] = text.replaceAll("两", "二").replaceAll("〇", "零").split("点");
  const digits = "零一二三四五六七八九";
  let total = 0, section = 0, digit = 0;
  for (const ch of integer) {
    if (ch === "万") {
      total += (section + digit || 1) * 10000;
      section = digit = 0;
    } else if (digits.includes(ch)) digit = 10 * digit + digits.indexOf(ch);
    else {
      section += (digit || 1) * { 十: 10, 百: 100, 千: 1000 }[ch];
      digit = 0;
    }
  }
  return total + section + digit + (fraction ? Number("0." + [...fraction].map(ch => digits.indexOf(ch)).join("")) : 0);
}

function quantities(instruction) {
  const seconds = new Map(), rates = new Map(), tokens = [];
  const numeral = String.raw`[+-]?(?:\d+(?:[.,]\d+)?|\.\d+)`;
  const han = "[〇零一二两三四五六七八九十百千万]+(?:点[〇零一二两三四五六七八九]+)?";
  const units = String.raw`milliseconds?\b|msecs?\b|ms\b|seconds?\b|secs?\b|s\b|minutes?\b|mins?\b|hz\b|毫秒|秒(?:钟)?|分钟|赫兹`;
  const pattern = new RegExp(`(${numeral}|${han})\\s*(${units})`, "giu");
  for (const match of instruction.matchAll(pattern)) {
    const [literal, digits, rawUnit] = match;
    const value = /^[-+.\d]/u.test(digits) ? Number(digits.replace(",", ".")) : chineseNumber(digits);
    const rate = /^(hz|赫兹)$/iu.test(rawUnit);
    if (rate) rates.set(literal, value);
    else {
      const scale = /^(?:ms|millisecond|毫)/iu.test(rawUnit) ? 0.001 : /^(?:min|分)/iu.test(rawUnit) ? 60 : 1;
      seconds.set(literal, value * scale);
    }
    tokens.push({ index: match.index, kind: rate ? "rates" : "seconds", literal });
  }
  return { seconds, rates, tokens };
}

const modulePatterns = {
  l0: /\b(?:l0|stroke|vertical)\b|上下|升降/giu,
  move: /\b(?:l1|l2|move|translation)\b|平移/giu,
  tilt: /\b(?:r1|r2|tilt)\b|倾斜|俯仰/giu,
  twist: /\b(?:r0|twist|twisting|rotation)\b|扭转/giu,
};
const upward = /\b(?:up_hz|upward|ascent|upstroke|up)\b|上行|上升/iu;
const downward = /\b(?:down_hz|downward|descent|downstroke|down)\b|下行|下降/iu;
const separateStages = /(?:first|second|third|next|last)\s+(?:stage|slot|preset)|第[零一二两三四五六七八九十\d]+(?:个)?(?:档|段|预设)/iu;

// Bind an unambiguous literal supplied for a named radius. Other modules,
// stage-specific instructions and qualitative choices remain with the model.
function geometryBindings(text, allowed) {
  const assignments = {};
  if (separateStages.test(text) || /然后|随后|接着|\b(?:then|afterwards)\b/iu.test(text)) return assignments;
  const numberText = String.raw`([+-]?(?:\d+(?:\.\d+)?|\.\d+)|[零〇一二两三四五六七八九十]+(?:点[零〇一二两三四五六七八九]+)?)`;
  const read = (source, pattern) => {
    const match = new RegExp(pattern, "iu").exec(source);
    if (!match) return undefined;
    return /^[-+.\d]/u.test(match[1]) ? Number(match[1]) : chineseNumber(match[1]);
  };
  const mentions = Object.entries(modulePatterns).flatMap(([name, pattern]) =>
    [...text.matchAll(pattern)].map(m => ({name, start: m.index, end: m.index + m[0].length})))
    .sort((a, b) => a.start - b.start);
  const repeated = new Set();
  function bind(path, value) {
    if (repeated.has(path)) return;
    if (Object.hasOwn(assignments, path) && JSON.stringify(value) !== JSON.stringify(assignments[path])) {
      delete assignments[path];
      repeated.add(path);
    } else assignments[path] = value;
  }
  for (const [i, {name, start, end}] of mentions.entries()) {
    if (!allowed.includes(name) || (name !== "move" && name !== "tilt")) continue;
    const source = text.slice(end, mentions[i + 1]?.start);
    const leading = text.slice(0, start).split(/[，,。;；!?！？\n]/u).at(-1);
    if (/不要|别把|不把|假设|如果|\b(?:avoid|not|if)\b/iu.test(leading + source)) continue;
    const axes = [...source.matchAll(/([xy])\s*(?:轴\s*)?(?:半径|radius|radii)|(?:半径|radius)\s*([xy])\b/giu)];
    for (const [j, token] of axes.entries()) {
      const field = name + "." + (token[1] || token[2]).toLowerCase();
      const phrase = source.slice(token.index + token[0].length, axes[j + 1]?.index).split(/[;；。!?！？\n]/u)[0];
      const fixed = read(phrase, String.raw`^\s*(?:(?:恒为|为|是|等于|保持在|设为|调为|固定(?:在|为)?|为固定值|=|is|at|of|to)\s*)?` + numberText);
      if (fixed !== undefined && !/每秒|\bper second|→/iu.test(phrase)) {
        if (fixed >= 0 && fixed <= 1) bind(field, fixed);
        continue;
      }
      const from = read(phrase, String.raw`(?:从|from\s+)\s*` + numberText);
      const to = read(phrase, String.raw`(?:增至|减至|增到|减到|升至|降至|目标(?:为)?|到|\bto\s+)\s*` + numberText);
      const per_s = read(phrase, String.raw`(?:每秒|per_s\s*=)\s*` + numberText) ??
        read(phrase, numberText + String.raw`\s*(?:\/s\b|(?:units?\s+)?per\s+second)`);
      const seconds = read(phrase, String.raw`(?:耗时|用时|用|over\s+|in\s+)\s*` + numberText + String.raw`\s*(?:秒|seconds?\b|s\b)`);
      if (to === undefined || (from !== undefined && (from < 0 || from > 1)) || to < 0 || to > 1) continue;
      if (from === to) bind(field, to);
      else if (per_s > 0) bind(field, {to, per_s, ...(from === undefined ? {} : {from})});
      else if (seconds > 0 && from !== undefined) bind(field, {to, per_s: Math.abs(to - from) / seconds, from});
    }
    const heading = read(source, String.raw`(?:保持在|定在|角度(?:为)?|方位(?:为)?|heading(?:\s+of)?|angle(?:\s+of)?|at)\s*` + numberText + String.raw`\s*(?:度|°|deg(?:rees?)?)`);
    if (heading !== undefined && heading >= 0 && heading <= 360) bind(name + ".angle_deg", heading);
    const angular = read(source, String.raw`(?:绕行速度|角速度|固定|angular speed(?: of)?|fixed(?: rate of)?)\s*(?:为|=)?\s*` + numberText + String.raw`\s*(?:hz\b|赫兹)`);
    if (angular !== undefined && angular >= 0 && angular <= 3 && !/曲线|keyframes?|speed curve/iu.test(source)) {
      bind(name + ".hz", angular);
      // A shared fixed rate may follow a list of explicitly named modules.
      for (let j = i - 1; j >= 0 && /^(?:\s|、|,|和|与|及|and|&)*$/iu.test(text.slice(mentions[j].end, mentions[j + 1].start)); j--) {
        if (["move", "tilt"].includes(mentions[j].name) && allowed.includes(mentions[j].name)) bind(mentions[j].name + ".hz", angular);
      }
    }
  }
  return assignments;
}

// Only a requested representation restricts the schema. A request that leaves
// the speed open continues to expose both scalar rates and speed curves.
function speedKinds(instruction, allowed) {
  const requested = Object.fromEntries(allowed.map(name => [name, {}]));
  const perPreset = separateStages.test(instruction);
  let context = allowed;
  let enumerated = [];
  for (const clause of instruction.split(/[,，。;；!?！？\n]|\.(?=\s|$)/u)) {
    const mentioned = allowed.filter(name => Array.from(clause.matchAll(modulePatterns[name])).length);
    const all = /(?:all\s+(?:(?:four|4)\s+)?modules|(?:四个?|所有|全部)模块)/iu.test(clause);
    if (all) context = allowed;
    else if (mentioned.length) context = [...new Set([...enumerated, ...mentioned])];
    // A comma-separated list of module names may precede a single shared verb.
    let remainder = clause;
    for (const re of Object.values(modulePatterns)) remainder = remainder.replace(re, "");
    const namesOnly = mentioned.length && !remainder.replace(/\band\b|\bthe\b|以及|还有|和|、|\s/giu, "");
    enumerated = namesOnly ? context : [];
    const shaped = /speed\s*(?:curve|profile)|(?:rate|frequency)\s*curves?|keyframes?|曲线|变速|关键[点帧]/iu.test(clause);
    const constant = /(?:恒|定|匀|零)速|固定(?:频率|速度|\s*\d)|\b(?:fixed|constant|zero)\s+(?:(?:upstroke|downstroke|angular)\s+)?(?:frequency|speed|rate|hz|\d)/iu.test(clause);
    if (!shaped && !constant) continue;
    if (/radius|radii|半径/iu.test(clause) && !/速度曲线|绕行速度|转速|频率|hz\b|\b(?:angular|frequency|hz)\b/iu.test(clause)) continue;
    for (const name of context) {
      const keys = name !== "l0" ? ["hz"] : [
        ...(!downward.test(clause) || upward.test(clause) ? ["up_hz"] : []),
        ...(!upward.test(clause) || downward.test(clause) ? ["down_hz"] : []),
      ];
      for (const key of keys) {
        const kind = shaped ? "curve" : "constant", prior = requested[name][key];
        requested[name][key] = perPreset && prior && prior !== kind ? "mixed" : kind;
      }
    }
  }
  return requested;
}

// Scope physical quantities by module identifiers. Never distribute an
// unscoped number among multiple enabled modules. Directional leg values are
// selected separately by the planner; a whole-stroke rate applies to both legs.
function scopedQuantities(instruction, allowed, units) {
  const markers = Object.entries(modulePatterns).flatMap(([name, pattern]) =>
    [...instruction.matchAll(pattern)].map(match => ({ index: match.index, name }))).sort((a, b) => a.index - b.index);
  const sections = Object.fromEntries(allowed.map(name => [name, { seconds: [], rates: [] }]));
  let position = 0, name = allowed.length === 1 ? allowed[0] : null;
  for (const token of units.tokens) {
    while (markers[position]?.index < token.index) name = markers[position++].name;
    if (sections[name]) sections[name][token.kind].push(token.literal);
  }
  for (const [name, section] of Object.entries(sections)) {
    section.source = instruction;
    section.legFields = name === "l0" ?
      [!downward.test(instruction) || upward.test(instruction) ? "up_hz" : null,
        !upward.test(instruction) || downward.test(instruction) ? "down_hz" : null].filter(Boolean) : ["hz"];
    section.perLeg = name === "l0" && (upward.test(instruction) || downward.test(instruction));
    // A list of matched residence times and whole-cycle frequencies describes
    // ordered presets. If their counts differ, let the model locate the value.
  }
  return sections;
}

function selectedQuantities(primary, spoken, allowed) {
  const units = quantities(primary);
  const sections = scopedQuantities(primary, allowed, units);
  const publicUnits = quantities(spoken);
  const publicSections = scopedQuantities(spoken, allowed, publicUnits);
  for (const name of allowed) {
    const section = sections[name], addition = publicSections[name];
    for (const kind of ["rates", "seconds"]) {
      // An unscoped user-specified number may belong to any enabled module.
      const unassigned = units.tokens.some(t => t.kind === kind &&
        !Object.values(sections).some(s => s[kind].includes(t.literal)));
      if (section[kind].length || unassigned || !addition[kind].length) continue;
      section[kind] = addition[kind];
      for (const literal of addition[kind]) units[kind].set(literal, publicUnits[kind].get(literal));
      if (kind === "rates") {
        section.source = spoken;
        section.perLeg = addition.perLeg;
        section.legFields = addition.legFields;
      }
    }
    section.slots = Math.max(section.seconds.length,
      !section.perLeg && !section.seconds.length ? section.rates.length : 0);
    section.rateByIndex = (!section.perLeg || section.rates.length === 1 && section.legFields.length === 2) &&
      (section.rates.length === section.seconds.length || !section.seconds.length);
  }
  const text = primary + " " + spoken;
  // Keyframe timestamps and frequencies are coordinates of one curve. They
  // cannot safely determine either the number of presets or their durations.
  const curveTiming = /curve|key\s?frame|ramp|varying|曲线|关键[帧点]|渐[快慢变]|渐[加减]速|变速|伸缩|逐渐|t_s/iu.test(text);
  const radiusTiming = /radius|radii|半径/iu.test(text) && /per_s|per second|from|to\b|每秒|从|增至|减至|用时|耗时|到/iu.test(text);
  for (const section of Object.values(sections)) {
    if (curveTiming || radiusTiming || section.rates.length > 1 && !section.seconds.length &&
        !/preset|slot|档|预设/iu.test(text)) {
      section.seconds = [];
      section.rates = [];
      section.slots = 0;
      section.rateByIndex = false;
    }
  }
  return { units, sections };
}

function literalSpec(spec, literals) {
  return literals?.size ? { anyOf: [choice(...literals.keys()), spec] } : spec;
}

function resolve(value, literals, spec, label) {
  return validate(typeof value === "string" && literals?.has(value) ? literals.get(value) : value, spec, label);
}

function curveSchema(units) {
  return object({ points: array(object({
    t_s: literalSpec(knotTime, units.seconds), hz: literalSpec(hz, units.rates),
  }), 2, 16) });
}

function speedValue(value, units, label) {
  if (typeof value !== "object" || value === null) return resolve(value, units.rates, hz, label);
  assert(exactKeys(value, ["points"]) && Array.isArray(value.points) &&
    value.points.length >= 2 && value.points.length <= 16, "Invalid curve: " + label);
  let last = -1;
  return { points: value.points.map((knot, index) => {
    assert(exactKeys(knot, ["t_s", "hz"]), "Invalid speed keyframe: " + label);
    const t_s = resolve(knot.t_s, units.seconds, knotTime, label + ".t_s");
    assert(index === 0 ? t_s === 0 : t_s > last, "Keyframe times must start at zero and increase");
    if (index === value.points.length - 1) assert(t_s >= 0.025, "Curve period must be at least 0.025 s");
    last = t_s;
    return { t_s, hz: resolve(knot.hz, units.rates, hz, label + ".hz") };
  }) };
}

const positive = {type: "number", exclusiveMinimum: 0};
function radiusRamps(units) {
  return [
    object({to: radius, per_s: positive, from: {anyOf: [radius, {type: "null"}]}}, ["to", "per_s"]),
    object({from: radius, to: radius, duration_s: literalSpec(positive, units.seconds)}),
  ];
}

function radiusValue(value, units, label) {
  if (typeof value !== "object" || !value) return validate(value, radius, label);
  const to = validate(value.to, radius, label + ".to");
  const from = value.from == null ? null : validate(value.from, radius, label + ".from");
  let per_s;
  if (exactKeys(value, ["from", "to", "duration_s"])) {
    const seconds = units.seconds.get(value.duration_s) ?? value.duration_s;
    assert(from !== null && Number.isFinite(seconds) && seconds > 0, "Invalid radius ramp duration: " + label);
    if (to === from) return to;
    per_s = Math.abs(to - from) / seconds;
  } else {
    assert(exactKeys(value, Object.hasOwn(value, "from") ? ["from", "to", "per_s"] : ["to", "per_s"]),
      "Invalid radius ramp: " + label);
    per_s = value.per_s;
  }
  if (from !== null && from === to && per_s === 0) return to;
  assert(Number.isFinite(per_s) && per_s > 0, "Radius rate must be positive and finite: " + label);
  return {to, per_s, ...(from === null ? {} : {from})};
}

function suppliedShape(value) {
  if (typeof value === "number") return {type: "number", const: value};
  return object(Object.fromEntries(Object.entries(value).map(([key, number]) => [key, {type: "number", const: number}])));
}

function moduleSchema(name, units, scopedRates = null, kinds = {}, geometry = {}) {
  const entries = Object.entries(fields[name]);
  const scalarRate = scopedRates?.length ? choice(...new Set(scopedRates)) : literalSpec(hz, units.rates);
  const rateSchema = scopedRates?.length ? scalarRate : {anyOf: [scalarRate, curveSchema(units)]};
  const radiusSchema = {anyOf: [radius, ...radiusRamps(units)]};
  return object(Object.fromEntries(entries.map(([field, spec]) =>
    [field, Object.hasOwn(geometry, field) ? suppliedShape(geometry[field]) :
      spec === hz ? (kinds[field] === "curve" ? curveSchema(units) : kinds[field] === "constant" ? scalarRate : rateSchema) :
      spec === radius ? radiusSchema :
      spec === angle ? {anyOf: [angle, {type: "null"}]} : spec])),
    Object.keys(fields[name]).filter(field => field !== "angle_deg" || Object.hasOwn(geometry, field)));
}

function moduleValues(name, raw, units) {
  const keys = Object.keys(fields[name]).filter(field => field !== "angle_deg" || Object.hasOwn(raw ?? {}, field));
  assert(exactKeys(raw, keys), "Incomplete module: " + name);
  const result = {};
  for (const field of keys) {
    const spec = fields[name][field], label = name + "." + field;
    if (spec === angle && raw[field] === null) continue;
    result[field] = spec === hz ? speedValue(raw[field], units, label) :
      spec === radius ? radiusValue(raw[field], units, label) : validate(raw[field], spec, label);
  }
  if (name === "l0") assert(result.low <= result.high, "L0 low must not exceed high. Use l0.span for travel width.");
  return result;
}

function checkSpeedKinds(settings, kinds) {
  for (const [field, kind] of Object.entries(kinds)) {
    if (kind !== "mixed") assert((typeof settings[field] === "object") === (kind === "curve"),
      "The selected " + field + " needs a " + kind + " speed.");
  }
}

function freeze(name, settings, currentRadii) {
  if (name === "l0") return { ...settings, up_hz: 0, down_hz: 0 };
  const { angle_deg, ...previous } = settings;
  if (name === "move" || name === "tilt") {
    for (const axis of ["x", "y"]) {
      const value = previous[axis];
      previous[axis] = currentRadii?.[axis] ?? (typeof value === "number" ? value : value.from ?? value.to);
    }
  }
  return { ...previous, hz: 0, ...(Object.hasOwn(settings, "link") ? { link: "independent" } : {}) };
}

function cyclePlan(allowed, current, units, sections, kinds, geometry) {
  const duration = number(0.025, 86400);
  function schemaFor(name, first) {
    const section = sections[name];
    const seconds = first ? section.seconds.slice(0, 1) : section.seconds;
    const rates = first ? section.rates.slice(0, 1) : section.rates;
    return object({
      duration_s: seconds.length ? choice(...new Set(seconds)) : literalSpec(duration, units.seconds),
      settings: moduleSchema(name, units, section.rateByIndex ? rates : null, kinds[name], geometry[name]),
    });
  }
  const presets = Object.fromEntries(allowed.map(name => [name, schemaFor(name, false)]));
  const initial = Object.fromEntries(allowed.map(name => [name, sections[name].slots > 0 ||
    Object.keys(kinds[name]).length || Object.keys(geometry[name]).length ? schemaFor(name, true) :
    { anyOf: [schemaFor(name, true), { type: "null" }] }]));
  assert(allowed.every(name => sections[name].slots <= 16), "Too many explicit presets");
  const appended = allowed.map(name => record("append_" + name, { preset: presets[name] }));
  const extraCount = Object.values(sections).reduce((sum, s) => sum + Math.max(0, s.slots - 1), 0);
  const counts = Object.fromEntries(allowed.map(name => [name, 1]));
  let first = true;
  const preserved = new Set();
  function preset(name, raw, index) {
    assert(exactKeys(raw, ["duration_s", "settings"]), "Invalid preset: " + name);
    const section = sections[name];
    const fixedRate = section.rateByIndex && section.rates[index];
    const settings = { ...raw.settings, ...geometry[name] };
    if (fixedRate) {
      if (name === "l0") settings.up_hz = settings.down_hz = fixedRate;
      else settings.hz = fixedRate;
    }
    const validated = moduleValues(name, settings, units);
    checkSpeedKinds(validated, kinds[name]);
    return {
      duration_s: resolve(section.seconds[index] ?? raw.duration_s, units.seconds, duration, name + ".duration_s"),
      settings: validated,
    };
  }
  return {
    guide: "Emit first, then more. first.tracks gives one initial preset per enabled module; null retains that track and its clock, or holds it if no track exists. Supply a complete preset for each module that should start moving. Additional presets go in more in each module's requested order. Emit every requested preset exactly once. A module with additional presets must have a non-null initial preset. A stationary preset needs a positive duration and zero frequency.",
    schema: object({
      first: record("cycle", { tracks: object(initial) }),
      more: array(appended.length === 1 ? appended[0] : { oneOf: appended }, extraCount,
        allowed.length === 1 && extraCount > 0 ? extraCount : 15 * allowed.length),
    }),
    reader: cycleReader,
    decode(item) {
      if (first) {
        assert(item.action === "cycle" && exactKeys(item.tracks, allowed), "Missing initial tracks");
        first = false;
        const tracks = {};
        for (const name of names) {
          const raw = item.tracks[name];
          if (raw != null) tracks[name] = [preset(name, raw, 0)];
          else {
            const old = current.tracks?.[name]?.[0];
            if (old) preserved.add(name);
            tracks[name] = [old || {
              duration_s: 1, settings: freeze(name, current.current_segment?.[name] || stationary[name], current.current_radii?.[name]),
            }];
          }
        }
        return { action: "cycle", tracks, ...(preserved.size ? { preserve_modules: [...preserved] } : {}) };
      }
      const name = item.action?.replace(/^append_/u, "");
      assert(allowed.includes(name) && item.action === "append_" + name && !preserved.has(name) &&
        ++counts[name] <= 16, "Invalid appended module: " + name);
      return { action: item.action, preset: preset(name, item.preset, counts[name] - 1) };
    },
  };
}

function finitePlan(allowed, current, units, kinds, geometry) {
  const duration = { type: "number", exclusiveMinimum: 0, maximum: 86400 };
  const modules = Object.fromEntries(allowed.map(name => [name, moduleSchema(name, units, null, kinds[name], geometry[name])]));
  let previous = current.current_segment || stationary;
  let currentRadii = current.current_radii;
  return {
    guide: "Emit exactly one segment per requested stage in sequence. hold=true keeps the existing phases and needs only its residence time; use modules=null. For a specific angle, use hold=false with complete modules and set that module's angle_deg and zero hz. The runtime stops after the last stage.",
    schema: array(record("segment", { duration_s: literalSpec(duration, units.seconds), hold: { type: "boolean" },
      modules: { anyOf: [object(modules), { type: "null" }] } }), 1, 24),
    reader: recordReader,
    decode(item) {
      assert(item.action === "segment" && typeof item.hold === "boolean" &&
        (item.hold && item.modules === null || exactKeys(item.modules, allowed)), "Invalid finite segment");
      const seconds = resolve(item.duration_s, units.seconds, number(0, 86400), "stage.duration_s");
      assert(seconds > 0, "Stage duration must be positive");
      // The host captures the actual pose and curve clocks on entry to a hold,
      // including later stages whose starting radii are not known at plan time.
      const segment = { duration_s: seconds, ...(item.hold ? {hold: true} : {}) };
      for (const name of names) {
        const settings = item.modules?.[name] ? moduleValues(name, {...item.modules[name], ...geometry[name]}, units) : previous[name];
        if (!item.hold && item.modules?.[name]) checkSpeedKinds(settings, kinds[name]);
        segment[name] = item.hold || !allowed.includes(name) ?
          freeze(name, settings || stationary[name], currentRadii?.[name]) : settings;
      }
      previous = segment;
      currentRadii = null;
      return { action: "segment", segment };
    },
  };
}

// Bind a single explicit target ratio to the existing oscillators. "To" a
// fraction scales the old rate; "by" a fraction is a different instruction.
function globalRateChanges(instruction, allowed, tracks) {
  const text = instruction.normalize("NFKC").trim().replace(/[。.!]+$/u, "");
  const [request, rest, extra] = text.split(/\s*[,;。]\s*/u);
  if (extra !== undefined || (rest && !/^(?:保持)?其[他余](?:参数|设置)?(?:都|保持)?(?:不变|照旧)$|^(?:(?:keep|keeping|leave|leaving) )?(?:everything else|the rest|all other settings) (?:unchanged|the same|as is)$/iu.test(rest))) return;
  const zh = /^(?:请)?(?:把|将)?(?:全局|整体|所有模块的?)(?:运动)?(?:速度|频率)(?:放慢到|降到|降至|调到|调为|改为|设为|加快到)(?:现在|当前|原来)?的?\s*(.+)$/u;
  const en = /^(?:please )?(?:set|change|scale|slow|reduce|increase) (?:the )?(?:(?:overall|global) (?:speed|rate)|all (?:speeds|rates)) to (.+?)(?: of (?:the |its )?(?:current|original) (?:speed|value|rate))?$/iu;
  const value = (zh.exec(request) ?? en.exec(request))?.[1].toLowerCase();
  if (!value) return;
  const han = /^([零一二两三四五六七八九十百]+)分之([零一二两三四五六七八九十百]+)$/u.exec(value);
  const fraction = /^(\d+)\s*\/\s*(\d+)$/u.exec(value);
  const multiple = /^(\d*\.?\d+)\s*(%|x|×|倍)$/u.exec(value);
  const factor = han ? chineseNumber(han[2]) / chineseNumber(han[1]) :
    fraction ? Number(fraction[1]) / Number(fraction[2]) :
    multiple ? Number(multiple[1]) / (multiple[2] === "%" ? 100 : 1) :
    /^(?:a |one )?quarter$/u.test(value) ? .25 : /^(?:一半|half)$/u.test(value) ? .5 : undefined;
  if (!Number.isFinite(factor) || factor <= 0) return;
  return allowed.flatMap(name => tracks[name].flatMap(({settings}, index) =>
    Object.keys(fields[name]).filter(key => fields[name][key] === hz).map(key => {
      const before = settings[key];
      const value = typeof before === "number" ? before * factor :
        {points: before.points.map(knot => ({...knot, hz: knot.hz * factor}))};
      return {field: name + "." + key, preset: index + 1, operation: "set", value};
    })));
}

function editPlan(allowed, current, units, sections, instruction, spoken, kinds, geometry) {
  const paths = allowed.flatMap(name => Object.keys(fields[name]).map(field => name + "." + field));
  if (allowed.includes("l0")) paths.unshift("l0.span");
  const valueSpec = { anyOf: [number(-1, 360), choice("independent", "move_reverse", "tilt_reverse", ...units.rates.keys()),
    curveSchema(units), ...radiusRamps(units), {type: "null"}] };
  const index = {type: "integer", minimum: 0, maximum: 16};
  const required = Object.fromEntries(allowed.flatMap(name => Object.entries(kinds[name])
    .filter(([, kind]) => kind !== "mixed").map(([field, kind]) => [name + "." + field, kind])));
  const ordinary = paths.filter(path => !Object.hasOwn(required, path) && !Object.hasOwn(geometry, path));
  const changeKinds = [object({field: choice(...ordinary), preset: index,
    operation: choice("set", "toward_min", "toward_max"), value: valueSpec})];
  for (const kind of ["curve", "constant"]) {
    const targets = Object.keys(required).filter(path => required[path] === kind && !Object.hasOwn(geometry, path));
    if (targets.length) changeKinds.push(object({field: choice(...targets), preset: index, operation: choice("set"),
      value: kind === "curve" ? curveSchema(units) : literalSpec(hz, units.rates)}));
  }
  for (const [field, value] of Object.entries(geometry)) {
    changeKinds.push(object({field: choice(field), preset: index, operation: choice("set"), value: suppliedShape(value)}));
  }
  if (allowed.includes("l0")) {
    changeKinds.unshift(object({field: choice("l0.span"), preset: index,
      operation: choice("scale"), value: {type: "number", minimum: 0}}));
  }
  const change = changeKinds.length === 1 ? changeKinds[0] : {oneOf: changeKinds};
  const commitments = {};
  for (const [name, section] of Object.entries(sections)) {
    if (new Set(section.rates).size !== 1) continue;
    const literal = section.rates[0], text = section.source;
    const before = text.slice(0, text.indexOf(literal)).split(/[。.!?;；]/u).at(-1);
    if (/\b(?:avoid|never|not)\b|不要|避免|别改/u.test(before)) continue;
    const value = resolve(literal, units.rates, hz, name + ".hz");
    for (const field of section.legFields) commitments[name + "." + field] = value;
  }
  // A single, explicit rate assignment to all presets with everything else
  // held is already a complete edit. Do not let a second model invent a
  // different field or preset. Leave mixed or individually indexed edits to it.
  const preserved = /(?:(?:其[他余]|别的|剩余)[^。；]{0,12}(?:不变|照旧|保持)|保持[^。；]{0,8}(?:其[他余]|别的)|(?:other|remaining|else|rest)\b[^.!;]{0,22}\b(?:unchanged|same|as is)|\b(?:preserve|keep|leave)\b[^.!;]{0,18}\b(?:others|rest|else))/iu;
  const combined = [instruction, spoken].filter(Boolean);
  const individuallyIndexed = /第[\d〇零一二两三四五六七八九十]+(?:个)?(?:档|项|段)|\b(?:preset|slot|stage)\s*#?\s*\d|\b(?:first|second|third|last|current)\s+(?:preset|slot|stage)|当前档/iu;
  const otherSetting = /\b(?:low|high|endpoints?|width|span|amplitude|radii|radius|direction|links?|accel|decel|angles?|x|y)\b|[高低顶底]点|端点|上下限|行程|幅度|振幅|半径|角度|度角|°|换向|加速度|减速度|联动/iu;
  const layoutChange = /\b(?:new|add|insert|append|reorder|remove|replace|rebuild|alternate|stages?)\b|新增|新建|新设|追加|插入|重排|替换|删除|交替|(?:增加|改成|改为|变成)[^，。；]{0,7}(?:档|预设)|调整时长|更改时长/iu;
  const count = /([\d〇零一二两三四五六七八九十]+)\s*(?:个)?档|\b(\d+)\s+(?:presets|slots)\b/giu;
  const known = Object.keys(commitments);
  const countChanges = combined.some(t => [...t.matchAll(count)].some(m => {
    const literal = m[1] || m[2];
    const size = /^\d+$/u.test(literal) ? Number(literal) : chineseNumber(literal);
    return known.some(path => current.tracks[path.split(".")[0]].length !== size);
  }));
  const direct = known.length && combined.some(t => preserved.test(t)) &&
    !units.seconds.size && !countChanges &&
    !combined.some(t => individuallyIndexed.test(t) || otherSetting.test(t) || layoutChange.test(t));
  const fixed = globalRateChanges(instruction, allowed, current.tracks) ??
    (direct && known.map(field => ({
      field, preset: 0, operation: "set", value: commitments[field],
    })));
  return {
    ...(fixed ? { fixed: { action: "edit", changes: fixed } } : {}),
    guide: "Edit only selected fields. Vertical travel is the distance between endpoints. Use one l0.span change with operation=scale for a proportion of existing motion. Value is the multiplier on each preset's current width, preserving its center. l0.span with set selects an absolute width. l0.low and l0.high are endpoint coordinates only, never proportions of distance. Equal endpoints stop vertical motion. Do not include preserved fields. preset=0 applies to all existing presets on this track, otherwise use a one-based preset index. set accepts a speed curve or a constant-rate radius ramp in its respective field. For a relative change, toward_min or toward_max moves a scalar, each speed ordinate, or a ramp's destination by the chosen fraction (0..1) toward its bound. Relative frequency edits retain zero speed. To start a held vertical track, set l0.up_hz and l0.down_hz to positive rates and give it a nonzero l0.span. For circle size edit both x and y radii. The hz field controls angular speed. Relative radius-ramp edits continue from the current radius at the existing radial rate. Empty changes retain current settings.",
    schema: array(record("edit", { changes: array(change, 0, 128) }), 1, 1),
    reader: emit => recordReader(emit, 1, 32768),
    decode(item) {
      assert(item.action === "edit" && Array.isArray(item.changes) && item.changes.length <= 128, "Invalid edit record");
      const edits = {};
      const changes = item.changes.filter(change => !Object.hasOwn(geometry, change.field));
      for (const [field, value] of Object.entries(geometry)) changes.push({field, value, preset: 0, operation: "set"});
      for (const { field: path, preset, operation, value } of changes) {
        assert(paths.includes(path), "Unsupported edit field");
        const [name, field] = path.split(".");
        const track = current.tracks[name];
        assert(Number.isInteger(preset) && preset >= 0 && preset <= track.length, "Invalid preset index");
        const spec = field === "span" ? unit : fields[name][field];
        const rows = edits[name] ??= track.map(() => ({}));
        for (const [index, entry] of track.entries()) {
          if (preset && preset !== index + 1) continue;
          const before = { ...entry.settings, ...rows[index] };
          const center = (before.high + before.low) / 2;
          const maximum = field === "span" ? 2 * Math.min(center, 1 - center) : spec.maximum;
          const old = field === "span" ? before.high - before.low : before[field];
          let next;
          if (operation === "scale") {
            assert(field === "span" && Number.isFinite(value) && value >= 0, "Invalid span scale");
            next = old * value;
          } else if (operation === "set") {
            if (spec === hz) {
              next = speedValue(required[path] === "curve" ? value : commitments[path] ?? value, units, path);
              if (required[path]) checkSpeedKinds({[field]: next}, {[field]: required[path]});
            }
            else if (spec === radius) next = radiusValue(value, units, path);
            else if (spec === angle && value === null) next = null;
            else next = validate(value, spec, path);
          } else {
            assert(["toward_min", "toward_max"].includes(operation) && !spec.enum, "Invalid relative edit");
            assert(old != null, "Relative angle edits require an existing angle");
            const target = operation === "toward_max" ? maximum : spec.minimum;
            const fraction = validate(value, unit, "fraction");
            const adjust = v => spec === hz && v === 0 ? 0 : v + (target - v) * fraction;
            if (spec === hz && typeof old === "object") {
              next = {points: old.points.map(knot => ({...knot, hz: adjust(knot.hz)}))};
            } else if (spec === radius && typeof old === "object") {
              const to = adjust(old.to);
              next = to === old.to ? old : {to, per_s: old.per_s};
            } else next = adjust(old);
          }
          if (field === "span") {
            const width = Math.min(maximum, next);
            Object.assign(rows[index], { low: Math.max(0, center - width / 2), high: Math.min(1, center + width / 2) });
          } else rows[index][field] = next;
        }
      }
      let changed = false;
      for (const [name, rows] of Object.entries(edits)) {
        for (const [i, patch] of rows.entries()) {
          const old = current.tracks[name][i].settings;
          moduleValues(name, { ...old, ...patch }, units);
          if (Object.entries(patch).some(([key, v]) =>
            JSON.stringify(old[key] ?? null) !== JSON.stringify(v))) changed = true;
        }
      }
      return changed ? { action: "edit", edits } : { action: "keep" };
    },
  };
}

class InvalidPlannerRecord extends Error {
  constructor(error, record) {
    super(error.message, {cause: error});
    this.record = record;
  }
}

async function readStream(response, plan, signal, emit) {
  const ready = [];
  const parser = plan.reader(item => ready.push(item));
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let tail = "", ended = false;
  async function packet(line) {
    if (!line.trim()) return;
    assert(!ended, "Unexpected data after model completion");
    const msg = JSON.parse(line);
    if (msg.error) throw new Error(String(msg.error));
    if (msg.message?.content) parser.push(msg.message.content);
    while (ready.length) {
      signal.throwIfAborted();
      const raw = ready.shift();
      let record;
      try {
        record = plan.decode(raw);
      } catch (error) {
        throw new InvalidPlannerRecord(error, raw);
      }
      await emit(record);
    }
    if (msg.done) {
      parser.finish();
      assert(msg.done_reason !== "length", "Planner output exceeded the token limit");
      ended = true;
    }
  }
  for await (const bytes of response.body) {
    signal.throwIfAborted();
    tail += decoder.decode(bytes, { stream: true });
    let end;
    while ((end = tail.indexOf("\n")) !== -1) {
      await packet(tail.slice(0, end));
      tail = tail.slice(end + 1);
    }
    assert(tail.length <= 131072, "Planner packet too long");
  }
  await packet(tail + decoder.decode());
  assert(ended, "Planner stream ended before completion");
}

export async function planProgram({ decision, current, userText, spokenIntent, model, signal, emit, plannerURL, thinking = false, fetchImpl = fetch }) {
  signal.throwIfAborted();
  const { choice: stance, operation, scope } = decision;
  assert(["follow", "partial", "independent", "keep"].includes(stance) &&
    ["keep", "stop", "cycle", "edit", "once"].includes(operation) &&
    ["current", "only_L0", "all_axes"].includes(scope), "Invalid foreground decision");
  const l0Only = scope === "current" ? current.l0_only : scope === "only_L0";
  if (scope !== "current") await emit({ action: "axes", l0_only: l0Only });
  if (operation === "stop" || stance === "keep" || operation === "keep") {
    signal.throwIfAborted();
    await emit({ action: operation === "stop" ? "stop" : "keep" });
    return;
  }
  const instruction = stance === "follow" ? userText : decision.instruction;
  assert(typeof instruction === "string" && instruction.trim(), "Missing selected instruction");
  const allowed = l0Only ? ["l0"] : names;
  const spoken = stance === "follow" && typeof spokenIntent === "string" ? spokenIntent.trim() : "";
  const { units, sections } = selectedQuantities(instruction, spoken, allowed);
  const kinds = speedKinds(instruction, allowed);
  const bindings = geometryBindings(instruction, allowed);
  const geometry = Object.fromEntries(allowed.map(name =>
    [name, Object.fromEntries(Object.entries(bindings).filter(([path]) => path.startsWith(name + "."))
      .map(([path, value]) => [path.split(".")[1], value]))]));
  function createPlan() {
    if (operation !== "once" && current.tracks) {
      const edit = editPlan(allowed, current, units, sections, instruction, spoken, kinds, bindings);
      if (operation === "edit" || edit.fixed) return edit;
    }
    return operation === "once" ? finitePlan(allowed, current, units, kinds, geometry) :
      cyclePlan(allowed, current, units, sections, kinds, geometry);
  }
  let plan = createPlan();
  if (plan.fixed) {
    signal.throwIfAborted();
    await emit(plan.decode(plan.fixed));
    return;
  }
  const tracks = current.tracks && Object.fromEntries(allowed.map(name => [name, current.tracks[name]]));
  const state = { instruction, ...(spoken ? { public_reply: spoken } : {}),
    enabled_modules: allowed, current_segment: current.current_segment ?? null, current_radii: current.current_radii ?? null,
    ...(tracks ? { current_tracks: tracks } : {}) };
  const requests = [{ role: "system", content: moduleGuide + " " + plan.guide +
    " Implement the selected instruction and preserve any fields it declines to change. If public_reply is supplied, honor its commitments within the instruction. Explicit instruction values take precedence. Frequencies and residence times have separate units. Where a value has an explicit unit, copy its exact unit-bearing text into the corresponding field if the schema permits it. A shared stroke frequency applies to both legs unless a direction is specified. Use numeric values for unspecified fields." },
    { role: "user", content: JSON.stringify(state) }];
  assert(typeof model === "string" && model.trim(), "Select a local model in OpenCode or set OSR_LAB_PLANNER_MODEL.");
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(thinking ? 240000 : 90000)]);
  let submitted = false;
  for (let attempt = 0; ; attempt++) {
    timeout.throwIfAborted();
    const response = await fetchImpl(plannerURL, {
      method: "POST", redirect: "error", signal: timeout, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: requests, think: thinking === true, stream: true, format: plan.schema,
        options: { temperature: 0, num_predict: thinking ? 16384 : 8192 } }),
    });
    if (!response.ok) throw new Error("Planner request failed (HTTP " + response.status + ")");
    try {
      await readStream(response, plan, timeout, async record => {
        submitted = true;
        await emit(record);
      });
      return;
    } catch (error) {
      if (attempt || submitted || !(error instanceof InvalidPlannerRecord)) throw error;
      // A rejected first record has made no change to playback. Let the model
      // correct it once, with a fresh decoder and the original turn's deadline.
      plan = createPlan();
      requests[1] = { role: "user", content: JSON.stringify({...state, correction: {
        error: error.message, rejected_record: error.record,
        request: "Return the complete program with corrected values. Keep valid choices and obey all module bounds.",
      }}) };
    }
  }
}
