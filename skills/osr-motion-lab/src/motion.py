"""Six logical T-Code axes for the preview. All positions are normalized."""

import math
from bisect import bisect_left, bisect_right


AXES = ("L0", "L1", "L2", "R0", "R1", "R2")
MODULES = ("l0", "move", "tilt", "twist")
LIMIT = 9999
MAX_HZ = 3.0
REPOSITION_S = 0.15
MIN_CURVE_PERIOD_S = 0.025


def _fields(value, names, label):
    if not isinstance(value, dict) or set(value) != set(names.split()):
        raise ValueError(f"{label} expects exactly: {names}")


def _number(value, low, high, name):
    if (type(value) not in (int, float) or not low <= value <= high
            or not math.isfinite(value)):
        raise ValueError(f"{name} must be a finite number in [{low}, {high}]")
    return float(value)


def _speed(value, label):
    if not isinstance(value, dict):
        return _number(value, 0, MAX_HZ, label)
    _fields(value, "points", label)
    points = value["points"]
    if not isinstance(points, list) or not 2 <= len(points) <= 16:
        raise ValueError(f"{label} needs 2 to 16 speed points")
    result = []
    for point in points:
        _fields(point, "t_s hz", label)
        t = _number(point["t_s"], 0, 86400, label + ".t_s")
        hz = _number(point["hz"], 0, MAX_HZ, label + ".hz")
        if (not result and t != 0) or (result and t <= result[-1]["t_s"]):
            raise ValueError(f"{label} times must increase strictly from zero")
        result.append({"t_s": t, "hz": hz})
    if result[-1]["t_s"] < MIN_CURVE_PERIOD_S:
        raise ValueError(f"{label} needs a period of at least {MIN_CURVE_PERIOD_S} s")
    return {"points": result}


def _radius(value, label):
    if not isinstance(value, dict):
        return _number(value, 0, 1, label)
    _fields(value, "to per_s from" if "from" in value else "to per_s", label)
    target = _number(value["to"], 0, 1, label + ".to")
    speed = _number(value["per_s"], 0, math.inf, label + ".per_s")
    if speed == 0:
        raise ValueError(f"{label}.per_s must be positive")
    result = {"to": target, "per_s": speed}
    if value.get("from") is not None:
        result["from"] = _number(value["from"], 0, 1, label + ".from")
    return result


def _oscillator(raw, label, radii, links=()):
    names = [*radii, "hz", "dir"]
    if links:
        names.append("link")
    if label in ("move", "tilt") and isinstance(raw, dict) and "angle_deg" in raw:
        names.append("angle_deg")
    _fields(raw, " ".join(names), label)
    if label in ("move", "tilt"):
        result = {r: _radius(raw[r], f"{label}.{r}") for r in radii}
    else:
        result = {r: _number(raw[r], 0, 1, f"{label}.{r}") for r in radii}
    result["hz"] = _speed(raw["hz"], f"{label}.hz")
    if raw.get("angle_deg") is not None:
        result["angle_deg"] = _number(raw["angle_deg"], 0, 360, f"{label}.angle_deg")
    direction = raw["dir"]
    if type(direction) is not int or direction not in (-1, 1):
        raise ValueError(f"{label}.dir must be +1 or -1")
    result["dir"] = direction
    if links:
        if raw["link"] not in links:
            raise ValueError(f"{label}.link must be one of {links}")
        result["link"] = raw["link"]
    return result


def validate_module(name, raw):
    if name == "move":
        return _oscillator(raw, name, ("x", "y"))
    if name == "tilt":
        return _oscillator(raw, name, ("x", "y"), ("independent", "move_reverse"))
    if name == "twist":
        return _oscillator(raw, name, ("amp",),
                           ("independent", "move_reverse", "tilt_reverse"))
    if name != "l0":
        raise ValueError("Unknown motion module")
    _fields(raw, "low high up_hz down_hz accel decel", "l0")
    l0 = {}
    for key, lower, upper in (
        ("low", 0, 1), ("high", 0, 1),
        ("accel", 0.05, 0.45), ("decel", 0.05, 0.45),
    ):
        l0[key] = _number(raw[key], lower, upper, f"l0.{key}")
    for key in ("up_hz", "down_hz"):
        l0[key] = _speed(raw[key], f"l0.{key}")
    if l0["low"] > l0["high"]:
        raise ValueError("l0.low must be at or below l0.high")
    return l0


