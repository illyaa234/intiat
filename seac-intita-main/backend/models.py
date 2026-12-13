"""Validation for electrical configuration and operator actions."""

from typing import List, Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

Scenario = Literal["normal", "sag", "overload", "blackout"]
Service = Literal["water", "heating", "comms", "elevator", "other"]
TaskStatus = Literal["open", "in_progress", "done"]


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, allow_inf_nan=False)


class Battery(Payload):
    capacity_kwh: float = Field(gt=0, le=100_000)
    max_kw: float = Field(gt=0, le=100_000)
    initial_soc: float = Field(ge=0, le=1)
    initial_soh: float = Field(gt=0, le=1)
    voltage_v: float = Field(gt=0, le=1_500)


class Inverter(Payload):
    max_kw: float = Field(gt=0, le=100_000)
    efficiency: float = Field(gt=0, le=1)


class Generator(Payload):
    max_kw: float = Field(ge=0, le=100_000)
    tank_l: float = Field(ge=0, le=100_000)
    initial_fuel_l: float = Field(ge=0, le=100_000)
    idle_lph: float = Field(ge=0, le=1_000)
    l_per_kwh: float = Field(gt=0, le=100)

    @model_validator(mode="after")
    def check_tank(self):
        if self.initial_fuel_l > self.tank_l:
            raise ValueError("Початковий запас пального перевищує об’єм бака.")
        return self


class Solar(Payload):
    max_kw: float = Field(ge=0, le=100_000)


class Load(Payload):
    id: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
    name: str = Field(min_length=1, max_length=120)
    service: Service
    priority: Literal[1, 2, 3]
    kw: float = Field(gt=0, le=100_000)


class Outage(Payload):
    start_hour: float = Field(ge=0, lt=24)
    end_hour: float = Field(ge=0, le=24)

    @model_validator(mode="after")
    def check_interval(self):
        if self.start_hour == self.end_hour:
            raise ValueError("Час початку та завершення відключення має відрізнятися.")
        return self


class Building(Payload):
    id: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")
    name: str = Field(min_length=1, max_length=120)
    address: str = Field(min_length=1, max_length=200)
    battery: Battery
    inverter: Inverter
    generator: Generator
    solar: Solar
    loads: List[Load] = Field(min_length=1, max_length=128)
    outages: List[Outage] = Field(default_factory=list, max_length=24)

    @model_validator(mode="after")
    def check_load_ids(self):
        ids = {load.id for load in self.loads}
        if len(ids) != len(self.loads):
            raise ValueError("Ідентифікатори споживачів мають бути унікальними.")
        return self


class Control(Payload):
    scenario: Optional[Scenario] = None
    optimized: Optional[bool] = None
    confirmed: StrictBool

    @model_validator(mode="after")
    def check_change(self):
        if self.confirmed is not True:
            raise ValueError("Підтвердьте дію в симуляції.")
        if self.scenario is None and self.optimized is None:
            raise ValueError("Виберіть сценарій або режим оптимізації.")
        return self


class Comparison(Payload):
    scenario: Scenario = "blackout"
    horizon_hours: float = Field(default=24, ge=1, le=72)


class Maintenance(Payload):
    equipment: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=140)
    note: str = Field(default="", max_length=1_000)
    status: TaskStatus = "open"


class MaintenanceUpdate(Payload):
    status: TaskStatus
