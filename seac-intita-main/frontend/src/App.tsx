import { useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import { Activity, ArrowUpRight, Bell, Building2, ChevronDown, CircleHelp, Clock3, FlaskConical, LayoutDashboard, MapPin, Menu, Radio, SlidersHorizontal, Wrench, X, Zap } from 'lucide-react'
import { base, request, scenarios, type Building, type BuildingEvent, type Live, type Scenario, type Telemetry } from './api'
import { Dialog, Empty, ErrorNotice, time } from './ui'
import Dashboard from './Dashboard'
import { Comparison, Events, Maintenance, Registry, Residents } from './Operations'

const sections = [
  { path: '/', icon: LayoutDashboard, name: 'Огляд об’єкта' },
  { path: '/registry', icon: Building2, name: 'Реєстр об’єктів' },
  { path: '/events', icon: Bell, name: 'Журнал подій' },
  { path: '/maintenance', icon: Wrench, name: 'Обслуговування' },
  { path: '/comparison', icon: FlaskConical, name: 'Порівняння' },
]
const message = (error: unknown) => error instanceof Error ? error.message : 'Сталася помилка.'
const scenarioDescriptions: Record<Scenario, string> = {
  normal: 'Мережа доступна поза запланованими відключеннями. Надлишок сонячної генерації заряджає батарею.',
  sag: 'При падінні напруги симулятор ізолює зовнішню мережу й перемикає споживачів на резервні джерела.',
  overload: 'Попит зростає, а потужність вводу обмежена. Нестачу покривають резервні джерела.',
  blackout: 'Зовнішня мережа відключена. Об’єкт живиться від сонячних панелей, батареї та генератора.',
}

function useBuildingData(id: string) {
  const [live, setLive] = useState<Live | null>(null)
  const [history, setHistory] = useState<Telemetry[]>([])
  const [events, setEvents] = useState<BuildingEvent[]>([])
  const [connected, setConnected] = useState(false)
  const [error, setError] = useState('')
  const refresh = useCallback(async () => {
    if (!id) return
    const [samples, messages] = await Promise.all([
      request<Telemetry[]>(base(id) + '/history'),
      request<BuildingEvent[]>(base(id) + '/events'),
    ])
    setHistory(current => {
      const combined = new Map(samples.map(sample => [sample.timestamp, sample]))
      for (const sample of current) {
        if (sample.timestamp > (samples.at(-1)?.timestamp ?? '')) combined.set(sample.timestamp, sample)
      }
      return [...combined.values()].slice(-96)
    })
    setEvents(messages)
  }, [id])

  useEffect(() => {
    if (!id) return
    let active = true
    let socket: WebSocket | undefined
    let retry: ReturnType<typeof setTimeout>
    const path = base(id)
    const pull = async () => {
      try {
        const snapshot = await request<Live>(path + '/live')
        if (active) { setLive(snapshot); setError('') }
      } catch (failure) { if (active) setError(message(failure)) }
    }
    const connect = () => {
      if (!active) return
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(protocol + '//' + window.location.host + '/ws/buildings/' + encodeURIComponent(id))
      socket.onopen = () => { if (active) setConnected(true) }
      socket.onmessage = (event) => {
        if (!active) return
        const next = JSON.parse(event.data) as Live
        setLive(next)
        setError('')
        setHistory(current => [...current.filter(sample => sample.timestamp < next.telemetry.timestamp), next.telemetry].slice(-96))
      }
      socket.onclose = () => {
        if (!active) return
        setConnected(false)
        void pull()
        retry = setTimeout(connect, 2500)
      }
      socket.onerror = () => socket?.close()
    }
    void pull()
    void refresh().catch(failure => { if (active) setError(message(failure)) })
    connect()
    const poll = setInterval(() => void refresh().catch(() => undefined), 5000)
    return () => { active = false; socket?.close(); clearInterval(poll); clearTimeout(retry) }
  }, [id, refresh])

  return { live, setLive, history, events, connected, error, refresh }
}

function Brand() {
  return <div className="brand"><span className="brand-mark"><Zap size={24} strokeWidth={2.25} aria-hidden="true" /></span><div><strong>SEAC<span>.</span></strong><small>Енергетична диспетчерська</small></div></div>
}

function BuildingPicker({ id, buildings, select, mobile = false }: {
  id: string, buildings: Building[], select: (id: string) => void, mobile?: boolean,
}) {
  return <label className={'building-switch' + (mobile ? ' building-switch-mobile' : '')}>
    {!mobile && <span>Поточний об’єкт</span>}
    <div><Building2 size={17} aria-hidden="true" />
      <select aria-label="Поточний об’єкт" value={id} disabled={!buildings.length} onChange={event => select(event.target.value)}>
        {!buildings.length && <option value="">Немає об’єктів</option>}
        {buildings.map(building => <option key={building.id} value={building.id}>{building.name}</option>)}
      </select>
      <ChevronDown size={14} aria-hidden="true" />
    </div>
  </label>
}

function Workspace({ id, view, buildings, navigate, select, reload, loading }: {
  id: string, view: string, buildings: Building[], navigate: (path: string) => void,
  select: (id: string) => void, reload: () => Promise<void>, loading: boolean,
}) {
  const { live, setLive, history, events, connected, error, refresh } = useBuildingData(id)
  const [controls, setControls] = useState(false)
  const [scenario, setScenario] = useState<Scenario>('normal')
  const [optimized, setOptimized] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState('')
  const current = sections.find(entry => entry.path === view) ?? sections[0]
  const building = buildings.find(item => item.id === id)
  const switched = Boolean(live && (scenario !== live.scenario || optimized !== live.optimized))
  const acknowledge = async (event: string | number) => {
    try { await request(base(id) + '/events/' + event + '/ack', 'POST'); await refresh() }
    catch (reason) { setFailure(message(reason)) }
  }
  const confirm = async () => {
    setSaving(true)
    setFailure('')
    try {
      setLive(await request<Live>(base(id) + '/control', 'POST', { scenario, optimized, confirmed: true }))
      setControls(false)
      await refresh()
    } catch (reason) { setFailure(message(reason)) }
    finally { setSaving(false) }
  }

  return <>
    <header className="topbar">
      <div className="breadcrumb"><span>Диспетчерська</span><span aria-hidden="true">/</span><strong>{current.name}</strong></div>
      <BuildingPicker mobile id={id} buildings={buildings} select={select} />
      <div className="topbar-right">
        {live && <span className="top-time mono" title="Час останнього виміру симуляції за Києвом"><Clock3 size={14} aria-hidden="true" /><time dateTime={live.telemetry.timestamp}>{time(live.telemetry.timestamp)}</time></span>}
        <span role="status" className={'status-pill ' + (connected ? 'status-online' : '')}><Radio size={14} aria-hidden="true" />{connected ? 'Прямий ефір' : live ? 'Останній вимір' : 'Очікування'}</span>
      </div>
    </header>
    <main className="workspace" id="workspace">
      <div className="page-heading">
        <div>
          <h1>{view === '/' ? building?.name ?? 'Огляд об’єкта' : current.name}</h1>
          {building && <p className="page-location">{view === '/' ? <><MapPin size={15} aria-hidden="true" />{building.address}</> : <><Building2 size={15} aria-hidden="true" />{building.name}</>}</p>}
        </div>
        {live && view !== '/comparison' && view !== '/registry' && <div className="page-actions"><div className="scenario-state">
          <span className={'scenario-pill ' + (live.scenario !== 'normal' ? 'scenario-warn' : '')}><span className="dot" />{scenarios[live.scenario]}</span>
          <span className={live.optimized ? 'optimization-active' : undefined}>{live.optimized ? 'З оптимізацією SEAC' : 'Базова стратегія'}</span>
        </div>
          <button className="button primary" onClick={() => { setScenario(live.scenario); setOptimized(live.optimized); setFailure(''); setControls(true) }}><SlidersHorizontal size={17} /> Сценарій</button>
        </div>}
      </div>
      {error && <ErrorNotice message={error} />}
      {failure && !controls && <ErrorNotice message={failure} />}
      {loading ? <div role="status" className="workspace-loading">Завантажуємо об’єкти…</div>
        : view === '/registry' ? <Registry buildings={buildings} onUpdate={reload} onSelect={select} />
        : !id ? <Empty>Додайте будівлю у реєстрі, щоб почати моніторинг.</Empty>
        : view === '/events' ? <Events events={events} acknowledge={acknowledge} />
        : view === '/maintenance' ? <Maintenance id={id} />
        : view === '/comparison' ? <Comparison id={id} />
        : live ? <Dashboard live={live} history={history} events={events} acknowledge={acknowledge} openEvents={() => navigate('/events')} />
        : <Empty>Завантажуємо телеметрію об’єкта…</Empty>}
    </main>
    {controls && <Dialog title="Змінити режим симуляції" onClose={() => setControls(false)}>
      <form className="scenario-form" onSubmit={event => { event.preventDefault(); if (switched) void confirm() }}>
        <p className="scenario-target"><Building2 size={17} aria-hidden="true" />{building?.name}</p>
        <label className="field">Сценарій<select value={scenario} aria-describedby="scenario-description" onChange={event => setScenario(event.target.value as Scenario)}>
          {Object.entries(scenarios).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select></label>
        <p className="form-hint" id="scenario-description">{scenarioDescriptions[scenario]}</p>
        <div className="scenario-optimization">
          <label className="check-field"><input type="checkbox" aria-describedby="optimization-description" checked={optimized} onChange={event => setOptimized(event.target.checked)} /> Увімкнути оптимізацію SEAC</label>
          <p className="form-hint" id="optimization-description">Пріоритети визначають черговість живлення споживачів. Частина заряду залишається в резерві.</p>
        </div>
        {failure && <ErrorNotice message={failure} />}
        <div className="dialog-actions"><button className="button" type="button" onClick={() => setControls(false)}>Скасувати</button><button type="submit" className="button primary" disabled={saving || !switched}>{saving ? 'Застосовуємо…' : 'Підтвердити й застосувати'}</button></div>
      </form>
    </Dialog>}
  </>
}

export default function App() {
  const [path, setPath] = useState(window.location.pathname)
  const [buildings, setBuildings] = useState<Building[]>([])
  const [selected, setSelected] = useState(() => localStorage.getItem('seac-building') ?? '')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [menu, setMenu] = useState(false)
  const mobileMenu = useRef<HTMLButtonElement>(null)
  const [about, setAbout] = useState(false)
  const residentMatch = /^\/public\/([a-zA-Z0-9_-]+)\/?$/.exec(path)
  const isResident = Boolean(residentMatch)
  const id = buildings.some(building => building.id === selected) ? selected : buildings[0]?.id ?? ''
  const reload = useCallback(async () => {
    const result = await request<Building[]>('/api/buildings')
    setBuildings(result)
    setError('')
  }, [])
  useEffect(() => {
    const change = () => setPath(window.location.pathname)
    window.addEventListener('popstate', change)
    return () => window.removeEventListener('popstate', change)
  }, [])
  useEffect(() => {
    if (!isResident) void reload().catch(reason => setError(message(reason))).finally(() => setLoading(false))
  }, [isResident, reload])
  const select = (next: string) => { setSelected(next); localStorage.setItem('seac-building', next) }
  const navigate = (next: string) => {
    if (next !== path) { window.history.pushState(null, '', next); setPath(next); window.scrollTo(0, 0) }
    setMenu(false)
  }
  const link = (event: MouseEvent<HTMLAnchorElement>, next: string) => {
    if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    navigate(next)
  }
  if (residentMatch) return <Residents key={residentMatch[1]} id={residentMatch[1]} />
  const view = sections.some(item => item.path === path) ? path : '/'
  return <div className="app-shell">
    <a className="skip-link" href="#workspace">До основного вмісту</a>
    <div className="mobile-bar"><Brand /><button ref={mobileMenu} type="button" className="icon-button" aria-controls="operator-sidebar" aria-expanded={menu} aria-label={menu ? 'Закрити меню' : 'Відкрити меню'} onClick={() => setMenu(!menu)}>{menu ? <X size={23} /> : <Menu size={23} />}</button></div>
    <aside id="operator-sidebar" className={'sidebar ' + (menu ? 'sidebar-open' : '')} onKeyDown={event => {
      if (event.key === 'Escape' && mobileMenu.current?.offsetWidth) {
        setMenu(false)
        mobileMenu.current.focus()
      }
    }}>
      <div className="desktop-brand"><Brand /></div>
      <BuildingPicker id={id} buildings={buildings} select={select} />
      <nav className="sidebar-nav" aria-label="Основна навігація">
        {sections.map(({ path: target, name, icon: Icon }) => <a key={target} className={view === target ? 'active' : ''} aria-current={view === target ? 'page' : undefined} href={target} onClick={event => link(event, target)}><Icon size={18} /><span>{name}</span></a>)}
      </nav>
      <div className="sidebar-footer">
        {id && <a href={'/public/' + id} onClick={event => link(event, '/public/' + id)}><Activity size={17} /><span>Сторінка мешканців</span><ArrowUpRight size={15} /></a>}
        <button type="button" onClick={() => setAbout(true)}><CircleHelp size={17} /> Про симуляцію</button>
      </div>
    </aside>
    <div className="main-column">
      {error && <div className="load-error"><ErrorNotice message={error} /><button className="button" onClick={() => void reload().catch(reason => setError(message(reason)))}>Спробувати ще раз</button></div>}
      <Workspace key={id} id={id} view={view} buildings={buildings} navigate={navigate} select={select} reload={reload} loading={loading} />
    </div>
    {about && <Dialog title="Модель SEAC" onClose={() => setAbout(false)}><p className="dialog-copy">Показники походять із моделі енергобалансу. Один такт відтворює п’ять хвилин роботи мережі, сонячних панелей, акумулятора і генератора. Команди підтверджує оператор, а виконує симулятор.</p><div className="dialog-actions"><button className="button primary" onClick={() => setAbout(false)}>Зрозуміло</button></div></Dialog>}
  </div>
}