def validate_segment(raw):
    """Return a new complete four-module segment. Reject unknown parameters."""
    names = "duration_s l0 move tilt twist"
    if isinstance(raw, dict) and "hold" in raw:
        names += " hold"
        if type(raw["hold"]) is not bool:
            raise ValueError("segment.hold must be a boolean")
    _fields(raw, names, "segment")
    duration = _number(raw["duration_s"], 0, 86400, "duration_s")
    if duration <= 0:
        raise ValueError("duration_s must be positive")
    modules = {name: validate_module(name, raw[name]) for name in MODULES}
    result = dict(duration_s=duration, **modules)
    if "hold" in raw:
        result["hold"] = raw["hold"]
    return result


class Cycle:
    """Four looping schedules. A late addition extends only its own track."""

    MAX_PRESETS = 16

    def __init__(self, tracks, preserve_modules=None):
        _fields(tracks, "l0 move tilt twist", "tracks")
        if preserve_modules is None:
            preserve_modules = []
        if (not isinstance(preserve_modules, list)
                or any(name not in MODULES for name in preserve_modules)
                or len(set(preserve_modules)) != len(preserve_modules)):
            raise ValueError("preserve_modules must list distinct module names")
        self.tracks = {}
        self.ends = {}
        for name, items in tracks.items():
            if not isinstance(items, list) or not 1 <= len(items) <= self.MAX_PRESETS:
                raise ValueError("Each module needs 1 to 16 presets")
            self.tracks[name] = ()
            self.ends[name] = ()
            for item in items:
                self.append(name, len(self.tracks[name]), item)
        self.initial = (self.tracks.copy(), frozenset(preserve_modules))
        self.inherited = frozenset()
        self.offsets = dict.fromkeys(MODULES, 0)
        self.indices = dict.fromkeys(MODULES, 0)
        self.last_ns = dict.fromkeys(MODULES)

    def preserve_from(self, previous, names):
        self.inherited = frozenset(names)
        for name in names:
            self.tracks[name] = previous.tracks[name]
            self.ends[name] = previous.ends[name]
            self.offsets[name] = previous.offsets[name]
            self.indices[name] = previous.indices[name]
            self.last_ns[name] = previous.last_ns[name]

    def append(self, name, index, raw):
        if (name not in MODULES or type(index) is not int
                or not 0 <= index < self.MAX_PRESETS):
            raise ValueError("Invalid module or preset index")
        _fields(raw, "duration_s settings", "preset")
        duration = _number(raw["duration_s"], 0.025, 86400, "duration_s")
        item = dict(duration_s=duration, settings=validate_module(name, raw["settings"]))
        track = self.tracks[name]
        if index < len(track) and track[index] == item:
            return False
        if index != len(track):
            raise ValueError("Unexpected cycle preset index")
        ends = self.ends[name]
        end_ns = (ends[-1] if ends else 0) + round(duration * 1_000_000_000)
        self.ends[name] = (*ends, end_ns)
        self.tracks[name] = (*track, item)
        return True

    def patch(self, edits):
        """Validate every edit before replacing tracks on their existing clocks."""
        if not isinstance(edits, dict) or not edits or edits.keys() - self.tracks.keys():
            raise ValueError("A patch must name existing modules")
        updated = {}
        for name, values in edits.items():
            track = self.tracks[name]
            if isinstance(values, dict) and values:
                values = [values] * len(track)
            if (not isinstance(values, list) or len(values) != len(track)
                    or not all(isinstance(item, dict) for item in values)):
                raise ValueError(f"{name} needs fields or one edit per preset")
            if not any(values):
                continue
            items = []
            for preset, fields in zip(track, values):
                if fields:
                    settings = validate_module(name, {**preset["settings"], **fields})
                    preset = dict(preset, settings=settings)
                items.append(preset)
            updated[name] = tuple(items)
        if not updated:
            raise ValueError("A patch must specify at least one field")
        self.tracks.update(updated)

    def advance(self, now, l0_only):
        now_ns = round(now * 1_000_000_000)
        changed = False
        for name in MODULES:
            previous = self.last_ns[name]
            self.last_ns[name] = now_ns
            if l0_only and name != "l0":
                continue
            delta = 0 if previous is None else max(0, now_ns - previous)
            ends = self.ends[name]
            offset = (self.offsets[name] + delta) % ends[-1]
            index = bisect_right(ends, offset)
            changed |= index != self.indices[name]
            self.offsets[name], self.indices[name] = offset, index
        return changed

    def durations(self):
        return {n: self.tracks[n][i]["duration_s"] for n, i in self.indices.items()}

    def current(self):
        settings = {n: self.tracks[n][i]["settings"] for n, i in self.indices.items()}
        return dict(duration_s=min(self.durations().values()), **settings)


