// Promociones configurables desde el panel (Admin → Promociones) y que se
// muestran en la web como pop-up. Al tocar la imagen se abre la reserva con la
// promoción ya aplicada (ver useBookingStore().openWithPromo(promo)).
//
// Una promoción (la imagen) puede traer VARIAS ofertas, cada una con sus
// propios días, servicios, precio, obsequio y tiempo. Ej. "Especial de
// diciembre":
//   1. Corte 2 x $35.000 — lunes a miércoles, 2 cortes (2 × 30 min = 60 min).
//   2. Mascarilla de puntos negros gratis — lunes a jueves, +15 min.
// El cliente se lleva todas las ofertas que apliquen al servicio y al día que
// elija, y la cita ocupa los horarios seguidos que sume el tiempo total.
//
// Se guardan en `promociones/{id}`. La imagen va dentro del mismo documento
// como data URL JPEG comprimida (el plan Spark no incluye Firebase Storage),
// por eso se reduce en el navegador antes de guardarla.

export interface PromoOffer {
  id: string
  /** Ej. "Corte 2 x $35.000". */
  title: string
  /** Días de la semana en que aplica (0 = domingo ... 6 = sábado). Vacío = todos. */
  weekdays: number[]
  /** Nombres de los servicios a los que aplica. Vacío = todos. */
  serviceNames: string[]
  /** Cuántas veces se hace el servicio (2 = "2 x"). */
  quantity: number
  /** Precio total de la oferta (por las `quantity` veces). null = precio normal. */
  promoPrice: number | null
  /** Obsequio o extra, p. ej. "Mascarilla de puntos negros gratis". */
  gift: string
  /** Minutos que suma el obsequio a la cita (0 si no toma tiempo). */
  giftMinutes: number
}

export interface Promotion {
  id: string
  title: string
  description: string
  /** data URL (JPEG) o URL pública. Vacío = sin imagen. */
  imageUrl: string
  active: boolean
  /** Se muestra como pop-up al entrar a la página. */
  showPopup: boolean
  /** "YYYY-MM-DD" o '' (sin límite). Aplica a todas las ofertas. */
  startDate: string
  endDate: string
  offers: PromoOffer[]
}

export const MAX_OFFERS = 6
export const MAX_QUANTITY = 4
export const MAX_GIFT_MINUTES = 120
/** Duración de cada horario de la agenda. */
export const SLOT_MINUTES = 30
/** Máximo de horarios seguidos que puede ocupar una cita (3 horas). */
export const MAX_SLOTS_PER_BOOKING = 6

export const WEEKDAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']
export const WEEKDAY_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']

function pad(n: number) {
  return String(n).padStart(2, '0')
}
function localDateStr(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.round(Number(value))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}

function parseWeekdays(value: unknown): number[] {
  return Array.isArray(value)
    ? (value as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6)
    : []
}

function parsePrice(value: unknown): number | null {
  return typeof value === 'number' && value >= 0 ? value : null
}

export function newOfferId(): string {
  return Math.random().toString(36).slice(2, 10)
}

export function parseOffer(raw: Record<string, unknown>, index: number): PromoOffer {
  return {
    id: String(raw.id ?? `oferta-${index}`),
    title: String(raw.title ?? ''),
    weekdays: parseWeekdays(raw.weekdays),
    serviceNames: Array.isArray(raw.serviceNames) ? (raw.serviceNames as unknown[]).map(String) : [],
    quantity: clampInt(raw.quantity, 1, MAX_QUANTITY, 1),
    promoPrice: parsePrice(raw.promoPrice),
    gift: String(raw.gift ?? ''),
    giftMinutes: clampInt(raw.giftMinutes, 0, MAX_GIFT_MINUTES, 0),
  }
}

export function parsePromotion(id: string, data: Record<string, unknown>): Promotion {
  const title = String(data.title ?? '')
  let offers = Array.isArray(data.offers)
    ? (data.offers as Record<string, unknown>[]).map((o, i) => parseOffer(o ?? {}, i))
    : []
  // Formato anterior (una sola oferta con los campos sueltos).
  if (offers.length === 0 && ('promoPrice' in data || 'gift' in data || 'weekdays' in data)) {
    offers = [parseOffer({ ...data, title, id: 'oferta-0' }, 0)]
  }
  return {
    id,
    title,
    description: String(data.description ?? ''),
    imageUrl: String(data.imageUrl ?? ''),
    active: data.active === true,
    showPopup: data.showPopup === true,
    startDate: String(data.startDate ?? ''),
    endDate: String(data.endDate ?? ''),
    offers,
  }
}

