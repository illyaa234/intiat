"""Deterministic, five-minute dispatch on a single simulated AC bus."""

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from math import acos, cos, exp, pi, sin, tau
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

STEP_MINUTES = 5
FORECAST_HOURS = 48
NOMINAL_V = 230.0
POWER_FACTOR = 0.95
RESERVE_SOC = 0.10

try:
    LOCAL_TIME = ZoneInfo("Europe/Kyiv")
except ZoneInfoNotFoundError:
    LOCAL_TIME = timezone(timedelta(hours=2))

START_TIME = datetime(2026, 12, 12, 8, tzinfo=timezone.utc)


@dataclass(frozen=True)
class Environment:
    grid_voltage_v: float
    grid_cap_kw: float
    solar_available_kw: float
    ambient_c: float
    cloud: float
    cell_c: float
    scheduled_outage: bool
    demand: tuple[float, ...]


@dataclass(frozen=True)
class Dispatch:
    served: tuple[float, ...]
    pv_kw: float
    grid_kw: float
    discharge_kw: float
    charge_kw: float
    generator_kw: float
    fuel_l: float


def _bounded(value, lower, upper):
    return min(upper, max(lower, value))


def _time(state):
    return datetime.fromisoformat(state["timestamp"])


def initial(config):
    battery = config["battery"]
    return {
        "timestamp": START_TIME.isoformat(),
        "energy_kwh": battery["capacity_kwh"] * battery["initial_soh"] * battery["initial_soc"],
        "soh": battery["initial_soh"],
        "fuel_l": config["generator"]["initial_fuel_l"],
        "runtime_h": 0.0,
        "throughput_kwh": 0.0,
        "battery_temp_c": 22.0,
        "inverter_temp_c": 24.0,
        "generator_temp_c": 15.0,
    }


def _outage_at(outages, hour):
    for block in outages:
        start, end = block["start_hour"], block["end_hour"]
        if start <= hour < end or (end < start and (hour >= start or hour < end)):
            return True
    return False


def _environment(config, state, scenario):
    local = _time(state).astimezone(LOCAL_TIME)
    hour = local.hour + local.minute / 60 + local.second / 3600
    day = local.timetuple().tm_yday
    elapsed = (_time(state) - START_TIME).total_seconds() / 3600
    season = cos(tau * (day - 200) / 365.25)
    ambient = 11 + 12 * season + 4 * cos(tau * (hour - 15) / 24)
    cloud = _bounded(0.49 + 0.22 * sin(tau * elapsed / 53 + 0.3) + 0.16 * sin(tau * elapsed / 17 - 1), 0.04, 0.98)
    latitude = 50.45 * pi / 180
    declination = 23.44 * pi / 180 * sin(tau * (day - 81) / 365.25)
    half_day = acos(_bounded(-sin(latitude) * sin(declination) / (cos(latitude) * cos(declination)), -1, 1)) * 12 / pi
    sunlight = max(0.0, cos(pi * (hour - 12) / (2 * half_day))) if abs(hour - 12) <= half_day else 0.0
    irradiance = sunlight * (0.79 + 0.14 * season) * (1 - 0.68 * cloud)
    cell = ambient + 25 * irradiance
    solar = config["solar"]["max_kw"] * min(1, irradiance * (1 - 0.004 * (cell - 25))) * 0.96
    scheduled = _outage_at(config.get("outages", ()), hour)
    nominal_load_kw = sum(load["kw"] for load in config["loads"])
    base_grid_v = NOMINAL_V + 2.2 * sin(tau * elapsed / 9) - 1.1 * cos(tau * elapsed / 4)
    if scheduled or scenario == "blackout":
        grid_v, grid_cap = 0.0, 0.0
    elif scenario == "sag":
        grid_v, grid_cap = 172.0 + 4 * sin(tau * elapsed / 3.7), 0.0
    elif scenario == "overload":
        grid_v, grid_cap = base_grid_v, nominal_load_kw * 0.60
    else:
        grid_v, grid_cap = base_grid_v, nominal_load_kw * 1.65 + config["inverter"]["max_kw"]

    morning = exp(-((hour - 8) / 2.6) ** 2)
    evening = exp(-((hour - 19) / 3.2) ** 2)
    profiles = {
        "water": 0.52 + 0.23 * morning + 0.23 * evening,
        "heating": _bounded(0.72 + 0.023 * (13 - ambient), 0.32, 1.03),
        "comms": 0.88 + 0.02 * sin(tau * hour / 24),
        "elevator": 0.18 + 0.49 * morning + 0.53 * evening,
        "other": 0.48 + 0.12 * morning + 0.28 * evening,
    }
    stress = 1.95 if scenario == "overload" else 1.0
    demand = tuple(
        load["kw"] * profiles[load["service"]] * stress * (0.985 + 0.015 * cos(tau * elapsed / 1.7 + index))
        for index, load in enumerate(config["loads"])
    )
    return Environment(grid_v, grid_cap, solar, ambient, cloud, cell, scheduled, demand)