def _stroke_curve(t, accel, decel):
    """Integral of raised-cosine speed ramps and a constant-speed middle."""
    area = 1 - (accel + decel) / 2
    if t < accel:
        head = t - accel * math.sin(math.pi * t / accel) / math.pi
        return head / (2 * area)
    if t > 1 - decel:
        left = 1 - t
        tail = left - decel * math.sin(math.pi * left / decel) / math.pi
        return 1 - tail / (2 * area)
    return (t - accel / 2) / area


class _Rate:
    """An instantaneous frequency and its integral in turns, on a time clock."""

    def __init__(self, spec):
        self.spec = spec
        self.period = None
        if not isinstance(spec, dict):
            return
        points = spec["points"]
        self.times = [p["t_s"] for p in points]
        self.hz = [p["hz"] for p in points]
        self.period = self.times[-1]
        self.areas = [0.0]
        self.moving = []
        for start, end, a, b in zip(self.times, self.times[1:], self.hz, self.hz[1:]):
            self.areas.append(self.areas[-1] + (end - start) * (a + b) / 2)
            if a or b:
                if self.moving and self.moving[-1][1] == start:
                    self.moving[-1] = (self.moving[-1][0], end)
                else:
                    self.moving.append((start, end))

    def turns_at(self, t):
        if self.period is None:
            return t * self.spec
        cycles, local = divmod(t, self.period)
        i = min(bisect_right(self.times, local) - 1, len(self.times) - 2)
        length = local - self.times[i]
        fraction = length / (self.times[i+1] - self.times[i])
        average = self.hz[i] + (self.hz[i+1] - self.hz[i]) * fraction / 2
        return cycles * self.areas[-1] + self.areas[i] + length * average

    def time_for(self, turns):
        """Earliest time at this integrated frequency, including zero plateaus."""
        if turns <= 0:
            return 0
        if self.period is None:
            return turns / self.spec if self.spec else math.inf
        if self.areas[-1] == 0:
            return math.inf
        cycles, local = divmod(turns, self.areas[-1])
        if not local:
            cycles -= 1
            local = self.areas[-1]
        i = bisect_left(self.areas, local) - 1
        area = local - self.areas[i]
        span = self.times[i+1] - self.times[i]
        a, b = self.hz[i:i+2]
        rate = math.sqrt(max(0, a*a + 2 * (b-a) * (area / span)))
        return cycles * self.period + self.times[i] + 2 * area / (a + rate)

    def moving_intervals(self, start, end):
        """Positive-rate time intervals. Used to gate a linked reference phase."""
        if self.period is None:
            if self.spec:
                yield start, end
            return
        if not self.moving:
            return
        if self.moving == [(0, self.period)]:
            yield start, end
            return
        base = start - start % self.period
        while base < end:
            for a, b in self.moving:
                left, right = max(start, base + a), min(end, base + b)
                if left < right:
                    yield left, right
            base += self.period


