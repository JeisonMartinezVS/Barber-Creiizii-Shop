import { defineStore } from 'pinia'
import { computed, reactive, ref } from 'vue'
import {
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  Timestamp,
  where,
  writeBatch,
} from 'firebase/firestore'
import { db } from '../config/firebase'
import { PRIVACY_POLICY_VERSION } from '../content/legalVersion'
import { addAudit, customerActor } from '../lib/audit'
import {
  isOfferValidOn,
  isPromoCurrent,
  offerAppliesToService,
  parseDurationMinutes,
  parsePromotion,
  slotsForMinutes,
  type PromoOffer,
  type Promotion,
} from '../lib/promotions'

export interface Barbero {
  id: string
  name: string
  role: string
  active: boolean
}

export interface ServiceItem {
  id: string
  name: string
  description: string
  duration: string
  price: number
}

export interface ServiceCategory {
  id: string
  title: string
  items: ServiceItem[]
}

export interface Product {
  id: string
  name: string
  brand: string
  price: number
  stock: number
}

// --- Stock -------------------------------------------------------------------
// Cada producto de una cita descuenta 1 unidad al reservar y la devuelve si la
// cita se cancela o se marca "no asistió". Las reglas de Firestore solo
// permiten mover el stock así, ligado a una cita en el mismo lote.

/** Máximo de productos por cita (lo que las reglas pueden verificar). */
export const MAX_PRODUCTS_PER_BOOKING = 3
/** Desde esta cantidad se avisa que el producto está por agotarse. */
export const LOW_STOCK_THRESHOLD = 3

const STOCK_HOLDING_STATUSES = ['pendiente', 'confirmada', 'completada']

/**
 * Cuánto cambia el stock de cada producto de una cita al pasar de un estado a
 * otro: -1 si empieza a retener el producto, +1 si lo libera, 0 si nada cambia.
 */
export function stockDeltaForStatusChange(from: string, to: string): -1 | 0 | 1 {
  const heldBefore = STOCK_HOLDING_STATUSES.includes(from)
  const holdsNow = STOCK_HOLDING_STATUSES.includes(to)
  if (heldBefore === holdsNow) return 0
  return holdsNow ? -1 : 1
}

export interface DaySchedule {
  label: string
  enabled: boolean
  start: string // "HH:MM"
  end: string
}

// getDay(): 0 = Domingo ... 6 = Sábado; este orden se respeta en todo el proyecto.
export const WEEKDAY_LABELS = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado']

// Horario por defecto para los barberos que aún no configuraron el suyo en
// TimeView.vue, para que nada falle antes de que lo editen.
export function defaultSchedule(): DaySchedule[] {
  return WEEKDAY_LABELS.map((label) => ({ label, enabled: true, start: '10:00', end: '21:00' }))
}

/**
 * Día especial: reemplaza el horario semanal en una fecha concreta (festivo,
 * vacaciones, un sábado que se trabaja hasta más tarde...).
 */
export interface ScheduleOverride {
  date: string // "YYYY-MM-DD"
  enabled: boolean
  start: string // "HH:MM"
  end: string
  note: string
}

/** Máximo de días especiales guardados por barbero (los pasados se limpian al guardar). */
export const MAX_SCHEDULE_OVERRIDES = 120