def _allocate_loads(config, environment, scenario, optimized, capacity, reserve_only):
    demand = environment.demand
    if not optimized:
        fraction = min(1.0, capacity / sum(demand)) if sum(demand) else 1.0
        return tuple(amount * fraction for amount in demand)

    priorities = [load["priority"] for load in config["loads"]]
    emergency = environment.grid_cap_kw == 0
    max_priority = 1 if emergency and reserve_only else 2 if emergency or scenario == "overload" else 3
    served = [0.0] * len(demand)
    remaining = capacity
    for priority in range(1, max_priority + 1):
        group = [index for index, rank in enumerate(priorities) if priority == rank]
        required = sum(demand[index] for index in group)
        ratio = min(1.0, remaining / required) if required else 1.0
        for index in group:
            served[index] = demand[index] * ratio
        remaining = max(0.0, remaining - required)
    return tuple(served)


def _dispatch(config, state, environment, scenario, optimized, hours):
    battery, inverter, generator = config["battery"], config["inverter"], config["generator"]
    effective_capacity = battery["capacity_kwh"] * state["soh"]
    efficiency = inverter["efficiency"]
    thermal_limit = _bounded((62 - state["battery_temp_c"]) / 17, 0.0, 1.0)
    dc_limit = battery["max_kw"] * thermal_limit
    discharging_limit = min(inverter["max_kw"], dc_limit * efficiency)
    charging_limit = min(inverter["max_kw"], dc_limit / efficiency)
    do_discharge_kw = min(
        discharging_limit, max(0.0, state["energy_kwh"] - effective_capacity * RESERVE_SOC) * efficiency / hours,
    )
    do_charge_kw = min(
        charging_limit, max(0.0, effective_capacity - state["energy_kwh"]) / (efficiency * hours),
    )

    fuel_lph = state["fuel_l"] / hours
    gen_cap = min(generator["max_kw"], max(0.0, fuel_lph - generator["idle_lph"]) / generator["l_per_kwh"])
    low_fuel = generator["max_kw"] > 0 and state["fuel_l"] < 0.55 * generator["tank_l"]
    reserve_only = state["energy_kwh"] < effective_capacity * 0.43 or low_fuel
    available = environment.solar_available_kw + environment.grid_cap_kw + do_discharge_kw + gen_cap
    served = _allocate_loads(config, environment, scenario, optimized, available, reserve_only)
    load_kw = sum(served)
    pv_to_load = min(load_kw, environment.solar_available_kw)
    grid_to_load = min(environment.grid_cap_kw, load_kw - pv_to_load)
    remaining = max(0.0, load_kw - pv_to_load - grid_to_load)

    # In the optimized branch, keep a larger battery reserve whenever the generator can cover the load.
    preferred_discharge = do_discharge_kw
    if optimized and gen_cap > 0:
        preferred_discharge = min(
            do_discharge_kw, max(0.0, state["energy_kwh"] - effective_capacity * 0.26) * efficiency / hours,
        )
    initial_discharge = min(remaining, preferred_discharge)
    gen_kw = min(gen_cap, max(0.0, remaining - initial_discharge))
    discharge = min(do_discharge_kw, max(0.0, remaining - gen_kw))
    fuel = (generator["idle_lph"] + generator["l_per_kwh"] * gen_kw) * hours if gen_kw > 1e-9 else 0.0
    pv_to_charge = 0.0
    grid_to_charge = 0.0
    if discharge < 1e-9 and gen_kw < 1e-9:
        pv_to_charge = min(do_charge_kw, environment.solar_available_kw - pv_to_load)
        if scenario == "normal" and environment.grid_cap_kw > 0:
            replenish = max(0.0, effective_capacity * 0.90 - state["energy_kwh"]) / (efficiency * hours)
            grid_to_charge = min(
                do_charge_kw - pv_to_charge,
                environment.grid_cap_kw - grid_to_load,
                charging_limit * 0.30,
                max(0.0, replenish - pv_to_charge),
            )
    return Dispatch(served, pv_to_load + pv_to_charge, grid_to_load + grid_to_charge,
                    discharge, pv_to_charge + grid_to_charge, gen_kw, min(fuel, state["fuel_l"]))


