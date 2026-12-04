<script setup lang="ts">
import { computed, defineAsyncComponent, ref } from 'vue'
import {
  addMinutesToTime,
  buildTimeSlots,
  dayScheduleFor,
  formatCOP,
  formatLocalDate,
  formatTime12,
  LOW_STOCK_THRESHOLD,
  MAX_PRODUCTS_PER_BOOKING,
  useBookingStore,
} from '../stores/booking'
import { describeWeekdays, formatMinutes } from '../lib/promotions'

const store = useBookingStore()

// Un producto se puede agregar si tiene stock y no se llegó al máximo por cita.
function canAddProduct(product: { id: string; stock: number }) {
  if (store.selectedProductIds.has(product.id)) return true
  return product.stock > 0 && store.selectedProductIds.size < MAX_PRODUCTS_PER_BOOKING
}

// Política de datos: se abre desde la casilla de autorización del paso "Datos".
const LegalModal = defineAsyncComponent(() => import('./LegalModal.vue'))
const privacyDoc = ref<import('../content/legal').LegalDoc | null>(null)
async function openPrivacyPolicy() {
  const { LEGAL_DOCS } = await import('../content/legal')
  privacyDoc.value = LEGAL_DOCS.find((d) => d.id === 'privacidad') ?? null
}

const stepIcons: Record<string, string> = {
  Barbero: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><polyline points="17 11 19 13 23 9"/></svg>`,
  Servicio: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><line x1="20" y1="4" x2="8.12" y2="15.88"/><line x1="14.47" y1="14.48" x2="20" y2="20"/><line x1="8.12" y1="8.12" x2="12" y2="12"/></svg>`,
  Fecha: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>`,
  Datos: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
  Productos: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z"/><path d="M3 6h18"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>`,
}
const checkIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg>`

const DAY_ABBREV = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const MONTHS = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
]

const days = computed(() => {
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  return Array.from({ length: 14 }, (_, i) => {
    const d = new Date(today)
    d.setDate(today.getDate() + i)
    return d
  })
})

function isSameDay(a: Date, b: Date) {
  return a.toDateString() === b.toDateString()
}

function isDayEnabled(day: Date): boolean {
  if (!store.isDateAllowedByPromo(day)) return false
  const daySchedule = dayScheduleFor(store.selectedBarberoSchedule, day, store.selectedBarberoOverrides)
  return daySchedule ? daySchedule.enabled : true
}

// Resumen de la promoción aplicada al servicio y día elegidos.
const serviceLabel = computed(() =>
  store.selectedService ? `${store.selectedService.name}${store.quantity > 1 ? ` x${store.quantity}` : ''}` : '',
)
const endTime = computed(() =>
  store.selectedTime ? addMinutesToTime(store.selectedTime, store.slotsNeeded * 30) : '',
)

// "Elegir otra fecha" — para cuando el cliente necesita un día más allá de
// los 14 que se ven en la rejilla rápida.
const showCustomDatePicker = ref(false)
const customDateInput = ref('')
const customDateError = ref('')

const minCustomDate = computed(() => formatLocalDate(new Date()))
// Máximo de anticipación para reservar (firestore.rules acepta hasta 100 días).
const MAX_DAYS_AHEAD = 90
const maxCustomDate = computed(() => {
  const d = new Date()
  d.setDate(d.getDate() + MAX_DAYS_AHEAD)
  return formatLocalDate(d)
})

function handleCustomDateChange() {
  customDateError.value = ''
  if (!customDateInput.value) return
  const [y, m, d] = customDateInput.value.split('-').map(Number)
  const picked = new Date(y!, m! - 1, d!)
  if (customDateInput.value < minCustomDate.value || customDateInput.value > maxCustomDate.value) {
    customDateError.value = `Puedes reservar desde hoy y hasta ${MAX_DAYS_AHEAD} días adelante.`
    return
  }
  if (!store.isDateAllowedByPromo(picked)) {
    customDateError.value = 'La promoción no aplica ese día. Elige otro o reserva sin promoción.'
    return
  }
  if (!isDayEnabled(picked)) {
    customDateError.value = `${store.selectedBarbero?.name ?? 'El barbero'} no trabaja ese día. Elige otro.`
    return
  }
  store.selectDate(picked)
}

const timeSlots = computed(() =>
  buildTimeSlots(store.selectedBarberoSchedule, store.selectedDate, store.bookedTimes, {
    slotsNeeded: store.slotsNeeded,
    overrides: store.selectedBarberoOverrides,
  }),
)

const fechaLarga = computed(() => {
  if (!store.selectedDate) return ''
  const d = store.selectedDate
  const weekday = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'][d.getDay()]
  return `${weekday}, ${d.getDate()} De ${MONTHS[d.getMonth()]} De ${d.getFullYear()}`
})

// Solo los pasos que requieren validación muestran un aviso o bloquean; los
// demás (Barbero/Servicio) avanzan solos apenas se elige algo.
const footerHint = computed(() => {
  if (store.currentStep === 'Barbero' && !store.selectedBarbero) return 'Selecciona un barbero para continuar'
  if (store.currentStep === 'Servicio' && !store.selectedService) return 'Selecciona un servicio para continuar'
  return ''
})

// Las pantallas "especiales" (cita guardada / recién confirmada) reemplazan
// todo el asistente: sin contador de pasos, sin migas y sin pie.
const isSpecialScreen = computed(() => store.isConfirmed || store.showStoredBooking)

function initial(name: string) {
  return name.charAt(0).toUpperCase()
}

const SHOP_ADDRESS = 'Cra. 95 #88-40, Aures II, Medellín, Antioquia, Colombia'

function buildGoogleCalendarUrl(opts: { title: string; start: Date; durationMinutes: number; details: string }) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const fmt = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}00`
  const end = new Date(opts.start.getTime() + opts.durationMinutes * 60000)
  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: opts.title,
    dates: `${fmt(opts.start)}/${fmt(end)}`,
    details: opts.details,
    location: SHOP_ADDRESS,
  })
  return `https://calendar.google.com/calendar/render?${params.toString()}`
}

