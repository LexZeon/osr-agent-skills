"""Coordinate and timing regressions for the V11 simulation engine."""

import math
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from motion import AXES, Engine, LIMIT, _coupling_gains, validate_module, validate_segment


def curve(*points):
    return {"points": [{"t_s": t, "hz": hz} for t, hz in points]}


def ramp(target, rate, start=None):
    result = {"to": target, "per_s": rate}
    if start is not None:
        result["from"] = start
    return result


def segment():
    orbit = {"x": 0.2, "y": 0.4, "dir": 1, "hz": 0}
    return {
        "duration_s": 10,
        "l0": {"low": 0, "high": 1, "up_hz": 0, "down_hz": 0,
               "accel": 0.2, "decel": 0.25},
        "move": orbit.copy(),
        "tilt": {**orbit, "link": "independent"},
        "twist": {"amp": 0.4, "hz": 0, "dir": 1, "link": "independent"},
    }


def centered(l0=1/3):
    engine = Engine()
    engine.resume_at({**dict.fromkeys(AXES, 0.5), "L0": l0})
    return engine


class MotionV11Test(unittest.TestCase):
    def test_rates_and_angles_validate_without_mutating_user_values(self):
        raw = segment()
        speed = curve((0, 0), (1, 3), (2, 0))
        raw["l0"]["up_hz"] = speed
        raw["tilt"].update(hz=speed, angle_deg=360)
        raw["move"]["angle_deg"] = None
        validated = validate_segment(raw)
        self.assertEqual(validated["tilt"]["angle_deg"], 360)
        self.assertNotIn("angle_deg", validated["move"])
        speed["points"][0]["hz"] = 2
        self.assertEqual(validated["l0"]["up_hz"]["points"][0]["hz"], 0)
        invalid = [
            curve((1, 0), (2, 1)), curve((0, 1), (0, 2)),
            curve((0, 0), (0.01, 1)), curve((0, 0), (2, 4)),
            curve((0, float("nan")), (2, 1)), curve((0, 0)),
            curve(*((i, 1) for i in range(17))),
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(ValueError):
                validate_module("twist", {**raw["twist"], "hz": value})
        for angle in (-1, 361, True, float("inf")):
            with self.subTest(angle=angle), self.assertRaises(ValueError):
                validate_module("move", {**raw["move"], "angle_deg": angle})

    def test_fixed_angles_and_independent_zero_radii_use_physical_axes(self):
        for name, x_axis, y_axis in (("move", "L2", "L1"), ("tilt", "R1", "R2")):
            for x, y, deg in ((0, .4, 90), (.2, 0, 180), (.2, .4, 45), (0, 0, 315)):
                with self.subTest(name=name, x=x, y=y, degrees=deg):
                    engine, cfg = centered(), segment()
                    cfg[name].update(x=x, y=y, angle_deg=deg)
                    result = engine.step(cfg, .15)
                    angle = math.radians(deg)
                    self.assertEqual(result[x_axis], round(LIMIT * (.5 + .5*x*math.cos(angle))))
                    self.assertEqual(result[y_axis], round(LIMIT * (.5 + .5*y*math.sin(angle))))
                    self.assertEqual(result, engine.step(cfg, 3))

    def test_orbit_is_one_ellipse_when_l0_is_fixed(self):
        engine, cfg = centered(), segment()
        cfg["move"]["hz"] = 1
        coordinates = [engine.step(cfg, 1/8) for _ in range(16)]
        self.assertEqual(coordinates[7]["L2"], round(.6 * LIMIT))
        self.assertEqual(coordinates[9]["L1"], round(.7 * LIMIT))
        for p in coordinates[8:]:
            x, y = p["L2"]/LIMIT - .5, p["L1"]/LIMIT - .5
            self.assertAlmostEqual((x/.1)**2 + (y/.2)**2, 1, delta=.001)

    def test_dynamic_gain_scales_the_held_angle_from_the_original_radius(self):
        for z, expected in ((0, (.5, 1)), (1/3, (1, 1)),
                            (2/3, (3.5, 1)), (1, (.5, .5))):
            for gain, want in zip(_coupling_gains(z), expected):
                self.assertAlmostEqual(gain, want)
        engine, cfg = centered(0), segment()
        cfg["l0"].update(up_hz=1, down_hz=1)
        cfg["move"].update(x=0, y=.2, angle_deg=90)
        cfg["tilt"].update(x=.2, y=0, angle_deg=0)
        for i in range(150):
            result = engine.step(cfg, .013)
            if i > 14:
                move, tilt = _coupling_gains(engine.positions["L0"])
                self.assertEqual(result["L1"], round(LIMIT*(.5 + move*.1)))
                self.assertEqual(result["L2"], round(LIMIT*.5))
                self.assertEqual(result["R1"], round(LIMIT*(.5 + tilt*.1)))
                self.assertEqual(result["R2"], round(LIMIT*.5))

    def test_stopping_without_an_angle_keeps_the_current_phase(self):
        engine, cfg = centered(), segment()
        cfg["move"]["hz"] = .25
        prior = engine.step(cfg, .5)
        cfg["move"]["hz"] = 0
        self.assertEqual(prior, engine.step(cfg, 8))
        cfg["move"]["angle_deg"] = 180
        self.assertEqual(engine.step(cfg, .15)["L2"], round(.4*LIMIT))
        cfg["move"]["angle_deg"] = 0
        self.assertEqual(engine.step(cfg, .15)["L2"], round(.6*LIMIT))

    def test_periodic_velocity_and_zero_dwell_on_all_rotational_modules(self):
        cfg = segment()
        speed = curve((0, 0), (.5, 2), (1, 0), (2, 0))
        for name in ("move", "tilt", "twist"):
            cfg[name]["hz"] = speed
        engine = centered()
        # Area under the speed curve, in turns, including an entire zero plateau.
        for dt, turns in ((.25, .125), (.25, .5), (.25, .875), (.25, 1),
                          (.75, 1), (.5, 1.125)):
            result = engine.step(cfg, dt)
            a = 2*math.pi*(turns % 1)
            for axis in ("L2", "R1"):
                self.assertEqual(result[axis], round(LIMIT*(.5 + .1*math.cos(a))))
            for axis in ("L1", "R2", "R0"):
                self.assertEqual(result[axis], round(LIMIT*(.5 + .2*math.sin(a))))

    def test_independent_leg_curves_leave_zero_plateaus_and_ease_at_reversals(self):
        cfg = segment()
        cfg["l0"].update(up_hz=curve((0, 0), (.25, 0), (.75, 2), (1, 0)),
                         down_hz=curve((0, 0), (.5, 0), (1, 2)))
        engine = centered(0)
        self.assertEqual(engine.step(cfg, .25)["L0"], 0)
        self.assertGreater(engine.step(cfg, .25)["L0"], 0)
        engine.step(cfg, .249)
        self.assertGreater(engine.positions["L0"], .99999)
        self.assertEqual(engine.step(cfg, .001)["L0"], LIMIT)
        self.assertEqual(engine.step(cfg, .50)["L0"], LIMIT)
        self.assertEqual(engine.step(cfg, .50)["L0"], 0)
        whole, sliced = centered(0), centered(0)
        result = whole.step(cfg, 37.031)
        for _ in range(3703):
            sliced.step(cfg, .01)
        self.assertEqual(result, sliced.step(cfg, .001))

    def test_nested_reverse_links_follow_only_during_moving_parts_of_the_curve(self):
        cfg = segment()
        cfg["move"]["hz"] = 1
        cfg["tilt"].update(link="move_reverse", hz=curve((0, 1), (.25, 0), (.75, 0), (1, 1)))
        cfg["twist"].update(link="tilt_reverse", hz=1)
        engine, fine = centered(), centered()
        self.assertEqual(engine.step(cfg, .5)["R2"], round(.3*LIMIT))
        self.assertEqual(engine.step(cfg, .25)["R0"], round(.7*LIMIT))
        coarse = engine.step(cfg, 1.1)
        for _ in range(184):
            fine.step(cfg, .01)
        self.assertEqual(fine.step(cfg, .01), coarse)

    def test_radius_ramps_validate_start_destination_and_positive_rate(self):
        cfg = segment()
        for name in ("move", "tilt"):
            for key in ("x", "y"):
                value = ramp(1, .25, 0)
                valid = validate_module(name, {**cfg[name], key: value})
                self.assertEqual(valid[key], value)
                self.assertIsNot(valid[key], value)
                no_start = {**value, "from": None}
                self.assertEqual(validate_module(name, {**cfg[name], key: no_start})[key], ramp(1, .25))
                for bad in ({"points": [{"t_s": 0, "radius": 0}]}, ramp(2, 1), ramp(1, 0),
                            ramp(1, -1), ramp(1, float("inf")), ramp(0, 1, -.1)):
                    with self.subTest(name=name, key=key, bad=bad), self.assertRaises(ValueError):
                        validate_module(name, {**cfg[name], key: bad})
        with self.assertRaises(ValueError):
            validate_module("twist", {**cfg["twist"], "amp": ramp(1, 1)})

    def test_independent_ramps_interpolate_and_hold_at_zero_angular_speed(self):
        engine, cfg = centered(), segment()
        cfg["move"].update(angle_deg=45, x=ramp(.4, .2, .1), y=ramp(0, .4, .8))
        for dt, x, y in ((.5, .2, .6), (.75, .35, .3), (.75, .4, 0), (3, .4, 0)):
            pts = engine.step(cfg, dt)
            self.assertAlmostEqual(engine.current_radii()["move"]["x"], x)
            self.assertAlmostEqual(engine.current_radii()["move"]["y"], y)
            c = .5 / math.sqrt(2)
            self.assertAlmostEqual(pts["L2"], (.5 + c*x)*LIMIT, delta=.50001)
            self.assertAlmostEqual(pts["L1"], (.5 + c*y)*LIMIT, delta=.50001)

    def test_one_radius_changes_from_current_value_without_restarting_its_partner(self):
        engine, cfg = centered(), segment()
        cfg["tilt"].update(angle_deg=45, x=ramp(.8, .4, .1), y=ramp(.8, .2, .1))
        engine.step(cfg, .5)
        self.assertAlmostEqual(engine.current_radii()["tilt"]["x"], .3)
        self.assertAlmostEqual(engine.current_radii()["tilt"]["y"], .2)
        cfg["tilt"]["x"] = ramp(0, .2)
        cfg["tilt"]["dir"] = -1
        pts = engine.step(cfg, .25)
        self.assertAlmostEqual(engine.current_radii()["tilt"]["x"], .25)
        self.assertAlmostEqual(engine.current_radii()["tilt"]["y"], .25)
        self.assertEqual(pts["R1"], pts["R2"])
        cfg["tilt"]["x"] = ramp(.8, .4, .1)
        engine.step(cfg, .25)
        self.assertAlmostEqual(engine.current_radii()["tilt"]["x"], .2)
        self.assertAlmostEqual(engine.current_radii()["tilt"]["y"], .3)

    def test_dynamic_radius_and_old_l0_gain_compose_at_fixed_angle(self):
        cfg = segment()
        cfg["l0"].update(up_hz=.4, down_hz=1)
        cfg["move"].update(x=0, y=ramp(.2, .15, 0), angle_deg=90)
        cfg["tilt"].update(y=0, x=ramp(.2, .15, 0), angle_deg=0)
        engine = centered(0)
        for i in range(100):
            pts = engine.step(cfg, .025)
            if i >= 6:
                r = min(.2, (i + 1)*.025*.15)
                move, tilt = _coupling_gains(engine.positions["L0"])
                self.assertAlmostEqual(pts["L1"], LIMIT*(.5 + .5*move*r), delta=.50001)
                self.assertAlmostEqual(pts["R1"], LIMIT*(.5 + .5*tilt*r), delta=.50001)
                self.assertEqual((pts["L2"], pts["R2"]), (5000, 5000))

    def test_changing_radius_without_an_explicit_angle_uses_the_retained_phase(self):
        cfg = segment()
        cfg["move"].update(hz=.25, x=.1, y=.1)
        engine = centered()
        # Freeze a quarter turn, vary the front-back radius along that heading.
        engine.step(cfg, 1)
        cfg["move"].update(hz=0, y=ramp(.5, .4))
        pts = engine.step(cfg, .5)
        self.assertEqual(pts["L2"], 5000)
        self.assertEqual(pts["L1"], round(.65*LIMIT))
        # With no motion history the phase is zero (right).
        cfg["move"]["x"] = ramp(.5, .5, 0)
        pts = centered().step(cfg, .5)
        self.assertEqual(pts["L1"], 5000)
        self.assertEqual(pts["L2"], round(.625*LIMIT))

    def test_radius_and_angular_clocks_freeze_in_l0_only_and_whole_pose_holds(self):
        cfg = segment()
        cfg["move"].update(hz=.4, x=ramp(.9, .4, 0))
        engine, reference = centered(), centered()
        before = engine.step(cfg, .6)
        reference.step(cfg, .6)
        radii = engine.current_radii()
        self.assertEqual(engine.step(cfg, .7, l0_only=True), before)
        self.assertEqual(engine.current_radii(), radii)
        self.assertEqual(engine.step(cfg, .2), reference.step(cfg, .2))
        cfg["l0"]["up_hz"] = 1
        before = engine.step(cfg, .1)
        reference.step(cfg, .1)
        held = validate_segment(dict(cfg, hold=True))
        self.assertEqual(engine.step(held, 3.873), before)
        self.assertEqual(engine.step(cfg, .15), reference.step(cfg, .15))
        with self.assertRaises(ValueError):
            validate_segment(dict(cfg, hold=1))

    def test_radius_ramp_constant_per_second_does_not_restart_reposition_every_frame(self):
        cfg = segment()
        cfg["move"].update(angle_deg=0, x=ramp(1, 1, 0))
        coarse, fine = centered(), centered()
        expect = coarse.step(cfg, .8)
        for _ in range(800):
            result = fine.step(cfg, .001)
        self.assertEqual(result, expect)
        self.assertEqual(expect["L2"], round(.9*LIMIT))


if __name__ == "__main__":
    unittest.main()
