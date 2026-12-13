import { useId, useState } from 'react'
import { Activity, ArrowDown, ArrowUp, BatteryCharging, Cable, Check, CloudSun, Clock3, Gauge, Info, Power, RadioTower, Sun, TriangleAlert, Workflow, Zap, type LucideIcon } from 'lucide-react'
import type { BuildingEvent, Incident, Live, Telemetry } from './api'
import { Duration, Graph, Panel, TextLink, dateTime, number, time } from './ui'
import './dashboard.css'

type EquipmentKey = 'grid' | 'solar' | 'battery' | 'generator' | 'inverter'
type NodeKey = EquipmentKey | 'bus' | 'loads'
type EquipmentReading = { status?: string, power_kw?: number, voltage_v?: number, current_a?: number, temp_c?: number }
type ExtendedTelemetry = Telemetry & {
  equipment?: Partial<Record<EquipmentKey, EquipmentReading>>
  scheduled_outage?: boolean
}

type DashboardProps = {
  live: Live
  history: Telemetry[]
  events: BuildingEvent[]
  openEvents: () => void
  acknowledge: (id: string | number) => Promise<void>
}

const EPSILON = 0.001

const nodes: { key: NodeKey, label: string, kind: string, icon: LucideIcon }[] = [
  { key: 'grid', label: 'Зовнішня мережа', kind: 'AC', icon: RadioTower },
  { key: 'solar', label: 'Сонячні панелі', kind: 'PV / AC', icon: Sun },
  { key: 'battery', label: 'Акумулятор', kind: 'DC', icon: BatteryCharging },
  { key: 'generator', label: 'Генератор', kind: 'AC', icon: Power },
  { key: 'inverter', label: 'Інвертор', kind: 'DC / AC', icon: Activity },
  { key: 'bus', label: 'Шина живлення', kind: 'AC', icon: Cable },
  { key: 'loads', label: 'Споживачі', kind: 'AC', icon: Workflow },
]

const powerUnits = 'кВт'
const chartRanges = [
  { label: '1 год', samples: 12 },
  { label: '4 год', samples: 48 },
  { label: '8 год', samples: 96 },
]
const seriesByMode = {
  power: {
    unit: 'кВт',
    series: [
      { key: 'served_kw', label: 'Споживання', color: '#183b48' },
      { key: 'grid_kw', label: 'Мережа', color: '#4077bd' },
      { key: 'solar_kw', label: 'Сонце', color: '#c2791e' },
      { key: 'battery_kw', label: 'Батарея', color: '#08796c' },
      { key: 'generator_kw', label: 'Генератор', color: '#7c5fa6' },
    ],
  },
  battery: {
    unit: '%',
    series: [
      { key: 'soc_pct', label: 'Заряд (SoC)', color: '#08796c' },
      { key: 'soh_pct', label: 'Стан (SoH)', color: '#4077bd' },
    ],
  },
  voltage: {
    unit: 'В',
    series: [
      { key: 'grid_voltage_v', label: 'Зовнішня мережа', color: '#4077bd' },
      { key: 'voltage_v', label: 'Шина живлення', color: '#08796c' },
    ],
  },
} as const

function percent(value: number) {
  return Math.min(100, Math.max(0, value))
}