export function parseOverrides(raw: unknown): ScheduleOverride[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((o): o is Record<string, unknown> => !!o && typeof o === 'object')
    .filter((o) => typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date))
    .map((o) => ({
      date: o.date as string,
      enabled: o.enabled === true,
      start: typeof o.start === 'string' ? o.start : '10:00',
      end: typeof o.end === 'string' ? o.end : '21:00',
      note: typeof o.note === 'string' ? o.note : '',
    }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

/** Horario que aplica en una fecha: el día especial si existe, si no el semanal. */
export function dayScheduleFor(
  schedule: DaySchedule[],
  date: Date,
  overrides: ScheduleOverride[] = [],
): DaySchedule | undefined {
  const dateStr = formatLocalDate(date)
  const special = overrides.find((o) => o.date === dateStr)
  if (special) {
    return { label: WEEKDAY_LABELS[date.getDay()]!, enabled: special.enabled, start: special.start, end: special.end }
  }
  return schedule[date.getDay()]
}

export interface StoredBooking {
  citaId: string
  customerName: string
  barberoName: string
  serviceName: string
  serviceDuration: string
  dateTimeISO: string
  time: string
  total: number
  status: string
}

export const STEPS = ['Barbero', 'Servicio', 'Fecha', 'Datos', 'Productos'] as const
export type StepName = (typeof STEPS)[number]

export function formatCOP(value: number): string {
  return `$${value.toLocaleString('es-CO')}`
}

export function getSlotId(barberoId: string, date: string, time: string): string {
  return `${barberoId}_${date}_${time}`
}

/**
 * "13:00" → "1:00 PM". Las horas se guardan siempre en formato 24 h ("HH:MM");
 * esto es solo para mostrarlas.
 */
export function formatTime12(time: string | null | undefined): string {
  if (!time) return ''
  const [h, m] = time.split(':').map(Number)
  if (h === undefined || m === undefined || Number.isNaN(h) || Number.isNaN(m)) return time
  const period = h >= 12 ? 'PM' : 'AM'
  const hour12 = h % 12 === 0 ? 12 : h % 12
  return `${hour12}:${String(m).padStart(2, '0')} ${period}`
}

// Anticipación mínima para reservar: por ejemplo, a las 10:05 ya no se
// ofrece "10:00", solo desde el siguiente horario en adelante.
export const MIN_LEAD_MINUTES = 30

/**
 * Horarios libres ("HH:MM", cada 30 min) de un barbero en un día, según su
 * horario de trabajo y los horarios ya ocupados. Con `allowPast` (agenda desde
 * el panel) también se ofrecen las horas de hoy que ya pasaron y nadie tomó.
 * Con `slotsNeeded` > 1 (citas de más de 30 min) solo se ofrecen las horas
 * desde las que quedan libres esa cantidad de horarios seguidos.
 */
export function buildTimeSlots(
  schedule: DaySchedule[],
  date: Date | null,
  bookedTimes: string[],
  options: { allowPast?: boolean; slotsNeeded?: number; overrides?: ScheduleOverride[] } = {},
): string[] {
  if (!date) return []
  const daySchedule = dayScheduleFor(schedule, date, options.overrides)
  if (!daySchedule || !daySchedule.enabled) return []

  const [startH = 10, startM = 0] = daySchedule.start.split(':').map(Number)
  const [endH = 20, endM = 30] = daySchedule.end.split(':').map(Number)
  const startMinutes = startH * 60 + startM
  const endMinutes = endH * 60 + endM

  const allSlots: string[] = []
  for (let minutes = startMinutes; minutes <= endMinutes; minutes += 30) {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    allSlots.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`)
  }

  const free = allSlots.filter((slot) => !bookedTimes.includes(slot))
  const needed = Math.max(1, options.slotsNeeded ?? 1)
  let result = free.filter((slot) => consecutiveSlots(slot, needed).every((t) => free.includes(t)))

  if (!options.allowPast && date.toDateString() === new Date().toDateString()) {
    const cutoff = new Date(Date.now() + MIN_LEAD_MINUTES * 60000)
    result = result.filter((slot) => combineDateAndTime(date, slot) > cutoff)
  }

  return result
}

/** "19:00", 2 → ["19:00", "19:30"]: los horarios seguidos que ocupa una cita. */
export function consecutiveSlots(start: string, count: number): string[] {
  const [h = 0, m = 0] = start.split(':').map(Number)
  const base = h * 60 + m
  return Array.from({ length: Math.max(1, count) }, (_, i) => {
    const minutes = base + i * 30
    return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
  })
}

/** Hora en que termina una cita: "19:00" + 60 min → "20:00". */
export function addMinutesToTime(time: string, minutes: number): string {
  const [h = 0, m = 0] = time.split(':').map(Number)
  const total = h * 60 + m + minutes
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
}

/** Horario semanal del barbero (o el de por defecto si no tiene uno) y sus días especiales. */
export async function loadBarberoSchedule(
  barberoId: string,
): Promise<{ schedule: DaySchedule[]; overrides: ScheduleOverride[] }> {
  const snap = await getDoc(doc(db, 'empleados', barberoId))
  const data = snap.exists() ? (snap.data() as { schedule?: DaySchedule[]; scheduleOverrides?: unknown }) : undefined
  return {
    schedule: Array.isArray(data?.schedule) && data.schedule.length === 7 ? data.schedule : defaultSchedule(),
    overrides: parseOverrides(data?.scheduleOverrides),
  }
}

/** Horas ya ocupadas ("HH:MM") de un barbero en una fecha "YYYY-MM-DD". */
export async function loadBookedTimes(barberoId: string, dateStr: string): Promise<string[]> {
  const snapshot = await getDocs(
    query(collection(db, 'disponibilidad'), where('barberoId', '==', barberoId), where('date', '==', dateStr)),
  )
  return snapshot.docs
    .map((d) => d.data())
    .filter((slot) => slot.status !== 'cancelada')
    .map((slot) => slot.time as string)
}

const STORAGE_KEY = 'creiizii_last_booking'
const INACTIVE_STATUSES = ['cancelada', 'completada', 'no_asistio']

export function combineDateAndTime(date: Date, time: string): Date {
  const [hours = 0, minutes = 0] = time.split(':').map(Number)
  const combined = new Date(date)
  combined.setHours(hours, minutes, 0, 0)
  return combined
}

export function formatLocalDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function readStoredBooking(): StoredBooking | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return raw ? (JSON.parse(raw) as StoredBooking) : null
  } catch {
    return null
  }
}
// localStorage puede no estar disponible (modo privado o bloqueado): la cita
// ya quedó guardada en Firestore, así que un fallo aquí no debe romper nada.
function writeStoredBooking(booking: StoredBooking) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(booking))
  } catch {
    // Sin almacenamiento local: solo se pierde el recordatorio de la cita.
  }
}
function clearStoredBooking() {
  try {
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Igual que arriba.
  }
}

// --- Cliente recordado ------------------------------------------------------
// Tras la primera reserva, nombre y celular quedan en este dispositivo para no
// volver a pedirlos. En Firestore el cliente se guarda en clientes/{celular},
// así el mismo número nunca crea dos clientes, aunque reserve desde otro equipo.

export interface SavedCustomer {
  name: string
  phone: string
}

const CUSTOMER_STORAGE_KEY = 'creiizii_customer'

/**
 * Deja solo los dígitos del celular y quita el indicativo de Colombia, para que
 * "+57 300 000 0000" y "3000000000" sean el mismo cliente.
 */
export function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '')
  return digits.length === 12 && digits.startsWith('57') ? digits.slice(2) : digits
}

function readSavedCustomer(): SavedCustomer | null {
  try {
    const raw = localStorage.getItem(CUSTOMER_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as Partial<SavedCustomer>) : null
    return parsed?.name && parsed?.phone ? { name: parsed.name, phone: parsed.phone } : null
  } catch {
    return null
  }
}
function writeSavedCustomer(customer: SavedCustomer) {
  try {
    localStorage.setItem(CUSTOMER_STORAGE_KEY, JSON.stringify(customer))
  } catch {
    // Sin almacenamiento local: la próxima vez se vuelven a pedir los datos.
  }
}
function clearSavedCustomer() {
  try {
    localStorage.removeItem(CUSTOMER_STORAGE_KEY)
  } catch {
    // Igual que arriba.
  }
}

// Forma de los servicios guardados en `config.services`, la misma que
// escribe CutsView.vue.
interface RawServiceItem {
  name?: string
  description?: string
  price?: string | number
  duration?: string | number
  active?: boolean
}
interface RawService {
  title?: string
  items?: RawServiceItem[]
}

function parseServiceCategories(raw: RawService[] | undefined): ServiceCategory[] {
  return (raw || [])
    .map((service, serviceIndex) => ({
      id: `service-${serviceIndex}`,
      title: String(service.title || '').trim(),
      items: (service.items || [])
        .filter((item) => item.active !== false)
        .filter((item) => String(item.name || '').trim() !== '')
        .map((item, itemIndex) => ({
          id: `service-${serviceIndex}-item-${itemIndex}`,
          name: String(item.name || '').trim(),
          description: String(item.description || '').trim(),
          duration: item.duration ? String(item.duration) : '30 min',
          price: Number(String(item.price ?? '0').replace(/\D/g, '')) || 0,
        })),
    }))
    .filter((service) => service.title && service.items.length > 0)
}

export const useBookingStore = defineStore('booking', () => {
  const isOpen = ref(false)
  const isConfirmed = ref(false)
  const isSubmitting = ref(false)
  const submitError = ref<string | null>(null)
  const currentStepIndex = ref(0)

  // Barberos = personal (admin + empleados) en vivo desde /empleados. Solo se
  // toman id, nombre, rol y si está activo; nunca se registran los documentos
  // en consola (incluyen correo y celular). Incluye inactivos para que el
  // panel siga mostrando el nombre en citas antiguas; para reservar se usa
  // bookableBarberos.
  const barberos = ref<Barbero[]>([])

  onSnapshot(
    collection(db, 'empleados'),
    (snapshot) => {
      barberos.value = snapshot.docs
        .map((d) => {
          const data = d.data()
          return {
            id: d.id,
            name: String(data.name ?? ''),
            role: data.role === 'admin' ? 'Propietario' : 'Barbero',
            active: data.active !== false,
          } as Barbero
        })
        .filter((b) => b.name)
        .sort((a, b) => a.name.localeCompare(b.name))
    },
    (err) => console.error('No se pudieron cargar los empleados', err),
  )

  // Solo los barberos activos se pueden elegir al reservar.
  const bookableBarberos = computed(() => barberos.value.filter((b) => b.active))

  // Los precios ahora son UNOS SOLOS para todos los barberos — los pone el
  // admin en config.services (ya no viven en empleados/{uid}). Se cargan
  // una sola vez, en vivo, igual que barberos y productos.
  const serviceCategories = ref<ServiceCategory[]>([])
  const isLoadingServices = ref(true)
  onSnapshot(
    collection(db, 'config'),
    (snapshot) => {
      const configDoc = snapshot.docs[0]
      const data = configDoc ? (configDoc.data() as { services?: RawService[] }) : undefined
      serviceCategories.value = parseServiceCategories(data?.services)
      isLoadingServices.value = false
    },
    (err) => {
      console.error('No se pudieron cargar los servicios', err)
      serviceCategories.value = []
      isLoadingServices.value = false
    },
  )

  const products = ref<Product[]>([])
  onSnapshot(
    query(collection(db, 'productos'), where('active', '==', true), orderBy('name')),
    (snapshot) => {
      products.value = snapshot.docs.map((d) => {
        const data = d.data()
        return {
          id: d.id,
          name: data.name,
          brand: data.brand ?? '',
          price: data.price ?? 0,
          stock: Number(data.stock ?? 0),
        } as Product
      })
    },
    (err) => console.error('No se pudieron cargar los productos', err),
  )

  // Promociones activas (Admin → Promociones). Se usan para el pop-up de la
  // web y para reservar con la promoción aplicada.
  const promotions = ref<Promotion[]>([])
  onSnapshot(
    query(collection(db, 'promociones'), where('active', '==', true)),
    (snapshot) => {
      promotions.value = snapshot.docs
        .map((d) => parsePromotion(d.id, d.data()))
        .filter((p) => isPromoCurrent(p))
    },
    (err) => console.error('No se pudieron cargar las promociones', err),
  )

  // Promoción con la que se está reservando (se elige desde el pop-up).
  const activePromo = ref<Promotion | null>(null)

  const selectedBarberoId = ref<string | null>(null)
  const selectedServiceId = ref<string | null>(null)
  const selectedDate = ref<Date | null>(null)
  const selectedTime = ref<string | null>(null)
  const selectedProductIds = ref<Set<string>>(new Set())

  // Solo se piden nombre y celular (minimización de datos, Ley 1581).
  const customer = reactive({
    name: '',
    phone: '',
  })
  // Autorización para el tratamiento de datos. La casilla viene marcada por
  // defecto; la autorización se otorga al confirmar la reserva con ella
  // marcada (conducta inequívoca, Decreto 1377 de 2013, art. 7). Si la persona
  // la desmarca, no se puede reservar en línea.
  const acceptedPrivacy = ref(true)

  // Cliente recordado en este dispositivo (ver readSavedCustomer).
  const savedCustomer = ref<SavedCustomer | null>(readSavedCustomer())

  const lastCreatedCitaId = ref<string | null>(null)

  const storedBooking = ref<StoredBooking | null>(null)
  const showStoredBooking = ref(false)
  const isCancelling = ref(false)
  let hasCheckedStorage = false

  const bookedTimes = ref<string[]>([])
  const isLoadingBookedTimes = ref(false)

  // Productos que el cliente puede agregar (activos y con stock).
  const availableProducts = computed(() => products.value.filter((p) => p.stock > 0))

  // Pasos del asistente. Si no hay productos disponibles, el paso "Productos"
  // se omite y la reserva se confirma directamente desde "Datos".
  const steps = computed<StepName[]>(() =>
    availableProducts.value.length > 0 ? [...STEPS] : STEPS.filter((step) => step !== 'Productos'),
  )
  const currentStep = computed<StepName>(
    () => steps.value[currentStepIndex.value] ?? steps.value[steps.value.length - 1]!,
  )
  const isLastStep = computed(() => currentStepIndex.value >= steps.value.length - 1)

  const selectedBarbero = computed(
    () => bookableBarberos.value.find((b) => b.id === selectedBarberoId.value) ?? null,
  )

  const allServices = computed(() => serviceCategories.value.flatMap((category) => category.items))
  const selectedService = computed(
    () => allServices.value.find((s) => s.id === selectedServiceId.value) ?? null,
  )

  const selectedProducts = computed(() =>
    products.value.filter((p) => selectedProductIds.value.has(p.id)),
  )

  // --- Promoción ------------------------------------------------------------
  // El cliente elige cuáles ofertas de la promoción quiere (todas por defecto).
  // Al servicio y día elegidos se aplican las ofertas que coincidan: la que
  // cambia precio o cantidad (solo una) y todos los obsequios.
  const selectedOfferIds = ref<Set<string>>(new Set())

  const chosenOffers = computed<PromoOffer[]>(() =>
    activePromo.value ? activePromo.value.offers.filter((o) => selectedOfferIds.value.has(o.id)) : [],
  )

  function toggleOffer(id: string) {
    const set = new Set(selectedOfferIds.value)
    if (set.has(id)) set.delete(id)
    else set.add(id)
    selectedOfferIds.value = set
    // La hora elegida puede dejar de servir si cambia la duración.
    selectedTime.value = null
  }

  // Con promoción solo se ofrecen los servicios a los que aplica alguna oferta
  // elegida (si alguna aplica a todos, o ninguno coincide, se muestran todos).
  const visibleServiceCategories = computed(() => {
    const offers = chosenOffers.value
    if (offers.length === 0 || offers.some((o) => o.serviceNames.length === 0)) return serviceCategories.value
    const filtered = serviceCategories.value
      .map((category) => ({
        ...category,
        items: category.items.filter((item) => offers.some((o) => offerAppliesToService(o, item.name))),
      }))
      .filter((category) => category.items.length > 0)
    return filtered.length > 0 ? filtered : serviceCategories.value
  })

  /** Ofertas elegidas que aplican a ese servicio (y a ese día, si se da). */
  function offersFor(service: ServiceItem | null, date: Date | null): PromoOffer[] {
    const promo = activePromo.value
    if (!promo || !service) return []
    return chosenOffers.value.filter(
      (o) => offerAppliesToService(o, service.name) && (!date || isOfferValidOn(promo, o, date)),
    )
  }

  function mainOfferOf(offers: PromoOffer[]): PromoOffer | null {
    return offers.find((o) => o.promoPrice !== null || o.quantity > 1) ?? null
  }

  /** Cómo queda un servicio con la promoción (para la lista de servicios). */
  function promoPreviewFor(service: ServiceItem): { price: number; regularPrice: number; quantity: number } | null {
    const main = mainOfferOf(offersFor(service, null))
    if (!main) return null
    const regular = service.price * main.quantity
    return { price: main.promoPrice ?? regular, regularPrice: regular, quantity: main.quantity }
  }

  const appliedOffers = computed(() => offersFor(selectedService.value, selectedDate.value))
  const isPromoApplied = computed(() => appliedOffers.value.length > 0)
  const mainOffer = computed(() => mainOfferOf(appliedOffers.value))
  const quantity = computed(() => mainOffer.value?.quantity ?? 1)
  const regularPrice = computed(() => (selectedService.value?.price ?? 0) * quantity.value)
  const servicePrice = computed(() => mainOffer.value?.promoPrice ?? regularPrice.value)
  const promoGifts = computed(() => appliedOffers.value.filter((o) => o.gift).map((o) => o.gift))

  /** Tiempo total: servicio × cantidad + lo que sumen los obsequios. */
  const durationMinutes = computed(() => {
    const service = selectedService.value
    if (!service) return 30
    const extra = appliedOffers.value.reduce((sum, o) => sum + o.giftMinutes, 0)
    return parseDurationMinutes(service.duration) * quantity.value + extra
  })

  // Las citas con promoción ocupan los horarios seguidos que sume su tiempo;
  // las normales siguen ocupando un solo horario, como siempre.
  const slotsNeeded = computed(() => (isPromoApplied.value ? slotsForMinutes(durationMinutes.value) : 1))

  const total = computed(() => {
    const productsPrice = selectedProducts.value.reduce((sum, p) => sum + p.price, 0)
    return servicePrice.value + productsPrice
  })

  /** Días en que se puede reservar con la promoción activa. */
  function isDateAllowedByPromo(date: Date): boolean {
    const promo = activePromo.value
    if (!promo || chosenOffers.value.length === 0) return true
    if (selectedService.value) return offersFor(selectedService.value, date).length > 0
    return chosenOffers.value.some((o) => isOfferValidOn(promo, o, date))
  }

  const isFechaValid = computed(() => !!selectedDate.value && !!selectedTime.value)
  // Mismos límites que valida firestore.rules para las citas.
  const isNameValid = computed(() => {
    const name = customer.name.trim()
    return name.length >= 2 && name.length <= 80
  })
  const isPhoneValid = computed(() => /^[0-9+() -]{7,20}$/.test(customer.phone.trim()))
  const isDatosValid = computed(() => isNameValid.value && isPhoneValid.value && acceptedPrivacy.value)

  // El horario SÍ sigue siendo propio de cada barbero — esto no cambió.
  const selectedBarberoSchedule = ref<DaySchedule[]>(defaultSchedule())
  const selectedBarberoOverrides = ref<ScheduleOverride[]>([])

  async function fetchScheduleForBarbero(barberoId: string) {
    try {
      const { schedule, overrides } = await loadBarberoSchedule(barberoId)
      selectedBarberoSchedule.value = schedule
      selectedBarberoOverrides.value = overrides
    } catch (err) {
      console.error('No se pudo cargar el horario del barbero', err)
      selectedBarberoSchedule.value = defaultSchedule()
      selectedBarberoOverrides.value = []
    }
  }

  async function fetchBookedTimes() {
    if (!selectedBarberoId.value || !selectedDate.value) {
      bookedTimes.value = []
      return
    }
    isLoadingBookedTimes.value = true
    try {
      bookedTimes.value = await loadBookedTimes(selectedBarberoId.value, formatLocalDate(selectedDate.value))
    } catch (err) {
      console.error('No se pudieron cargar los horarios ocupados', err)
      bookedTimes.value = []
    } finally {
      isLoadingBookedTimes.value = false
    }
  }

  async function refreshStoredBooking() {
    const stored = readStoredBooking()
    if (!stored || new Date(stored.dateTimeISO).getTime() <= Date.now()) {
      storedBooking.value = null
      clearStoredBooking()
      hasCheckedStorage = true
      return
    }
    try {
      const snap = await getDoc(doc(db, 'citas', stored.citaId))
      if (snap.exists() && !INACTIVE_STATUSES.includes(snap.data().status)) {
        storedBooking.value = { ...stored, status: snap.data().status }
      } else {
        storedBooking.value = null
        clearStoredBooking()
      }
    } catch {
      storedBooking.value = stored
    }
    hasCheckedStorage = true
  }

  async function open() {
    activePromo.value = null
    await openModal()
  }

  /** Abre la reserva con una promoción aplicada (desde el pop-up). */
  async function openWithPromo(promo: Promotion) {
    activePromo.value = promo
    selectedOfferIds.value = new Set(promo.offers.map((o) => o.id))
    await openModal()
  }

  /** "Reservar sin promoción": vuelve a mostrar todos los servicios y días. */
  function clearPromo() {
    activePromo.value = null
    selectedOfferIds.value = new Set()
    selectedTime.value = null
  }

  async function openModal() {
    isOpen.value = true
    isConfirmed.value = false
    submitError.value = null

    if (!hasCheckedStorage) await refreshStoredBooking()

    if (storedBooking.value) {
      showStoredBooking.value = true
    } else {
      startNewBooking()
    }
  }
  function close() {
    isOpen.value = false
  }

  function startNewBooking() {
    showStoredBooking.value = false
    submitError.value = null
    currentStepIndex.value = 0
    selectedBarberoId.value = null
    selectedServiceId.value = null
    selectedDate.value = null
    selectedTime.value = null
    selectedProductIds.value = new Set()
    selectedBarberoSchedule.value = defaultSchedule()
    selectedBarberoOverrides.value = []
    bookedTimes.value = []
    customer.name = savedCustomer.value?.name ?? ''
    customer.phone = savedCustomer.value?.phone ?? ''
    acceptedPrivacy.value = true
  }

  // "¿No eres tú?": olvida el cliente de este dispositivo y vuelve a pedir datos.
  function forgetCustomer() {
    savedCustomer.value = null
    clearSavedCustomer()
    customer.name = ''
    customer.phone = ''
  }

  // Crea el cliente solo si ese celular no existe. Las reglas permiten crear
  // pero no sobrescribir, así que si el número ya está registrado el intento
  // se rechaza y se ignora: el cliente original queda intacto.
  async function registerCustomer(name: string, phone: string) {
    const phoneId = normalizePhone(phone)
    if (!phoneId) return
    try {
      const batch = writeBatch(db)
      batch.set(doc(db, 'clientes', phoneId), {
        name,
        phone,
        createdAt: serverTimestamp(),
        privacyConsent: true,
        privacyPolicyVersion: PRIVACY_POLICY_VERSION,
      })
      addAudit(batch, customerActor(name), {
        action: 'cliente.registrado',
        category: 'cliente',
        summary: `${name} se registró como cliente desde la web`,
        customerName: name,
        customerPhone: phone,
        targetId: phoneId,
      })
      await batch.commit()
    } catch {
      // Ya existía (o no hay conexión): la cita igual quedó guardada.
    }
  }

  function goToStep(index: number) {
    if (index >= 0 && index < steps.value.length) currentStepIndex.value = index
  }
  function next() {
    goToStep(currentStepIndex.value + 1)
  }
  function back() {
    goToStep(currentStepIndex.value - 1)
  }

  function selectBarbero(id: string) {
    selectedBarberoId.value = id
    fetchScheduleForBarbero(id)
    if (selectedDate.value) fetchBookedTimes()
    next()
  }
  function selectService(id: string) {
    selectedServiceId.value = id
    next()
  }
  function selectDate(date: Date) {
    selectedDate.value = date
    selectedTime.value = null
    fetchBookedTimes()
  }
  function selectTime(time: string) {
    selectedTime.value = time
  }
  function toggleProduct(id: string) {
    const set = new Set(selectedProductIds.value)
    if (set.has(id)) {
      set.delete(id)
    } else {
      const product = products.value.find((p) => p.id === id)
      if (!product || product.stock <= 0 || set.size >= MAX_PRODUCTS_PER_BOOKING) return
      set.add(id)
    }
    selectedProductIds.value = set
  }

  async function confirmBooking() {
    if (!selectedBarbero.value || !selectedService.value || !selectedDate.value || !selectedTime.value) {
      submitError.value = 'Falta información para completar la reserva.'
      return
    }
    if (!isDatosValid.value) {
      submitError.value = 'Revisa tu nombre, tu celular y la autorización de datos.'
      goToStep(steps.value.indexOf('Datos'))
      return
    }

    isSubmitting.value = true
    submitError.value = null

    const dateTime = combineDateAndTime(selectedDate.value, selectedTime.value)
    const dateStr = formatLocalDate(dateTime)
    const time = selectedTime.value
    const barbero = selectedBarbero.value
    const service = selectedService.value
    // Citas con promoción de más de 30 min ocupan varios horarios seguidos.
    const slotTimes = consecutiveSlots(time, slotsNeeded.value)

    // La cita y su horario se guardan en UN solo lote atómico: o se guardan
    // las dos o ninguna. Las reglas de Firestore validan que coincidan y que el
    // horario esté libre, así nadie puede ocupar horarios sin una cita real
    // ni se producen reservas dobles.
    const citaRef = doc(collection(db, 'citas'))
    const chosenProducts = selectedProducts.value
    // La promoción solo se guarda si de verdad aplica a este servicio y día.
    const promo = isPromoApplied.value ? activePromo.value : null
    const gifts = promoGifts.value.join(' + ').slice(0, 200)
    const promoFields = promo
      ? {
          promoId: promo.id,
          promoTitle: promo.title.slice(0, 80),
          promoGift: gifts,
          promoOfferIndex: mainOffer.value ? promo.offers.findIndex((o) => o.id === mainOffer.value!.id) : -1,
          regularPrice: regularPrice.value,
          quantity: quantity.value,
          durationMinutes: durationMinutes.value,
          slotTimes,
        }
      : {}
    const batch = writeBatch(db)
    // Cada producto elegido descuenta 1 unidad de stock en el mismo lote.
    for (const product of chosenProducts) {
      batch.update(doc(db, 'productos', product.id), { stock: increment(-1), stockCitaId: citaRef.id })
    }
    for (const slotTime of slotTimes) {
      batch.set(doc(db, 'disponibilidad', getSlotId(barbero.id, dateStr, slotTime)), {
        barberoId: barbero.id,
        date: dateStr,
        time: slotTime,
        status: 'pendiente',
        citaId: citaRef.id,
      })
    }
    batch.set(citaRef, {
      barberoId: barbero.id,
      barberoName: barbero.name,
      serviceId: service.id,
      serviceName: service.name,
      serviceDuration: service.duration,
      servicePrice: servicePrice.value,
      ...promoFields,
      products: chosenProducts.map((p) => ({ id: p.id, name: p.name, price: p.price })),
      productIds: chosenProducts.map((p) => p.id),
      total: total.value,
      dateTime: Timestamp.fromDate(dateTime),
      date: dateStr,
      time,
      customerName: customer.name.trim(),
      customerPhone: customer.phone.trim(),
      status: 'pendiente',
      createdAt: serverTimestamp(),
      privacyConsent: true,
      privacyPolicyVersion: PRIVACY_POLICY_VERSION,
    })
    addAudit(batch, customerActor(customer.name.trim()), {
      action: 'cita.creada',
      category: 'cita',
      summary: `${customer.name.trim()} reservó ${service.name} con ${barbero.name} para el ${dateStr} a las ${formatTime12(time)}`,
      citaId: citaRef.id,
      customerName: customer.name.trim(),
      customerPhone: customer.phone.trim(),
      barberoId: barbero.id,
      data: {
        barberoName: barbero.name,
        serviceName: service.name,
        date: dateStr,
        time,
        total: total.value,
        products: chosenProducts.map((p) => p.name),
        ...(promo
          ? {
              promo: promo.title,
              promoGift: gifts,
              quantity: quantity.value,
              regularPrice: regularPrice.value,
              durationMinutes: durationMinutes.value,
              slotTimes,
            }
          : {}),
      },
    })

    try {
      await batch.commit()
    } catch (err) {
      console.error('No se pudo guardar la cita', err)
      // Si el horario ya aparece ocupado, alguien lo tomó primero.
      await fetchBookedTimes()
      const soldOut = chosenProducts.filter(
        (chosen) => (products.value.find((p) => p.id === chosen.id)?.stock ?? 0) <= 0,
      )
      if (slotTimes.some((t) => bookedTimes.value.includes(t))) {
        submitError.value = 'Ese horario ya no está disponible. Por favor elige otro.'
        goToStep(steps.value.indexOf('Fecha'))
      } else if (soldOut.length > 0) {
        const set = new Set(selectedProductIds.value)
        soldOut.forEach((p) => set.delete(p.id))
        selectedProductIds.value = set
        submitError.value = `Se agotó: ${soldOut.map((p) => p.name).join(', ')}. Lo quitamos de tu reserva.`
      } else {
        submitError.value = 'No se pudo guardar tu cita. Intenta de nuevo o escríbenos por WhatsApp.'
      }
      isSubmitting.value = false
      return
    }

    lastCreatedCitaId.value = citaRef.id
    isConfirmed.value = true

    const record: StoredBooking = {
      citaId: citaRef.id,
      customerName: customer.name.trim(),
      barberoName: barbero.name,
      serviceName: service.name,
      serviceDuration: service.duration,
      dateTimeISO: dateTime.toISOString(),
      time,
      total: total.value,
      status: 'pendiente',
    }
    writeStoredBooking(record)
    storedBooking.value = record

    const customerData = { name: customer.name.trim(), phone: customer.phone.trim() }
    if (normalizePhone(customerData.phone) !== normalizePhone(savedCustomer.value?.phone ?? '')) {
      void registerCustomer(customerData.name, customerData.phone)
    }
    savedCustomer.value = customerData
    writeSavedCustomer(customerData)

    isSubmitting.value = false
  }

  async function cancelBooking(citaId: string): Promise<boolean> {
    isCancelling.value = true
    try {
      const citaRef = doc(db, 'citas', citaId)
      const citaSnap = await getDoc(citaRef)
      if (!citaSnap.exists()) return false
      const cita = citaSnap.data() as {
        barberoId: string
        barberoName?: string
        date: string
        time: string
        status: string
        productIds?: string[]
        slotTimes?: string[]
        customerName?: string
        customerPhone?: string
        serviceName?: string
      }
      // Solo las citas nuevas (con productIds) descontaron stock al reservarse.
      const restock = stockDeltaForStatusChange(cita.status, 'cancelada') === 1 ? (cita.productIds ?? []) : []
      // Una cita de promoción puede ocupar varios horarios: se liberan todos.
      const slotTimes = cita.slotTimes?.length ? cita.slotTimes : [cita.time]
      const slotRefs = slotTimes.map((t) => doc(db, 'disponibilidad', getSlotId(cita.barberoId, cita.date, t)))

      // Cancela la cita, devuelve el stock y libera el horario en el mismo
      // lote. Si falla (citas antiguas sin horario enlazado), se reintenta sin
      // el horario y, en último caso, solo la cita; el personal libera el
      // horario desde la agenda.
      const attempts = [
        { slot: true, stock: true },
        { slot: false, stock: true },
        { slot: false, stock: false },
      ]
      let lastError: unknown = null
      for (const attempt of attempts) {
        const batch = writeBatch(db)
        batch.update(citaRef, {
          status: 'cancelada',
          cancelledAt: serverTimestamp(),
          cancelledBy: 'cliente',
          cancelledByUid: '',
        })
        addAudit(batch, customerActor(cita.customerName ?? 'Cliente'), {
          action: 'cita.cancelada',
          category: 'cita',
          summary: `${cita.customerName ?? 'El cliente'} canceló su cita del ${cita.date} a las ${formatTime12(cita.time)} desde la web`,
          citaId,
          customerName: cita.customerName ?? '',
          customerPhone: cita.customerPhone ?? '',
          barberoId: cita.barberoId,
          changes: { status: { from: cita.status, to: 'cancelada' } },
          data: {
            barberoName: cita.barberoName ?? '',
            serviceName: cita.serviceName ?? '',
            date: cita.date,
            time: cita.time,
            slotReleased: attempt.slot,
          },
        })
        if (attempt.slot) slotRefs.forEach((slotRef) => batch.update(slotRef, { status: 'cancelada' }))
        if (attempt.stock) {
          for (const productId of restock) {
            batch.update(doc(db, 'productos', productId), { stock: increment(1), stockCitaId: citaId })
          }
        }
        try {
          await batch.commit()
          lastError = null
          break
        } catch (err) {
          lastError = err
        }
      }
      if (lastError) throw lastError

      if (storedBooking.value?.citaId === citaId) {
        storedBooking.value = null
        clearStoredBooking()
        showStoredBooking.value = false
      }
      return true
    } catch (err) {
      console.error('No se pudo cancelar la cita', err)
      return false
    } finally {
      isCancelling.value = false
    }
  }

  return {
    isOpen,
    isConfirmed,
    isSubmitting,
    submitError,
    currentStepIndex,
    currentStep,
    steps,
    isLastStep,
    availableProducts,
    barberos,
    bookableBarberos,
    serviceCategories,
    visibleServiceCategories,
    isLoadingServices,
    promotions,
    activePromo,
    isPromoApplied,
    servicePrice,
    promoPreviewFor,
    selectedOfferIds,
    chosenOffers,
    toggleOffer,
    appliedOffers,
    promoGifts,
    quantity,
    regularPrice,
    durationMinutes,
    slotsNeeded,
    isDateAllowedByPromo,
    openWithPromo,
    clearPromo,
    selectedBarberoSchedule,
    selectedBarberoOverrides,
    products,
    selectedBarberoId,
    selectedServiceId,
    selectedDate,
    selectedTime,
    selectedProductIds,
    customer,
    acceptedPrivacy,
    savedCustomer,
    isNameValid,
    isPhoneValid,
    lastCreatedCitaId,
    storedBooking,
    showStoredBooking,
    isCancelling,
    bookedTimes,
    isLoadingBookedTimes,
    selectedBarbero,
    allServices,
    selectedService,
    selectedProducts,
    total,
    isFechaValid,
    isDatosValid,
    open,
    close,
    startNewBooking,
    forgetCustomer,
    refreshStoredBooking,
    fetchScheduleForBarbero,
    goToStep,
    next,
    back,
    selectBarbero,
    selectService,
    selectDate,
    selectTime,
    toggleProduct,
    confirmBooking,
    cancelBooking,
  }
})