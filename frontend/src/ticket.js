import { jsPDF } from 'jspdf'
import QRCode from 'qrcode'

const TYPE_LABEL = {
  standard: 'Standard',
  ev: 'EV Charging',
  disabled: 'Disabled-Friendly',
  'two-wheeler': 'Two-Wheeler',
}

export const getQrPayload = b => `SMARTPARK:${b.id}`

export const formatDuration = mins => {
  if (!mins && mins !== 0) return '-'
  const h = Math.floor(mins / 60), m = mins % 60
  if (h && m) return `${h} hr${h > 1 ? 's' : ''} ${m} min`
  if (h) return `${h} hr${h > 1 ? 's' : ''}`
  return `${m} min`
}

export async function makeQrDataUrl(b) {
  return QRCode.toDataURL(getQrPayload(b), {
    width: 300,
    margin: 4,
    errorCorrectionLevel: 'M',
    color: { dark: '#000000', light: '#ffffff' },
  })
}

export async function downloadQrImage(b) {
  const url = await makeQrDataUrl(b)
  const a = document.createElement('a')
  a.href = url
  a.download = `parking-qr-${b.id}.png`
  document.body.appendChild(a)
  a.click()
  a.remove()
}

export async function downloadTicket(b, user, slot) {
  const d = new jsPDF({ unit: 'mm', format: 'a5' }), W = 148
  const stype = TYPE_LABEL[b.slotType || (slot && slot.type) || 'standard'] || 'Standard'
  const areaText = slot ? `${slot.area} (${slot.zone})` : (b.area || '-')
  const windowText = b.startTime && b.endTime ? `${b.startTime} to ${b.endTime}` : (b.date || '-')
  const feeText = b.totalFee != null ? `Rs. ${b.totalFee}` : '-'

  d.setFillColor(31, 111, 235); d.rect(0, 0, W, 38, 'F')
  d.setFillColor(255, 255, 255); d.circle(20, 19, 8.5, 'F')
  d.setTextColor(31, 111, 235); d.setFont('helvetica', 'bold'); d.setFontSize(19); d.text('P', 20, 24.5, { align: 'center' })
  d.setTextColor(255, 255, 255); d.setFontSize(20); d.text('SmartPark', 33, 16)
  d.setFont('helvetica', 'normal'); d.setFontSize(8.5); d.text('Smart Parking Occupancy and Guidance Service', 33, 22.5)
  d.setFont('helvetica', 'bold'); d.setFontSize(11); d.text('Parking Booking Ticket', 33, 30.5)

  d.setFillColor(227, 247, 234); d.roundedRect(12, 43, W - 24, 32, 5, 5, 'F')
  d.setTextColor(21, 122, 65); d.setFontSize(9.5); d.text(`Reserved Slot · ${stype}`, W / 2, 51, { align: 'center' })
  d.setFontSize(34); d.text(b.slotId, W / 2, 68, { align: 'center' })

  const rows = [
    ['Booking ID', b.id],
    ['Driver', `${user.name} (${user.phone})`],
    ['Vehicle Plate', b.plate || '-'],
    ['Parking Area', areaText],
    ['Time Window', windowText],
    ['Duration', formatDuration(b.durationMinutes)],
    ['Total Fee', feeText],
    ['Status', b.status],
  ]

  let y = 84
  rows.forEach(([k, v]) => {
    d.setTextColor(93, 111, 135); d.setFont('helvetica', 'normal'); d.setFontSize(9.5); d.text(k, 14, y)
    d.setTextColor(23, 38, 60); d.setFont('helvetica', 'bold'); d.setFontSize(9.5); d.text(String(v), W - 14, y, { align: 'right' })
    d.setDrawColor(225, 235, 248); d.line(14, y + 2.5, W - 14, y + 2.5)
    y += 9.5
  })

  try {
    const qrUrl = await makeQrDataUrl(b)
    d.setFillColor(255, 255, 255); d.setDrawColor(213, 227, 245)
    d.roundedRect(W / 2 - 16, 160, 32, 32, 3, 3, 'FD')
    d.addImage(qrUrl, 'PNG', W / 2 - 14, 162, 28, 28)
  } catch {
    d.setTextColor(23, 38, 60); d.setFontSize(10); d.text(getQrPayload(b), W / 2, 178, { align: 'center' })
  }

  d.setTextColor(93, 111, 135); d.setFont('helvetica', 'normal'); d.setFontSize(8.2)
  d.text(`Scan QR code at entrance for check-in (${b.id})`, W / 2, 197, { align: 'center' })
  d.text('Arrival hold: 15 mins · Contact: geethanjalis0314@gmail.com', W / 2, 203, { align: 'center' })
  d.save('parking-ticket-' + b.id + '.pdf')
}
