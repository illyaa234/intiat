"""Exercise a running SEAC deployment through its public HTTP and WS origin."""

import argparse
import json
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen
from uuid import uuid4

from websockets.sync.client import connect


def run(base_url):
    def request(path, method="GET", payload=None, expected=200):
        data = json.dumps(payload).encode() if payload is not None else None
        headers = {"Content-Type": "application/json"} if data else {}
        try:
            response = urlopen(Request(base_url + path, data=data, headers=headers, method=method), timeout=10)
        except HTTPError as error:
            response = error
        with response:
            body = response.read()
            assert response.status == expected, f"{method} {path}: {response.status} {body!r}"
            return json.loads(body) if body else None

    assert request("/api/health")["status"] == "ok"
    seed = Path(__file__).resolve().parents[1] / "backend" / "seed.json"
    building = json.loads(seed.read_text(encoding="utf-8"))[0]
    building["id"] = f"smoke-{uuid4().hex[:8]}"
    building["outages"] = []
    building_id = building["id"]
    path = f"/api/buildings/{building_id}"
    request("/api/buildings", "POST", building, 201)

    def control(scenario, optimized=False):
        body = {"scenario": scenario, "optimized": optimized, "confirmed": True}
        return request(f"{path}/control", "POST", body)

    try:
        socket_url = "ws" + base_url[4:] + f"/ws/buildings/{building_id}"
        with connect(socket_url, open_timeout=10) as stream:
            normal = json.loads(stream.recv(timeout=10))
            following = json.loads(stream.recv(timeout=20))
        assert normal["scenario"] == "normal"
        telemetry = normal["telemetry"]
        assert telemetry["grid_voltage_v"] >= 200
        assert abs(telemetry["served_kw"] - telemetry["demand_kw"]) < 0.01
        assert following["telemetry"]["timestamp"] > telemetry["timestamp"]
        assert len(request(f"{path}/history")) >= 2
        print(f"Normal and live WS: {telemetry['grid_voltage_v']:.1f} V, {telemetry['served_kw']:.2f} kW")

        request(f"{path}/control", "POST", {"scenario": "sag"}, 422)
        assert request(f"{path}/live")["scenario"] == "normal"
        sag = control("sag")["telemetry"]
        assert sag["grid_voltage_v"] < 200 and sag["anomalies"]
        overload = control("overload")["telemetry"]
        assert overload["demand_kw"] > telemetry["demand_kw"] and overload["anomalies"]
        events = request(f"{path}/events")
        assert request(f"{path}/events/{events[0]['id']}/ack", "POST")["acknowledged"]
        print(f"Sag and overload: {sag['grid_voltage_v']:.1f} V, {overload['demand_kw']:.2f} kW demand")

        blackout = control("blackout", True)
        assert blackout["telemetry"]["grid_kw"] == 0
        assert blackout["telemetry"]["recommendations"]
        loads = blackout["telemetry"]["loads"]
        assert all(load["online"] for load in loads if load["priority"] == 1)
        public = request(f"/api/public/{building_id}")
        assert public["scenario"] == "blackout" and public["autonomy_hours"] is not None
        assert {row["service"]: row["online"] for row in public["services"]} == {
            row["service"]: row["online"] for row in loads if row["service"] != "other"
        }
        result = request(f"{path}/compare", "POST", {"scenario": "blackout", "horizon_hours": 24})
        assert result["with_seac"]["critical_hours"] > result["without_seac"]["critical_hours"]
        for branch in ("with_seac", "without_seac"):
            metrics = result[branch]
            assert 0 <= metrics["fuel_l"] <= building["generator"]["tank_l"]
            assert 0 <= metrics["max_dod_pct"] <= 100
            print(branch, json.dumps(metrics, ensure_ascii=False, sort_keys=True))

        task = request(f"{path}/maintenance", "POST", {
            "equipment": "battery", "title": "Перевірка батареї", "note": "Димовий тест",
        }, 201)
        updated = request(f"{path}/maintenance/{task['id']}", "PATCH", {"status": "done"})
        assert updated["status"] == "done"
        print("Public status, event acknowledgment and maintenance passed")
    finally:
        request(path, "DELETE", expected=204)


if __name__ == "__main__":
    command = argparse.ArgumentParser(description=__doc__)
    command.add_argument("--base-url", default="http://127.0.0.1:8080")
    run(command.parse_args().base_url.rstrip("/"))
