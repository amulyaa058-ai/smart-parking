import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from 'react'
import { downloadTicket, downloadQrImage, formatDuration, makeQrDataUrl } from './ticket.js'
import QrScannerModal from './QrScannerModal.jsx'
const LiveMap = lazy(() => import('./LiveMap.jsx'))

let token = localStorage.getItem('sp_token') || ''
const api = async (path, method = 'GET', body) => {
  const r = await fetch('/api' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  const d = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(typeof d.detail === 'string' ? d.detail : 'Something went wrong')
  return d
}

const cnt = s => ({
  total: s.length,
  available: s.filter(x => x.status === 'available').length,
  occupied: s.filter(x => x.status === 'occupied').length,
  reserved: s.filter(x => x.status === 'reserved').length,
})

const SLOT_META = {
  standard: { label: 'Standard', icon: '🚗', rate: 40 },
  ev: { label: 'EV Charging', icon: '⚡', rate: 60 },
  disabled: { label: 'Disabled-Friendly', icon: '♿', rate: 30 },
  'two-wheeler': { label: 'Two-Wheeler', icon: '🏍️', rate: 20 },
}
const SLOT_FILTERS = [['all', 'All'], ['standard', '🚗 Standard'], ['ev', '⚡ EV Charging'], ['disabled', '♿ Disabled-Friendly'], ['two-wheeler', '🏍️ Two-Wheeler']]

function CountUp({ n }) {
  const [v, setV] = useState(0)
  useEffect(() => {
    let c = v
    const t = setInterval(() => {
      c += c < n ? 1 : -1
      setV(c)
      if (c === n) clearInterval(t)
    }, 70)
    if (c === n) clearInterval(t)
    return () => clearInterval(t)
  }, [n])
  return v
}

const ICON = { available: '🅿️', occupied: '🚗', reserved: '🔒' }
const bay = (s, b) => (
  <div key={s.id + s.status} className={'bay ' + s.status + (b === s.id ? ' best' : '')}>
    <i>{ICON[s.status]}</i>
    {s.id}
  </div>
)

// one shared SSE connection for the whole app (fast, no duplicate streams)
const subs = new Set()
let es = null
const ensureStream = () => {
  if (es || !token) return
  es = new EventSource('/api/stream?token=' + token)
  es.onmessage = () => subs.forEach(f => f())
}
const closeStream = () => { if (es) { es.close(); es = null } }
function useLive(fetcher, deps = []) {
  const [data, setData] = useState(null)
  const load = useCallback(() => fetcher().then(setData).catch(() => {}), deps)
  useEffect(() => {
    load()
    ensureStream()
    subs.add(load)
    return () => {
      subs.delete(load)
      if (!subs.size) closeStream()
    }
  }, [load])
  return [data, load]
}

// ---- live location + nearest parking + navigation + prediction ----
const hav = (a, b, c, d) => {
  const t = x => x * Math.PI / 180
  const h = Math.sin(t(c - a) / 2) ** 2 + Math.cos(t(a)) * Math.cos(t(c)) * Math.sin(t(d - b) / 2) ** 2
  return 12742000 * Math.asin(Math.sqrt(h))
}
const fmt = d => d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(1) + ' km'
const walk = d => Math.max(1, Math.round(d / 80)) + ' min walk'
const mapsUrl = (z, pos) =>
  `https://www.google.com/maps/dir/?api=1&destination=${z.lat},${z.lng}&travelmode=driving` + (pos ? `&origin=${pos.lat},${pos.lng}` : '')

function predictLine(slots, zone) {
  const list = slots || []
  const c = cnt(list)
  const ratio = c.total ? (c.occupied + c.reserved) / c.total : 0
  const hr = new Date().getHours()
  const base = (zone && zone.prediction) || (hr >= 17 && hr <= 20 ? 'Usually busy at 6 PM' : hr >= 12 && hr <= 14 ? 'Usually busy at 1 PM' : 'Usually busy at 6 PM')
  const rightNow = ratio >= 0.75 ? 'High demand right now' : ratio >= 0.4 ? 'Moderate availability right now' : 'Plenty of spots right now'
  return `${base} · ${rightNow}`
}

function useGeo(on) {
  const [pos, setPos] = useState(null), [err, setErr] = useState(''), [demo, setDemo] = useState(false), [k, setK] = useState(0)
  useEffect(() => {
    if (!on) return
    if (!navigator.geolocation) return setErr('Location is not supported on this device')
    const id = navigator.geolocation.watchPosition(
      p => { setPos({ lat: p.coords.latitude, lng: p.coords.longitude }); setErr('') },
      () => setErr('Location is off. Allow location access in your browser.'),
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }
    )
    return () => navigator.geolocation.clearWatch(id)
  }, [on, k])
  return { pos, err, demo, setDemo, ask: () => setK(k + 1) }
}

function recommend(slots, pos, demo, typeFilter = 'all') {
  const m = {}
  ;(slots || []).forEach(s => {
    const z = m[s.area] || (m[s.area] = { name: s.area, lat: s.lat, lng: s.lng, prediction: s.prediction, free: 0, total: 0, first: null })
    z.total++
    if (s.status === 'available' && (typeFilter === 'all' || s.type === typeFilter)) {
      z.free++
      if (!z.first) z.first = s.id
    }
  })
  let zs = Object.values(m)
  if (demo && pos && zs.length) {
    const a = zs.reduce((t, z) => t + z.lat, 0) / zs.length
    const b = zs.reduce((t, z) => t + z.lng, 0) / zs.length
    zs = zs.map(z => ({ ...z, lat: z.lat + pos.lat - a + 0.0004, lng: z.lng + pos.lng - b + 0.0004 }))
  }
  zs = zs.map(z => ({ ...z, d: pos ? hav(pos.lat, pos.lng, z.lat, z.lng) : null }))
  const ok = zs.filter(z => z.free > 0)
  if (pos) ok.sort((a, b) => a.d - b.d)
  return { zones: zs, best: ok[0] || null, slot: ok[0] ? ok[0].first : null }
}