def _temperature(current, equilibrium, hours, response_h):
    return equilibrium + (current - equilibrium) * exp(-hours / response_h)


def _advance_state(config, state, environment, dispatch, minutes):
    hours = minutes / 60
    battery, inverter, generator = config["battery"], config["inverter"], config["generator"]
    efficiency = inverter["efficiency"]
    internal_discharge = dispatch.discharge_kw / efficiency
    internal_charge = dispatch.charge_kw * efficiency
    throughput = (internal_discharge + internal_charge) * hours
    cycle_age = throughput / (2 * battery["capacity_kwh"]) * (0.20 / 3500)
    heat_acceleration = 2 ** (_bounded(state["battery_temp_c"] - 25, -20, 35) / 10)
    calendar_age = 0.017 * heat_acceleration * hours / (365.25 * 24)
    soh = max(min(state["soh"], 0.20), state["soh"] - (cycle_age + calendar_age))
    internal_energy = state["energy_kwh"] + (internal_charge - internal_discharge) * hours
    effective_capacity = battery["capacity_kwh"] * soh
    cabinet_ambient = 0.67 * 21 + 0.33 * environment.ambient_c
    battery_ratio = min(3.0, (internal_discharge + internal_charge) / battery["max_kw"])
    inverter_ratio = min(3.0, (dispatch.discharge_kw + dispatch.charge_kw) / inverter["max_kw"])
    generator_ratio = dispatch.generator_kw / generator["max_kw"] if generator["max_kw"] else 0.0
    running = dispatch.generator_kw > 1e-9
    return {
        "timestamp": (_time(state) + timedelta(minutes=minutes)).isoformat(),
        "energy_kwh": _bounded(internal_energy, 0.0, effective_capacity),
        "soh": soh,
        "fuel_l": max(0.0, state["fuel_l"] - dispatch.fuel_l),
        "runtime_h": state["runtime_h"] + (hours if running else 0),
        "throughput_kwh": state["throughput_kwh"] + throughput,
        "battery_temp_c": _temperature(state["battery_temp_c"], cabinet_ambient + 28 * battery_ratio ** 2, hours, 1.2),
        "inverter_temp_c": _temperature(state["inverter_temp_c"], cabinet_ambient + 45 * inverter_ratio, hours, 0.54),
        "generator_temp_c": _temperature(
            state["generator_temp_c"], 59 + 37 * generator_ratio if running else environment.ambient_c, hours, 0.34,
        ),
    }


def _interval(config, state, scenario, optimized, minutes):
    environment = _environment(config, state, scenario)
    dispatch = _dispatch(config, state, environment, scenario, optimized, minutes / 60)
    return _advance_state(config, state, environment, dispatch, minutes), environment, dispatch


def _load_status(config, environment, dispatch):
    return [
        {
            "id": load["id"], "name": load["name"], "service": load["service"], "priority": load["priority"],
            "demand_kw": demand, "served_kw": served, "online": served + 1e-8 >= demand,
        }
        for load, demand, served in zip(config["loads"], environment.demand, dispatch.served)
    ]


