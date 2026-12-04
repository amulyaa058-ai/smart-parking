import { useState, useEffect, useRef, useCallback } from 'react'
import jsQR from 'jsqr'

export default function QrScannerModal({ onClose, onCheckIn }) {
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState('')
  const [ok, setOk] = useState('')
  const [camOn, setCamOn] = useState(false)
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const rafRef = useRef(null)
  const busyRef = useRef(false)

  const stopCam = useCallback(() => {
    if (rafRef.current) cancelAnimationFrame(rafRef.current)
    rafRef.current = null
    if (streamRef.current) {
      streamRef.current.getTracks().forEach(t => t.stop())
      streamRef.current = null
    }
    setCamOn(false)
  }, [])

  useEffect(() => () => stopCam(), [stopCam])

  const submitCode = useCallback(async raw => {
    const clean = (raw || '').trim().replace(/^SMARTPARK:/i, '').toUpperCase()
    if (!clean) return setErr('Enter or scan a booking ID / QR code')
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true); setErr(''); setOk('')
    try {
      const bk = await onCheckIn(clean)
      setOk(`Checked in ${bk.driver} (${bk.plate || '-'}) at slot ${bk.slotId} (${bk.id})`)
      setCode('')
      stopCam()
    } catch (x) {
      setErr(x.message)
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [onCheckIn, stopCam])

  useEffect(() => {
    if (!camOn || !streamRef.current || !videoRef.current) return
    const v = videoRef.current
    v.srcObject = streamRef.current
    v.play().catch(() => {})

    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    let cancelled = false

    const tick = () => {
      if (cancelled || !streamRef.current) return
      if (v.readyState >= 2 && v.videoWidth > 0) {
        canvas.width = v.videoWidth
        canvas.height = v.videoHeight
        ctx.drawImage(v, 0, 0, canvas.width, canvas.height)
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
        const qr = jsQR(img.data, img.width, img.height, { inversionAttempts: 'attemptBoth' })
        if (qr && qr.data) {
          setCode(qr.data)
          submitCode(qr.data)
          return
        }
      }
      rafRef.current = requestAnimationFrame(tick)
    }
    rafRef.current = requestAnimationFrame(tick)
    return () => {
      cancelled = true
      if (rafRef.current) cancelAnimationFrame(rafRef.current)
    }
  }, [camOn, submitCode])

  const startCam = async () => {
    setErr(''); setOk('')
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return setErr('Camera is not supported in this browser. Upload a QR image or enter the Booking ID below.')
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } })
      streamRef.current = stream
      setCamOn(true)
    } catch {
      setErr('Could not access camera. Upload a QR image or enter the Booking ID below.')
    }
  }

  const onFile = e => {
    const f = e.target.files && e.target.files[0]
    e.target.value = ''
    if (!f) return
    setErr(''); setOk('')
    const img = new Image()
    const url = URL.createObjectURL(f)
    img.onload = () => {
      const maxDim = 900
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height))
      const w = Math.max(1, Math.round(img.width * scale))
      const h = Math.max(1, Math.round(img.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#ffffff'
      ctx.fillRect(0, 0, w, h)
      ctx.drawImage(img, 0, 0, w, h)
      const data = ctx.getImageData(0, 0, w, h)
      const qr = jsQR(data.data, data.width, data.height, { inversionAttempts: 'attemptBoth' })
      URL.revokeObjectURL(url)
      if (!qr || !qr.data) return setErr('No valid QR code found in that image.')
      setCode(qr.data)
      submitCode(qr.data)
    }
    img.onerror = () => { URL.revokeObjectURL(url); setErr('Could not read that image file.') }
    img.src = url
  }

  return (
    <div className="modal-backdrop" onClick={e => { if (e.target === e.currentTarget) { stopCam(); onClose() } }}>
      <div className="modal">
        <div className="bc" style={{ marginBottom: 10 }}>
          <h3 style={{ margin: 0 }}>📷 QR Ticket Check-In</h3>
          <button className="btn o sm" onClick={() => { stopCam(); onClose() }}>Close</button>
        </div>
        <p style={{ color: 'var(--mu)', fontSize: '.9rem', marginTop: 0 }}>
          Scan the driver&apos;s QR ticket with your camera, upload a QR image, or enter the Booking ID.
        </p>
        {err && <div className="err">{err}</div>}
        {ok && <div className="ok">{ok}</div>}

        <div className="actions" style={{ marginBottom: 10 }}>
          {!camOn
            ? <button className="btn sm" onClick={startCam}>🎥 Start Camera Scan</button>
            : <button className="btn red sm" onClick={stopCam}>■ Stop Camera</button>}
          <label className="btn o sm" style={{ margin: 0, cursor: 'pointer' }}>
            🖼️ Upload QR Image
            <input type="file" accept="image/*" onChange={onFile} style={{ display: 'none' }} />
          </label>
        </div>

        {camOn && (
          <>
            <div className="cam-box">
              <video ref={videoRef} playsInline muted />
            </div>
            <small style={{ color: 'var(--mu)', display: 'block', marginBottom: 10 }}>
              Camera active — point at the QR ticket to check in automatically.
            </small>
          </>
        )}

        <label>Booking ID or QR payload</label>
        <div className="sbar">
          <input
            style={{ margin: 0 }}
            placeholder="e.g. BK1A2B3C or SMARTPARK:BK1A2B3C"
            value={code}
            onChange={e => setCode(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && submitCode(code)}
          />
          <button className="btn green" disabled={busy} onClick={() => submitCode(code)}>
            {busy ? 'Checking…' : 'Check In'}
          </button>
        </div>
      </div>
    </div>
  )
}