// Botón de la pantalla de éxito "recién confirmada".
const justConfirmedGCalUrl = computed(() => {
  if (!store.selectedService || !store.selectedBarbero || !store.selectedDate || !store.selectedTime) return '#'
  const [h = 0, m = 0] = store.selectedTime.split(':').map(Number)
  const start = new Date(store.selectedDate)
  start.setHours(h, m, 0, 0)
  return buildGoogleCalendarUrl({
    title: `${store.selectedService.name} — North Side Barber Club`,
    start,
    durationMinutes: parseInt(store.selectedService.duration, 10) || 30,
    details: `Cita con ${store.selectedBarbero.name} en North Side Barber Club.`,
  })
})

// Botón de la pantalla "ya tienes una cita" (visita de regreso).
const storedGCalUrl = computed(() => {
  const b = store.storedBooking
  if (!b) return '#'
  return buildGoogleCalendarUrl({
    title: `${b.serviceName} — North Side Barber Club`,
    start: new Date(b.dateTimeISO),
    durationMinutes: parseInt(b.serviceDuration, 10) || 30,
    details: `Cita con ${b.barberoName} en North Side Barber Club.`,
  })
})

const storedFechaLarga = computed(() => {
  if (!store.storedBooking) return ''
  const d = new Date(store.storedBooking.dateTimeISO)
  const weekday = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'][d.getDay()]
  return `${weekday}, ${d.getDate()} de ${MONTHS[d.getMonth()]}`
})

// Marca local de la interfaz: si la persona cancela desde la pantalla de
// éxito, sus dos botones se cambian por una confirmación simple en vez de
// dejar un botón inútil de "cancelar una cita ya cancelada".
const cancelledJustNow = ref(false)

async function handleCancelJustConfirmed() {
  if (!store.lastCreatedCitaId) return
  const ok = await store.cancelBooking(store.lastCreatedCitaId)
  if (ok) cancelledJustNow.value = true
}
async function handleCancelStored() {
  if (!store.storedBooking) return
  const ok = await store.cancelBooking(store.storedBooking.citaId)
  if (ok) store.startNewBooking()
}
</script>