def _alarms(config, state, scenario, environment, dispatch, loads):
    alarms = []

    def add(code, severity, title, detail):
        alarms.append({"code": code, "severity": severity, "title": title, "detail": detail})

    if environment.scheduled_outage:
        add("scheduled-outage", "warning", "Планове відключення", "Активний інтервал графіка мережі.")
    if scenario == "blackout":
        add("grid-loss", "critical", "Мережа відсутня", "Шина живиться доступними резервними джерелами.")
    if 0 < environment.grid_voltage_v < 200:
        add("voltage-sag", "critical", "Просідання напруги",
            f"На вводі {environment.grid_voltage_v:.0f} В. Автоматика ізолювала мережевий ввід у симуляції.")
    if scenario == "overload":
        add("overload", "warning", "Перевантаження вводу",
            f"Попит становить {sum(environment.demand):.1f} кВт при ліміті вводу {environment.grid_cap_kw:.1f} кВт.")
    critical = [load["name"] for load in loads if load["priority"] == 1 and not load["online"]]
    if critical:
        add("critical-load-loss", "critical", "Дефіцит критичного живлення", ", ".join(critical))
    soc = _soc(config, state)
    if soc < 20:
        add("battery-low", "warning", "Низький заряд батареї", f"Залишок заряду {soc:.1f}%.")
    generator = config["generator"]
    if generator["max_kw"] > 0 and generator["tank_l"] > 0 and state["fuel_l"] < generator["tank_l"] * 0.22:
        add("fuel-low", "warning", "Низький запас пального", f"У баку {state['fuel_l']:.1f} л.")
    if state["battery_temp_c"] >= 45:
        add("battery-hot", "critical", "Перегрів батареї", "Симульоване теплове обмеження знижує доступну потужність.")
    return alarms


def _recommendations(scenario, optimized, environment, battery_pct, anomalies, loads):
    actions = []

    def add(title, detail):
        actions.append({"title": title, "detail": detail})

    if environment.grid_cap_kw == 0 or scenario == "overload":
        if not optimized:
            add("Увімкніть пріоритезацію", "Підтвердьте оптимізацію, щоб залишити резерв для споживачів першого пріоритету.")
        shed = [load["name"] for load in loads if not load["online"] and load["priority"] != 1]
        if shed:
            add("Відкладіть некритичне споживання", "Зменште запит на резерв від таких груп: " + ", ".join(shed) + ".")
        add("Перевірте запас автономності", "Порівняйте дві стратегії в обраному сценарії перед наступною зміною режиму.")
    codes = {alarm["code"] for alarm in anomalies}
    if "fuel-low" in codes:
        add("Заплануйте поповнення пального", "Зафіксуйте потребу й відповідального у журналі обслуговування.")
    if "battery-hot" in codes:
        add("Заплануйте огляд батареї", "Перевірте журнал температури й створіть завдання для обслуговування.")
    if "critical-load-loss" in codes:
        add("Перевірте стан критичних послуг", "Перегляньте водопостачання, тепло й зв’язок на сторінці мешканців.")
    if not actions and battery_pct < 90:
        add("Збережіть заряд резерву", "Поки мережа доступна, стежте за відновленням заряду батареї перед піком споживання.")
    return actions


def _soc(config, state):
    return 100 * state["energy_kwh"] / (config["battery"]["capacity_kwh"] * state["soh"])


def _ac_current(kw, voltage):
    return 1000 * kw / (voltage * POWER_FACTOR) if voltage else 0.0