const Logo = ({ size = 34, word = true }) => (
  <span className="lg">
    <svg width={size} height={size} viewBox="0 0 48 48">
      <defs><linearGradient id="lgg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#3b8cff" /><stop offset="1" stopColor="#1757b8" /></linearGradient></defs>
      <path d="M24 2C14 2 6 9.8 6 19.5 6 32 24 46 24 46s18-14 18-26.5C42 9.8 34 2 24 2z" fill="url(#lgg)" />
      <circle cx="24" cy="19" r="11" fill="#fff" />
      <text x="24" y="25" textAnchor="middle" fontSize="16" fontWeight="800" fill="#1f6feb" fontFamily="Segoe UI,Arial">P</text>
    </svg>
    {word && <span className="wm" style={{ fontSize: size * .55 }}><b>Smart</b>Park<small style={{ fontSize: size * .26 }}>Parking guidance</small></span>}
  </span>
)

const Footer = () => (
  <footer className="about"><div className="wrap"><div className="card"><Logo size={40} /><h3 style={{ marginTop: 14 }}>About</h3>
    <p>Smart Parking Occupancy and Guidance Service helps drivers find a free space quickly. It shows live slot status, uses your live location to recommend the nearest parking, and lets you book in one tap. Admins manage slots, bookings and users, and a virtual simulator generates software-only parking activity for demonstrations.</p>
    <p>Built with React, FastAPI and MongoDB.</p><p>Contact: <a href="mailto:geethanjalis0314@gmail.com">geethanjalis0314@gmail.com</a></p></div></div></footer>
)

const Msg = ({ e, ok }) => e ? <div className={ok ? 'ok' : 'err'}>{e}</div> : null
const Back = ({ go, to }) => <button className="back" onClick={() => go(to)}>← Back</button>
const Legend = () => <div className="legend"><span><i className="dot available" />Green – Available</span><span><i className="dot occupied" />Red – Occupied</span><span><i className="dot reserved" />Yellow – Reserved</span></div>

function ToastStack({ toasts, onClose }) {
  if (!toasts.length) return null
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map(t => (
        <div key={t.id} className={'toast ' + (t.kind || 'info')}>
          <div><b>{t.title}</b><p>{t.msg}</p></div>
          <button aria-label="Dismiss notification" onClick={() => onClose(t.id)}>×</button>
        </div>
      ))}
    </div>
  )
}

function Welcome({ go }) {
  return <div className="wrap hero">
    <div className="road"><span className="car">🚗</span><span className="car c2">🚙</span></div><div className="biglogo"><Logo size={92} /></div><h1>Smart Parking Occupancy and Guidance Service</h1><p>Find your parking space easily.</p>
    <div className="grid g2" style={{ maxWidth: 520, margin: '30px auto 10px' }}>
      <button className="btn" onClick={() => go('login-driver')}>🚗 Driver Login</button>
      <button className="btn o" onClick={() => go('login-admin')}>🛡️ Admin Login</button>
    </div>
    <button className="back" onClick={() => go('register')}>New driver? Create Account</button>
    <div className="demo-bays">{[1, 2, 3, 4, 5, 6].map(i => <span key={i} style={{ animationDelay: (-i * 1.1) + 's' }}>P0{i}</span>)}</div>
    <div className="chips"><span>⚡ Live availability</span><span>🎯 Smart guidance</span><span>✅ Instant QR booking</span></div>
  </div>
}

function Login({ role, go, onAuth }) {
  const [f, setF] = useState({ email: '', password: '' }); const [e, setE] = useState('')
  const submit = async () => { try { onAuth(await api('/auth/login', 'POST', { ...f, role })) } catch (x) { setE(x.message) } }
  return <div className="wrap"><div className="card auth">
    <Back go={go} to="welcome" /><h2>{role === 'admin' ? 'Admin Login' : 'Driver Login'}</h2><Msg e={e} />
    <label>Email</label><input type="email" value={f.email} onChange={x => setF({ ...f, email: x.target.value })} />
    <label>Password</label><input type="password" value={f.password} onChange={x => setF({ ...f, password: x.target.value })} onKeyDown={x => x.key === 'Enter' && submit()} />
    <button className="btn block" onClick={submit}>Login</button>
    {role === 'driver' && <p style={{ textAlign: 'center' }}><button className="back" onClick={() => go('register')}>Create Account</button></p>}
    {role === 'admin' && <p style={{ color: 'var(--mu)', fontSize: '.85rem' }}>Demo admin: admin@parking.com / admin123</p>}
  </div></div>
}

function Register({ go, onAuth }) {
  const [f, setF] = useState({ name: '', email: '', phone: '', password: '', confirm: '' }); const [e, setE] = useState('')
  const set = k => x => setF({ ...f, [k]: x.target.value })
  const submit = async () => { try { onAuth(await api('/auth/register', 'POST', f)) } catch (x) { setE(x.message) } }
  return <div className="wrap"><div className="card auth">
    <Back go={go} to="welcome" /><h2>Create Driver Account</h2><Msg e={e} />
    <label>Full name</label><input value={f.name} onChange={set('name')} />
    <label>Email</label><input type="email" value={f.email} onChange={set('email')} />
    <label>Phone number</label><input value={f.phone} onChange={set('phone')} />
    <label>Password</label><input type="password" value={f.password} onChange={set('password')} />
    <label>Confirm password</label><input type="password" value={f.confirm} onChange={set('confirm')} />
    <button className="btn block" onClick={submit}>Create Account</button>
  </div></div>
}

const NavCards = ({ items, go }) => <div className="grid g4">{items.map(([ic, t, p]) => <div key={p} className="card nav" onClick={() => go(p)}><span className="ic">{ic}</span>{t}</div>)}</div>

