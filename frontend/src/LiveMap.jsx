import { useEffect, useRef } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'

export default function LiveMap({ zones, pos, best, dest }) {
  const el = useRef(), map = useRef(), layer = useRef(), fitted = useRef('')
  useEffect(() => {
    map.current = L.map(el.current).setView([zones[0].lat, zones[0].lng], 18)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map.current)
    layer.current = L.layerGroup().addTo(map.current)
    return () => map.current.remove()
  }, [])
  useEffect(() => {
    const g = layer.current; g.clearLayers(); const pts = []
    zones.forEach(z => {
      const col = z.free > 0 ? '#22a55b' : '#e5484d', rec = best && best.name === z.name
      L.marker([z.lat, z.lng], { icon: L.divIcon({ className: '', iconSize: [46, 46], iconAnchor: [23, 46], html: `<div class="pin ${rec ? 'rec' : ''}" style="background:${col}"><b>${z.name.replace('Zone ', '')}</b><small>${z.free} free</small></div>` }) })
        .addTo(g).bindTooltip(`${z.name}: ${z.free} of ${z.total} free`); pts.push([z.lat, z.lng])
    })
    if (pos) {
      L.marker([pos.lat, pos.lng], { icon: L.divIcon({ className: '', iconSize: [20, 20], html: '<div class="me"></div>' }) }).addTo(g).bindTooltip('You are here'); pts.push([pos.lat, pos.lng])
    }
    if (dest) { L.marker([dest.lat, dest.lng], { icon: L.divIcon({ className: '', iconSize: [34, 34], iconAnchor: [17, 17], html: '<div class="dest-pin">🎯</div>' }) }).addTo(g).bindTooltip('Your destination'); pts.push([dest.lat, dest.lng]) }
    const ref = dest || pos
    if (ref && best) L.polyline([[ref.lat, ref.lng], [best.lat, best.lng]], { color: '#1f6feb', dashArray: '8 8', weight: 4 }).addTo(g)
    const key = (pos ? 'p' : 'n') + (dest ? dest.lat.toFixed(4) : '') + zones[0].lat.toFixed(3) + zones[0].lng.toFixed(3)
    if (fitted.current !== key) { fitted.current = key; map.current.fitBounds(pts, { padding: [50, 50], maxZoom: 19 }) }
  }, [zones, pos, best, dest])
  return <div ref={el} className="map" />
}
