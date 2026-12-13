"""Physical invariants and deterministic dispatch scenarios."""

import json
import unittest
from copy import deepcopy
from datetime import timedelta
from pathlib import Path

from backend import simulation


class SimulationTest(unittest.TestCase):
    def setUp(self):
        configs = json.loads(Path(__file__).with_name("seed.json").read_text(encoding="utf-8"))
        self.config = configs[0]
        self.initial_state = simulation.initial(self.config)

    def test_normal_sag_and_overload(self):
        normal = simulation.sample(self.config, self.initial_state)
        sag = simulation.sample(self.config, self.initial_state, "sag")
        overload = simulation.sample(self.config, self.initial_state, "overload")
        self.assertGreater(normal["grid_voltage_v"], 200)
        self.assertAlmostEqual(normal["served_kw"], normal["demand_kw"])
        self.assertLess(sag["grid_voltage_v"], 200)
        self.assertEqual(sag["grid_kw"], 0)
        self.assertEqual(sag["voltage_v"], simulation.NOMINAL_V)
        self.assertTrue(any(event["code"] == "voltage-sag" for event in sag["anomalies"]))
        self.assertGreater(overload["demand_kw"], normal["demand_kw"])
        self.assertTrue(any(event["code"] == "overload" for event in overload["anomalies"]))

    def test_balance_with_caps_and_losses_for_48_hours(self):
        config = self.config
        duration = simulation.STEP_MINUTES / 60
        efficiency = config["inverter"]["efficiency"]
        battery = config["battery"]
        for scenario in ("normal", "sag", "overload", "blackout"):
            for optimized in (False, True):
                state = self.initial_state
                for _ in range(48 * 12):
                    next_state, live = simulation.step(config, state, scenario, optimized)
                    net_battery = live["battery_kw"]
                    charge, discharge = max(0.0, -net_battery), max(0.0, net_battery)
                    self.assertAlmostEqual(
                        live["grid_kw"] + live["solar_kw"] + live["generator_kw"] + net_battery,
                        live["served_kw"], places=9,
                    )
                    self.assertLessEqual(charge * efficiency + discharge / efficiency, battery["max_kw"] + 1e-8)
                    self.assertLessEqual(charge + discharge, config["inverter"]["max_kw"] + 1e-8)
                    self.assertLessEqual(live["generator_kw"], config["generator"]["max_kw"] + 1e-8)
                    self.assertLessEqual(live["solar_kw"], live["equipment"]["solar"]["available_kw"] + 1e-8)
                    effective_capacity = battery["capacity_kwh"] * next_state["soh"]
                    energy_without_capacity_clip = state["energy_kwh"] + (charge * efficiency - discharge / efficiency) * duration
                    self.assertAlmostEqual(next_state["energy_kwh"], min(energy_without_capacity_clip, effective_capacity))
                    self.assertGreaterEqual(next_state["energy_kwh"], 0)
                    self.assertLessEqual(next_state["soh"], state["soh"])
                    self.assertGreaterEqual(next_state["fuel_l"], 0)
                    self.assertLessEqual(next_state["fuel_l"], state["fuel_l"])
                    if live["generator_kw"] > 1e-9:
                        specs = config["generator"]
                        self.assertAlmostEqual(
                            state["fuel_l"] - next_state["fuel_l"],
                            (specs["idle_lph"] + live["generator_kw"] * specs["l_per_kwh"]) * duration,
                        )
                        self.assertAlmostEqual(next_state["runtime_h"] - state["runtime_h"], duration)
                    else:
                        self.assertEqual(next_state["runtime_h"], state["runtime_h"])
                    self.assertLessEqual(live["served_kw"], live["demand_kw"] + 1e-8)
                    state = next_state

    def test_night_solar_weather_and_wrapping_schedule(self):
        day = simulation.sample(self.config, self.initial_state)
        state = {**self.initial_state, "timestamp": (simulation.START_TIME + timedelta(hours=14)).isoformat()}
        self.config["outages"] = [{"start_hour": 23.5, "end_hour": 1.5}]
        night = simulation.sample(self.config, state)
        self.assertGreater(day["solar_kw"], 0)
        self.assertEqual(night["solar_kw"], 0)
        self.assertNotEqual(night["weather"]["temp_c"], day["weather"]["temp_c"])
        self.assertEqual(night["grid_kw"], 0)
        self.assertTrue(night["scheduled_outage"])
        forecast = simulation.forecast(self.config, self.initial_state, "normal", True)
        self.assertIsNotNone(forecast["next_outage_at"])
        self.assertGreater(forecast["scheduled_autonomy_hours"], 0)

    def test_long_blackout_comparison_is_deterministic_and_non_mutating(self):
        before = deepcopy(self.initial_state)
        result = simulation.compare(self.config, self.initial_state)
        self.assertEqual(result, simulation.compare(self.config, self.initial_state))
        self.assertEqual(self.initial_state, before)
        with_seac, without_seac = result["with_seac"], result["without_seac"]
        self.assertGreater(with_seac["critical_hours"], without_seac["critical_hours"])
        self.assertLess(with_seac["unserved_critical_kwh"], without_seac["unserved_critical_kwh"])
        self.assertAlmostEqual(result["series"][0]["with_soc"], result["series"][0]["without_soc"])
        self.assertAlmostEqual(result["series"][-1]["hour"], result["horizon_hours"])
        shorter = simulation.compare(self.config, self.initial_state, horizon_hours=12)
        self.assertLess(shorter["with_seac"]["fuel_l"], shorter["without_seac"]["fuel_l"])
        self.assertLess(shorter["with_seac"]["max_dod_pct"], shorter["without_seac"]["max_dod_pct"])

    def test_empty_island_has_no_phantom_power(self):
        self.config["solar"]["max_kw"] = 0
        state = {**self.initial_state, "energy_kwh": 0.0, "fuel_l": 0.0}
        next_state, live = simulation.step(self.config, state, "blackout", True)
        self.assertEqual(live["served_kw"], 0)
        self.assertEqual(live["voltage_v"], 0)
        self.assertEqual(live["current_a"], 0)
        self.assertEqual(next_state["energy_kwh"], 0)
        self.assertEqual(next_state["fuel_l"], 0)
        self.assertTrue(all(not load["online"] for load in live["loads"]))


if __name__ == "__main__":
    unittest.main()
