export type Scenario = 'normal' | 'sag' | 'overload' | 'blackout'
export type Service = 'water' | 'heating' | 'comms' | 'elevator' | 'other'
export type MaintenanceStatus = 'open' | 'in_progress' | 'done'
export type Load = { id: string, name: string, service: Service, priority: number, kw: number }
export type Building = {
  id: string, name: string, address: string,
  battery: { capacity_kwh: number, max_kw: number, initial_soc: number, initial_soh: number, voltage_v: number },
  inverter: { max_kw: number, efficiency: number },
  generator: { max_kw: number, tank_l: number, initial_fuel_l: number, idle_lph: number, l_per_kwh: number },
  solar: { max_kw: number },
  loads: Load[], outages: { start_hour: number, end_hour: number }[],
}
export type Incident = { code: string, severity: string, title: string, detail: string }
export type Telemetry = {
  timestamp: string, demand_kw: number, served_kw: number, grid_kw: number, solar_kw: number,
  battery_kw: number, generator_kw: number, soc_pct: number, soh_pct: number, fuel_l: number,
  runtime_h: number, voltage_v: number, grid_voltage_v: number, current_a: number, temp_c: number,
  weather: { temp_c: number, cloud_pct: number },
  loads: { id: string, name: string, service: Service, priority: number, demand_kw: number, served_kw: number, online: boolean }[],
  anomalies: Incident[], recommendations: { title: string, detail: string }[],
}
export type Live = { building: Building, scenario: Scenario, optimized: boolean, telemetry: Telemetry, forecast: { autonomy_hours: number, horizon_hours: number } }
export type BuildingEvent = { id: string | number, timestamp: string, severity: string, title: string, detail: string, acknowledged: boolean }
export type Task = { id: string | number, equipment: string, title: string, note: string, timestamp: string, status: MaintenanceStatus }
export type Resident = { name: string, address: string, timestamp: string, autonomy_hours: number, forecast_limited?: boolean, services: { service: Service, online: boolean }[], scenario: Scenario }
export type Study = {
  horizon_hours: number, started_at: string, with_seac: Outcome, without_seac: Outcome,
  series: { hour: number, with_soc: number, without_soc: number, with_critical: number, without_critical: number }[],
}
type Outcome = { critical_hours: number, fuel_l: number, max_dod_pct: number, unserved_critical_kwh: number }

export const scenarios: Record<Scenario, string> = {
  normal: 'Штатна робота', sag: 'Просадка напруги', overload: 'Перевантаження', blackout: 'Тривалий блекаут',
}
export const services: Record<Service, string> = {
  water: 'Водопостачання', heating: 'Опалення', comms: 'Зв’язок', elevator: 'Ліфти', other: 'Інші споживачі',
}
export const taskStatuses: Record<MaintenanceStatus, string> = {
  open: 'Заплановано', in_progress: 'У роботі', done: 'Виконано',
}

export const base = (building: string) => '/api/buildings/' + encodeURIComponent(building)

export async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const result = await fetch(path, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } }) })
  if (!result.ok) {
    const payload = await result.json().catch(() => null)
    let detail = ''
    if (Array.isArray(payload?.detail)) {
      detail = payload.detail.map((issue: { loc?: string[], msg: string }) => (issue.loc ?? []).slice(1).join(' → ') + ' — ' + issue.msg).join(' · ')
    } else if (typeof payload?.detail === 'string') {
      detail = payload.detail
    }
    throw new Error(detail || 'Запит завершився помилкою (' + result.status + ').')
  }
  return result.status === 204 ? undefined as T : result.json()
}