function PlaceSearch({ dest, setDest }) {
  const [q, setQ] = useState(''), [res, setRes] = useState([]), [busy, setBusy] = useState(false), [e, setE] = useState('')
  const search = async () => {
    if (!q.trim()) return; setBusy(true); setE('')
    try {
      const d = await (await fetch('https://nominatim.openstreetmap.org/search?format=json&limit=5&q=' + encodeURIComponent(q))).json()
      setRes(d.map(x => ({ name: x.display_name, lat: +x.lat, lng: +x.lon }))); if (!d.length) setE('No places found. Try another name.')
    } catch { setE('Place search needs an internet connection.') }
    setBusy(false)
  }
  return <div className="card search"><div className="sbar"><input style={{ margin: 0 }} placeholder="🔎 Where are you going? Search a place" value={q} onChange={x => setQ(x.target.value)} onKeyDown={x => x.key === 'Enter' && search()} />
    <button className="btn" onClick={search} disabled={busy}>{busy ? 'Searching…' : 'Search'}</button></div><Msg e={e} />
    {dest && <div className="dest">🎯 Parking near <b>{dest.name.split(',').slice(0, 2).join(',')}</b> <button className="back" style={{ margin: 0 }} onClick={() => { setDest(null); setRes([]) }}>Clear</button></div>}
    {res.map((r, i) => <div key={i} className="res" onClick={() => { setDest(r); setRes([]) }}>📍 {r.name}</div>)}</div>
}

const Reco = ({ rec, geo, slots }) => rec.best ? (
  <>
    {rec.best.name}, slot {rec.slot}
    <br />
    <small>{rec.best.d != null ? fmt(rec.best.d) + ' from ' + (geo.dest ? 'your destination' : 'you') + ', ' + walk(rec.best.d) : 'Closest to the entrance'}</small>
    <span className="pred">🔮 {predictLine(slots, rec.best)}</span>
  </>
) : <>No matching free spots right now<span className="pred">🔮 {predictLine(slots)}</span></>

function DriverHome({ user, go, slots, pick, rec, geo }) {
  const c = cnt(slots || [])
  return <div className="wrap"><div className="homebar"><Logo size={54} /><div><h2>Welcome, {user.name}</h2><small>Find your parking space easily.</small></div></div>
    <NavCards go={go} items={[['🔍', 'Find Parking', 'find'], ['📋', 'My Bookings', 'bookings'], ['🗺️', 'Parking Map', 'map'], ['👤', 'My Profile', 'profile']]} />
    <div className="card guide">
      <div><small>Nearest parking for you</small><br /><b style={{ fontSize: '1.15rem' }}><Reco rec={rec} geo={geo} slots={slots} /></b></div>
      <div className="actions">
        {rec.best && <button className="btn" onClick={() => pick(rec.slot)}>Book {rec.slot}</button>}
        {rec.best && <a className="btn o" href={mapsUrl(rec.best, geo.pos)} target="_blank" rel="noreferrer">🧭 Navigate</a>}
        {!geo.pos && <button className="btn o" onClick={geo.ask}>📍 Enable location</button>}
      </div>
    </div>
    <div className="card"><h3>Availability</h3><div className="sum">
      <div className="pill" style={{ background: 'var(--lb)' }}>Total Spaces<b><CountUp n={c.total} /></b></div>
      <div className="pill" style={{ background: 'var(--gl)', color: 'var(--pill-g)' }}>Available Spaces<b><CountUp n={c.available} /></b></div>
      <div className="pill" style={{ background: 'var(--rl)', color: 'var(--pill-r)' }}>Occupied Spaces<b><CountUp n={c.occupied} /></b></div></div></div></div>
}

function Find({ go, slots, pick, geo }) {
  const [guide, setGuide] = useState(false)
  const [typeFilter, setTypeFilter] = useState('all')
  const rec = useMemo(() => recommend(slots, geo.ref, geo.demo, typeFilter), [slots, geo.ref, geo.demo, typeFilter])
  const visible = useMemo(() => (slots || []).filter(s => typeFilter === 'all' || s.type === typeFilter), [slots, typeFilter])

  return <div className="wrap"><Back go={go} to="home" /><h2>Find Parking</h2>
    <PlaceSearch dest={geo.dest} setDest={geo.setDest} />
    <div className="card guide">
      <div><small>Nearest parking</small><br /><b><Reco rec={rec} geo={geo} slots={slots} /></b></div>
      <div className="actions">
        {guide && rec.best ? <button className="btn green" onClick={() => pick(rec.slot)}>Book {rec.slot}</button> : <button className="btn" disabled={!rec.best} onClick={() => setGuide(true)}>✨ Guide me</button>}
        {rec.best && <a className="btn o" href={mapsUrl(rec.best, geo.pos)} target="_blank" rel="noreferrer">🧭 Navigate</a>}
      </div>
    </div>
    <div className="filters">
      {SLOT_FILTERS.map(([k, label]) => (
        <button key={k} className={'chip-btn' + (typeFilter === k ? ' active' : '')} onClick={() => setTypeFilter(k)}>{label}</button>
      ))}
    </div>
    <Legend />
    <div className="grid g4">
      {visible.map(s => {
        const meta = SLOT_META[s.type] || SLOT_META.standard
        return (
          <div key={s.id + s.status} className={'slot ' + s.status + (guide && rec.slot === s.id ? ' best' : '')}>
            {guide && rec.slot === s.id && <span className="ribbon">★ Nearest</span>}
            <div className="ico">{ICON[s.status]}</div>
            <div className="id">{s.id}</div>
            <span className="type-badge">{meta.icon} {meta.label} · Rs. {s.rate || meta.rate}/hr</span>
            <div className="st">{s.area} · {s.status}</div>
            <button className="btn sm" disabled={s.status !== 'available'} onClick={() => pick(s.id)}>Select</button>
          </div>
        )
      })}
    </div>
  </div>
}