class _Stroke:
    def __init__(self):
        self.position = 0.5
        self.up = True
        self.geometry = None
        self.start = self.end = self.position
        self.fraction = 1.0
        self.progress = 0.0
        self.rates = {}
        self.age = 0.0

    def _leg(self, low, high):
        p = self.position
        if p < low or p > high:
            self.end = low if p < low else high
        elif p == high and low != high:
            self.end = low
        elif p == low and low != high:
            self.end = high
        else:
            self.end = high if self.up else low
        self.start = p
        self.up = self.end >= p
        self.progress = 0.0
        self.age = 0.0
        self.fraction = abs(self.end - p) / (high - low) if high > low else 1.0

    def step(self, cfg, dt):
        low, high = cfg["low"], cfg["high"]
        shape = (low, high, cfg["accel"], cfg["decel"])
        if shape != self.geometry:
            self.geometry = shape
            self._leg(low, high)
        for direction, key in ((True, "up_hz"), (False, "down_hz")):
            cached = self.rates.get(direction)
            if cached is None or cached.spec != cfg[key]:
                self.rates[direction] = _Rate(cfg[key])
                if self.up == direction:
                    self.age = 0.0
        while dt > 0 and self.start != self.end:
            rate = self.rates[self.up]
            before = rate.turns_at(self.age)
            remaining_turns = (1 - self.progress) * self.fraction / 2
            remaining = max(0.0, rate.time_for(before + remaining_turns) - self.age)
            if dt < remaining:
                self.age += dt
                delta = rate.turns_at(self.age) - before
                self.progress = min(1.0, self.progress + 2 * delta / self.fraction)
                weight = _stroke_curve(self.progress, cfg["accel"],
                                       cfg["decel"])
                self.position = self.start + (self.end - self.start) * weight
                break
            dt -= remaining
            self.position = self.end
            self._leg(low, high)
            # Once on an endpoint, whole periods can be skipped exactly.
            if dt and self.start != self.end:
                period = self.rates[True].time_for(0.5) + self.rates[False].time_for(0.5)
                dt %= period
        return self.position


class _RadiusAxis:
    """One linear radius adjustment and its unscaled output displacement."""

    def __init__(self):
        self.spec = None
        self.anchor = None
        self.age = REPOSITION_S
        self.offset = self.origin = self.radius = 0.0

    def step(self, spec, anchor, component, dt):
        changed = self.spec != spec
        ramp = isinstance(spec, dict)
        previous_radius = self.radius
        if changed and ramp and spec.get("from") is not None:
            self.radius = spec["from"]
        # A ramp from the current radius already provides its own transition.
        # Blend only a jump to a new static radius, starting pose or heading.
        if anchor != self.anchor or (changed and (not ramp or self.radius != previous_radius)):
            self.anchor = anchor
            self.origin = self.offset
            self.age = 0.0
        self.spec = spec
        if ramp:
            difference = spec["to"] - self.radius
            step = spec["per_s"] * dt
            self.radius = (spec["to"] if abs(difference) <= step
                           else self.radius + math.copysign(step, difference))
        else:
            self.radius = spec
        self.age = min(REPOSITION_S, self.age + dt)
        desired = 0.5 * self.radius * component
        self.offset = self.origin + (desired - self.origin) * (self.age / REPOSITION_S)
        return self.offset