def _telemetry(config, state, scenario, optimized, environment, dispatch):
    loads = _load_status(config, environment, dispatch)
    served = sum(dispatch.served)
    battery_power = dispatch.discharge_kw - dispatch.charge_kw
    soc = _soc(config, state)
    soh = 100 * state["soh"]
    battery_temp = state["battery_temp_c"]
    dc_voltage = config["battery"]["voltage_v"] * (0.92 + 0.16 * soc / 100)
    bus_voltage = (
        environment.grid_voltage_v if environment.grid_cap_kw > 0
        else NOMINAL_V if served > 1e-9 or dispatch.pv_kw > 1e-9 else 0.0
    )
    efficiency = config["inverter"]["efficiency"]
    battery_dc_kw = dispatch.discharge_kw / efficiency - dispatch.charge_kw * efficiency
    inverter_kw = abs(battery_power)
    anomalies = _alarms(config, state, scenario, environment, dispatch, loads)
    return {
        "timestamp": state["timestamp"],
        "demand_kw": sum(environment.demand),
        "served_kw": served,
        "grid_kw": dispatch.grid_kw,
        "solar_kw": dispatch.pv_kw,
        "battery_kw": battery_power,
        "generator_kw": dispatch.generator_kw,
        "soc_pct": soc,
        "soh_pct": soh,
        "fuel_l": state["fuel_l"],
        "runtime_h": state["runtime_h"],
        "voltage_v": bus_voltage,
        "grid_voltage_v": environment.grid_voltage_v,
        "current_a": _ac_current(served, bus_voltage),
        "temp_c": battery_temp,
        "weather": {"temp_c": environment.ambient_c, "cloud_pct": environment.cloud * 100},
        "loads": loads,
        "anomalies": anomalies,
        "recommendations": _recommendations(scenario, optimized, environment, soc, anomalies, loads),
        "equipment": {
            "grid": {
                "status": "online" if environment.grid_cap_kw else "limited",
                "power_kw": dispatch.grid_kw, "voltage_v": environment.grid_voltage_v,
                "current_a": _ac_current(dispatch.grid_kw, environment.grid_voltage_v),
            },
            "battery": {
                "status": "limited" if battery_temp >= 45 else "online" if abs(battery_power) > 1e-8 else "standby",
                "power_kw": battery_power, "voltage_v": dc_voltage, "current_a": 1000 * battery_dc_kw / dc_voltage,
                "temp_c": battery_temp, "soc_pct": soc, "soh_pct": soh, "energy_kwh": state["energy_kwh"],
                "throughput_kwh": state["throughput_kwh"],
            },
            "inverter": {
                "status": "online" if inverter_kw > 1e-8 else "standby", "power_kw": inverter_kw,
                "voltage_v": bus_voltage, "current_a": _ac_current(inverter_kw, bus_voltage),
                "temp_c": state["inverter_temp_c"], "efficiency": efficiency,
            },
            "generator": {
                "status": "online" if dispatch.generator_kw > 1e-8 else "standby",
                "power_kw": dispatch.generator_kw, "voltage_v": bus_voltage if dispatch.generator_kw > 1e-8 else 0,
                "current_a": _ac_current(dispatch.generator_kw, bus_voltage), "temp_c": state["generator_temp_c"],
                "fuel_l": state["fuel_l"], "runtime_h": state["runtime_h"],
            },
            "solar": {
                "status": "online" if dispatch.pv_kw > 1e-8 else "standby",
                "power_kw": dispatch.pv_kw, "voltage_v": bus_voltage if dispatch.pv_kw > 1e-8 else 0,
                "current_a": _ac_current(dispatch.pv_kw, bus_voltage), "temp_c": environment.cell_c,
                "available_kw": environment.solar_available_kw,
            },
        },
        "scheduled_outage": environment.scheduled_outage,
    }


def sample(config, state, scenario="normal", optimized=False):
    """Project the next interval's powers at the current inventory, with no state change."""
    environment = _environment(config, state, scenario)
    dispatch = _dispatch(config, state, environment, scenario, optimized, STEP_MINUTES / 60)
    return _telemetry(config, state, scenario, optimized, environment, dispatch)


def step(config, state, scenario="normal", optimized=False, minutes=STEP_MINUTES):
    """Advance one held-power interval and report its power and ending inventory."""
    if minutes <= 0:
        raise ValueError("minutes must be positive")
    next_state, environment, dispatch = _interval(config, state, scenario, optimized, minutes)
    return next_state, _telemetry(config, next_state, scenario, optimized, environment, dispatch)


def _critical_power(indices, environment, dispatch):
    return sum(environment.demand[index] for index in indices), sum(dispatch.served[index] for index in indices)


