"""Regression checks for incremental preview playback, without a device."""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from lab import Playback, demo_segments  # noqa: E402


class PreviewTest(unittest.TestCase):
    def setUp(self):
        self.player = Playback("test")
        self.sample = demo_segments()[0]
        self.sample["duration_s"] = 0.5

    def record(self, seq, stream="first", generation=1, segment=None):
        self.player.command("segment", dict(seq=seq, stream_id=stream,
                            generation=generation, segment=segment or self.sample))

    def test_page_controls_invalidate_older_chat_actions_even_after_switching_back(self):
        initial = self.player.state()["control_revision"]
        self.player.command("config", {"mode": "free"})
        self.player.command("config", {"mode": "semantic"})
        self.player.command("config", {"l0_only": True})
        fresh = self.player.state()["control_revision"]
        self.assertGreater(fresh, initial)
        update = dict(seq=0, stream_id="reply", generation=self.player.barrier + 1,
                      segment=self.sample, expected_controls=initial)
        with self.assertRaises(ValueError):
            self.player.command("segment", update)
        self.assertIsNone(self.player.state()["stream_id"])
        self.player.command("segment", {**update, "expected_controls": fresh})
        self.player.command("measure", {"action": "enter"})
        self.player.command("measure", {"action": "exit"})
        with self.assertRaises(ValueError):
            self.player.command("config", {"l0_only": False, "expected_controls": fresh})

    def test_late_stage_gets_its_full_time(self):
        self.record(0)
        self.player.tick(20)
        self.assertEqual(self.player.state()["segment_index"], 0)
        self.player.tick(21)
        self.assertEqual(self.player.phase, "holding")
        self.record(1)
        self.player.tick(22)
        self.player.tick(22.49)
        self.assertEqual(self.player.phase, "playing")
        self.player.tick(22.5)
        self.assertEqual(self.player.phase, "holding")

    def test_invalid_replacement_keeps_prior_and_stop_rejects_stale_actions(self):
        self.record(0)
        self.player.tick(10)
        with self.assertRaises(ValueError):
            self.record(0, "other", 2, {"duration_s": 1})
        self.assertEqual(self.player.stream_id, "first")
        self.player.command("stop", {})
        with self.assertRaises(ValueError):
            self.record(0, "other", 2)
        self.player.command("demo", {})
        with self.assertRaises(ValueError):
            self.player.command("stop", {"generation": 1})
        self.player.tick(10.025)
        self.assertEqual(self.player.phase, "playing")

    def test_axis_mask_and_retry(self):
        self.record(0)
        self.record(0)
        self.player.tick(10)
        self.assertEqual(len(self.player.segments), 1)
        self.player.command("config", {"l0_only": True})
        before = self.player.positions.copy()
        for i in range(1, 9):
            self.player.tick(10 + i*0.025)
        state = self.player.state()
        self.assertEqual(len(state["tcode"].split()), 1)
        self.assertNotEqual(before["L0"], state["positions"]["L0"])
        for axis in before.keys() - {"L0"}:
            self.assertEqual(before[axis], state["positions"][axis])

    def measure(self, action, **data):
        return self.player.command("measure", dict(action=action, **data))

    def test_manual_values_and_limit_table(self):
        self.measure("enter")
        self.measure("axis", axis="R1")
        self.measure("live", value=False)
        initial = self.player.positions.copy()
        self.measure("position", axis="R1", value=8100)
        self.assertEqual(initial, self.player.positions)
        self.assertFalse(self.player.state()["tcode"])
        self.measure("lower", axis="R1", value=8100)
        self.assertEqual(self.measure("send", axis="R1")["tcode"], "R18100I80\n")
        self.measure("upper", axis="R1", value=6000)
        self.assertEqual(self.player.measurement.limits["R1"], (6000, 8100))
        self.assertEqual(self.measure("center", axis="R1")["positions"]["R1"], 5000)
        self.assertEqual(self.player.positions, initial)
        self.measure("axis", axis="L1")
        with self.assertRaises(ValueError):
            self.measure("position", axis="R1", value=9000)
        self.measure("live", value=True)
        self.assertEqual(self.measure("position", value=915)["tcode"], "L10915I80\n")
        self.measure("limits", axis="R2", low=7000, high=7000)
        self.assertEqual(self.player.measurement.limits["R2"], (7000, 7000))

    def test_manual_blocks_and_handoff(self):
        self.record(0)
        self.player.tick(1)
        self.measure("enter")
        with self.assertRaises(ValueError):
            self.record(1)
        with self.assertRaises(ValueError):
            self.player.command("demo", {})
        self.measure("limits", axis="L0", low=2000, high=8000)
        self.measure("send", axis="L0", value=6500)
        self.measure("exit")
        self.player.tick(3)
        self.assertEqual(self.player.positions["L0"], 6500)
        self.assertEqual(self.player.phase, "holding")
        with self.assertRaises(ValueError):
            self.record(0, "stale", generation=2)
        zero = dict(self.sample, l0=dict(self.sample["l0"], up_hz=0, down_hz=0))
        self.record(0, "fresh", self.player.generation + 1, zero)
        self.player.tick(4)
        self.assertEqual(self.player.positions["L0"], 6500)
        self.assertEqual(self.player.measurement.mapped("L0", 0), 2000)
        self.assertEqual(self.player.measurement.mapped("L0", 9999), 8000)

    def test_limits_persist_and_mask_is_binding(self):
        with TemporaryDirectory() as d:
            path = Path(d) / "limits.json"
            self.player = Playback("test", path)
            self.player.command("config", {"mode": "free", "l0_only": True})
            self.measure("enter")
            self.assertEqual(self.player.mode, "free")
            with self.assertRaises(ValueError):
                self.measure("axis", axis="R0")
            self.measure("limits", axis="R0", low=7100, high=2100)
            self.measure("live", value=False)
            self.measure("exit")
            restored = Playback("test", path)
            self.assertEqual(restored.measurement.limits["R0"], (2100, 7100))
            self.assertFalse(restored.measurement.live)
            self.assertFalse(restored.measurement.active)

    def independent_tracks(self):
        durations = {"l0": (.2, .3), "move": (.35, .3), "tilt": (.4,), "twist": (.3, .45)}
        return {name: [{"duration_s": seconds, "settings": dict(self.sample[name])}
                       for seconds in times] for name, times in durations.items()}

    def test_modules_wrap_on_their_own_clocks(self):
        tracks = self.independent_tracks()
        self.player.command("cycle", dict(stream_id="loop", generation=3, tracks=tracks))
        self.player.command("seal", {"stream_id": "loop"})
        for i in range(102):
            self.player.tick(10+i/100)
            if i in (26, 42, 57, 83):
                state = self.player.state()
                self.assertTrue(state["cycling"])
                indices = state["track_indices"]
                expected = {26: (1, 0), 42: (1, 1), 57: (0, 1), 83: (1, 0)}
                self.assertEqual((indices["l0"], indices["move"]), expected[i])
        self.assertEqual(self.player.phase, "playing")

    def test_cycle_replacement_and_manual_takeover(self):
        tracks = self.independent_tracks()
        self.player.command("cycle", dict(generation=5, stream_id="a", tracks=tracks))
        self.player.tick(10)
        with self.assertRaises(ValueError):
            self.player.command("cycle", dict(generation=6, stream_id="b", tracks={}))
        self.assertEqual(self.player.stream_id, "a")
        self.player.command("config", {"mode": "free", "l0_only": True})
        self.player.tick(10.03)
        for i in range(1, 91):
            self.player.tick(10.03+i*.01)
        self.assertEqual(self.player.state()["track_indices"]["move"], 0)
        self.assertEqual(len(self.player.state()["tcode"].split()), 1)
        self.measure("enter")
        self.assertFalse(self.player.state()["cycling"])
        with self.assertRaises(ValueError):
            self.player.command("cycle", dict(generation=8, stream_id="late", tracks=tracks))
        self.measure("exit")
        self.player.tick(11.1)
        self.assertEqual(self.player.phase, "holding")

    def test_streamed_preset_is_added_without_restarting_others(self):
        tracks = self.independent_tracks()
        tracks["tilt"] = tracks["tilt"][:1]
        start = dict(stream_id="loop", generation=7, tracks=tracks)
        self.player.command("cycle", start)
        for i in range(29):
            self.player.tick(2+i/100)
        before = self.player.state()
        self.assertEqual(before["track_indices"]["l0"], 1)
        slot = dict(duration_s=.2, settings=dict(self.sample["tilt"], hz=.5))
        append = dict(generation=7, stream_id="loop", module="tilt", index=1, preset=slot)
        self.player.command("cycle_append", append)
        self.player.command("cycle_append", append)
        self.player.command("cycle", start)
        current = self.player.state()
        self.assertEqual(current["track_lengths"]["tilt"], 2)
        self.assertEqual(current["track_indices"], before["track_indices"])
        self.assertEqual(current["first_frame_at"], before["first_frame_at"])
        self.player.command("seal", {"stream_id": "loop"})
        with self.assertRaises(ValueError):
            self.player.command("cycle_append", dict(append, index=2))
        self.player.tick(2.45)
        self.assertEqual(self.player.state()["track_indices"]["tilt"], 1)
        self.record(0, "finite", generation=8)
        self.player.tick(2.46)
        self.player.tick(3.1)
        self.assertFalse(self.player.state()["cycling"])
        self.assertEqual(self.player.phase, "holding")

    def test_cycle_patch_edits_only_fields_and_keeps_running_clocks(self):
        tracks = self.independent_tracks()
        tracks["l0"][1]["settings"]["up_hz"] = 1.2
        self.player.command("cycle", dict(stream_id="loop", generation=3, tracks=tracks))
        self.player.tick(10)
        self.player.tick(10.42)
        before = self.player.state()
        offsets = self.player.cycle.offsets.copy()
        edits = {"l0": [{"high": .9}, {"high": .85}], "twist": {"amp": .75}}
        data = {"generation": 4, "edits": edits}
        after = self.player.command("cycle_patch", data)
        self.assertEqual(after["stream_id"], "loop")
        self.assertEqual(after["generation"], 4)
        self.assertTrue(after["sealed"])
        self.assertEqual(after["track_indices"], before["track_indices"])
        self.assertEqual(self.player.cycle.offsets, offsets)
        self.assertEqual(after["positions"], before["positions"])
        self.assertEqual(after["track_durations"], before["track_durations"])
        self.assertIsNone(after["first_frame_at"])
        for name in tracks:
            for i, (old, new) in enumerate(zip(before["tracks"][name], after["tracks"][name])):
                changes = edits["l0"][i] if name == "l0" else edits.get(name, {})
                self.assertEqual(new, dict(old, settings={**old["settings"], **changes}))
        self.player.tick(10.51)
        self.assertEqual(self.player.state()["track_indices"]["l0"], 0)
        self.assertEqual(self.player.state()["track_indices"]["move"], 1)
        current = self.player.state()
        self.assertIsNotNone(current["first_frame_at"])
        self.assertEqual(self.player.command("cycle_patch", data), current)
        with self.assertRaises(ValueError):
            self.player.command("cycle_patch", dict(data, edits={"twist": {"amp": .3}}))
        with self.assertRaises(ValueError):
            self.player.command("cycle_append", dict(generation=3, stream_id="loop",
                                module="move", index=2, preset=tracks["move"][0]))

    def test_cycle_inherits_running_tracks_while_replacing_other_schedules(self):
        old = self.independent_tracks()
        old["tilt"].append(dict(duration_s=.3, settings=dict(self.sample["tilt"], hz=1.0)))
        self.player.command("cycle", dict(stream_id="old", generation=4, tracks=old))
        self.player.tick(1)
        self.player.tick(1.64)
        before = self.player.state()
        first = {name: slots[:1] for name, slots in old.items()}
        first["l0"] = [dict(duration_s=2, settings=self.sample["l0"])]
        first["twist"] = [dict(duration_s=1, settings=dict(self.sample["twist"], hz=0))]
        replace = dict(stream_id="next", generation=5, tracks=first,
                       preserve_modules=["move", "tilt"])
        accepted = self.player.command("cycle", replace)
        self.assertEqual(accepted["track_indices"], {"l0": 0, "move": 1, "tilt": 1, "twist": 0})
        for name in ("move", "tilt"):
            self.assertEqual(accepted["tracks"][name], before["tracks"][name])
        for name, seconds in (("l0", 3), ("twist", 2)):
            slot = dict(duration_s=seconds, settings=self.sample[name])
            self.player.command("cycle_append", dict(stream_id="next", generation=5,
                                module=name, index=1, preset=slot))
        self.player.tick(1.66)
        after = self.player.state()
        self.assertEqual(after["track_indices"], {"l0": 0, "move": 0, "tilt": 1, "twist": 0})
        self.assertEqual(self.player.cycle.offsets["l0"], 0)
        self.assertEqual(self.player.cycle.offsets["move"], 10_000_000)
        self.assertEqual(self.player.command("cycle", replace), after)
        with self.assertRaises(ValueError):
            self.player.command("cycle", dict(replace, preserve_modules=["tilt"]))
        with self.assertRaises(ValueError):
            self.player.command("cycle_append", dict(stream_id="next", generation=5,
                                module="move", index=2, preset=old["move"][0]))
        self.player.tick(2.66)
        self.assertEqual(self.player.state()["track_indices"]["twist"], 1)
        self.player.tick(3.66)
        self.assertEqual(self.player.state()["track_indices"]["l0"], 1)

    def test_preserve_without_prior_cycle_and_invalid_requests(self):
        tracks = self.independent_tracks()
        start = dict(stream_id="loop", generation=1, tracks=tracks, preserve_modules=["move"])
        initial = self.player.command("cycle", start)
        self.assertEqual(initial["track_lengths"]["move"], 2)
        self.player.command("cycle_append", dict(stream_id="loop", generation=1,
                            module="move", index=2, preset=tracks["move"][0]))
        before = self.player.state()
        for invalid in (None, "L0", ["move", "move"], ["unknown"], [[]]):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.player.command("cycle", dict(start, stream_id="bad", generation=2,
                                    preserve_modules=invalid))
            self.assertEqual(self.player.state(), before)

    def test_cycle_patch_validation_is_atomic_and_respects_takeover(self):
        tracks = self.independent_tracks()
        self.player.command("cycle", dict(stream_id="loop", generation=3, tracks=tracks))
        self.player.tick(10)
        before = self.player.state()
        invalid = ({"l0": {"high": .9}, "twist": {"amp": 2}},
                   {"l0": [{"high": .9}, {"low": .95}]},
                   {"l0": [{"decel": .2}]}, {"l0": {"extra": 1}},
                   {"l0": [{}, {}]}, {"other": {"hz": 1}})
        for edits in invalid:
            with self.subTest(edits=edits), self.assertRaises(ValueError):
                self.player.command("cycle_patch", dict(generation=4, edits=edits))
            self.assertEqual(self.player.state(), before)
        partial = dict(generation=4, edits={"l0": [{}, {"high": .9}]})
        self.player.command("cycle_patch", partial)
        self.assertEqual(self.player.state()["tracks"]["l0"][0], before["tracks"]["l0"][0])
        self.player.command("config", {"mode": "free"})
        with self.assertRaises(ValueError):
            self.player.command("cycle_patch", partial)
        self.measure("enter")
        with self.assertRaises(ValueError):
            self.player.command("cycle_patch", dict(partial, generation=self.player.generation + 1))
        self.measure("exit")
        with self.assertRaises(ValueError):
            self.player.command("cycle_patch", dict(partial, generation=self.player.generation + 1))


if __name__ == "__main__":
    unittest.main()
