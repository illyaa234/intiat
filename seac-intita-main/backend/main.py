"""FastAPI transport for the local SEAC simulation."""

import asyncio
import json
import logging
import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Optional

from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse

if __package__:
    from . import simulation
    from .models import Building, Comparison, Control, Maintenance, MaintenanceUpdate
    from .store import HISTORY_LIMIT, DuplicateBuilding, MissingRecord, Store
else:
    import simulation
    from models import Building, Comparison, Control, Maintenance, MaintenanceUpdate
    from store import HISTORY_LIMIT, DuplicateBuilding, MissingRecord, Store

LOG = logging.getLogger(__name__)
PUBLIC_SERVICES = ("water", "heating", "comms", "elevator")


def validation_message(error):
    context = error.get("ctx", {})
    messages = {
        "missing": "Обов’язкове поле.",
        "extra_forbidden": "Невідоме поле.",
        "bool_type": "Потрібне логічне значення.",
        "int_parsing": "Введіть ціле число.",
        "int_type": "Введіть ціле число.",
        "float_parsing": "Введіть число.",
        "float_type": "Введіть число.",
        "finite_number": "Введіть скінченне число.",
        "string_type": "Введіть текст.",
        "string_too_short": f"Мінімум {context.get('min_length')} симв.",
        "string_too_long": f"Максимум {context.get('max_length')} симв.",
        "string_pattern_mismatch": "Дозволено латинські літери, цифри, дефіс і підкреслення.",
        "greater_than": f"Значення має перевищувати {context.get('gt')}.",
        "greater_than_equal": f"Мінімальне значення — {context.get('ge')}.",
        "less_than": f"Значення має бути меншим за {context.get('lt')}.",
        "less_than_equal": f"Максимальне значення — {context.get('le')}.",
        "too_short": f"Мінімум елементів — {context.get('min_length')}.",
        "too_long": f"Максимум елементів — {context.get('max_length')}.",
        "literal_error": "Виберіть дозволене значення.",
        "json_invalid": "Некоректний формат запиту.",
    }
    if error["type"] == "value_error" and "error" in context:
        return str(context["error"])
    return messages.get(error["type"], "Некоректне значення.")


def live_payload(row):
    config = json.loads(row["config"])
    optimized = bool(row["optimized"])
    return {
        "building": config,
        "scenario": row["scenario"],
        "optimized": optimized,
        "telemetry": json.loads(row["telemetry"]),
        "forecast": simulation.forecast(config, json.loads(row["state"]), row["scenario"], optimized),
    }


async def run_clock(store, tick_seconds, stop, state):
    while not stop.is_set():
        try:
            await asyncio.wait_for(stop.wait(), timeout=tick_seconds)
            break
        except asyncio.TimeoutError:
            pass
        try:
            await asyncio.to_thread(store.advance)
            state.tick_failed = False
        except Exception:
            state.tick_failed = True
            LOG.exception("Simulation tick failed")


