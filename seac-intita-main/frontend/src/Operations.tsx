import { useEffect, useState, type FormEvent } from 'react'
import { Activity, ArrowLeft, ArrowUpRight, BatteryCharging, Bell, Building2, Check, ChevronDown, CircleCheck, Clock3, Droplets, Flame, FlaskConical, MapPin, Pencil, Plus, Radio, SlidersHorizontal, Trash2, Warehouse, Zap } from 'lucide-react'
import { base, request, scenarios, services, taskStatuses, type Building, type BuildingEvent, type Load, type MaintenanceStatus, type Resident, type Scenario, type Study, type Task } from './api'
import { dateTime, Dialog, Duration, Empty, ErrorNotice, Graph, number, Panel } from './ui'
import './operations.css'

const message = (error: unknown) => error instanceof Error ? error.message : 'Сталася помилка.'
const levels: Record<string, string> = { critical: 'Критична', warning: 'Попередження', info: 'Інформація' }

export function Events({ events, acknowledge }: { events: BuildingEvent[], acknowledge: (id: BuildingEvent['id']) => Promise<void> }) {
  const [filter, setFilter] = useState('all')
  const rows = events.filter(event => filter === 'all' || (filter === 'new' ? !event.acknowledged : event.severity === filter))
  return <Panel title="Історія сповіщень" subtitle="Аномалії, відновлення та дії диспетчера" action={<label className="compact-field"><span className="sr-only">Фільтр подій</span><select value={filter} onChange={event => setFilter(event.target.value)}><option value="all">Усі події</option><option value="new">Непідтверджені</option><option value="critical">Критичні</option><option value="warning">Попередження</option></select></label>}>
    {!rows.length ? <Empty>Подій за цим фільтром немає.</Empty> : <div className="table-scroll"><table className="data-table"><thead><tr><th>Час</th><th>Рівень</th><th>Подія</th><th>Стан</th></tr></thead><tbody>
      {rows.map(item => <tr key={item.id}><td className="mono nowrap">{dateTime(item.timestamp)}</td><td><span className={'tag level-' + item.severity}>{levels[item.severity] ?? item.severity}</span></td>
        <td><strong>{item.title}</strong><p>{item.detail}</p></td>
        <td>{item.acknowledged ? <span className="tag status-online"><Check size={14} /> Підтверджено</span> : <button className="button small" onClick={() => void acknowledge(item.id)}>Підтвердити</button>}</td>
      </tr>)}
    </tbody></table></div>}
  </Panel>
}

const equipment: Record<string, string> = { battery: 'Акумулятор', inverter: 'Інвертор', generator: 'Генератор', solar: 'Сонячні панелі', building: 'Система живлення' }