function Kpis({ live }: { live: Live }) {
  const { telemetry, forecast, building } = live
  const online = telemetry.loads.filter(load => load.online).length
  const fuelPct = building.generator.tank_l === 0 ? 0 : telemetry.fuel_l / building.generator.tank_l * 100
  const deficit = telemetry.demand_kw - telemetry.served_kw
  const batteryLow = telemetry.anomalies.some(item => item.code === 'battery-low')
  const fuelLow = telemetry.anomalies.some(item => item.code === 'fuel-low')
  return <section aria-label="Поточні показники" className="seac-kpis">
    <article className="seac-kpi seac-kpi-primary">
      <div className="seac-kpi-heading"><span>Автономність</span><Clock3 size={17} /></div>
      <p className="seac-kpi-value">
        {forecast.autonomy_hours >= forecast.horizon_hours && '≥ '}
        <Duration hours={forecast.autonomy_hours}/>
      </p>
      <div className="seac-kpi-foot">Прогноз для критичних споживачів</div>
    </article>
    <article className={'seac-kpi' + (batteryLow ? ' seac-kpi-warning' : '')}>
      <div className="seac-kpi-heading"><span>Заряд батареї</span><BatteryCharging size={18} /></div>
      <p className="seac-kpi-value">{number(telemetry.soc_pct)}<small> %</small></p>
      <div className="seac-kpi-foot"><span className="seac-mini-meter" aria-hidden="true"><i style={{width: percent(telemetry.soc_pct) + '%'}}/></span><span>SoH {number(telemetry.soh_pct)}%</span></div>
    </article>
    <article className={'seac-kpi' + (deficit > EPSILON ? ' seac-kpi-warning' : '')}>
      <div className="seac-kpi-heading"><span>Поточне навантаження</span><Zap size={17} /></div>
      <p className="seac-kpi-value">{number(telemetry.served_kw)}<small> кВт</small></p>
      <div className="seac-kpi-foot">{deficit > EPSILON
        ? <>Дефіцит <strong>{number(deficit)} кВт</strong></>
        : <>Під живленням <strong>{online} / {telemetry.loads.length}</strong></>}</div>
    </article>
    <article className={'seac-kpi' + (fuelLow ? ' seac-kpi-warning' : '')}>
      <div className="seac-kpi-heading"><span>Запас пального</span><Gauge size={18} /></div>
      <p className="seac-kpi-value">{number(telemetry.fuel_l)}<small> л</small></p>
      <div className="seac-kpi-foot"><span className="seac-mini-meter seac-mini-meter-fuel" aria-hidden="true"><i style={{width: percent(fuelPct) + '%'}}/></span><span>бак {number(building.generator.tank_l)} л</span></div>
    </article>
  </section>
}

