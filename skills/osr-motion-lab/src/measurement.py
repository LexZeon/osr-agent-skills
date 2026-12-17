"""Raw single-axis preview commands and per-session output ranges."""

import json
from motion import AXES, LIMIT


def output_window(limits, axis, fixed=False):
    """Return the axis's own midpoint and full effective width, before gains."""
    low, high = limits[axis]
    width = high - low
    if not fixed and axis in ("L1", "L2", "R1", "R2"):
        bottom, top = limits["L0"]
        width *= (top - bottom) / LIMIT
    return (low + high) / 2, width


def coordinate(value):
    if type(value) is not int or not 0 <= value <= LIMIT:
        raise ValueError("指令坐标须为 0～9999 的整数。")
    return value


class Measurement:
    def __init__(self, settings=None):
        self.settings = settings
        self.active = False
        self.axis = "L0"
        self.value = 5000
        self.live = True
        self.last_line = None
        self.fixed_window = False
        self.limits = dict.fromkeys(AXES, (0, LIMIT))
        if settings and settings.is_file():
            data = json.loads(settings.read_text(encoding="utf-8"))
            for axis, pair in data["limits"].items():
                if axis not in AXES or len(pair) != 2:
                    raise ValueError("无效的模拟器轴限位设置。")
                self.limits[axis] = tuple(sorted(coordinate(v) for v in pair))
            if data.get("axis") in AXES:
                self.axis = data["axis"]
            self.value = coordinate(data.get("value", 5000))
            self.live = data.get("live", True) is True

    def state(self):
        return dict(active=self.active, axis=self.axis, value=self.value,
                    live=self.live, limits=dict(self.limits))

    def save(self):
        if self.settings:
            tmp = self.settings.with_suffix(".tmp")
            tmp.write_text(json.dumps(self.state()), encoding="utf-8")
            tmp.replace(self.settings)

    def select(self, axis, positions):
        self.axis = axis
        self.value = positions[axis]

    def set_limits(self, axis, low, high):
        self.limits[axis] = tuple(sorted((coordinate(low), coordinate(high))))
        self.save()

    def mapped(self, axis, normalized_code):
        center, width = output_window(self.limits, axis, self.fixed_window)
        return round(center + (normalized_code / LIMIT - 0.5) * width)

    def normalized(self, axis, pos):
        center, width = output_window(self.limits, axis, self.fixed_window)
        if not width:
            return 0.5
        return min(1.0, max(0.0, 0.5 + (pos - center) / width))