def _projection(config, initial_state, scenario, optimized, horizon_hours, capture_series):
    state = initial_state
    horizon_minutes = horizon_hours * 60
    indices = [index for index, load in enumerate(config["loads"]) if load["priority"] == 1]
    uninterrupted = bool(indices)
    critical_minutes = 0.0
    unserved = 0.0
    minimum_soc = _soc(config, initial_state)
    initial_env = _environment(config, state, scenario)
    initial_dispatch = _dispatch(config, state, initial_env, scenario, optimized, STEP_MINUTES / 60)
    demand, delivered = _critical_power(indices, initial_env, initial_dispatch)
    series = [(0.0, minimum_soc, 100 * delivered / demand if demand else 0.0)]
    elapsed = 0.0
    while elapsed < horizon_minutes - 1e-8:
        minutes = min(STEP_MINUTES, horizon_minutes - elapsed)
        state, environment, dispatch = _interval(config, state, scenario, optimized, minutes)
        demand, delivered = _critical_power(indices, environment, dispatch)
        deficit = max(0.0, demand - delivered)
        unserved += deficit * minutes / 60
        uninterrupted = uninterrupted and deficit < 1e-8
        if uninterrupted:
            critical_minutes += minutes
        elapsed += minutes
        soc = _soc(config, state)
        minimum_soc = min(soc, minimum_soc)
        if capture_series and (elapsed % 60 < 1e-8 or elapsed >= horizon_minutes - 1e-8):
            series.append((elapsed / 60, soc, 100 * delivered / demand if demand else 0.0))

    outcome = {
        "critical_hours": critical_minutes / 60,
        "fuel_l": initial_state["fuel_l"] - state["fuel_l"],
        "max_dod_pct": 100 - minimum_soc,
        "unserved_critical_kwh": unserved,
        "min_soc_pct": minimum_soc,
        "ending_soc_pct": _soc(config, state),
        "runtime_h": state["runtime_h"] - initial_state["runtime_h"],
    }
    return outcome, series


def _next_outage(config, state):
    if not config.get("outages"):
        return None
    now = _time(state)
    for offset in range(0, 48 * 60, STEP_MINUTES):
        date = now + timedelta(minutes=offset)
        local = date.astimezone(LOCAL_TIME)
        hour = local.hour + local.minute / 60 + local.second / 3600
        if _outage_at(config["outages"], hour):
            return date
    return None


def forecast(config, state, scenario, optimized):
    backup_scenario = "blackout" if scenario == "normal" else scenario
    backup, _ = _projection(config, state, backup_scenario, optimized, FORECAST_HOURS, False)
    active = backup if backup_scenario == scenario else _projection(
        config, state, scenario, optimized, FORECAST_HOURS, False,
    )[0]
    next_outage = _next_outage(config, state)
    scheduled_autonomy = None
    if scenario == "normal" and next_outage is not None:
        projected_state = state
        while _time(projected_state) < next_outage:
            projected_state, _, _ = _interval(config, projected_state, scenario, optimized, STEP_MINUTES)
        scheduled = backup if projected_state is state else _projection(
            config, projected_state, "blackout", optimized, FORECAST_HOURS, False,
        )[0]
        scheduled_autonomy = scheduled["critical_hours"]
    return {
        "autonomy_hours": backup["critical_hours"], "horizon_hours": FORECAST_HOURS,
        "forecast_limited": backup["critical_hours"] >= FORECAST_HOURS,
        "scenario_critical_hours": active["critical_hours"],
        "scenario_unserved_critical_kwh": active["unserved_critical_kwh"],
        "next_outage_at": next_outage.isoformat() if next_outage else None,
        "scheduled_autonomy_hours": scheduled_autonomy,
    }


def compare(config, state, scenario="blackout", horizon_hours=24):
    """Run two dispatch policies from the exact same timestamp and inventories."""
    with_seac, with_series = _projection(config, state, scenario, True, horizon_hours, True)
    without_seac, without_series = _projection(config, state, scenario, False, horizon_hours, True)
    return {
        "scenario": scenario, "horizon_hours": horizon_hours, "started_at": state["timestamp"],
        "with_seac": with_seac, "without_seac": without_seac,
        "series": [
            {"hour": hour, "with_soc": optimized_soc, "without_soc": baseline_soc,
             "with_critical": optimized_critical, "without_critical": baseline_critical}
            for (hour, optimized_soc, optimized_critical), (_, baseline_soc, baseline_critical)
            in zip(with_series, without_series)
        ],
    }