/** ¿La promoción está activa y dentro de sus fechas ese día? */
export function isPromoInRange(promo: Promotion, date: Date): boolean {
  if (!promo.active) return false
  const day = localDateStr(date)
  if (promo.startDate && day < promo.startDate) return false
  if (promo.endDate && day > promo.endDate) return false
  return true
}

/** ¿La oferta aplica ese día (rango de la promoción + día de la semana)? */
export function isOfferValidOn(promo: Promotion, offer: PromoOffer, date: Date): boolean {
  if (!isPromoInRange(promo, date)) return false
  return offer.weekdays.length === 0 || offer.weekdays.includes(date.getDay())
}

/** Activa y todavía vigente (no terminó). */
export function isPromoCurrent(promo: Promotion, now = new Date()): boolean {
  return promo.active && promo.offers.length > 0 && (!promo.endDate || promo.endDate >= localDateStr(now))
}

export function offerAppliesToService(offer: PromoOffer, serviceName: string): boolean {
  return offer.serviceNames.length === 0 || offer.serviceNames.includes(serviceName)
}

/** "Lunes, Martes y Miércoles" / "Todos los días". */
export function describeWeekdays(weekdays: number[]): string {
  if (weekdays.length === 0 || weekdays.length === 7) return 'Todos los días'
  // Lunes primero, domingo al final, como se lee normalmente.
  const names = [...weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7)).map((d) => WEEKDAY_NAMES[d]!)
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`
}

/** "30 min", "1 h", "1 h 30 min". */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h === 0) return `${m} min`
  return m === 0 ? `${h} h` : `${h} h ${m} min`
}

/** Minutos de un servicio a partir de su duración ("30 min", "1 hora", "1h 30m"...). */
export function parseDurationMinutes(duration: string): number {
  const text = duration.toLowerCase()
  const hours = /(\d+(?:[.,]\d+)?)\s*h/.exec(text)
  const mins = /(\d+)\s*m/.exec(text)
  let total = 0
  if (hours) total += Number(hours[1]!.replace(',', '.')) * 60
  if (mins) total += Number(mins[1])
  if (!hours && !mins) total = Number(/\d+/.exec(text)?.[0] ?? 0)
  return total > 0 ? Math.round(total) : SLOT_MINUTES
}

/** Horarios de 30 min que ocupa una duración (mínimo 1, máximo MAX_SLOTS_PER_BOOKING). */
export function slotsForMinutes(minutes: number): number {
  return Math.min(MAX_SLOTS_PER_BOOKING, Math.max(1, Math.ceil(minutes / SLOT_MINUTES)))
}

// --- Imagen -------------------------------------------------------------------

/** Tamaño máximo de la imagen ya comprimida (bytes del data URL). */
export const MAX_IMAGE_DATA_URL = 800_000

function loadImage(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      URL.revokeObjectURL(url)
      resolve(img)
    }
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('No se pudo leer la imagen'))
    }
    img.src = url
  })
}

/**
 * Reduce la imagen (máx. 1080 × 1920) y la convierte a JPEG, bajando la
 * calidad hasta que quepa en un documento de Firestore.
 */
export async function compressImage(file: File): Promise<string> {
  const img = await loadImage(file)
  let scale = Math.min(1, 1080 / img.width, 1920 / img.height)
  for (let attempt = 0; attempt < 6; attempt++) {
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.width * scale)
    canvas.height = Math.round(img.height * scale)
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('El navegador no permite procesar la imagen')
    ctx.fillStyle = '#000'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    for (const quality of [0.85, 0.75, 0.65]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality)
      if (dataUrl.length <= MAX_IMAGE_DATA_URL) return dataUrl
    }
    scale *= 0.8
  }
  throw new Error('La imagen es demasiado pesada, prueba con una más pequeña')
}