function Diagram({ live }: { live: Live }) {
  const [focus, setFocus] = useState<NodeKey>('bus')
  const telemetry: ExtendedTelemetry = live.telemetry
  const gridFlow = telemetry.grid_kw > EPSILON
  const inverterFlow = Math.abs(telemetry.battery_kw) > EPSILON
  const busFlow = telemetry.served_kw > EPSILON
  const loads = telemetry.loads
  const powered = loads.filter(load => load.online).length
  const inletIsolated = telemetry.grid_voltage_v < 200

  const svgId = useId()
  const flows = [
    { path: 'M 193 35 H 541 V 90', compact: 'M 146 33 H 173 V 143 H 195', key: 'grid', active: gridFlow },
    { path: 'M 193 100 H 220 V 66 H 497 V 90', compact: 'M 343 33 H 352 V 143 H 343', key: 'sun', active: telemetry.solar_kw > EPSILON },
    { path: 'M 193 166 H 249 V 133 H 280', compact: 'M 80 117 V 132', key: 'battery', active: inverterFlow, reverse: telemetry.battery_kw < 0 },
    { path: 'M 193 231 H 541 V 177', compact: 'M 269 117 V 132', key: 'generator', active: telemetry.generator_kw > EPSILON },
    { path: 'M 430 133 H 471', compact: 'M 146 156 H 195', key: 'inverter', active: inverterFlow, reverse: telemetry.battery_kw < 0 },
    { path: 'M 611 133 H 663', compact: 'M 269 180 V 194', key: 'load', active: busFlow },
  ]

  const readings: Record<NodeKey, string> = {
    grid: number(telemetry.grid_kw) + ' кВт',
    solar: number(telemetry.solar_kw) + ' кВт',
    battery: number(Math.abs(telemetry.battery_kw)) + ' кВт',
    generator: number(telemetry.generator_kw) + ' кВт',
    inverter: number(Math.abs(telemetry.equipment?.inverter?.power_kw ?? telemetry.battery_kw)) + ' кВт',
    bus: number(telemetry.voltage_v) + ' В',
    loads: powered + ' / ' + loads.length + ' активні',
  }
  const active: Record<NodeKey, boolean> = {
    grid: gridFlow, solar: telemetry.solar_kw > EPSILON,
    battery: inverterFlow, generator: telemetry.generator_kw > EPSILON,
    inverter: inverterFlow, bus: busFlow, loads: busFlow,
  }
  const batteryAction = telemetry.battery_kw < -EPSILON ? 'Заряджається' : telemetry.battery_kw > EPSILON ? 'Розряджається' : 'Очікування'
  const voltage = telemetry.grid_voltage_v
  const details: Record<NodeKey, [string, string][]> = {
    grid: [['Напруга', number(voltage) + ' В'], ['Потужність', readings.grid], ['Стан', voltage === 0 ? 'Відключено' : voltage < 200 ? 'Просідання напруги' : 'Напруга на вході']],
    solar: [['Генерація', readings.solar], ['Номінал', number(live.building.solar.max_kw) + ' кВт'], ['Хмарність', number(telemetry.weather.cloud_pct) + '%']],
    battery: [['Стан', batteryAction], ['Заряд', number(telemetry.soc_pct) + '%'], ['Температура', number(telemetry.temp_c) + ' °C']],
    generator: [['Потужність', readings.generator], ['Запас пального', number(telemetry.fuel_l) + ' л'], ['Моточасів', number(telemetry.runtime_h) + ' год']],
    inverter: [['Потужність', readings.inverter], ['Максимум', number(live.building.inverter.max_kw) + ' кВт'], ['ККД', number(live.building.inverter.efficiency * 100) + '%']],
    bus: [['Напруга', readings.bus], ['Струм', number(telemetry.current_a) + ' А'], ['Навантаження', number(telemetry.served_kw) + ' кВт']],
    loads: [['Під живленням', powered + ' / ' + loads.length], ['Живлення подано', number(telemetry.served_kw) + ' кВт'], ['Попит', number(telemetry.demand_kw) + ' кВт']],
  }
  const equipment = focus in (telemetry.equipment ?? {}) ? telemetry.equipment?.[focus as EquipmentKey] : undefined
  const selected = nodes.find(node => node.key === focus)
  const activeNode = selected?.icon ?? Info
  const SelectedIcon = activeNode

  return <Panel
    className="seac-topology"
    title="Енергетична топологія"
    subtitle="Потік потужності та стан обладнання"
    action={<div className={'seac-inlet-status' + (inletIsolated ? ' seac-inlet-warning' : '')}>
      <span/>{inletIsolated ? 'Мережевий ввід ізольовано' : 'Мережевий ввід доступний'}
    </div>}>
    <div className="seac-diagram">
      {(['path', 'compact'] as const).map(layout => {
        const marker = svgId + '-' + layout
        const compact = layout === 'compact'
        return <svg key={layout} className={'seac-wires' + (compact ? ' seac-wires-compact' : '')}
          viewBox={compact ? '0 0 360 251' : '0 0 840 266'} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <marker id={marker} markerWidth="5" markerHeight="5" refX="4" refY="2.5" orient="auto-start-reverse" markerUnits="userSpaceOnUse">
            <path d="M 0 0 L 5 2.5 L 0 5 Z" fill="#82ebcc"/>
          </marker>
        </defs>
        {flows.map(flow => <g key={flow.key}>
          <path d={flow[layout]} className={flow.active ? 'seac-wire seac-wire-live' : 'seac-wire'} />
          {flow.active && <path d={flow[layout]} className={'seac-wire-pulse' + (flow.reverse ? ' seac-wire-reverse' : '')}
            markerStart={flow.reverse ? 'url(#' + marker + ')' : undefined}
            markerEnd={flow.reverse ? undefined : 'url(#' + marker + ')'}/>}
        </g>)}
        </svg>
      })}
      {nodes.map(({ key, label, icon: Icon, kind }) => <button type="button" key={key}
        onClick={() => setFocus(key)} aria-pressed={focus === key}
        className={'seac-node seac-node-' + key + (active[key] ? ' seac-node-active' : '') + (key === 'grid' && inletIsolated ? ' seac-node-warning' : '')}>
        <span className="seac-node-icon"><Icon size={17}/></span>
        <span className="seac-node-text"><strong>{label}</strong><span className="mono">{readings[key]}</span></span>
        {key === 'battery' && active.battery
          ? <span title={batteryAction} className="seac-node-kind">{telemetry.battery_kw < 0 ? <ArrowDown size={14}/> : <ArrowUp size={14}/>}</span>
          : <span className="seac-node-kind">{kind}</span>}
      </button>)}
    </div>
    <div className="seac-schematic-note">
      <span className="seac-diagram-legend"><i/> Активний потік</span>
      <span>Оберіть вузол для перегляду вимірів</span>
    </div>
    <div className="seac-node-details">
      <div className="seac-selected-name"><SelectedIcon size={16}/><span>{selected?.label}</span></div>
      <dl>{details[focus].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        {equipment && equipment.current_a != null && <div><dt>Струм</dt><dd>{number(equipment.current_a)} А</dd></div>}
        {equipment && equipment.voltage_v != null && focus !== 'grid' && <div><dt>Напруга</dt><dd>{number(equipment.voltage_v)} В</dd></div>}
        {equipment && equipment.temp_c != null && focus !== 'battery' && <div><dt>Температура</dt><dd>{number(equipment.temp_c)} °C</dd></div>}
      </dl>
    </div>
    {focus === 'loads' && <ul className="seac-load-inspect">{loads.map(load => <li key={load.id}>
      <span className={load.online ? 'seac-kpi-dot' : 'seac-kpi-dot seac-kpi-dot-off'}/><span>{load.name}</span>
      <span>P{load.priority} · {number(load.served_kw)} / {number(load.demand_kw)} {powerUnits}</span>
    </li>)}</ul>}
  </Panel>
}

function EventPanel({ events, openEvents, acknowledge, incidents }: Pick<DashboardProps, 'events' | 'openEvents' | 'acknowledge'> & { incidents: Incident[] }) {
  const [pending, setPending] = useState<string | number | null>(null)
  const [error, setError] = useState('')
  const latest = events.slice(0, 4)
  const unread = events.filter(row => !row.acknowledged && row.severity !== 'info').length
  const current = incidents.find(row => row.severity === 'critical') ?? incidents[0]
  async function confirmEvent(id: string | number) {
    setError('')
    setPending(id)
    try { await acknowledge(id) } catch (error) {
      setError(error instanceof Error ? error.message : 'Не вдалося підтвердити подію.')
    } finally { setPending(null) }
  }

  return <Panel className="seac-events-panel" title="Останні події"
    action={unread > 0 ? <span className="seac-alert-counter" title="Непідтверджені сповіщення">{unread}</span> : undefined}>
    <div className={'seac-condition' + (current ? ' seac-condition-' + current.severity : '')}>
      <span className="seac-condition-icon">{current ? <TriangleAlert size={16}/> : <Check size={16}/>}</span>
      <div><strong>{current?.title ?? 'Без активних відхилень'}</strong>{current && <p>{current.detail}</p>}</div>
      {incidents.length > 1 && <span className="seac-condition-count" title="Кількість інших активних відхилень">+{incidents.length - 1}</span>}
    </div>
    {latest.length > 0 &&
      <ol className="seac-event-items">{latest.map(event => {
        const inform = event.severity === 'info'
        const critical = ['critical', 'error'].includes(event.severity)
        const Icon = inform ? Info : TriangleAlert
        return <li key={event.id} className={critical ? 'seac-event-critical' : inform ? 'seac-event-info' : 'seac-event-warning'}>
          <span className="seac-event-icon"><Icon size={15}/></span>
          <div className="seac-event-content">
            <div className="seac-event-title"><strong>{event.title}</strong><time dateTime={event.timestamp}>{time(event.timestamp)}</time></div>
            <p>{event.detail}</p>
            {!inform && !event.acknowledged && <button type="button" className="seac-ack" disabled={pending != null} onClick={() => void confirmEvent(event.id)}>{pending === event.id ? 'Збереження…' : 'Підтвердити'}</button>}
          </div>
        </li>
      })}</ol>}
    {error && <p role="alert" className="seac-events-error">{error}</p>}
    <footer className="seac-event-footer"><TextLink onClick={openEvents}>Журнал подій</TextLink></footer>
  </Panel>
}

function HistoryPanel({ snapshot, history }: { snapshot: Telemetry, history: Telemetry[] }) {
  const [mode, setMode] = useState<keyof typeof seriesByMode>('power')
  const [range, setRange] = useState(chartRanges[1].samples)
  const { series, unit } = seriesByMode[mode]
  const records = [...new Map([...history, snapshot].map(sample => [sample.timestamp, sample])).values()]
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp)).slice(-range)
  const points = records.map(row => ({
    label: time(row.timestamp),
    values: Object.fromEntries(series.map(item => [item.key, row[item.key]])),
  }))
  return <Panel className="seac-history" title="Історія телеметрії" subtitle="Вимірювання кожні 5 хвилин симуляції"
    action={<div className="seac-chart-range" aria-label="Період графіка">{chartRanges.map(choice =>
      <button type="button" key={choice.samples} onClick={() => setRange(choice.samples)} aria-pressed={choice.samples === range}>{choice.label}</button>
    )}</div>}>
    <div className="seac-history-body">
      <div className="seac-history-tabs" aria-label="Показники графіка">
        <button type="button" aria-pressed={mode === 'power'} onClick={() => setMode('power')}>Потужність</button>
        <button type="button" aria-pressed={mode === 'battery'} onClick={() => setMode('battery')}>Батарея</button>
        <button type="button" aria-pressed={mode === 'voltage'} onClick={() => setMode('voltage')}>Напруга</button>
        <span>{unit}</span>
      </div>
      <Graph points={points} series={[...series]} unit={unit} domain={mode === 'battery' ? [0, 100] : undefined}/>
    </div>
  </Panel>
}