const toLocalInput = d => {
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function Confirm({ id, go, slots, user, notify, onBooked }) {
  const s = (slots || []).find(x => x.id === id)
  const meta = SLOT_META[(s && s.type) || 'standard'] || SLOT_META.standard
  const rate = (s && s.rate) || meta.rate

  const [plate, setPlate] = useState(() => localStorage.getItem('sp_plate') || '')
  const [startTime, setStartTime] = useState(() => toLocalInput(new Date()))
  const [endTime, setEndTime] = useState(() => toLocalInput(new Date(Date.now() + 2 * 3600 * 1000)))
  const [e, setE] = useState('')
  const [bk, setBk] = useState(null)
  const [qrUrl, setQrUrl] = useState('')

  const durationMins = useMemo(() => {
    const a = new Date(startTime), b = new Date(endTime)
    if (isNaN(a.getTime()) || isNaN(b.getTime())) return 0
    return Math.floor((b - a) / 60000)
  }, [startTime, endTime])

  const estFee = useMemo(() => {
    if (durationMins < 15) return 0
    const raw = Math.round((rate * durationMins) / 60 * 100) / 100
    return Number.isInteger(raw) ? raw : raw.toFixed(2)
  }, [rate, durationMins])

  const setHours = hrs => {
    const base = new Date(startTime)
    const start = isNaN(base.getTime()) ? new Date() : base
    if (isNaN(base.getTime())) setStartTime(toLocalInput(start))
    setEndTime(toLocalInput(new Date(start.getTime() + hrs * 3600 * 1000)))
  }

  const pdf = (b, sl) => downloadTicket(b, user, sl)

  const book = async () => {
    setE('')
    try {
      const cleanPlate = plate.trim().toUpperCase()
      const b = await api('/bookings', 'POST', { slotId: id, plate: cleanPlate, startTime, endTime })
      localStorage.setItem('sp_plate', cleanPlate)
      setBk(b)
      makeQrDataUrl(b).then(setQrUrl).catch(() => {})
      notify('ok', 'Booking Confirmed', `Slot ${b.slotId} reserved (${b.id}). Arrive within 15 minutes.`)
      onBooked && onBooked()
      pdf(b, s)
    } catch (x) {
      setE(x.message)
    }
  }

  return <div className="wrap"><div className="card auth"><Back go={go} to="find" /><h2>Confirm Booking</h2>
    {bk ? <>
      <Msg ok e="Your parking slot has been booked successfully." />
      <p>
        Booking <b>{bk.id}</b> for slot <b>{bk.slotId}</b> ({meta.icon} {meta.label})<br />
        Plate: <b>{bk.plate}</b> · Duration: <b>{formatDuration(bk.durationMinutes)}</b> · Total Fee: <b>Rs. {bk.totalFee}</b><br />
        <small style={{ color: 'var(--mu)' }}>Arrive within 15 minutes or the slot will auto-release. Your PDF ticket was downloaded.</small>
      </p>
      {qrUrl && <div style={{ textAlign: 'center' }}><div className="qr-box"><img src={qrUrl} alt={`QR code for ${bk.id}`} /></div><br /><small style={{ color: 'var(--mu)' }}>Entrance Check-In QR ({bk.id})</small></div>}
      <div className="actions" style={{ marginTop: 12 }}>
        <button className="btn" onClick={() => pdf(bk, s)}>📄 Download PDF Ticket</button>
        <button className="btn o" onClick={() => downloadQrImage(bk)}>💾 Save QR PNG</button>
        <button className="btn o" onClick={() => go('bookings')}>My Bookings</button>
      </div>
    </> : <>
      <Msg e={e} />
      <div className={'slot ' + (s ? s.status : 'available')} style={{ marginBottom: 16 }}>
        <div className="id">{id}</div>
        <span className="type-badge">{meta.icon} {meta.label} · Rs. {rate}/hr</span>
        <div className="st">{s ? s.area + ' · ' + s.status : ''}</div>
      </div>

      <label>Vehicle Number Plate</label>
      <input
        placeholder="e.g. KA 17 AB 1234"
        value={plate}
        maxLength={15}
        onChange={x => setPlate(x.target.value.toUpperCase())}
      />

      <div className="grid g2" style={{ gap: 10 }}>
        <div>
          <label>Start Time</label>
          <input type="datetime-local" value={startTime} onChange={x => setStartTime(x.target.value)} />
        </div>
        <div>
          <label>End Time</label>
          <input type="datetime-local" value={endTime} onChange={x => setEndTime(x.target.value)} />
        </div>
      </div>

      <div className="filters" style={{ marginTop: 0 }}>
        {[1, 2, 4, 8].map(h => (
          <button type="button" key={h} className="chip-btn" onClick={() => setHours(h)}>+{h} hr{h > 1 ? 's' : ''}</button>
        ))}
      </div>

      <div className="fee-box">
        <div>
          <small style={{ color: 'var(--mu)', fontWeight: 700 }}>Estimated Duration</small><br />
          <b>{durationMins >= 15 ? formatDuration(durationMins) : 'Select at least 15 mins'}</b>
        </div>
        <div style={{ textAlign: 'right' }}>
          <small style={{ color: 'var(--mu)', fontWeight: 700 }}>Total Fee (Rs. {rate}/hr)</small><br />
          <b style={{ fontSize: '1.35rem', color: 'var(--blue)' }}>Rs. {estFee}</b>
        </div>
      </div>

      <button className="btn green block" disabled={!s || s.status !== 'available' || durationMins < 15 || plate.trim().length < 4} onClick={book}>
        Book Now · Rs. {estFee}
      </button>
    </>}
  </div></div>
}

function MapPage({ go, slots, rec, geo }) {
  const l = slots || [], b = rec.best, far = geo.ref && !geo.demo && rec.zones.length && Math.min(...rec.zones.map(z => z.d)) > 3000
  return <div className="wrap"><Back go={go} to="home" /><h2>Parking Map</h2>
    <PlaceSearch dest={geo.dest} setDest={geo.setDest} />
    {geo.err && <div className="err">{geo.err} <button className="back" onClick={geo.ask}>Try again</button></div>}
    {far && <div className="card guide"><span>The parking area is far from {geo.dest ? 'that place' : 'you'}. See how it works nearby?</span><button className="btn sm" onClick={() => geo.setDemo(true)}>Place parking near it (demo)</button></div>}
    {geo.demo && <button className="back" onClick={() => geo.setDemo(false)}>Demo is on. Show real parking location</button>}
    {rec.zones.length > 0 && <Suspense fallback={<div className="card">Loading map…</div>}><LiveMap zones={rec.zones} pos={geo.pos} best={b} dest={geo.dest} /></Suspense>}
    {b && <div className="card guide">
      <div><small>Nearest parking</small><br /><b><Reco rec={rec} geo={geo} slots={slots} /></b></div>
      <div className="actions">
        <button className="btn green" onClick={() => geo.pick(rec.slot)}>Book {rec.slot}</button>
        <a className="btn o" href={mapsUrl(b, geo.pos)} target="_blank" rel="noreferrer">🧭 Navigate</a>
      </div>
    </div>}
    <Legend />
    <div className="lot"><div className="row">{l.slice(0, 6).map(x => bay(x, rec.slot))}</div>
      <div className="lane"><span className="drive">🚘</span>ENTRANCE → → →</div>
      <div className="row">{l.slice(6, 12).map(x => bay(x, rec.slot))}</div></div></div>
}

const fmtCountdown = secs => {
  const s = Math.max(0, Math.floor(secs))
  const m = Math.floor(s / 60), r = s % 60
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}

function Bookings({ go, user, slots, list, load, nowSec, pos }) {
  const [e, setE] = useState('')
  const [openQr, setOpenQr] = useState({})
  const cancel = async id => { try { await api(`/bookings/${id}/cancel`, 'POST'); load() } catch (x) { setE(x.message) } }
  const pdf = b => downloadTicket(b, user, (slots || []).find(x => x.id === b.slotId))
  const toggleQr = async b => {
    if (openQr[b.id]) { setOpenQr(p => ({ ...p, [b.id]: null })); return }
    const url = await makeQrDataUrl(b).catch(() => '')
    setOpenQr(p => ({ ...p, [b.id]: url }))
  }

  return <div className="wrap"><Back go={go} to="home" /><h2>My Bookings</h2><Msg e={e} />
    {list && !list.length && <div className="card">No bookings yet. <button className="back" onClick={() => go('find')}>Find Parking</button></div>}
    {(list || []).map(b => {
      const slot = (slots || []).find(x => x.id === b.slotId)
      const meta = SLOT_META[b.slotType || (slot && slot.type) || 'standard'] || SLOT_META.standard
      const rem = b.status === 'Booked' && b.expiresAt ? b.expiresAt - nowSec : null
      const tagClass = b.status === 'Checked in' ? 'Checked' : b.status
      return (
        <div key={b.id} className="card">
          <div className="bc">
            <div>
              <b>{b.id}</b> · Slot <b>{b.slotId}</b> ({meta.icon} {meta.label})<br />
              Plate: <b>{b.plate || '-'}</b> · Area: {slot ? slot.area : (b.area || '-')}<br />
              <small style={{ color: 'var(--mu)' }}>
                {b.startTime && b.endTime ? `${b.startTime} → ${b.endTime}` : b.date} · {formatDuration(b.durationMinutes)} · <b>Rs. {b.totalFee ?? 0}</b>
              </small>
              <div className="actions" style={{ marginTop: 6 }}>
                <span className={'tag ' + tagClass}>{b.status}</span>
                {rem !== null && (
                  <span className={'timer' + (rem <= 180 ? ' warn' : '')}>
                    ⏳ {rem > 0 ? `Arrive in ${fmtCountdown(rem)}` : 'Expiring…'}
                  </span>
                )}
              </div>
            </div>
            <div className="actions">
              <button className="btn o sm" onClick={() => pdf(b)}>📄 PDF</button>
              <button className="btn o sm" onClick={() => toggleQr(b)}>{openQr[b.id] ? 'Hide QR' : '📱 QR'}</button>
              {b.status === 'Booked' && slot && <a className="btn o sm" href={mapsUrl(slot, pos)} target="_blank" rel="noreferrer">🧭 Navigate</a>}
              {b.status === 'Booked' && <button className="btn red sm" onClick={() => cancel(b.id)}>Cancel</button>}
            </div>
          </div>
          {openQr[b.id] && (
            <div style={{ marginTop: 12, textAlign: 'center' }}>
              <div className="qr-box"><img src={openQr[b.id]} alt={`QR ticket ${b.id}`} /></div>
              <div style={{ fontSize: '.82rem', color: 'var(--mu)', marginBottom: 8 }}>Show this QR code to admin at the gate for check-in</div>
              <button className="btn o sm" onClick={() => downloadQrImage(b)}>💾 Save QR PNG</button>
            </div>
          )}
        </div>
      )
    })}
  </div>
}

const Bg = () => <div className="bgfx"><i className="blob b1" /><i className="blob b2" /><i className="blob b3" />
  {['🚗', '🅿️', '📍', '🚙', '🚕', '🅿️', '🚘'].map((c, i) => <span key={i} className="fl" style={{ left: (6 + i * 14) + '%', animationDelay: (-i * 2.3) + 's', animationDuration: (14 + i * 2) + 's' }}>{c}</span>)}
  <svg className="sky" viewBox="0 0 1200 120" preserveAspectRatio="none">{[[0, 60, 60], [70, 50, 90], [130, 70, 50], [210, 40, 100], [260, 80, 70], [350, 50, 110], [410, 60, 60], [480, 90, 85], [580, 50, 95], [640, 70, 55], [720, 60, 105], [790, 80, 65], [880, 50, 90], [940, 70, 50], [1020, 60, 100], [1090, 50, 70], [1150, 50, 85]].map(([x, w, h], i) => <rect key={i} x={x} y={120 - h} width={w} height={h} rx="3" />)}</svg></div>

function Profile({ user, go, setUser, logout }) {
  const [edit, setEdit] = useState(false); const [f, setF] = useState({ name: user.name, phone: user.phone }); const [e, setE] = useState(''); const [ok, setOk] = useState('')
  const save = async () => { try { setUser(await api('/me', 'PUT', f)); setEdit(false); setOk('Profile updated'); setE('') } catch (x) { setE(x.message) } }
  return <div className="wrap"><div className="card auth"><Back go={go} to="home" /><h2>My Profile</h2><Msg e={e} /><Msg ok e={ok} />
    {edit ? <><label>Full name</label><input value={f.name} onChange={x => setF({ ...f, name: x.target.value })} />
      <label>Phone number</label><input value={f.phone} onChange={x => setF({ ...f, phone: x.target.value })} />
      <div className="actions"><button className="btn" onClick={save}>Save changes</button><button className="btn o" onClick={() => setEdit(false)}>Cancel</button></div></> :
      <><p><b>Name:</b> {user.name}</p><p><b>Email:</b> {user.email}</p><p><b>Phone:</b> {user.phone}</p>
        <div className="actions"><button className="btn o" onClick={() => setEdit(true)}>Edit Profile</button><button className="btn red" onClick={logout}>Logout</button></div></>}</div></div>
}

function AdminHome({ go }) {
  return <div className="wrap"><div className="homebar"><Logo size={54} /><div><h2>Welcome, Admin</h2><small>Manage parking, bookings and users.</small></div></div>
    <NavCards go={go} items={[['🅿️', 'Manage Parking Slots', 'a-slots'], ['📋', 'View Bookings', 'a-bookings'], ['👥', 'Manage Users', 'a-users'], ['⚡', 'Parking Activity', 'a-sim']]} /></div>
}

function AdminSlots({ go, slots }) {
  const [e, setE] = useState(''); const [sel, setSel] = useState(null)
  const set = async (id, status) => { try { await api('/admin/slots/' + id, 'PUT', { status }); setE('') } catch (x) { setE(x.message) } }
  const d = (slots || []).find(s => s.id === sel)
  return <div className="wrap"><Back go={go} to="home" /><h2>Manage Parking Slots</h2><Legend /><Msg e={e} />
    {d && (
      <div className="card">
        <h3>Slot {d.id} details</h3>
        Area: {d.area} ({d.zone})<br />
        Type: {(SLOT_META[d.type] || SLOT_META.standard).label} (Rs. {d.rate || 40}/hr)<br />
        Status: {d.status}<br />
        Last updated: {d.updated}<br /><br />
        <button className="btn o sm" onClick={() => setSel(null)}>Close</button>
      </div>
    )}
    <div className="grid g4">
      {(slots || []).map(s => {
        const meta = SLOT_META[s.type] || SLOT_META.standard
        return (
          <div key={s.id} className={'slot ' + s.status}>
            <div className="id">{s.id}</div>
            <span className="type-badge">{meta.icon} {meta.label}</span>
            <div className="st">{s.status}</div>
            <div className="actions" style={{ justifyContent: 'center' }}>
              {s.status === 'available' && <button className="btn red sm" onClick={() => set(s.id, 'occupied')}>Set Occupied</button>}
              {s.status === 'occupied' && <button className="btn green sm" onClick={() => set(s.id, 'available')}>Set Available</button>}
              <button className="btn o sm" onClick={() => setSel(s.id)}>Details</button>
            </div>
          </div>
        )
      })}
    </div>
  </div>
}

function AdminBookings({ go }) {
  const [list, load] = useLive(() => api('/admin/bookings'), [])
  const [scanOpen, setScanOpen] = useState(false)
  const [q, setQ] = useState('')
  const [e, setE] = useState('')

  const checkIn = async bid => {
    const bk = await api(`/admin/bookings/${encodeURIComponent(bid)}/checkin`, 'POST')
    load()
    return bk
  }

  const cancelBooking = async bid => {
    setE('')
    try { await api(`/admin/bookings/${encodeURIComponent(bid)}/cancel`, 'POST'); load() } catch (x) { setE(x.message) }
  }

  const filtered = useMemo(() => {
    const term = q.trim().toLowerCase()
    if (!term) return list || []
    return (list || []).filter(b =>
      [b.id, b.driver, b.plate, b.slotId, b.status].some(v => String(v || '').toLowerCase().includes(term))
    )
  }, [list, q])

  return <div className="wrap">
    <Back go={go} to="home" />
    <div className="bc" style={{ marginBottom: 12 }}>
      <h2 style={{ margin: 0 }}>All Bookings</h2>
      <button className="btn" onClick={() => setScanOpen(true)}>📷 Scan QR / Check In</button>
    </div>
    <Msg e={e} />
    <input placeholder="🔎 Filter by Booking ID, driver, plate, slot, or status…" value={q} onChange={x => setQ(x.target.value)} />
    <div className="tw"><table>
      <thead><tr><th>Booking ID</th><th>Driver</th><th>Plate</th><th>Slot</th><th>Time &amp; Duration</th><th>Fee</th><th>Status</th><th>Actions</th></tr></thead>
      <tbody>
        {filtered.map(b => {
          const tagClass = b.status === 'Checked in' ? 'Checked' : b.status
          return (
            <tr key={b.id}>
              <td><b>{b.id}</b></td>
              <td>{b.driver}</td>
              <td><b>{b.plate || '-'}</b></td>
              <td>{b.slotId}</td>
              <td>
                <small>{b.startTime && b.endTime ? `${b.startTime} → ${b.endTime}` : b.date}</small><br />
                <small style={{ color: 'var(--mu)' }}>{formatDuration(b.durationMinutes)}</small>
              </td>
              <td><b>Rs. {b.totalFee ?? 0}</b></td>
              <td><span className={'tag ' + tagClass}>{b.status}</span></td>
              <td>
                <div className="actions">
                  {b.status === 'Booked' && (
                    <>
                      <button className="btn green sm" onClick={() => checkIn(b.id).catch(x => setE(x.message))}>Check In</button>
                      <button className="btn red sm" onClick={() => cancelBooking(b.id)}>Cancel</button>
                    </>
                  )}
                  {b.status === 'Checked in' && <button className="btn red sm" onClick={() => cancelBooking(b.id)}>Cancel</button>}
                </div>
              </td>
            </tr>
          )
        })}
        {list && !filtered.length && <tr><td colSpan="8">No matching bookings.</td></tr>}
      </tbody>
    </table></div>
    {scanOpen && <QrScannerModal onClose={() => setScanOpen(false)} onCheckIn={checkIn} />}
  </div>
}

function AdminUsers({ go }) {
  const [list, load] = useLive(() => api('/admin/users'), []); const [e, setE] = useState('')
  const toggle = async u => { try { await api('/admin/users/' + u.id, 'PUT', { active: !u.active }); load() } catch (x) { setE(x.message) } }
  const del = async u => { if (!confirm(`Delete ${u.name}?`)) return; try { await api('/admin/users/' + u.id, 'DELETE'); load() } catch (x) { setE(x.message) } }
  return <div className="wrap"><Back go={go} to="home" /><h2>Manage Users</h2><Msg e={e} /><div className="tw"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Joined</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>{(list || []).map(u => <tr key={u.id}><td>{u.name}</td><td>{u.email}</td><td>{u.phone}</td><td>{u.created}</td><td><span className={'tag ' + (u.active ? 'Active' : 'Disabled')}>{u.active ? 'Active' : 'Disabled'}</span></td>
      <td><div className="actions"><button className="btn o sm" onClick={() => toggle(u)}>{u.active ? 'Disable' : 'Enable'}</button><button className="btn red sm" onClick={() => del(u)}>Delete</button></div></td></tr>)}
      {list && !list.length && <tr><td colSpan="6">No registered drivers yet.</td></tr>}</tbody></table></div></div>
}

function Simulator({ go, slots }) {
  const [running, setRunning] = useState(false); const [e, setE] = useState('')
  const [acts] = useLive(() => api('/activity'), [])
  useEffect(() => { api('/sim/status').then(d => setRunning(d.running)) }, [])
  const call = async (p, r) => { try { await api('/sim/' + p, 'POST'); if (r !== undefined) setRunning(r); setE('') } catch (x) { setE(x.message) } }
  const c = cnt(slots || [])
  return <div className="wrap"><Back go={go} to="home" /><h2>Virtual Parking Simulator</h2><p style={{ color: 'var(--mu)' }}>Software-generated data only. Status: <b>{running ? 'Running' : 'Stopped'}</b></p><Msg e={e} />
    <div className="card actions">
      <button className="btn green" disabled={running} onClick={() => call('start', true)}>▶ Start Simulation</button>
      <button className="btn red" disabled={!running} onClick={() => call('stop', false)}>■ Stop Simulation</button>
      <button className="btn" onClick={() => call('entry')}>🚗 Simulate Vehicle Entry</button>
      <button className="btn" onClick={() => call('exit')}>🏁 Simulate Vehicle Exit</button>
      <button className="btn o" onClick={() => call('reset', false)}>↺ Reset Simulation</button></div>
    <div className="sum" style={{ marginBottom: 16 }}>
      <div className="pill" style={{ background: 'var(--lb)' }}>Total<b><CountUp n={c.total} /></b></div>
      <div className="pill" style={{ background: 'var(--gl)', color: 'var(--pill-g)' }}>Available<b><CountUp n={c.available} /></b></div>
      <div className="pill" style={{ background: 'var(--rl)', color: 'var(--pill-r)' }}>Occupied<b><CountUp n={c.occupied} /></b></div>
      <div className="pill" style={{ background: 'var(--yl)', color: 'var(--pill-y)' }}>Reserved<b><CountUp n={c.reserved} /></b></div></div>
    <div className="lot"><div className="row">{(slots || []).slice(0, 6).map(x => bay(x))}</div><div className="lane">LANE</div>
      <div className="row">{(slots || []).slice(6).map(x => bay(x))}</div></div>
    <div className="card"><h3>Recent Parking Activity</h3>{(acts || []).map((a, i) => <div className="act" key={i}><span>{a.msg}</span><small>{a.time}</small></div>)}{acts && !acts.length && 'No activity yet.'}</div></div>
}

export default function App() {
  const [user, setUser] = useState(null)
  const [page, setPage] = useState('welcome')
  const [sel, setSel] = useState(null)
  const [ready, setReady] = useState(false)
  const [dest, setDest] = useState(null)
  const [theme, setTheme] = useState(() => localStorage.getItem('sp_theme') || 'light')
  const [toasts, setToasts] = useState([])
  const [nowSec, setNowSec] = useState(() => Date.now() / 1000)

  const prevBookingsRef = useRef(null)
  const expiringSeenRef = useRef(new Set())

  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('sp_theme', theme)
  }, [theme])

  const notify = useCallback((kind, title, msg) => {
    const id = Date.now() + Math.random()
    setToasts(t => [...t.slice(-3), { id, kind, title, msg }])
    setTimeout(() => setToasts(t => t.filter(x => x.id !== id)), 6500)
  }, [])

  useEffect(() => {
    if (!token) return setReady(true)
    api('/me').then(u => { setUser(u); setPage('home') }).catch(() => { token = ''; localStorage.removeItem('sp_token') }).finally(() => setReady(true))
  }, [])

  const onAuth = d => {
    prevBookingsRef.current = null
    expiringSeenRef.current.clear()
    token = d.token
    localStorage.setItem('sp_token', token)
    setUser(d.user)
    setPage('home')
  }
  const logout = () => {
    closeStream()
    setDest(null)
    prevBookingsRef.current = null
    expiringSeenRef.current.clear()
    token = ''
    localStorage.removeItem('sp_token')
    setUser(null)
    setPage('welcome')
  }

  const [slots, reloadSlots] = useLive(() => user ? api('/slots') : Promise.resolve([]), [user && user.id])
  const [myBookings, reloadMyBookings] = useLive(
    () => user && user.role === 'driver' ? api('/bookings/mine') : Promise.resolve(null),
    [user && user.id, user && user.role]
  )

  // 1-second clock for booking countdowns, auto-expiry refresh & expiring-soon alerts
  useEffect(() => {
    if (!user || user.role !== 'driver') return
    const t = setInterval(() => setNowSec(Date.now() / 1000), 1000)
    return () => clearInterval(t)
  }, [user])

  // Detect booking status changes (admin cancel, expired, checked in)
  useEffect(() => {
    if (!myBookings || !user || user.role !== 'driver') return
    const prev = prevBookingsRef.current
    if (prev) {
      myBookings.forEach(b => {
        const old = prev.get(b.id)
        if (!old || old.status === b.status) return
        if (old.status === 'Booked' && b.status === 'Cancelled' && b.cancelledBy === 'admin') {
          notify('err', 'Booking Cancelled by Admin', `Your booking ${b.id} for slot ${b.slotId} was cancelled by an admin.`)
        } else if (old.status === 'Booked' && b.status === 'Expired') {
          notify('warn', 'Booking Expired', `Booking ${b.id} (${b.slotId}) auto-expired after 15 minutes.`)
        } else if (old.status === 'Booked' && b.status === 'Checked in') {
          notify('ok', 'Checked In', `You are checked in at slot ${b.slotId} (${b.id}).`)
        }
      })
    }
    prevBookingsRef.current = new Map(myBookings.map(b => [b.id, b]))
  }, [myBookings, user, notify])

  // Expiring soon (< 3 min) + trigger backend sync right when timer crosses 0
  useEffect(() => {
    if (!myBookings || !user || user.role !== 'driver') return
    let needRefresh = false
    myBookings.forEach(b => {
      if (b.status !== 'Booked' || !b.expiresAt) return
      const rem = b.expiresAt - nowSec
      if (rem > 0 && rem <= 180 && !expiringSeenRef.current.has(b.id)) {
        expiringSeenRef.current.add(b.id)
        notify('warn', 'Booking Expiring Soon', `Slot ${b.slotId} (${b.id}) expires in under 3 minutes!`)
      }
      if (rem <= 0) needRefresh = true
    })
    if (needRefresh) {
      reloadMyBookings()
      reloadSlots()
    }
  }, [nowSec, myBookings, user, notify, reloadMyBookings, reloadSlots])

  const geo = useGeo(!!user && user.role === 'driver')
  const ref = dest || geo.pos
  const rec = useMemo(() => recommend(slots, ref, geo.demo), [slots, ref, geo.demo])
  const pickSlot = id => { setSel(id); setPage('confirm') }
  const g = { ...geo, dest, setDest, ref, pick: pickSlot }
  if (!ready) return null
  const go = p => setPage(p)

  const bar = (
    <div className="top">
      <div className="brand" style={{ cursor: 'pointer' }} onClick={() => go(user ? 'home' : 'welcome')}><Logo size={32} /></div>
      <div className="actions">
        <button className="btn o sm" onClick={() => setTheme(t => t === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? '☀️ Light' : '🌙 Dark'}
        </button>
        {user && (
          <>
            <button className="btn o sm" onClick={() => go('home')}>Home</button>
            {user.role === 'driver' && <button className="btn o sm" onClick={() => go('profile')}>Profile</button>}
            <button className="btn sm red" onClick={logout}>Logout</button>
          </>
        )}
      </div>
    </div>
  )

  let v
  if (!user) v = page === 'register' ? <Register go={go} onAuth={onAuth} /> : page === 'login-admin' ? <Login role="admin" go={go} onAuth={onAuth} /> : page === 'login-driver' ? <Login role="driver" go={go} onAuth={onAuth} /> : <Welcome go={go} />
  else if (user.role === 'admin') v = { 'a-slots': <AdminSlots go={go} slots={slots} />, 'a-bookings': <AdminBookings go={go} />, 'a-users': <AdminUsers go={go} />, 'a-sim': <Simulator go={go} slots={slots} /> }[page] || <AdminHome go={go} />
  else v = {
    find: <Find go={go} slots={slots} pick={pickSlot} geo={g} />,
    confirm: <Confirm id={sel} go={go} slots={slots} user={user} notify={notify} onBooked={() => { reloadMyBookings(); reloadSlots() }} />,
    map: <MapPage go={go} slots={slots} rec={rec} geo={g} />,
    bookings: <Bookings go={go} user={user} slots={slots} list={myBookings} load={reloadMyBookings} nowSec={nowSec} pos={geo.pos} />,
    profile: <Profile user={user} go={go} setUser={setUser} logout={logout} />,
  }[page] || <DriverHome user={user} go={go} slots={slots} pick={pickSlot} rec={rec} geo={g} />

  return (
    <>
      <Bg />
      {bar}
      <ToastStack toasts={toasts} onClose={id => setToasts(t => t.filter(x => x.id !== id))} />
      <div className="page" key={page}>{v}</div>
      {(page === 'home' || page === 'welcome') && <Footer />}
    </>
  )
}