class _Oscillator:
    """A phase in turns, optionally locked to a reflected reference phase."""

    def __init__(self, dimensions):
        self.phase = 0.0
        self.rate = None
        self.age = 0.0
        self.anchor = None
        self.engaged = False
        self.axes = [_RadiusAxis() for _ in range(dimensions)]

    def advance(self, cfg, dt, reference):
        if self.rate is None or self.rate.spec != cfg["hz"]:
            self.rate = _Rate(cfg["hz"])
            self.age = 0.0
        rate, age = self.rate, self.age
        moving = bool(rate.spec if rate.period is None else rate.moving)
        angle = cfg.get("angle_deg")
        anchor = (angle % 360, not moving) if angle is not None else None
        if anchor is not None and anchor != self.anchor:
            self.phase = anchor[0] / 360
        self.anchor = anchor
        self.engaged |= moving or angle is not None
        if reference is None:
            def turns(start, end):
                return cfg["dir"] * (rate.turns_at(age + end) - rate.turns_at(age + start))
        else:
            # Only positive-rate portions of this frame copy reference movement.
            # Reflected increments preserve continuity when the link resumes.
            def turns(start, end):
                return -sum(reference(a-age, b-age)
                            for a, b in rate.moving_intervals(age + start, age + end))
        self.phase = (self.phase + turns(0, dt)) % 1
        self.age = (age + dt) % rate.period if rate.period else 0.0
        return turns

    def positions(self, radii, dt):
        self.engaged |= any(isinstance(radius, dict) for radius in radii)
        if not self.engaged:
            # A static preset entered from manual control holds the prior pose.
            for axis, radius in zip(self.axes, radii):
                axis.radius = radius
            return tuple(axis.offset for axis in self.axes)
        angle = self.phase * math.tau
        components = ((math.cos(angle), math.sin(angle))
                      if len(radii) == 2 else (math.sin(angle),))
        return tuple(axis.step(radius, self.anchor, c, dt)
                     for axis, radius, c in zip(self.axes, radii, components))


def _coupling_gains(l0):
    # RTM Pose 2D output envelope from the desktop project, in working travel.
    if l0 <= 1 / 3:
        translation = 0.5 + 1.5 * l0
    elif l0 <= 2 / 3:
        translation = 1 + 7.5 * (l0 - 1 / 3)
    else:
        translation = 3.5 - 9 * (l0 - 2 / 3)
    tilt = 1.0 if l0 <= 2 / 3 else 1 - 1.5 * (l0 - 2 / 3)
    return translation, tilt


def _bounded(value, gain):
    half = 0.5 * min(1.0, gain)
    return min(0.5 + half, max(0.5 - half, value))


class Engine:
    """Advance validated segments on the preview clock."""

    # Each pair is ordered by fixed device X (right), then Y (front).
    module_axes = {"move": ("L2", "L1"), "tilt": ("R1", "R2"), "twist": ("R0",)}

    def __init__(self):
        self.stroke = _Stroke()
        self.oscillators = {
            name: _Oscillator(len(axes)) for name, axes in self.module_axes.items()
        }
        self.positions = dict.fromkeys(AXES, 0.5)

    def resume_at(self, positions):
        """Start the next autonomous trajectory from the last preview pose."""
        self.__init__()
        self.positions.update(positions)
        self.stroke.position = positions["L0"]
        gains = (*_coupling_gains(positions["L0"]), 1.0)
        for (name, axes), gain in zip(self.module_axes.items(), gains):
            for component, axis in zip(self.oscillators[name].axes, axes):
                component.offset = (positions[axis] - 0.5) / gain

    def current_radii(self):
        return {name: dict(zip(("x", "y"), (a.radius for a in self.oscillators[name].axes)))
                for name in ("move", "tilt")}

    def step(self, segment, dt, l0_only=False):
        if type(dt) not in (int, float) or dt < 0 or not math.isfinite(dt):
            raise ValueError("dt must be nonnegative and finite")
        if segment.get("hold"):
            return {axis: round(v * LIMIT) for axis, v in self.positions.items()}
        self.positions["L0"] = self.stroke.step(segment["l0"], dt)
        if not l0_only:
            gains = (*_coupling_gains(self.positions["L0"]), 1.0)
            phases = {}
            for (name, axes), gain in zip(self.module_axes.items(), gains):
                osc = self.oscillators[name]
                cfg = segment[name]
                reference_name = cfg.get("link", "").removesuffix("_reverse")
                phases[name] = osc.advance(cfg, dt, phases.get(reference_name))
                radii = (cfg["amp"],) if name == "twist" else (cfg["x"], cfg["y"])
                for axis, offset in zip(axes, osc.positions(radii, dt)):
                    self.positions[axis] = _bounded(0.5 + gain * offset, gain)
        return {axis: round(v * LIMIT) for axis, v in self.positions.items()}