function Recommendations({ live }: { live: Live }) {
  const telemetry: ExtendedTelemetry = live.telemetry
  const { building } = live
  const weather = telemetry.weather
  const forecast = live.forecast as Live['forecast'] & { next_outage_at?: string | null, scheduled_autonomy_hours?: number | null }
  return <Panel className="seac-recommendations" title="Прогноз та рекомендації"
    action={<CloudSun size={19} aria-hidden="true"/>}>
    <div className="seac-weather">
      <div><span>Температура повітря</span><strong>{number(weather.temp_c)} °C</strong></div>
      <div><span>Хмарність</span><strong>{number(weather.cloud_pct)}%</strong></div>
      <div><span>Горизонт прогнозу</span><strong>{number(forecast.horizon_hours)} год</strong></div>
    </div>
    {building.outages.length > 0 && <div className="seac-outage-block">
      {forecast.next_outage_at && <div className="seac-outage-next"><Clock3 size={15}/><span>{telemetry.scheduled_outage ? 'Планове відключення триває' : 'Найближче відключення'}</span>{!telemetry.scheduled_outage && <strong>{dateTime(forecast.next_outage_at)}</strong>}</div>}
      <div className="seac-outages"><span>Щоденний графік</span><strong>{building.outages.map(outage => `${scheduleHour(outage.start_hour)}–${scheduleHour(outage.end_hour)}`).join(', ')}</strong>
        {forecast.scheduled_autonomy_hours != null && <><span>Автономність на початку відключення</span><strong><Duration hours={forecast.scheduled_autonomy_hours}/></strong></>}
      </div>
    </div>}
    {telemetry.recommendations.length
      ? <ol className="seac-recommendation-list">{telemetry.recommendations.map((item, index) => <li key={item.title}>
        <span aria-hidden="true">{index + 1}</span><div><strong>{item.title}</strong><p>{item.detail}</p></div>
      </li>)}</ol> : <p className="seac-recommendation-empty"><Check size={15}/> Наразі дій з економії не потрібно.</p>}
  </Panel>
}

function scheduleHour(hour: number) {
  const minutes = Math.round(hour * 60)
  return String(Math.floor(minutes / 60)).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0')
}

export default function Dashboard({ live, history, events, openEvents, acknowledge }: DashboardProps) {
  return <div className="seac-dashboard">
    <Kpis live={live}/>
    <div className="seac-overview-grid">
      <Diagram key={live.building.id} live={live}/>
      <aside className="seac-operation-sidebar" aria-label="Події та прогноз">
        <EventPanel events={events} openEvents={openEvents} acknowledge={acknowledge} incidents={live.telemetry.anomalies}/>
        <Recommendations live={live}/>
      </aside>
      <HistoryPanel snapshot={live.telemetry} history={history}/>
    </div>
  </div>
}