export function Maintenance({ id }: { id: string }) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [editing, setEditing] = useState(false)
  const [failure, setFailure] = useState('')
  const [busy, setBusy] = useState(false)
  const endpoint = base(id) + '/maintenance'
  useEffect(() => {
    let active = true
    void request<Task[]>(endpoint).then(value => { if (active) setTasks(value) }).catch(reason => { if (active) setFailure(message(reason)) })
    return () => { active = false }
  }, [endpoint])

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setFailure('')
    const fields = Object.fromEntries(new FormData(event.currentTarget))
    try {
      const item = await request<Task>(endpoint, 'POST', fields)
      setTasks(current => [item, ...current])
      setEditing(false)
    } catch (reason) { setFailure(message(reason)) }
    finally { setBusy(false) }
  }

  async function update(id: Task['id'], status: MaintenanceStatus) {
    setFailure('')
    try {
      const item = await request<Task>(endpoint + '/' + id, 'PATCH', { status })
      setTasks(current => current.map(task => task.id === item.id ? item : task))
    } catch (reason) { setFailure(message(reason)) }
  }

  return <>
    {!editing && failure && <ErrorNotice message={failure} />}
    <Panel title="Журнал обслуговування" subtitle="Завдання для обладнання поточного об’єкта" action={<button className="button" onClick={() => { setFailure(''); setEditing(true) }}><Plus size={17} /> Додати завдання</button>}>
      {!tasks.length ? <Empty>Завдань з обслуговування ще немає.</Empty> : <div className="table-scroll"><table className="data-table"><thead><tr><th>Завдання</th><th>Обладнання</th><th>Створено</th><th>Статус</th></tr></thead><tbody>
        {tasks.map(task => <tr key={task.id}><td><strong>{task.title}</strong>{task.note && <p>{task.note}</p>}</td><td>{equipment[task.equipment] ?? task.equipment}</td><td className="mono nowrap">{dateTime(task.timestamp)}</td><td>
          <select aria-label={'Статус завдання ' + task.title} value={task.status} onChange={event => void update(task.id, event.target.value as MaintenanceStatus)}>
            {Object.entries(taskStatuses).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select></td></tr>)}
      </tbody></table></div>}
    </Panel>
    {editing && <Dialog title="Додати завдання" onClose={() => setEditing(false)}>
      <form className="form-stack" onSubmit={event => void create(event)}>
        <label className="field">Обладнання<select name="equipment">{Object.entries(equipment).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
        <label className="field">Назва<input name="title" required maxLength={140} /></label>
        <label className="field">Примітка<textarea name="note" rows={3} maxLength={1000} /></label>
        {failure && <ErrorNotice message={failure} />}
        <div className="dialog-actions"><button type="button" className="button" onClick={() => setEditing(false)}>Скасувати</button><button className="button primary" disabled={busy}>Створити завдання</button></div>
      </form>
    </Dialog>}
  </>
}

const standardLoads: Load[] = [
  { id: 'water', name: 'Насоси водопостачання', service: 'water', priority: 1, kw: 4 },
  { id: 'heating', name: 'Тепловий пункт', service: 'heating', priority: 1, kw: 4 },
  { id: 'comms', name: 'Вузол зв’язку', service: 'comms', priority: 1, kw: 1 },
  { id: 'elevator', name: 'Пасажирський ліфт', service: 'elevator', priority: 2, kw: 5 },
]
function blankBuilding(): Building {
  return {
    id: 'object-' + Math.random().toString(36).slice(2, 9), name: '', address: '',
    battery: { capacity_kwh: 50, max_kw: 20, initial_soc: .8, initial_soh: .98, voltage_v: 384 },
    inverter: { max_kw: 26, efficiency: .94 },
    generator: { max_kw: 20, tank_l: 60, initial_fuel_l: 40, idle_lph: .7, l_per_kwh: .28 },
    solar: { max_kw: 10 }, loads: standardLoads, outages: [],
  }
}

type Specs = 'battery' | 'inverter' | 'generator' | 'solar'
type SpecField = { key: string, label: string, min?: number, max?: number, initial?: boolean }
const specGroups: { key: Specs, name: string, fields: SpecField[] }[] = [
  { key: 'battery', name: 'Акумулятор', fields: [
    { key: 'capacity_kwh', label: 'Номінальна ємність, кВт·год', min: .001 },
    { key: 'max_kw', label: 'Гранична потужність DC, кВт', min: .001 },
    { key: 'voltage_v', label: 'Номінальна напруга DC, В', min: .001, max: 1500 },
    { key: 'initial_soc', label: 'Початковий SoC, частка', max: 1, initial: true },
    { key: 'initial_soh', label: 'Початковий SoH, частка', min: .001, max: 1, initial: true },
  ] },
  { key: 'inverter', name: 'Інвертор', fields: [
    { key: 'max_kw', label: 'Гранична потужність AC, кВт', min: .001 },
    { key: 'efficiency', label: 'ККД, частка', min: .001, max: 1 },
  ] },
  { key: 'generator', name: 'Генератор', fields: [
    { key: 'max_kw', label: 'Номінальна потужність, кВт' }, { key: 'tank_l', label: 'Об’єм бака, л' },
    { key: 'initial_fuel_l', label: 'Початковий запас, л', initial: true },
    { key: 'idle_lph', label: 'Витрата холостого ходу, л/год', max: 1000 },
    { key: 'l_per_kwh', label: 'Питома витрата, л/кВт·год', min: .001, max: 100 },
  ] },
  { key: 'solar', name: 'Сонячні панелі', fields: [{ key: 'max_kw', label: 'Пікова потужність, кВт' }] },
]

function BuildingForm({ building, existing, close, saved }: { building: Building, existing: boolean, close: () => void, saved: () => Promise<void> }) {
  const [data, setData] = useState(building)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const save = async (event: FormEvent) => {
    event.preventDefault()
    setError('')
    setBusy(true)
    try {
      const payload = existing ? {
        ...data, generator: { ...data.generator, initial_fuel_l: Math.min(data.generator.initial_fuel_l, data.generator.tank_l) },
      } : data
      await request(existing ? base(building.id) : '/api/buildings', existing ? 'PUT' : 'POST', payload)
      await saved()
      close()
    } catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  const updateLoad = (index: number, changes: Partial<Load>) => setData(current => ({ ...current, loads: current.loads.map((load, slot) => slot === index ? { ...load, ...changes } : load) }))
  return <Dialog title={existing ? 'Редагувати будівлю' : 'Додати будівлю'} onClose={close}><form className="form-stack" onSubmit={event => void save(event)} onInvalid={event => {
    const section = (event.target as HTMLElement).closest('details')
    if (section) section.open = true
  }}>
    <div className="form-grid">
      <label className="field">Назва будівлі<input required value={data.name} maxLength={120} onChange={event => setData({ ...data, name: event.target.value })} /></label>
      <label className="field">Адреса<input required value={data.address} maxLength={200} onChange={event => setData({ ...data, address: event.target.value })} /></label>
    </div>
    {specGroups.map(group => <details className="form-section" key={group.key}><summary>{group.name}<ChevronDown size={16} /></summary><div className="form-grid">
      {group.fields.map(field => <label className="field" key={field.key}>{field.label}<input type="number" min={field.min ?? 0} max={field.max ?? 100000} step="any" required
        disabled={existing && field.initial} value={(data[group.key] as Record<string, number>)[field.key]}
        onChange={event => setData({ ...data, [group.key]: { ...data[group.key], [field.key]: Number(event.target.value) } })} /></label>)}
    </div></details>)}
    {existing && <p className="form-hint">Початкові запаси й стан застосовуються під час створення об’єкта.</p>}
    <details className="form-section"><summary>Споживачі · {data.loads.length}<ChevronDown size={16} /></summary>
      <div className="dynamic-list">
        {data.loads.map((load, index) => <div className="dynamic-row" key={load.id}>
          <label className="field wide">Назва<input required value={load.name} maxLength={120} onChange={event => updateLoad(index, { name: event.target.value })} /></label>
          <label className="field">Послуга<select value={load.service} onChange={event => updateLoad(index, { service: event.target.value as Load['service'] })}>{Object.entries(services).map(([key, name]) => <option key={key} value={key}>{name}</option>)}</select></label>
          <label className="field">Пріоритет<select value={load.priority} onChange={event => updateLoad(index, { priority: Number(event.target.value) })}><option value={1}>1 · Критичний</option><option value={2}>2 · Важливий</option><option value={3}>3 · Гнучкий</option></select></label>
          <label className="field">кВт<input type="number" min=".001" max="100000" step="any" required value={load.kw} onChange={event => updateLoad(index, { kw: Number(event.target.value) })} /></label>
          <button className="icon-button" type="button" aria-label={'Видалити споживача ' + load.name} disabled={data.loads.length === 1} onClick={() => setData({ ...data, loads: data.loads.filter(item => item.id !== load.id) })}><Trash2 size={17} /></button>
        </div>)}
        <button className="button small" type="button" onClick={() => setData({ ...data, loads: [...data.loads, { id: 'load-' + Math.random().toString(36).slice(2, 9), name: '', service: 'other', priority: 3, kw: 1 }] })}><Plus size={16} /> Додати споживача</button>
      </div>
    </details>
    <details className="form-section"><summary>Графік відключень · {data.outages.length}<ChevronDown size={16} /></summary>
      <div className="dynamic-list">
        {data.outages.map((outage, index) => <div className="dynamic-row outage-row" key={index}>
          {(['start_hour', 'end_hour'] as const).map(key => <label className="field" key={key}>{key === 'start_hour' ? 'Початок, год' : 'Кінець, год'}<input required type="number" min="0" max={key === 'start_hour' ? 23.99 : 24} step="any" value={outage[key]} onChange={event => setData({ ...data, outages: data.outages.map((item, slot) => slot === index ? { ...item, [key]: Number(event.target.value) } : item) })} /></label>)}
          <button className="icon-button" type="button" aria-label={'Видалити інтервал ' + (index + 1)} onClick={() => setData({ ...data, outages: data.outages.filter((_, slot) => slot !== index) })}><Trash2 size={17} /></button>
        </div>)}
        <button className="button small" type="button" onClick={() => setData({ ...data, outages: [...data.outages, { start_hour: 17, end_hour: 20 }] })}><Plus size={16} /> Додати інтервал</button>
        <p className="form-hint">Щодня за Києвом. Дробова частина задає хвилини, наприклад 17,5 — це 17:30.</p>
      </div>
    </details>
    {error && <ErrorNotice message={error} />}
    <div className="dialog-actions"><button type="button" className="button" onClick={close}>Скасувати</button><button className="button primary" disabled={busy}>{busy ? 'Зберігаємо…' : 'Зберегти будівлю'}</button></div>
  </form></Dialog>
}

export function Registry({ buildings, onUpdate, onSelect }: { buildings: Building[], onUpdate: () => Promise<void>, onSelect: (id: string) => void }) {
  const [editor, setEditor] = useState<{ value: Building, existing: boolean } | null>(null)
  const [deleting, setDeleting] = useState<Building | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const remove = async (id: string) => {
    setBusy(true)
    setError('')
    try { await request(base(id), 'DELETE'); setDeleting(null); await onUpdate() }
    catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  return <>
    {!deleting && error && <ErrorNotice message={error} />}
    <Panel title="Будівлі та обладнання" subtitle="Номінали, пріоритети і планові відключення" action={<button className="button primary" onClick={() => setEditor({ value: blankBuilding(), existing: false })}><Plus size={17} /> Додати будівлю</button>}>
      {!buildings.length ? <Empty>Додайте першу будівлю.</Empty> : <div className="registry-list">
        {buildings.map(item => <div className="registry-entry" key={item.id}>
          <div className="registry-name"><span className="metric-icon"><Building2 size={20} /></span><div><strong>{item.name}</strong><p>{item.address}</p></div></div>
          <dl className="registry-spec"><div><dt>АКБ</dt><dd>{number(item.battery.capacity_kwh)} кВт·год</dd></div><div><dt>Сонце</dt><dd>{number(item.solar.max_kw)} кВт</dd></div><div><dt>Споживачі</dt><dd>{item.loads.length}</dd></div></dl>
          <div className="row-buttons"><button className="icon-button" aria-label={'Вибрати ' + item.name} onClick={() => onSelect(item.id)}><ArrowUpRight size={19} /></button><button className="icon-button" aria-label={'Редагувати ' + item.name} onClick={() => setEditor({ value: item, existing: true })}><Pencil size={17} /></button><button className="icon-button" aria-label={'Видалити ' + item.name} onClick={() => { setError(''); setDeleting(item) }}><Trash2 size={17} /></button></div>
        </div>)}
      </div>}
    </Panel>
    {editor && <BuildingForm building={editor.value} existing={editor.existing} close={() => setEditor(null)} saved={onUpdate} />}
    {deleting && <Dialog title="Видалити будівлю" onClose={() => setDeleting(null)}><p className="dialog-copy">Історію, події та записи обслуговування об’єкта «{deleting.name}» буде видалено.</p>
      {error && <ErrorNotice message={error} />}
      <div className="dialog-actions"><button className="button" onClick={() => setDeleting(null)}>Скасувати</button><button className="button danger" disabled={busy} onClick={() => void remove(deleting.id)}>Видалити будівлю</button></div>
    </Dialog>}
  </>
}

const pairedSeries = [{ key: 'seac', label: 'З SEAC', color: '#08796c' }, { key: 'baseline', label: 'Без SEAC', color: '#ae5c29' }]
const experimentMetrics = [
  { key: 'critical_hours', label: 'Безперервне живлення критичних споживачів', unit: 'год', greaterIsBetter: true },
  { key: 'fuel_l', label: 'Витрачено пального', unit: 'л', greaterIsBetter: false },
  { key: 'max_dod_pct', label: 'Максимальна глибина розряду', unit: '%', diffUnit: 'в.п.', greaterIsBetter: false },
  { key: 'unserved_critical_kwh', label: 'Недопоставка енергії критичним споживачам', unit: 'кВт·год', greaterIsBetter: false },
] as const

function difference(value: number) {
  const rounded = Math.round(value * 10) / 10
  return (rounded > 0 ? '+' : rounded < 0 ? '−' : '') + number(Math.abs(rounded))
}

function ComparisonResult({ result, scenario }: { result: Study, scenario: Scenario }) {
  const optimization = result.with_seac.critical_hours
  const baseline = result.without_seac.critical_hours
  const gain = optimization - baseline
  const changed = Math.abs(gain) > 1e-6
  return <>
    <section className="study-result" aria-labelledby="study-result-title">
      <header className="study-result-heading">
        <div><h2 id="study-result-title">Результати порівняння</h2><p>{scenarios[scenario]} <span aria-hidden="true">·</span> {result.horizon_hours} год</p></div>
        <span className="study-snapshot mono"><Clock3 size={14} aria-hidden="true" /> Знімок {dateTime(result.started_at)}</span>
      </header>
      <div className="study-outcome">
        <div className="study-lead">
          <h3>Автономність критичних споживачів</h3>
          <p><strong className="mono">{changed ? difference(gain) + ' год' : 'Однакова'}</strong>
            {changed && <span>{gain > 0 ? 'довше з SEAC' : 'коротше з SEAC'}</span>}
          </p>
        </div>
        <div className="study-duration-pair">
          {([{ strategy: 'optimized', label: 'З SEAC', hours: optimization }, { strategy: 'baseline', label: 'Без SEAC', hours: baseline }] as const).map(item =>
            <div className={'study-duration-row study-' + item.strategy} key={item.strategy}>
              <strong><span aria-hidden="true" />{item.label}</strong>
              <span className="study-duration-track" aria-hidden="true"><span style={{ width: Math.min(100, item.hours / result.horizon_hours * 100) + '%' }} /></span>
              <span className="mono">{number(item.hours)} год</span>
            </div>)}
        </div>
      </div>
      <table className="data-table study-table">
        <thead><tr><th scope="col">Показник</th><th scope="col">З SEAC</th><th scope="col">Без SEAC</th><th scope="col">Різниця</th></tr></thead>
        <tbody>{experimentMetrics.map(metric => {
          const optimized = result.with_seac[metric.key], baseline = result.without_seac[metric.key]
          const diff = optimized - baseline
          const direction = Math.abs(diff) < .05 ? '' : ((metric.greaterIsBetter ? diff : -diff) > 0 ? ' favorable' : ' unfavorable')
          return <tr key={metric.key}>
            <td>{metric.label}</td>
            <td className="mono study-value">{number(optimized)} <span>{metric.unit}</span></td>
            <td className="mono">{number(baseline)} <span>{metric.unit}</span></td>
            <td className={'mono study-delta' + direction}>{difference(diff)} <span>{'diffUnit' in metric ? metric.diffUnit : metric.unit}</span></td>
          </tr>
        })}</tbody>
      </table>
    </section>
    <div className="study-charts">
      <Panel title="Заряд батареї" subtitle="Залишок заряду (SoC), %"><Graph points={result.series.map(point => ({ label: number(point.hour) + ' год', values: { seac: point.with_soc, baseline: point.without_soc } }))} series={pairedSeries} unit="%" domain={[0, 100]} /></Panel>
      <Panel title="Живлення критичних споживачів" subtitle="Частка покриття навантаження, %"><Graph points={result.series.map(point => ({ label: number(point.hour) + ' год', values: { seac: point.with_critical, baseline: point.without_critical } }))} series={pairedSeries} unit="%" domain={[0, 100]} /></Panel>
    </div>
  </>
}

export function Comparison({ id }: { id: string }) {
  const [scenario, setScenario] = useState<Scenario>('blackout')
  const [horizon, setHorizon] = useState(24)
  const [run, setRun] = useState<{ result: Study, scenario: Scenario } | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const calculate = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try { setRun({ result: await request<Study>(base(id) + '/compare', 'POST', { scenario, horizon_hours: horizon }), scenario }) }
    catch (reason) { setError(message(reason)) }
    finally { setBusy(false) }
  }
  return <div className="study-workspace">
    <section className="study-control panel" aria-labelledby="study-control-title">
      <div className="study-control-description"><span className="metric-icon"><FlaskConical size={20} aria-hidden="true" /></span><div>
        <h2 id="study-control-title">Парна симуляція</h2>
        <p>Спільний початковий стан, погода та профіль попиту.</p>
      </div></div>
      <form className="study-controls" onSubmit={event => void calculate(event)} aria-busy={busy}>
        <label className="field">Сценарій<select value={scenario} onChange={event => setScenario(event.target.value as Scenario)}>{Object.entries(scenarios).map(([key, title]) => <option key={key} value={key}>{title}</option>)}</select></label>
        <label className="field">Горизонт, год<input type="number" required value={horizon} min={1} max={72} onChange={event => setHorizon(Number(event.target.value))} /></label>
        <button className="button primary" disabled={busy}>{busy ? 'Розраховуємо…' : 'Запустити порівняння'}</button>
      </form>
      {error && <ErrorNotice message={error} />}
    </section>
    {run ? <ComparisonResult {...run} /> : <section className="study-method panel" aria-label="Стратегії живлення">
      <div className="study-optimized"><span className="study-method-icon"><SlidersHorizontal size={20} aria-hidden="true" /></span><h3>З SEAC</h3><p>Живлення за пріоритетами споживачів і збереження запасу батареї.</p></div>
      <div className="study-baseline"><span className="study-method-icon"><Zap size={20} aria-hidden="true" /></span><h3>Без SEAC</h3><p>Розподіл доступної потужності пропорційно попиту всіх споживачів.</p></div>
    </section>}
    <span className="sr-only" role="status">{busy ? 'Порівнюємо стратегії живлення.' : run ? 'Результати порівняння готові.' : ''}</span>
  </div>
}

const serviceIcons = { water: Droplets, heating: Flame, comms: Radio, elevator: Warehouse, other: Activity }
export function Residents({ id }: { id: string }) {
  const [data, setData] = useState<Resident | null>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    let busy = false
    const load = async () => {
      if (busy) return
      busy = true
      try {
        const result = await request<Resident>('/api/public/' + encodeURIComponent(id))
        if (active) { setData(result); setError('') }
      } catch (reason) {
        if (active) setError(message(reason))
      } finally { busy = false }
    }
    void load()
    const poll = setInterval(() => void load(), 4000)
    return () => { active = false; clearInterval(poll) }
  }, [id])
  const activeServices = data?.services.filter(status => status.online).length ?? 0
  const allServicesPowered = !!data && data.services.length > 0 && activeServices === data.services.length
  const availability = allServicesPowered ? 'Усі послуги з живленням' : activeServices ? 'Частина послуг без живлення' : 'Послуги без живлення'
  return <div className="resident public-status">
    <header className="public-top"><div className="public-bound public-top-inner">
      <div className="public-brand"><span className="brand-mark"><Zap size={21} aria-hidden="true" /></span><strong>SEAC</strong><span className="public-brand-caption">Для мешканців</span></div>
      <a href="/" className="public-back"><ArrowLeft size={15} aria-hidden="true" /> До диспетчерської</a>
    </div></header>
    <main className="public-bound public-main">
      <div className="public-heading">
        <div><h1>{data?.name ?? 'Статус послуг'}</h1>{data && <p><MapPin size={15} aria-hidden="true" />{data.address}</p>}</div>
        {data && <div className="public-availability">
          <span className={'public-scenario' + (allServicesPowered ? '' : ' is-alert')}><span className="dot" aria-hidden="true" />{availability}</span>
          {data.scenario !== 'normal' && <span className="public-context">{scenarios[data.scenario]}</span>}
        </div>}
      </div>
      {error && <ErrorNotice message={data ? 'Не вдалося оновити статус. Показано останні отримані дані.' : error} />}
      {!data && !error && <Empty>Завантажуємо статус послуг…</Empty>}
      {data && <>
        <div className="public-summary">
          <section className="public-autonomy" aria-labelledby="public-autonomy-title">
            <span className="public-battery"><BatteryCharging size={24} aria-hidden="true" /></span>
            <div>
              <h2 id="public-autonomy-title">Резервне живлення</h2>
              <p className="public-duration mono">{data.forecast_limited && '≥ '}<Duration hours={data.autonomy_hours} /></p>
              <p className="public-autonomy-note">Розрахунковий час безперервного живлення критичних систем.</p>
            </div>
          </section>
          <section className="public-services" aria-labelledby="public-services-title">
            <div className="public-services-heading">
              <h2 id="public-services-title">Стан послуг</h2>
              <span className="mono">{activeServices}/{data.services.length} з живленням</span>
            </div>
            <ul>{data.services.map(status => {
              const Icon = serviceIcons[status.service]
              return <li key={status.service} className={'public-service' + (status.online ? '' : ' is-offline')}>
                <span className="public-service-icon"><Icon size={20} aria-hidden="true" /></span>
                <h3>{services[status.service]}</h3>
                <span className="public-service-status">{status.online ? <CircleCheck size={15} aria-hidden="true" /> : <Bell size={15} aria-hidden="true" />}{status.online ? 'Є живлення' : 'Немає живлення'}</span>
              </li>
            })}</ul>
          </section>
        </div>
        <footer className="public-footer"><span><FlaskConical size={15} aria-hidden="true" /> Дані симуляції</span><span><Clock3 size={15} aria-hidden="true" /> Оновлено <time dateTime={data.timestamp}>{dateTime(data.timestamp)}</time></span></footer>
      </>}
    </main>
  </div>
}