def create_app(
    db_path: Optional[Path] = None,
    seed_file: Optional[Path] = None,
    tick_seconds: Optional[float] = None,
    warmup_steps: Optional[int] = None,
):
    db_path = db_path or Path(os.environ.get("SEAC_DB_PATH", "./data/seac.sqlite3"))
    seed_file = seed_file or Path(__file__).with_name("seed.json")
    if tick_seconds is None:
        tick_seconds = float(os.environ.get("SEAC_TICK_SECONDS", "3"))
    if tick_seconds < 0:
        raise ValueError("SEAC_TICK_SECONDS must be nonnegative")
    if warmup_steps is None:
        warmup_steps = int(os.environ.get("SEAC_WARMUP_STEPS", "0"))
    if not 0 <= warmup_steps <= 288:
        raise ValueError("SEAC_WARMUP_STEPS must be in the range 0–288")
    store = Store(db_path, seed_file)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store.initialize(warmup_steps)
        stop = asyncio.Event()
        app.state.tick_failed = False
        task = asyncio.create_task(run_clock(store, tick_seconds, stop, app.state)) if tick_seconds else None
        try:
            yield
        finally:
            if task:
                stop.set()
                await task

    app = FastAPI(title="SEAC API", version="1.0", lifespan=lifespan)

    @app.exception_handler(RequestValidationError)
    async def invalid_request(request: Request, exc: RequestValidationError):
        errors = [
            {"type": error["type"], "loc": error["loc"], "msg": validation_message(error)}
            for error in exc.errors()
        ]
        return JSONResponse(status_code=422, content={"detail": errors})

    @app.exception_handler(MissingRecord)
    async def missing_record(request: Request, exc: MissingRecord):
        return JSONResponse(status_code=404, content={"detail": str(exc)})

    @app.exception_handler(DuplicateBuilding)
    async def duplicate_building(request: Request, exc: DuplicateBuilding):
        return JSONResponse(status_code=409, content={"detail": str(exc)})

    @app.get("/api/health")
    def health():
        if app.state.tick_failed or not store.ready():
            raise HTTPException(503, "Симуляція тимчасово недоступна.")
        return {"status": "ok"}

    @app.get("/api/buildings")
    def buildings():
        return store.buildings()

    @app.post("/api/buildings", status_code=201)
    def create_building(body: Building):
        return store.create_building(body.model_dump())

    @app.get("/api/buildings/{building_id}")
    def get_building(building_id: str):
        return json.loads(store.building(building_id)["config"])

    @app.put("/api/buildings/{building_id}")
    def save_building(building_id: str, body: Building):
        if body.id != building_id:
            raise HTTPException(422, "Ідентифікатор у запиті має збігатися з ідентифікатором будівлі.")
        return store.save_building(body.model_dump())

    @app.delete("/api/buildings/{building_id}", status_code=204, response_class=Response)
    def delete_building(building_id: str):
        store.delete_building(building_id)
        return Response(status_code=204)

    @app.get("/api/buildings/{building_id}/live")
    def get_live(building_id: str):
        return live_payload(store.building(building_id))

    @app.get("/api/buildings/{building_id}/history")
    def get_history(building_id: str, limit: int = Query(96, ge=1, le=HISTORY_LIMIT)):
        return store.history(building_id, limit)

    @app.get("/api/buildings/{building_id}/events")
    def get_events(building_id: str, limit: int = Query(100, ge=1, le=500)):
        return store.events(building_id, limit)

    @app.post("/api/buildings/{building_id}/events/{event_id}/ack")
    def acknowledge_event(building_id: str, event_id: int):
        return store.acknowledge_event(building_id, event_id)

    @app.get("/api/buildings/{building_id}/maintenance")
    def get_maintenance(building_id: str):
        return store.maintenance(building_id)

    @app.post("/api/buildings/{building_id}/maintenance", status_code=201)
    def add_maintenance(building_id: str, body: Maintenance):
        return store.add_maintenance(building_id, body.model_dump())

    @app.patch("/api/buildings/{building_id}/maintenance/{task_id}")
    def update_maintenance(building_id: str, task_id: int, body: MaintenanceUpdate):
        return store.update_maintenance(building_id, task_id, body.status)

    @app.post("/api/buildings/{building_id}/control")
    def control(building_id: str, body: Control):
        return live_payload(store.change_control(building_id, body.scenario, body.optimized))

    @app.post("/api/buildings/{building_id}/compare")
    def compare(building_id: str, body: Comparison):
        row = store.building(building_id)
        return simulation.compare(
            json.loads(row["config"]), json.loads(row["state"]), body.scenario, body.horizon_hours
        )

    @app.get("/api/public/{building_id}")
    def get_public(building_id: str):
        live = live_payload(store.building(building_id))
        telemetry = live["telemetry"]
        services = []
        for service in PUBLIC_SERVICES:
            consumers = [load for load in telemetry["loads"] if load["service"] == service]
            services.append({"service": service, "online": bool(consumers) and all(load["online"] for load in consumers)})
        return {
            "name": live["building"]["name"],
            "address": live["building"]["address"],
            "timestamp": telemetry["timestamp"],
            "autonomy_hours": live["forecast"]["autonomy_hours"],
            "forecast_limited": live["forecast"]["forecast_limited"],
            "services": services,
            "scenario": live["scenario"],
        }

    @app.websocket("/ws/buildings/{building_id}")
    async def building_stream(socket: WebSocket, building_id: str):
        await socket.accept()
        revision = None
        try:
            while True:
                row = await asyncio.to_thread(store.building, building_id)
                if row["revision"] != revision:
                    await socket.send_json(await asyncio.to_thread(live_payload, row))
                    revision = row["revision"]
                try:
                    message = await asyncio.wait_for(socket.receive(), timeout=0.4)
                except asyncio.TimeoutError:
                    continue
                if message["type"] == "websocket.disconnect":
                    return
        except MissingRecord:
            await socket.close(code=1008, reason="Будівлю не знайдено.")
        except WebSocketDisconnect:
            return

    return app


app = create_app()
