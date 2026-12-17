// Describe parameters, constraints and control behavior here. Keep usage
// examples and application descriptions in user-facing documentation.
export const moduleGuide = [
  "All four modules support a speed in Hz as a number from 0 to 3, or an object with a points array of 2 to 16 keyframes. Each keyframe has t_s (seconds) and hz (0 to 3). Times start at zero and strictly increase. The final time is the repeating curve period, from 0.025 to 86400 seconds. Interpolate speed linearly in time. Zero-speed intervals hold phase until speed resumes. Curve keyframes belong to a single preset and are distinct from its residence time.",
  "L0 controls vertical up/down motion. Its low/high endpoints are fractions of the measured working range (0..1, low <= high). Repeating vertical travel requires low < high and positive motion on BOTH legs. up_hz and down_hz independently accept speeds or curves. Equal endpoints hold height. A zero rate holds that leg. Each leg takes 0.5/hz seconds at constant positive speed. accel and decel each range from 0.05 to 0.45 and control easing on each leg. Speed reaches zero at both endpoints.",
  "move and tilt use fixed X-left/right and Y-front/back coordinates. For move, x drives L2 and y drives L1. For tilt, x drives R1 and y drives R2. Each independent x/y base radius is a constant from 0 to 1 or a linear ramp with to (target radius 0..1), per_s (positive radius units per second), and optional from (initial radius 0..1). Omit from or give null to start at the current radius. With explicit start, target and time, supply from, to and duration_s instead; the planner computes the constant rate. The radius independently increases or decreases at that rate, then holds the target. Radius ramps continue at zero angular speed. Equal positive constant radii give a circle, unequal positive constants an ellipse; x=0 allows only front/back, y=0 only left/right. hz advances angular phase; dir is -1 or 1. Optional angle_deg (0..360) selects a heading on entry: 0 right, 90 front, 180 left, 270 back. Omit it or use null for continuous phase. Zero speed with a heading holds that angle. tilt.link independent advances its own angular phase at its configured frequency; move_reverse follows move in reverse while active.",
  "twist uses R0. amp (0..1) is angular excursion; hz (0..3) and dir (-1 or 1) control frequency and direction. twist.link may be independent, move_reverse or tilt_reverse. Linked modules follow the reference phase in reverse. Zero frequency pauses a module's oscillator.",
  "At each frame the runtime applies 0.5 + (raw_position - 0.5) * gain, including at a held angle. At L0 positions relative to the measured lower and upper limits, namely 0, 1/3, 2/3 and 1, move gain is 0.5, 1, 3.5, 0.5; tilt gain is 1, 1, 1, 0.5; twist gain stays 1. Between nodes gains interpolate linearly. Outputs stay within configured axis limits. After clipping, the runtime scales move and tilt offsets about each axis's own measured midpoint by (measured L0 maximum - measured L0 minimum) / 9999. This factor is independent of preset endpoints and excludes fixed-window profiles. Submit base radii without compensation.",
  "Each module can cycle independently through 1 to 16 presets. duration_s is residence time per preset in seconds (0.025..86400), separate from oscillator frequency. A single preset continues until changed or stopped. L0-only output freezes the other modules.",
].join(" ");

// Parse complete records from one JSON array. A network chunk or a model token
// can end anywhere inside an escape, string, nested object or array.
export function recordReader(emit, maxItems = 24, maxRecordLength = 8192) {
  let phase = "start", value = "", quoted = false, escaped = false, count = 0;
  const closing = [];
  return {
    push(text) {
      for (const ch of text) {
        if (closing.length) {
          value += ch;
          if (value.length > maxRecordLength) throw new Error("规划记录过长。");
          if (quoted) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === '"') quoted = false;
          } else if (ch === '"') quoted = true;
          else if (ch === "{" || ch === "[") closing.push(ch === "{" ? "}" : "]");
          else if (ch === "}" || ch === "]") {
            if (closing.pop() !== ch) throw new Error("规划记录的括号不匹配。");
            if (!closing.length) {
              if (++count > maxItems) throw new Error("规划记录过多。");
              emit(JSON.parse(value));
              value = "";
              phase = "between";
            }
          }
          continue;
        }
        if (/\s/u.test(ch)) continue;
        if (phase === "start" && ch === "[") phase = "object";
        else if (phase === "object" && ch === "{") { value = "{"; closing.push("}"); }
        else if (phase === "between" && ch === ",") phase = "object";
        else if (phase === "between" && ch === "]") phase = "closed";
        else throw new Error("预期有序动作记录数组。");
      }
    },
    finish() {
      if (phase !== "closed" || !count) throw new Error("规划器没有发完动作记录。");
    },
  };
}

// The envelope makes the first four-module preset compulsory even when later
// per-track changes are requested. Emit complete children as their bytes arrive.
export function cycleReader(emit) {
  let text = "", recordStart = -1, quoted = false, escaped = false, started = false;
  const stack = [], early = [];
  return {
    push(chunk) {
      const oldSize = text.length;
      text += chunk;
      if (text.length > 65536) throw new Error("循环编排过长。");
      for (let i = oldSize; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') quoted = false;
        } else if (ch === '"') quoted = true;
        else if (ch === "{" || ch === "[") {
          if (ch === "{" && (stack.length === 1 || (stack.length === 2 && stack[1] === "]"))) recordStart = i;
          stack.push(ch === "{" ? "}" : "]");
        } else if (ch === "}" || ch === "]") {
          if (stack.pop() !== ch) throw new Error("循环记录括号无效。");
          if (ch !== "}" || recordStart < 0 || !(stack.length === 1 || (stack.length === 2 && stack[1] === "]"))) continue;
          const item = JSON.parse(text.slice(recordStart, i + 1));
          recordStart = -1;
          if (item.action === "cycle" && stack.length === 1) {
            if (started) throw new Error("循环首条记录重复。");
            emit(item);
            started = true;
            early.forEach(emit);
          } else if (started) emit(item);
          else early.push(item);
        }
      }
    },
    finish() {
      const envelope = JSON.parse(text);
      const complete =
        Object.keys(envelope).length === 2 && Array.isArray(envelope.more) && envelope.more.length <= 60;
      if (!started || envelope.first?.action !== "cycle" || !complete) {
        throw new Error("循环编排未完成。");
      }
    },
  };
}

