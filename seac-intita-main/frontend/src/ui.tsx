import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronRight, TriangleAlert, X } from 'lucide-react'

const numberFormat = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 1 })
export const number = (value?: number | null) => value == null || !Number.isFinite(value) ? '—' : numberFormat.format(value)
const dateTimeFormat = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', dateStyle: 'short', timeStyle: 'short' })
const timeFormat = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' })
export const dateTime = (value?: string | number | null) => value == null ? '—' : dateTimeFormat.format(new Date(value))
export const time = (value?: string | number | null) => value == null ? '—' : timeFormat.format(new Date(value))

export function Duration({ hours }: { hours?: number | null }) {
  if (hours == null) return <>—</>
  const rounded = Math.max(0, Math.round(hours * 60))
  return <>{Math.floor(rounded / 60)}<small> год </small>{String(rounded % 60).padStart(2, '0')}<small> хв</small></>
}

export function Panel({ title, subtitle, action, children, className = '' }: {
  title: string, subtitle?: string, action?: ReactNode, children: ReactNode, className?: string
}) {
  return <section className={'panel ' + className}>
    <header className="panel-heading">
      <div><h2>{title}</h2>{subtitle && <p>{subtitle}</p>}</div>
      {action}
    </header>
    {children}
  </section>
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>
}

export function ErrorNotice({ message }: { message: string }) {
  return <div role="alert" className="error-notice"><TriangleAlert size={17} /> {message}</div>
}

export function Dialog({ title, children, onClose }: { title: string, children: ReactNode, onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const label = useId()
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="dialog" aria-labelledby={label} onCancel={(event) => { event.preventDefault(); onClose() }}>
    <div className="dialog-heading"><h2 id={label}>{title}</h2><button className="icon-button" aria-label="Закрити" onClick={onClose}><X size={20} /></button></div>
    {children}
  </dialog>
}

export function TextLink({ children, onClick }: { children: ReactNode, onClick: () => void }) {
  return <button className="text-link" onClick={onClick}>{children}<ChevronRight size={15}/></button>
}

export type Series = { key: string, label: string, color: string }
export type GraphSample = { label: string, values: Record<string, number> }

export function Graph({ points, series, unit, domain }: { points: GraphSample[], series: Series[], unit: string, domain?: [number, number] }) {
  const [index, setIndex] = useState<number | null>(null)
  const [width, setWidth] = useState(736)
  const svg = useRef<SVGSVGElement>(null)
  const hasPoints = points.length > 0
  useEffect(() => {
    if (!hasPoints || !svg.current) return
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.max(240, Math.min(736, Math.round(entry.contentRect.width))))
    })
    observer.observe(svg.current)
    return () => observer.disconnect()
  }, [hasPoints])
  if (!points.length) return <Empty>Очікуємо перші виміри телеметрії.</Empty>
  const chart = { left: 38, right: width - 14, top: 17, bottom: 166 }
  const values = points.flatMap(point => series.map(item => point.values[item.key] ?? 0))
  const maximum = Math.max(1, ...values)
  const minimum = Math.min(0, ...values)
  const magnitude = 10 ** Math.floor(Math.log10(maximum - minimum))
  const [low, high] = domain ?? [Math.floor(minimum / magnitude) * magnitude, Math.ceil(maximum / magnitude) * magnitude]
  const getX = (sample: number) => chart.left + (chart.right - chart.left) * sample / Math.max(1, points.length - 1)
  const getY = (value: number) => chart.bottom - (chart.bottom - chart.top) * (value - low) / (high - low)
  const active = index == null ? null : Math.min(index, points.length - 1)
  const intervals = width < 410 ? 2 : 3
  const marks = [...new Set(Array.from({ length: intervals + 1 }, (_, tick) => Math.floor((points.length - 1) * tick / intervals)))]
  return <div className="chart">
    <svg ref={svg} role="img" aria-label={series.map(item => item.label).join(', ') + '. Використайте стрілки для перегляду вимірів.'} viewBox={'0 0 ' + width + ' 195'} className="chart-svg"
      tabIndex={0} onBlur={() => setIndex(null)}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        setIndex(value => Math.max(0, Math.min(points.length - 1, (value ?? -1) + (event.key === 'ArrowRight' ? 1 : -1))))
      }}
      onPointerLeave={() => setIndex(null)}
      onPointerMove={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        const x = (event.clientX - rect.left) * width / rect.width
        setIndex(Math.min(points.length - 1, Math.max(0, Math.round((x - chart.left) * (points.length - 1) / (chart.right - chart.left)))))
      }}>
      {[0, 1, 2, 3, 4].map(tick => {
        const value = low + (high - low) * tick / 4
        const y = getY(value)
        return <g key={tick}><line x1={chart.left} x2={chart.right} y1={y} y2={y} stroke="#e4e9e7" strokeDasharray={tick === 0 ? undefined : '3 4'} /><text x="34" y={y + 4} textAnchor="end">{number(value)}</text></g>
      })}
      {marks.map((slot, mark) => <text key={slot} x={getX(slot)} y="187" textAnchor={mark === 0 ? 'start' : mark === marks.length - 1 ? 'end' : 'middle'}>{points[slot].label}</text>)}
      {series.map(item => <g key={item.key}>
        <polyline fill="none" stroke={item.color} strokeWidth="2" strokeLinejoin="round" vectorEffect="non-scaling-stroke"
          points={points.map((point, i) => getX(i) + ',' + getY(point.values[item.key] ?? 0)).join(' ')} />
        {points.length === 1 && <circle cx={getX(0)} cy={getY(points[0].values[item.key] ?? 0)} r="3.5" fill={item.color} />}
      </g>)}
      {active != null && <g><line x1={getX(active)} x2={getX(active)} y1={chart.top} y2={chart.bottom} stroke="#758383" strokeDasharray="3 3" />
        {series.map(item => <circle key={item.key} cx={getX(active)} cy={getY(points[active].values[item.key] ?? 0)} r="4" fill={item.color} stroke="white" strokeWidth="1.5" />)}
      </g>}
    </svg>
    <div className="chart-legend" aria-live="off">
      {active != null && <span className="mono">{points[active].label}</span>}
      {series.map(item => <span key={item.key}><i style={{ background: item.color }} />{item.label}{active != null && <strong className="mono">{number(points[active].values[item.key])} {unit}</strong>}</span>)}
    </div>
  </div>
}