<template>
  <Teleport to="body">
    <div class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center px-4 py-8">
      <div class="relative w-full max-w-lg">
        <div
          class="absolute inset-x-6 -top-px h-px bg-gradient-to-r from-transparent via-primary to-transparent"
        ></div>
        <div class="bg-[#0e0e0e] border border-white/10 rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
          <!-- Encabezado -->
          <div class="flex items-start justify-between px-6 pt-5 pb-4 border-b border-white/10 shrink-0">
            <div>
              <h2 class="font-serif text-xl font-bold text-white">Reservar Cita</h2>
              <p v-if="!isSpecialScreen" class="text-xs text-primary mt-1">
                Paso {{ store.currentStepIndex + 1 }} de {{ store.steps.length }} — {{ store.currentStep }}
              </p>
            </div>
            <button
              type="button"
              class="w-8 h-8 rounded-full border border-white/10 flex items-center justify-center text-white/50 hover:text-white hover:border-white/30 transition shrink-0"
              aria-label="Cerrar"
              @click="store.close"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <!-- Indicador de pasos -->
          <div
            v-if="!isSpecialScreen"
            class="flex items-center justify-center gap-2 px-4 py-3 border-b border-white/10 overflow-x-auto shrink-0"
          >
            <template v-for="(step, index) in store.steps" :key="step">
              <button
                type="button"
                class="flex items-center gap-1.5 shrink-0"
                :disabled="index > store.currentStepIndex"
                @click="index < store.currentStepIndex ? store.goToStep(index) : null"
              >
                <span
                  class="w-6 h-6 rounded-full border flex items-center justify-center"
                  :class="
                    index < store.currentStepIndex
                      ? 'bg-primary border-primary text-white'
                      : index === store.currentStepIndex
                        ? 'border-primary text-primary'
                        : 'border-white/15 text-white/30'
                  "
                  v-html="index < store.currentStepIndex ? checkIcon : stepIcons[step]"
                ></span>
                <span
                  class="text-xs whitespace-nowrap"
                  :class="index === store.currentStepIndex ? 'text-primary' : index < store.currentStepIndex ? 'text-white/60' : 'text-white/30'"
                >
                  {{ step }}
                </span>
              </button>
              <span v-if="index < store.steps.length - 1" class="text-white/15 text-xs">›</span>
            </template>
          </div>

          <!-- Cuerpo -->
          <div class="px-6 py-5 overflow-y-auto grow">
            <p
              v-if="store.submitError && !isSpecialScreen"
              class="text-xs text-red-400 bg-red-500/10 border border-red-500/20 rounded-lg px-3 py-2 mb-4"
            >
              {{ store.submitError }}
            </p>

            <!-- Reserva con promoción (abierta desde el pop-up) -->
            <div
              v-if="store.activePromo && !isSpecialScreen && !store.isSubmitting"
              class="flex items-start gap-3 rounded-xl border border-[#f2b705]/40 bg-[#f2b705]/10 px-4 py-3 mb-5"
            >
              <span class="w-8 h-8 rounded-lg bg-[#f2b705]/20 text-[#f2b705] flex items-center justify-center shrink-0">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82Z" />
                  <line x1="7" y1="7" x2="7.01" y2="7" />
                </svg>
              </span>
              <div class="min-w-0 flex-1">
                <p class="text-xs tracking-wide text-[#f2b705] font-semibold">PROMOCIÓN</p>
                <p class="text-sm font-semibold text-white">{{ store.activePromo.title }}</p>
                <p v-if="store.activePromo.description" class="text-xs text-white/40 mt-0.5 whitespace-pre-line">
                  {{ store.activePromo.description }}
                </p>
                <!-- Ofertas: el cliente puede quitar las que no quiera -->
                <div class="mt-2 space-y-1.5">
                  <label
                    v-for="offer in store.activePromo.offers"
                    :key="offer.id"
                    class="flex items-start gap-2 cursor-pointer select-none"
                  >
                    <input
                      type="checkbox"
                      class="mt-0.5 w-4 h-4 shrink-0 accent-[#f2b705]"
                      :checked="store.selectedOfferIds.has(offer.id)"
                      @change="store.toggleOffer(offer.id)"
                    />
                    <span class="text-xs leading-snug">
                      <span class="text-white font-semibold">{{ offer.title }}</span>
                      <span class="text-white/50">
                        · {{ describeWeekdays(offer.weekdays) }}
                        <template v-if="offer.serviceNames.length"> · {{ offer.serviceNames.join(', ') }}</template>
                      </span>
                    </span>
                  </label>
                </div>
                <button
                  type="button"
                  class="text-xs text-white/40 hover:text-white/70 underline underline-offset-2 mt-1.5 transition"
                  @click="store.clearPromo"
                >
                  Reservar sin promoción
                </button>
              </div>
            </div>

            <!-- Ya tienes una cita agendada (localStorage + verificación en Firestore) -->
            <div v-if="store.showStoredBooking && store.storedBooking" class="py-6">
              <div class="w-14 h-14 mx-auto mb-4 rounded-full bg-primary/10 border border-primary/30 flex items-center justify-center text-primary">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <rect x="3" y="4" width="18" height="18" rx="2" />
                  <path d="M16 2v4M8 2v4M3 10h18" />
                </svg>
              </div>
              <h3 class="font-serif text-lg font-bold text-white text-center mb-1">Ya tienes una cita agendada</h3>
              <p class="text-sm text-white/50 text-center mb-5">
                {{ storedFechaLarga }} a las {{ formatTime12(store.storedBooking.time) }} con {{ store.storedBooking.barberoName }}.
              </p>

              <div class="border border-white/10 rounded-xl p-4 mb-5 space-y-1.5">
                <div class="flex items-center justify-between text-sm">
                  <span class="text-white/50">Servicio</span>
                  <span class="text-white font-semibold">{{ store.storedBooking.serviceName }}</span>
                </div>
                <div class="flex items-center justify-between text-sm">
                  <span class="text-white/50">Barbero</span>
                  <span class="text-white font-semibold">{{ store.storedBooking.barberoName }}</span>
                </div>
                <div class="flex items-center justify-between text-sm pt-1.5 border-t border-white/10">
                  <span class="text-white/50">Total</span>
                  <span class="text-primary font-bold">{{ formatCOP(store.storedBooking.total) }}</span>
                </div>
              </div>

              <div class="flex gap-3 mb-3">
                <button
                  type="button"
                  :disabled="store.isCancelling"
                  class="flex-1 text-sm font-semibold text-white bg-red-600 hover:bg-red-500 disabled:opacity-50 rounded-lg py-2.5 transition"
                  @click="handleCancelStored"
                >
                  {{ store.isCancelling ? 'Cancelando...' : 'Cancelar cita' }}
                </button>
                <a
                  :href="storedGCalUrl"
                  target="_blank"
                  rel="noopener"
                  class="flex-1 flex items-center justify-center gap-1.5 text-sm font-semibold text-white border border-white/15 hover:border-white/30 rounded-lg py-2.5 transition"
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" />
                  </svg>
                  Google Calendar
                </a>
              </div>
              <button type="button" class="w-full text-sm font-semibold text-primary hover:underline py-1" @click="store.startNewBooking">
                Agendar una nueva cita
              </button>
            </div>

            <!-- Pantalla de éxito (justo después de confirmar) -->
            <div v-else-if="store.isConfirmed" class="py-8 text-center">
              <div class="w-14 h-14 mx-auto mb-4 rounded-full bg-primary/10 border border-primary/30 flex items-center justify-center text-primary">
                <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <polyline points="20 6 9 17 4 12" />
                </svg>
              </div>
              <h3 class="font-serif text-lg font-bold text-white mb-1">¡Cita reservada!</h3>
              <p class="text-sm text-white/50 mb-6">
                Te esperamos {{ fechaLarga }} a las {{ formatTime12(store.selectedTime) }} con {{ store.selectedBarbero?.name }}.
              </p>

              <template v-if="!cancelledJustNow">
                <div class="flex gap-3 mb-3">
                  <button
                    type="button"
                    :disabled="store.isCancelling"
                    class="flex-1 text-sm font-semibold text-white bg-red-600 hover:bg-red-500 disabled:opacity-50 rounded-lg py-2.5 transition"
                    @click="handleCancelJustConfirmed"
                  >
                    {{ store.isCancelling ? 'Cancelando...' : 'Cancelar cita' }}
                  </button>
                  <a
                    :href="justConfirmedGCalUrl"
                    target="_blank"
                    rel="noopener"
                    class="flex-1 flex items-center justify-center gap-1.5 text-sm font-semibold text-white border border-white/15 hover:border-white/30 rounded-lg py-2.5 transition"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                      <rect x="3" y="4" width="18" height="18" rx="2" /><path d="M16 2v4M8 2v4M3 10h18" />
                    </svg>
                    Google Calendar
                  </a>
                </div>
                <button type="button" class="text-sm text-white/40 hover:text-white/70 transition" @click="store.close">
                  Cerrar
                </button>
              </template>
              <template v-else>
                <p class="text-sm text-red-400 mb-4">Tu cita fue cancelada.</p>
                <button
                  type="button"
                  class="bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] hover:from-[#5596ea] hover:to-[#336bb8] text-white font-semibold text-sm rounded-lg px-6 py-2.5 transition"
                  @click="store.close"
                >
                  Cerrar
                </button>
              </template>
            </div>

            <!-- Guardando (entre el clic en Confirmar y la respuesta de Firestore) -->
            <div v-else-if="store.isSubmitting" class="py-16 text-center">
              <div class="w-8 h-8 mx-auto mb-4 rounded-full border-2 border-primary/30 border-t-primary animate-spin"></div>
              <p class="text-sm text-white/40">Guardando tu cita...</p>
            </div>

            <!-- Paso 1: Barbero -->
            <template v-else-if="store.currentStep === 'Barbero'">
              <p class="text-xs tracking-wide text-white/40 mb-3">ELIGE TU BARBERO</p>
              <div class="space-y-3">
                <button
                  v-for="barbero in store.bookableBarberos"
                  :key="barbero.id"
                  type="button"
                  class="w-full flex items-center justify-between px-4 py-3.5 rounded-xl border transition text-left"
                  :class="
                    store.selectedBarberoId === barbero.id
                      ? 'border-primary/60 bg-primary/5'
                      : 'border-white/10 hover:border-white/25'
                  "
                  @click="store.selectBarbero(barbero.id)"
                >
                  <div class="flex items-center gap-3">
                    <div class="w-10 h-10 rounded-full flex items-center justify-center text-sm font-bold text-[#8cb8f5] bg-gradient-to-b from-[#1a3a6b] to-[#0f2140] border border-primary/30">
                      {{ initial(barbero.name) }}
                    </div>
                    <div>
                      <p class="text-sm font-semibold text-white">{{ barbero.name }}</p>
                      <p class="text-xs text-white/40">{{ barbero.role }}</p>
                    </div>
                  </div>
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="text-white/30 shrink-0">
                    <polyline points="9 18 15 12 9 6" />
                  </svg>
                </button>
              </div>
            </template>

            <!-- Paso 2: Servicio -->
            <template v-else-if="store.currentStep === 'Servicio'">
              <div
                v-if="store.selectedBarbero"
                class="flex items-center justify-between px-4 py-3 rounded-xl border border-white/10 mb-5"
              >
                <div class="flex items-center gap-3">
                  <div class="w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold text-[#8cb8f5] bg-gradient-to-b from-[#1a3a6b] to-[#0f2140] border border-primary/30">
                    {{ initial(store.selectedBarbero.name) }}
                  </div>
                  <p class="text-sm font-semibold text-white">{{ store.selectedBarbero.name }}</p>
                </div>
                <button type="button" class="text-xs font-semibold text-primary hover:underline" @click="store.goToStep(0)">
                  Cambiar
                </button>
              </div>

              <p v-if="store.isLoadingServices" class="text-sm text-white/30 text-center py-10">
                Cargando servicios...
              </p>
              <p v-else-if="store.serviceCategories.length === 0" class="text-sm text-white/30 text-center py-10">
                Todavía no hay servicios configurados.
              </p>

              <div v-for="category in store.visibleServiceCategories" :key="category.id" class="mb-6 last:mb-0">
                <p class="flex items-center gap-3 text-xs tracking-widest text-primary mb-3">
                  <span class="w-6 h-px bg-primary/40"></span>
                  {{ category.title.toUpperCase() }}
                  <span class="flex-1 h-px bg-primary/40"></span>
                </p>
                <div class="space-y-3">
                  <button
                    v-for="item in category.items"
                    :key="item.id"
                    type="button"
                    class="w-full flex items-center justify-between px-4 py-3.5 rounded-xl border transition text-left"
                    :class="
                      store.selectedServiceId === item.id
                        ? 'border-primary/60 bg-primary/5'
                        : 'border-white/10 hover:border-white/25'
                    "
                    @click="store.selectService(item.id)"
                  >
                    <div class="min-w-0">
                      <p class="text-sm font-semibold text-white">{{ item.name }}</p>
                      <!-- Descripción completa solo en el servicio elegido; en los demás, 2 líneas. -->
                      <p
                        v-if="item.description"
                        class="text-xs text-white/40 mt-0.5 whitespace-pre-line"
                        :class="store.selectedServiceId === item.id ? '' : 'line-clamp-2'"
                      >
                        {{ item.description }}
                      </p>
                    </div>
                    <div class="text-right shrink-0 ml-4 self-start">
                      <template v-if="store.promoPreviewFor(item)">
                        <p v-if="store.promoPreviewFor(item)!.quantity > 1" class="text-[11px] font-semibold text-[#f2b705]">
                          {{ store.promoPreviewFor(item)!.quantity }} x
                        </p>
                        <p
                          v-if="store.promoPreviewFor(item)!.price !== store.promoPreviewFor(item)!.regularPrice"
                          class="text-xs text-white/30 line-through"
                        >
                          {{ formatCOP(store.promoPreviewFor(item)!.regularPrice) }}
                        </p>
                        <p class="text-sm font-bold text-[#f2b705]">{{ formatCOP(store.promoPreviewFor(item)!.price) }}</p>
                      </template>
                      <p v-else class="text-sm font-bold text-primary">{{ formatCOP(item.price) }}</p>
                      <p class="text-xs text-white/40">{{ item.duration }}</p>
                    </div>
                  </button>
                </div>
              </div>
            </template>

            <!-- Paso 3: Fecha -->
            <template v-else-if="store.currentStep === 'Fecha'">
              <div
                v-if="store.selectedService"
                class="flex items-center justify-between px-4 py-3 rounded-xl border border-white/10 mb-6"
              >
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-white">
                    {{ serviceLabel }} —
                    {{ store.isPromoApplied ? formatMinutes(store.durationMinutes) : store.selectedService.duration }}
                  </p>
                  <p v-if="store.promoGifts.length" class="text-xs text-[#f2b705]/90">+ {{ store.promoGifts.join(' + ') }}</p>
                </div>
                <p class="text-sm font-bold shrink-0 ml-3" :class="store.isPromoApplied ? 'text-[#f2b705]' : 'text-primary'">
                  {{ formatCOP(store.servicePrice) }}
                </p>
              </div>

              <p class="text-xs tracking-wide text-white/40 mb-3">ELIGE UN DÍA</p>
              <p v-if="store.activePromo && store.chosenOffers.length" class="text-xs text-[#f2b705]/80 -mt-1 mb-3">
                Solo se muestran los días en que aplica la promoción.
              </p>
              <div class="grid grid-cols-7 gap-2 mb-2">
                <button
                  v-for="day in days"
                  :key="day.toISOString()"
                  type="button"
                  :disabled="!isDayEnabled(day)"
                  class="flex flex-col items-center justify-center rounded-lg border py-2.5 transition"
                  :class="
                    !isDayEnabled(day)
                      ? 'border-white/5 text-white/20 cursor-not-allowed'
                      : store.selectedDate && isSameDay(store.selectedDate, day)
                        ? 'bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] border-transparent text-white'
                        : 'border-white/10 text-white/70 hover:border-white/25'
                  "
                  @click="isDayEnabled(day) && store.selectDate(day)"
                >
                  <span class="text-xs">{{ DAY_ABBREV[day.getDay()] }}</span>
                  <span class="text-sm font-semibold">{{ day.getDate() }}</span>
                </button>
              </div>
              <p v-if="!isDayEnabled(days[0]!) && store.isDateAllowedByPromo(days[0]!)" class="text-xs text-amber-400/80 mb-3">
                {{ store.selectedBarbero?.name }} no está disponible hoy.
              </p>

              <div class="mb-6">
                <button
                  v-if="!showCustomDatePicker"
                  type="button"
                  class="text-xs font-semibold text-primary hover:underline"
                  @click="showCustomDatePicker = true"
                >
                  ¿Necesitas una fecha más adelante? Elegir otro día
                </button>

                <div v-else class="flex items-center gap-2 flex-wrap">
                  <input
                    v-model="customDateInput"
                    type="date"
                    :min="minCustomDate"
                    :max="maxCustomDate"
                    class="bg-[#151515] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/80 focus:outline-none focus:border-primary/50"
                    @change="handleCustomDateChange"
                  />
                  <button
                    type="button"
                    class="text-xs text-white/40 hover:text-white/70 transition"
                    @click="showCustomDatePicker = false"
                  >
                    Cancelar
                  </button>
                </div>

                <p v-if="customDateError" class="text-xs text-red-400 mt-2">{{ customDateError }}</p>
                <p
                  v-else-if="store.selectedDate && !days.some((d) => isSameDay(d, store.selectedDate!))"
                  class="text-xs text-white/50 mt-2"
                >
                  Fecha elegida: <span class="text-primary font-semibold">{{ fechaLarga }}</span>
                </p>
              </div>

              <p class="text-xs tracking-wide text-white/40 mb-3">HORARIOS DISPONIBLES</p>
              <p v-if="store.slotsNeeded > 1" class="text-xs text-white/50 -mt-1 mb-3">
                Tu cita dura {{ formatMinutes(store.durationMinutes) }}: se reservan {{ store.slotsNeeded }} horarios
                seguidos{{ store.selectedTime ? ` (${formatTime12(store.selectedTime)} a ${formatTime12(endTime)})` : '' }}.
              </p>
              <p v-if="store.isLoadingBookedTimes" class="text-sm text-white/30 py-4 text-center">Cargando horarios...</p>
              <p v-else-if="timeSlots.length === 0" class="text-sm text-white/30 py-4 text-center">
                No quedan horarios disponibles para este día.
              </p>
              <div v-else class="grid grid-cols-3 sm:grid-cols-6 gap-2">
                <button
                  v-for="slot in timeSlots"
                  :key="slot"
                  type="button"
                  class="rounded-lg border py-2 text-sm transition"
                  :class="
                    store.selectedTime === slot
                      ? 'bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] border-transparent text-white font-semibold'
                      : 'border-white/10 text-white/70 hover:border-white/25'
                  "
                  @click="store.selectTime(slot)"
                >
                  {{ formatTime12(slot) }}
                </button>
              </div>
            </template>

            <!-- Paso 4: Datos -->
            <template v-else-if="store.currentStep === 'Datos'">
              <div class="border border-white/10 rounded-xl p-4 mb-6">
                <p class="text-xs tracking-wide text-primary mb-3">RESUMEN</p>
                <div class="grid grid-cols-2 gap-4">
                  <div>
                    <p class="text-xs text-white/40 mb-0.5">Barbero</p>
                    <p class="text-sm font-semibold text-white">{{ store.selectedBarbero?.name }}</p>
                  </div>
                  <div>
                    <p class="text-xs text-white/40 mb-0.5">Servicio</p>
                    <p class="text-sm font-semibold text-white">{{ serviceLabel }}</p>
                  </div>
                  <div>
                    <p class="text-xs text-white/40 mb-0.5">Fecha</p>
                    <p class="text-sm font-semibold text-white">{{ fechaLarga }}</p>
                  </div>
                  <div>
                    <p class="text-xs text-white/40 mb-0.5">Hora</p>
                    <p class="text-sm font-semibold text-white">
                      {{ formatTime12(store.selectedTime) }}
                      <span v-if="store.slotsNeeded > 1" class="font-normal text-white/50">a {{ formatTime12(endTime) }}</span>
                    </p>
                  </div>
                  <div v-if="store.isPromoApplied" class="col-span-2">
                    <p class="text-xs text-white/40 mb-0.5">Promoción</p>
                    <p class="text-sm font-semibold text-[#f2b705]">
                      {{ store.activePromo?.title }} — {{ formatCOP(store.servicePrice) }}
                      <span v-if="store.promoGifts.length" class="font-normal text-white/60">+ {{ store.promoGifts.join(' + ') }}</span>
                    </p>
                    <p class="text-xs text-white/40">Duración: {{ formatMinutes(store.durationMinutes) }}</p>
                  </div>
                </div>
              </div>

              <div class="space-y-4">
                <!-- Cliente recordado en este dispositivo: no se le vuelven a pedir los datos. -->
                <div
                  v-if="store.savedCustomer"
                  class="flex items-center justify-between gap-3 px-4 py-3 rounded-xl border border-primary/30 bg-primary/5"
                >
                  <div class="flex items-center gap-3 min-w-0">
                    <div class="w-9 h-9 rounded-full flex items-center justify-center text-xs font-bold text-[#8cb8f5] bg-gradient-to-b from-[#1a3a6b] to-[#0f2140] border border-primary/30 shrink-0">
                      {{ initial(store.savedCustomer.name) }}
                    </div>
                    <div class="min-w-0">
                      <p class="text-sm font-semibold text-white truncate">{{ store.savedCustomer.name }}</p>
                      <p class="text-xs text-white/40">{{ store.savedCustomer.phone }}</p>
                    </div>
                  </div>
                  <button type="button" class="text-xs font-semibold text-primary hover:underline shrink-0" @click="store.forgetCustomer">
                    ¿No eres tú?
                  </button>
                </div>

                <template v-else>
                <div>
                  <label for="customer-name" class="block text-xs tracking-wide text-white/40 mb-2">
                    NOMBRE COMPLETO <span class="text-primary">*</span>
                  </label>
                  <input
                    id="customer-name"
                    v-model="store.customer.name"
                    type="text"
                    autocomplete="name"
                    maxlength="80"
                    placeholder="Tu nombre completo"
                    class="w-full bg-[#151515] border border-white/10 rounded-lg px-4 py-2.5 text-sm text-white placeholder-white/30 focus:outline-none focus:border-primary/50"
                  />
                </div>
                <div>
                  <label for="customer-phone" class="block text-xs tracking-wide text-white/40 mb-2">
                    CELULAR / WHATSAPP <span class="text-primary">*</span>
                  </label>
                  <input
                    id="customer-phone"
                    v-model="store.customer.phone"
                    type="tel"
                    inputmode="tel"
                    autocomplete="tel"
                    maxlength="20"
                    placeholder="+57 300 000 0000"
                    class="w-full bg-[#151515] border border-white/10 rounded-lg px-4 py-2.5 text-sm text-white placeholder-white/30 focus:outline-none focus:border-primary/50"
                  />
                  <p
                    v-if="store.customer.phone.trim() && !store.isPhoneValid"
                    class="text-xs text-red-400 mt-1.5"
                  >
                    Escribe un número válido (solo números, espacios, +, guiones o paréntesis).
                  </p>
                </div>
                </template>

                <!-- Autorización de tratamiento de datos (Ley 1581 de 2012, art. 9). Viene
                     marcada; se otorga al confirmar la reserva con la casilla marcada. -->
                <label class="flex items-start gap-3 cursor-pointer select-none">
                  <input
                    v-model="store.acceptedPrivacy"
                    type="checkbox"
                    class="mt-0.5 w-4 h-4 shrink-0 accent-[#4a8fe7]"
                  />
                  <span class="text-xs text-white/60 leading-relaxed">
                    Al confirmar la reserva autorizo a North Side Barber Club a tratar mi nombre y mi celular para
                    gestionar esta cita y contactarme sobre ella, según la
                    <button
                      type="button"
                      class="text-primary underline underline-offset-2 hover:opacity-80"
                      @click.prevent="openPrivacyPolicy"
                    >
                      política de tratamiento de datos</button
                    >.
                  </span>
                </label>
                <p v-if="!store.acceptedPrivacy" class="text-xs text-red-400 -mt-2">
                  Sin esta autorización no podemos agendar tu cita en línea. También puedes reservar por
                  WhatsApp.
                </p>
              </div>
            </template>

            <!-- Paso 5: Productos -->
            <template v-else-if="store.currentStep === 'Productos'">
              <div class="flex items-center gap-3 mb-4">
                <span class="w-9 h-9 rounded-lg bg-primary/10 border border-primary/30 flex items-center justify-center text-primary shrink-0">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4Z" />
                    <path d="M3 6h18" />
                    <path d="M16 10a4 4 0 0 1-8 0" />
                  </svg>
                </span>
                <div>
                  <p class="text-sm font-semibold text-white">Lleva algo para casa</p>
                  <p class="text-xs text-white/40">
                    Agrega productos para mantener tu estilo (máximo {{ MAX_PRODUCTS_PER_BOOKING }})
                  </p>
                </div>
              </div>

              <div class="space-y-3 mb-6">
                <button
                  v-for="product in store.products"
                  :key="product.id"
                  type="button"
                  :disabled="!canAddProduct(product)"
                  class="w-full flex items-center justify-between px-4 py-3.5 rounded-xl border transition text-left disabled:opacity-40 disabled:cursor-not-allowed"
                  :class="
                    store.selectedProductIds.has(product.id)
                      ? 'border-primary/60 bg-primary/5'
                      : 'border-white/10 hover:border-white/25'
                  "
                  @click="store.toggleProduct(product.id)"
                >
                  <div class="flex items-center gap-3">
                    <span class="w-9 h-9 rounded-lg bg-primary/10 border border-primary/20 flex items-center justify-center text-primary shrink-0">
                      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                        <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                        <line x1="12" y1="22.08" x2="12" y2="12" />
                      </svg>
                    </span>
                    <div>
                      <p class="text-sm font-semibold text-white">{{ product.name }}</p>
                      <p class="text-xs text-white/40">
                        {{ product.brand }}
                        <span v-if="product.stock <= 0" class="text-red-400 font-semibold">· Agotado</span>
                        <span v-else-if="product.stock <= LOW_STOCK_THRESHOLD" class="text-[#f2b705]">
                          · {{ product.stock === 1 ? 'Última unidad' : `Últimas ${product.stock}` }}
                        </span>
                      </p>
                    </div>
                  </div>
                  <div class="flex items-center gap-3 shrink-0 ml-4">
                    <p class="text-sm font-bold text-primary">{{ formatCOP(product.price) }}</p>
                    <span
                      class="w-7 h-7 rounded-md flex items-center justify-center border"
                      :class="
                        store.selectedProductIds.has(product.id)
                          ? 'bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] border-transparent text-white'
                          : 'border-white/15 text-white/40'
                      "
                    >
                      <svg v-if="store.selectedProductIds.has(product.id)" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                      <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <line x1="12" y1="5" x2="12" y2="19" />
                        <line x1="5" y1="12" x2="19" y2="12" />
                      </svg>
                    </span>
                  </div>
                </button>
              </div>

              <div class="border border-white/10 rounded-xl p-4">
                <p class="text-xs tracking-wide text-white/40 mb-3">RESUMEN DEL PEDIDO</p>
                <div class="space-y-1.5 mb-3">
                  <div v-if="store.selectedService" class="flex items-center justify-between text-sm">
                    <span class="text-white/70">{{ serviceLabel }}</span>
                    <span class="text-white/90">{{ formatCOP(store.servicePrice) }}</span>
                  </div>
                  <div v-for="gift in store.promoGifts" :key="gift" class="flex items-center justify-between text-sm">
                    <span class="text-[#f2b705]/90">{{ gift }}</span>
                    <span class="text-[#f2b705]/90">Gratis</span>
                  </div>
                  <div v-for="product in store.selectedProducts" :key="product.id" class="flex items-center justify-between text-sm">
                    <span class="text-white/70">{{ product.name }} x1</span>
                    <span class="text-white/90">{{ formatCOP(product.price) }}</span>
                  </div>
                </div>
                <div class="flex items-center justify-between pt-3 border-t border-white/10">
                  <span class="text-sm font-bold text-white">Total</span>
                  <span class="text-lg font-bold text-primary">{{ formatCOP(store.total) }}</span>
                </div>
              </div>
            </template>
          </div>

          <!-- Pie -->
          <div v-if="!isSpecialScreen" class="flex items-center justify-between px-6 py-4 border-t border-white/10 shrink-0">
            <button
              v-if="store.currentStepIndex > 0"
              type="button"
              class="flex items-center gap-1 text-sm text-white/50 hover:text-white transition"
              @click="store.back"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 18 9 12 15 6" /></svg>
              Anterior
            </button>
            <span v-else></span>

            <p v-if="footerHint" class="text-xs text-white/40">{{ footerHint }}</p>

            <button
              v-else-if="store.currentStep === 'Fecha'"
              type="button"
              :disabled="!store.isFechaValid"
              class="flex items-center gap-1 bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] hover:from-[#5596ea] hover:to-[#336bb8] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm rounded-lg px-4 py-2 transition"
              @click="store.next"
            >
              Continuar
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6" /></svg>
            </button>

            <button
              v-else-if="store.currentStep === 'Datos' && !store.isLastStep"
              type="button"
              :disabled="!store.isDatosValid"
              class="flex items-center gap-1 bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] hover:from-[#5596ea] hover:to-[#336bb8] disabled:opacity-40 disabled:cursor-not-allowed text-white font-semibold text-sm rounded-lg px-4 py-2 transition"
              @click="store.next"
            >
              Continuar
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6" /></svg>
            </button>

            <button
              v-else-if="store.isLastStep"
              type="button"
              :disabled="store.isSubmitting || !store.isDatosValid"
              class="flex items-center gap-1.5 bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] hover:from-[#5596ea] hover:to-[#336bb8] disabled:opacity-50 text-white font-semibold text-sm rounded-lg px-4 py-2 transition"
              @click="store.confirmBooking"
            >
              {{ store.isSubmitting ? 'Guardando...' : `Confirmar — ${formatCOP(store.total)}` }}
              <svg v-if="!store.isSubmitting" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12" /></svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  </Teleport>

  <LegalModal v-if="privacyDoc" :doc="privacyDoc" @close="privacyDoc = null" />
</template>
