"""Integration tests using the production SQLite store and simulation engine."""

import json
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient

from backend.main import create_app


class ApiTest(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.db_path = Path(temporary.name) / "seac.sqlite3"
        self.seed_path = Path(__file__).with_name("seed.json")
        self.primary = json.loads(self.seed_path.read_text(encoding="utf-8"))[0]
        self.path = f"/api/buildings/{self.primary['id']}"

    def client(self, interval=0, warmup_steps=0):
        return TestClient(create_app(
            self.db_path, self.seed_path, tick_seconds=interval, warmup_steps=warmup_steps,
        ))

    def test_controls_require_confirmation_and_log_anomalies(self):
        with self.client() as client:
            initial = client.get(f"{self.path}/live").json()
            self.assertEqual(initial["scenario"], "normal")
            self.assertGreater(initial["telemetry"]["grid_voltage_v"], 200)
            for body in [{"scenario": "sag"}, {"scenario": "sag", "confirmed": False},
                         {"scenario": "sag", "confirmed": "true"}, {"confirmed": True}]:
                self.assertEqual(client.post(f"{self.path}/control", json=body).status_code, 422)
            self.assertEqual(client.get(f"{self.path}/live").json(), initial)

            sag = client.post(f"{self.path}/control", json={"scenario": "sag", "confirmed": True}).json()
            self.assertEqual(sag["scenario"], "sag")
            self.assertLess(sag["telemetry"]["grid_voltage_v"], 200)
            self.assertTrue(sag["telemetry"]["anomalies"])
            events = client.get(f"{self.path}/events").json()
            self.assertGreaterEqual(len(events), 2)
            client.post(f"{self.path}/control", json={"scenario": "sag", "confirmed": True})
            self.assertEqual(client.get(f"{self.path}/events").json(), events)

            first = events[0]
            acknowledged = client.post(f"{self.path}/events/{first['id']}/ack").json()
            self.assertTrue(acknowledged["acknowledged"])

        with self.client() as client:
            self.assertEqual(client.get(f"{self.path}/live").json()["scenario"], "sag")
            self.assertTrue(client.get(f"{self.path}/events").json()[0]["acknowledged"])

    def test_comparison_is_read_only_and_public_matches_telemetry(self):
        with self.client() as client:
            before = client.get(f"{self.path}/live").json()
            comparison = client.post(f"{self.path}/compare", json={
                "scenario": "blackout", "horizon_hours": 24,
            }).json()
            self.assertEqual(comparison["horizon_hours"], 24)
            self.assertGreater(len(comparison["series"]), 2)
            for branch in ("with_seac", "without_seac"):
                self.assertGreaterEqual(comparison[branch]["fuel_l"], 0)
                self.assertGreaterEqual(comparison[branch]["max_dod_pct"], 0)
            self.assertEqual(client.get(f"{self.path}/live").json(), before)

            blackout = client.post(f"{self.path}/control", json={
                "scenario": "blackout", "optimized": True, "confirmed": True,
            }).json()
            self.assertTrue(blackout["optimized"])
            self.assertEqual(blackout["telemetry"]["grid_kw"], 0)
            self.assertTrue(blackout["telemetry"]["recommendations"])
            public = client.get(f"/api/public/{self.primary['id']}").json()
            service_feeds = blackout["telemetry"]["loads"]
            self.assertEqual(public["scenario"], "blackout")
            self.assertEqual(public["autonomy_hours"], blackout["forecast"]["autonomy_hours"])
            self.assertEqual(public["forecast_limited"], blackout["forecast"]["forecast_limited"])
            self.assertEqual(
                {status["service"]: status["online"] for status in public["services"]},
                {load["service"]: load["online"] for load in service_feeds if load["service"] != "other"},
            )

    def test_registry_and_maintenance_persist(self):
        new_building = {**self.primary, "id": "new-build", "name": "Зразок"}
        new_path = "/api/buildings/new-build"
        with self.client() as client:
            self.assertEqual(client.post("/api/buildings", json={
                **new_building, "battery": {**new_building["battery"], "initial_soc": 1.1},
            }).status_code, 422)
            self.assertEqual(client.post("/api/buildings", json=new_building).status_code, 201)
            self.assertEqual(client.post("/api/buildings", json=new_building).status_code, 409)
            self.assertEqual(client.get(new_path).json(), new_building)
            updated = {**new_building, "name": "Оновлена будівля"}
            self.assertEqual(client.put(new_path, json=updated).json(), updated)

            task = client.post(f"{new_path}/maintenance", json={
                "equipment": "battery", "title": "Огляд батареї", "note": "Перевірити температуру",
            }).json()
            task_path = f"/maintenance/{task['id']}"
            self.assertEqual(task["status"], "open")
            self.assertEqual(client.patch(f"{self.path}{task_path}", json={"status": "done"}).status_code, 404)
            self.assertEqual(client.patch(f"{new_path}{task_path}", json={"status": "done"}).json()["status"], "done")

        with self.client() as client:
            self.assertEqual(client.get(new_path).json(), updated)
            self.assertEqual(client.get(f"{new_path}/maintenance").json()[0]["status"], "done")
            self.assertEqual(client.delete(new_path).status_code, 204)
            self.assertEqual(client.get(new_path).status_code, 404)

    def test_seed_warmup_runs_once_and_health_reflects_database(self):
        with self.client(warmup_steps=4) as client:
            self.assertEqual(client.get("/api/health").json(), {"status": "ok"})
            first_history = client.get(f"{self.path}/history").json()
            self.assertEqual(len(first_history), 5)
            timestamps = [sample["timestamp"] for sample in first_history]
            self.assertEqual(sorted(set(timestamps)), timestamps)

        with self.client(warmup_steps=8) as client:
            self.assertEqual(client.get(f"{self.path}/history").json(), first_history)
            self.db_path.unlink()
            self.assertEqual(client.get("/api/health").status_code, 503)

    def test_concurrent_changes_preserve_independent_control_fields(self):
        with self.client() as client, ThreadPoolExecutor() as pool:
            actions = [
                {"scenario": "blackout", "confirmed": True},
                {"optimized": True, "confirmed": True},
            ]

            def apply(action):
                return client.post(f"{self.path}/control", json=action).status_code

            self.assertEqual(list(pool.map(apply, actions)), [200, 200])
            live = client.get(f"{self.path}/live").json()
            self.assertEqual(live["scenario"], "blackout")
            self.assertTrue(live["optimized"])

    def test_stream_and_history_advance(self):
        with self.client(interval=0.03) as client:
            with client.websocket_connect(f"/ws/buildings/{self.primary['id']}") as stream:
                first = stream.receive_json()
                second = stream.receive_json()
                self.assertGreater(second["telemetry"]["timestamp"], first["telemetry"]["timestamp"])
            history = client.get(f"{self.path}/history?limit=15").json()
            timestamps = [sample["timestamp"] for sample in history]
            self.assertGreater(len(timestamps), 1)
            self.assertEqual(sorted(set(timestamps)), timestamps)


if __name__ == "__main__":
    unittest.main()
