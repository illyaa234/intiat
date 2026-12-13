"""Transactional SQLite persistence for the simulated buildings and their logs."""

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

if __package__:
    from . import simulation
    from .models import Building
else:
    import simulation
    from models import Building


HISTORY_LIMIT = 2_016  # Seven simulated days at five-minute sampling.
SCENARIO_LABELS = {
    "normal": "Штатна робота",
    "sag": "Просідання напруги",
    "overload": "Перевантаження",
    "blackout": "Тривалий блекаут",
}


class MissingRecord(LookupError):
    pass


class DuplicateBuilding(ValueError):
    pass


class Store:
    def __init__(self, path, seed_file):
        self.path = Path(path)
        self.seed_file = Path(seed_file)

    @contextmanager
    def connection(self, write=False):
        connection = sqlite3.connect(self.path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys = ON")
        try:
            with connection:
                if write:
                    connection.execute("BEGIN IMMEDIATE")
                yield connection
        finally:
            connection.close()

    def initialize(self, warmup_steps=0):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.connection() as db:
            db.execute("PRAGMA journal_mode = WAL")
            db.executescript("""
                CREATE TABLE IF NOT EXISTS metadata (
                    key TEXT PRIMARY KEY
                );
                CREATE TABLE IF NOT EXISTS buildings (
                    id TEXT PRIMARY KEY,
                    config TEXT NOT NULL,
                    state TEXT NOT NULL,
                    telemetry TEXT NOT NULL,
                    scenario TEXT NOT NULL,
                    optimized INTEGER NOT NULL,
                    revision INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS history (
                    id INTEGER PRIMARY KEY,
                    building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
                    sample TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS events (
                    id INTEGER PRIMARY KEY,
                    building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
                    timestamp TEXT NOT NULL,
                    severity TEXT NOT NULL,
                    title TEXT NOT NULL,
                    detail TEXT NOT NULL,
                    acknowledged INTEGER NOT NULL DEFAULT 0
                );
                CREATE TABLE IF NOT EXISTS maintenance (
                    id INTEGER PRIMARY KEY,
                    building_id TEXT NOT NULL REFERENCES buildings(id) ON DELETE CASCADE,
                    equipment TEXT NOT NULL,
                    title TEXT NOT NULL,
                    note TEXT NOT NULL,
                    status TEXT NOT NULL,
                    timestamp TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS history_by_building ON history(building_id, id);
                CREATE INDEX IF NOT EXISTS events_by_building ON events(building_id, id);
                CREATE INDEX IF NOT EXISTS maintenance_by_building ON maintenance(building_id, id);
            """)
        with self.connection(write=True) as db:
            if db.execute("SELECT 1 FROM metadata WHERE key = 'seeded'").fetchone():
                return
            for entry in json.loads(self.seed_file.read_text(encoding="utf-8")):
                self._insert_building(db, Building.model_validate(entry).model_dump())
            for _ in range(warmup_steps):
                self._advance_all(db)
            db.execute("INSERT INTO metadata (key) VALUES ('seeded')")

    def ready(self):
        try:
            with self.connection() as db:
                return db.execute("SELECT 1 FROM metadata WHERE key = 'seeded'").fetchone() is not None
        except sqlite3.Error:
            return False

    def _required_building(self, db, building_id):
        row = db.execute("SELECT * FROM buildings WHERE id = ?", (building_id,)).fetchone()
        if row is None:
            raise MissingRecord("Будівлю не знайдено.")
        return row

    def _insert_building(self, db, config):
        state = simulation.initial(config)
        snapshot = simulation.sample(config, state)
        db.execute(
            """
            INSERT INTO buildings (id, config, state, telemetry, scenario, optimized)
            VALUES (?, ?, ?, ?, 'normal', 0)
            """,
            (config["id"], json.dumps(config), json.dumps(state), json.dumps(snapshot)),
        )
        self._record_sample(db, config["id"], snapshot)
        self._record_anomalies(db, config["id"], {}, snapshot)

    def buildings(self):
        with self.connection() as db:
            return [json.loads(row["config"]) for row in db.execute("SELECT config FROM buildings ORDER BY rowid")]

    def building(self, building_id):
        with self.connection() as db:
            return self._required_building(db, building_id)

    def create_building(self, config):
        with self.connection(write=True) as db:
            if db.execute("SELECT 1 FROM buildings WHERE id = ?", (config["id"],)).fetchone():
                raise DuplicateBuilding("Ідентифікатор будівлі вже використовується.")
            self._insert_building(db, config)
        return config

    def save_building(self, config):
        with self.connection(write=True) as db:
            building_id = config["id"]
            row = self._required_building(db, building_id)
            state = json.loads(row["state"])
            capacity_kwh = config["battery"]["capacity_kwh"] * state["soh"]
            state["energy_kwh"] = min(state["energy_kwh"], capacity_kwh)
            state["fuel_l"] = min(state["fuel_l"], config["generator"]["tank_l"])
            snapshot = simulation.sample(config, state, row["scenario"], bool(row["optimized"]))
            db.execute(
                """
                UPDATE buildings SET config = ?, state = ?, telemetry = ?, revision = revision + 1
                WHERE id = ?
                """,
                (json.dumps(config), json.dumps(state), json.dumps(snapshot), building_id),
            )
            self._record_anomalies(db, building_id, json.loads(row["telemetry"]), snapshot)
        return config

    def delete_building(self, building_id):
        with self.connection(write=True) as db:
            self._required_building(db, building_id)
            db.execute("DELETE FROM buildings WHERE id = ?", (building_id,))

    def change_control(self, building_id, scenario, optimized):
        with self.connection(write=True) as db:
            row = self._required_building(db, building_id)
            current_scenario = row["scenario"] if scenario is None else scenario
            current_optimized = bool(row["optimized"]) if optimized is None else optimized
            if current_scenario == row["scenario"] and current_optimized == bool(row["optimized"]):
                return row
            config = json.loads(row["config"])
            state = json.loads(row["state"])
            snapshot = simulation.sample(config, state, current_scenario, current_optimized)
            db.execute(
                """
                UPDATE buildings
                SET scenario = ?, optimized = ?, telemetry = ?, revision = revision + 1
                WHERE id = ?
                """,
                (current_scenario, current_optimized, json.dumps(snapshot), building_id),
            )
            optimization_label = "активна" if current_optimized else "вимкнена"
            self._record_event(
                db, building_id, snapshot["timestamp"], "info", "Зміна режиму симуляції",
                f"{SCENARIO_LABELS[current_scenario]}. Оптимізація {optimization_label}.",
            )
            self._record_anomalies(db, building_id, json.loads(row["telemetry"]), snapshot)
            return self._required_building(db, building_id)

    def advance(self):
        with self.connection(write=True) as db:
            self._advance_all(db)

    def _advance_all(self, db):
        for row in db.execute("SELECT * FROM buildings").fetchall():
            building_id = row["id"]
            config = json.loads(row["config"])
            state, snapshot = simulation.step(
                config, json.loads(row["state"]), row["scenario"], bool(row["optimized"])
            )
            db.execute(
                """
                UPDATE buildings SET state = ?, telemetry = ?, revision = revision + 1
                WHERE id = ?
                """,
                (json.dumps(state), json.dumps(snapshot), building_id),
            )
            self._record_sample(db, building_id, snapshot)
            self._record_anomalies(db, building_id, json.loads(row["telemetry"]), snapshot)

    def _record_sample(self, db, building_id, snapshot):
        db.execute(
            "INSERT INTO history (building_id, sample) VALUES (?, ?)",
            (building_id, json.dumps(snapshot)),
        )
        db.execute(
            """
            DELETE FROM history
            WHERE building_id = ? AND id <= (
                SELECT id FROM history WHERE building_id = ?
                ORDER BY id DESC LIMIT 1 OFFSET ?
            )
            """,
            (building_id, building_id, HISTORY_LIMIT),
        )

    def _record_event(self, db, building_id, timestamp, severity, title, detail):
        db.execute(
            "INSERT INTO events (building_id, timestamp, severity, title, detail) VALUES (?, ?, ?, ?, ?)",
            (building_id, timestamp, severity, title, detail),
        )

    def _record_anomalies(self, db, building_id, previous, snapshot):
        previous_events = {event["code"]: event for event in previous.get("anomalies", [])}
        current_events = {event["code"]: event for event in snapshot.get("anomalies", [])}
        for code, event in current_events.items():
            if code not in previous_events or previous_events[code]["severity"] != event["severity"]:
                self._record_event(
                    db, building_id, snapshot["timestamp"], event["severity"], event["title"], event["detail"]
                )
        for code, event in previous_events.items():
            if code not in current_events:
                self._record_event(
                    db, building_id, snapshot["timestamp"], "info", "Стан нормалізовано", event["title"]
                )

    def history(self, building_id, limit):
        with self.connection() as db:
            self._required_building(db, building_id)
            rows = db.execute(
                "SELECT sample FROM history WHERE building_id = ? ORDER BY id DESC LIMIT ?", (building_id, limit)
            ).fetchall()
        return [json.loads(row["sample"]) for row in reversed(rows)]

    def _event(self, row):
        fields = dict(row)
        fields.pop("building_id")
        fields["acknowledged"] = bool(fields["acknowledged"])
        return fields

    def events(self, building_id, limit):
        with self.connection() as db:
            self._required_building(db, building_id)
            return [
                self._event(row) for row in db.execute(
                    "SELECT * FROM events WHERE building_id = ? ORDER BY id DESC LIMIT ?", (building_id, limit)
                )
            ]

    def acknowledge_event(self, building_id, event_id):
        with self.connection(write=True) as db:
            self._required_building(db, building_id)
            updated = db.execute(
                "UPDATE events SET acknowledged = 1 WHERE building_id = ? AND id = ?", (building_id, event_id)
            )
            if not updated.rowcount:
                raise MissingRecord("Подію не знайдено.")
            row = db.execute("SELECT * FROM events WHERE id = ?", (event_id,)).fetchone()
        return self._event(row)

    def maintenance(self, building_id):
        with self.connection() as db:
            self._required_building(db, building_id)
            return [
                dict(row) for row in db.execute(
                    """
                    SELECT id, equipment, title, note, status, timestamp
                    FROM maintenance WHERE building_id = ? ORDER BY id DESC
                    """,
                    (building_id,),
                )
            ]

    def add_maintenance(self, building_id, task):
        timestamp = datetime.now(timezone.utc).isoformat()
        with self.connection(write=True) as db:
            self._required_building(db, building_id)
            inserted = db.execute(
                """
                INSERT INTO maintenance (building_id, equipment, title, note, status, timestamp)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (building_id, task["equipment"], task["title"], task["note"], task["status"], timestamp),
            )
            return {"id": inserted.lastrowid, **task, "timestamp": timestamp}

    def update_maintenance(self, building_id, task_id, status):
        with self.connection(write=True) as db:
            self._required_building(db, building_id)
            updated = db.execute(
                "UPDATE maintenance SET status = ? WHERE building_id = ? AND id = ?", (status, building_id, task_id)
            )
            if not updated.rowcount:
                raise MissingRecord("Завдання з обслуговування не знайдено.")
            row = db.execute(
                "SELECT id, equipment, title, note, status, timestamp FROM maintenance WHERE id = ?", (task_id,)
            ).fetchone()
        return dict(row)
