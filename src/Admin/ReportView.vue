<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { collection, doc, increment, onSnapshot, query, where, writeBatch } from 'firebase/firestore'
import { db } from '../config/firebase'
import { useAuthStore } from '../stores/auth'
import { formatLocalDate, formatTime12, stockDeltaForStatusChange, useBookingStore } from '../stores/booking'
import DashboardStats from '../components/dashboard/DashboardStats.vue'
import { deleteCita, releaseSlotIfOwned, updateCitaStatus } from '../lib/citaAudit'

const authStore = useAuthStore()
const bookingStore = useBookingStore() // lista viva de barberos, para el selector del admin

type CitaStatus = 'pendiente' | 'confirmada' | 'completada' | 'cancelada' | 'no_asistio'

interface Cita {
  id: string
  barberoId: string
  total: number
  date: string // "YYYY-MM-DD" — derivado de dateTime, no del campo string guardado
  time: string
  status: CitaStatus
  customerName: string
  customerPhone: string
  serviceName: string
  productIds: string[] // solo en citas que descontaron stock al reservarse
  slotTimes?: string[] // citas de promoción que ocupan varios horarios
}

// 'todos' solo existe para el admin — un empleado siempre ve lo suyo.
const scope = ref<string>(authStore.isAdmin ? 'todos' : (authStore.user?.uid ?? ''))

const scopeName = computed(() => {
  if (scope.value === 'todos') return 'Todo el equipo'
  return bookingStore.barberos.find((b) => b.id === scope.value)?.name ?? ''
})

const citas = ref<Cita[]>([])
const isLoading = ref(true)
let unsubscribe: (() => void) | null = null

function subscribe() {
  unsubscribe?.()
  isLoading.value = true
  const base = collection(db, 'citas')
  // Sin orderBy a propósito: para sumar/contar no hace falta que vengan
  // ordenadas, y así esta consulta nunca necesita un índice compuesto (el
  // que antes exigía barberoId + date era justo lo que fallaba en
  // silencio y dejaba los números de "Todo el equipo" pegados).
  const q =
    scope.value === 'todos' ? query(base) : query(base, where('barberoId', '==', scope.value))

  unsubscribe = onSnapshot(
    q,
    (snapshot) => {
      citas.value = snapshot.docs.map((d) => {
        const data = d.data() as {
          barberoId: string
          total: number
          status: CitaStatus
          dateTime?: { toDate: () => Date }
          date?: string
          time?: string
          customerName?: string
          customerPhone?: string
          serviceName?: string
          productIds?: string[]
          slotTimes?: string[]
        }
        const date = data.dateTime ? formatLocalDate(data.dateTime.toDate()) : (data.date ?? '')
        const time = data.time ?? (data.dateTime ? data.dateTime.toDate().toTimeString().slice(0, 5) : '')
        return {
          id: d.id,
          barberoId: data.barberoId,
          total: data.total,
          status: data.status,
          date,
          time,
          customerName: data.customerName ?? '',
          customerPhone: data.customerPhone ?? '',
          serviceName: data.serviceName ?? '',
          productIds: data.productIds ?? [],
          slotTimes: data.slotTimes,
        }
      })
      isLoading.value = false
    },
    (err) => {
      console.error('No se pudieron cargar los reportes', err)
      citas.value = [] // antes se quedaban los datos del scope anterior — ahora sí se limpian
      isLoading.value = false
    },
  )
}
watch(scope, subscribe, { immediate: true })
onUnmounted(() => unsubscribe?.())

// --- Cálculos -------------------------------------------------------------
const today = new Date()
const todayStr = formatLocalDate(today)

/** "YYYY-MM" de una fecha. */
function monthKeyOf(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}
/** "2026-11", -1 → "2026-10". */
function shiftMonth(key: string, delta: number) {
  const [y, m] = key.split('-').map(Number)
  return monthKeyOf(new Date(y!, m! - 1 + delta, 1))
}
function monthName(key: string, style: 'long' | 'short' = 'long') {
  const [y, m] = key.split('-').map(Number)
  const label = new Date(y!, m! - 1, 1).toLocaleDateString('es-CO', {
    month: style,
    year: style === 'long' ? 'numeric' : '2-digit',
  })
  return label.charAt(0).toUpperCase() + label.slice(1).replace('.', '')
}

const currentMonth = monthKeyOf(today)

// --- Mes que se está viendo ---------------------------------------------------
// "YYYY-MM". Arranca en el mes actual; con las flechas se recorren los
// meses anteriores. Todo el reporte (KPIs, gráficas, tabla) es de este mes.
const selectedMonth = ref(currentMonth)
const isCurrentMonth = computed(() => selectedMonth.value === currentMonth)
const previousMonth = computed(() => shiftMonth(selectedMonth.value, -1))

function goMonth(delta: number) {
  const next = shiftMonth(selectedMonth.value, delta)
  if (next > currentMonth) return
  selectedMonth.value = next
}

const monthLabel = computed(() => monthName(selectedMonth.value))
const previousMonthLabel = computed(() => monthName(previousMonth.value))

// --- Estadísticas por mes -----------------------------------------------------
interface MonthStats {
  key: string
  reservas: number
  completadas: number
  canceladas: number
  noAsistio: number
  ingresos: number // todas menos las canceladas (igual que siempre en este reporte)
  ticket: number // ingreso promedio por cita no cancelada
}

const statsByMonth = computed(() => {
  const map = new Map<string, MonthStats>()
  for (const c of citas.value) {
    const key = c.date.slice(0, 7)
    if (!key) continue
    let s = map.get(key)
    if (!s) {
      s = { key, reservas: 0, completadas: 0, canceladas: 0, noAsistio: 0, ingresos: 0, ticket: 0 }
      map.set(key, s)
    }
    s.reservas++
    if (c.status === 'completada') s.completadas++
    if (c.status === 'cancelada') s.canceladas++
    if (c.status === 'no_asistio') s.noAsistio++
    if (c.status !== 'cancelada') s.ingresos += c.total
  }
  for (const s of map.values()) {
    const vendidas = s.reservas - s.canceladas
    s.ticket = vendidas > 0 ? Math.round(s.ingresos / vendidas) : 0
  }
  return map
})

function statsFor(key: string): MonthStats {
  return (
    statsByMonth.value.get(key) ?? {
      key,
      reservas: 0,
      completadas: 0,
      canceladas: 0,
      noAsistio: 0,
      ingresos: 0,
      ticket: 0,
    }
  )
}

const selectedStats = computed(() => statsFor(selectedMonth.value))
const previousStats = computed(() => statsFor(previousMonth.value))

/** Variación porcentual; null si el mes anterior no tenía datos. */
function pctChange(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null
  return Math.round(((current - previous) / previous) * 100)
}

interface Delta {
  text: string
  tone: 'up' | 'down' | 'flat'
}
function deltaOf(current: number, previous: number, lowerIsBetter = false): Delta {
  const pct = pctChange(current, previous)
  if (pct === null) return { text: 'Nuevo', tone: lowerIsBetter ? 'down' : 'up' }
  if (pct === 0) return { text: '0%', tone: 'flat' }
  const better = lowerIsBetter ? pct < 0 : pct > 0
  return { text: `${pct > 0 ? '▲' : '▼'} ${Math.abs(pct)}%`, tone: better ? 'up' : 'down' }
}
const DELTA_COLORS: Record<Delta['tone'], string> = { up: '#34d399', down: '#f87171', flat: '#ffffff66' }

// --- Comparativa entre meses --------------------------------------------------
const RANGE_OPTIONS = [6, 12, 24] as const
const comparisonRange = ref<(typeof RANGE_OPTIONS)[number]>(6)

// Meses de la comparativa (del más viejo al más nuevo), terminando en el mes
// elegido. No arranca antes del primer mes con citas.
const comparisonMonths = computed(() => {
  const firstWithData = [...statsByMonth.value.keys()].sort()[0] ?? selectedMonth.value
  const months: MonthStats[] = []
  for (let i = comparisonRange.value - 1; i >= 0; i--) {
    const key = shiftMonth(selectedMonth.value, -i)
    if (key < firstWithData && key !== selectedMonth.value) continue
    months.push(statsFor(key))
  }
  return months
})
const maxComparisonIncome = computed(() => Math.max(1, ...comparisonMonths.value.map((m) => m.ingresos)))
const bestMonthKey = computed(() => {
  const withIncome = comparisonMonths.value.filter((m) => m.ingresos > 0)
  if (withIncome.length < 2) return ''
  return withIncome.reduce((best, m) => (m.ingresos > best.ingresos ? m : best)).key
})
const comparisonTotals = computed(() => {
  const months = comparisonMonths.value
  const ingresos = months.reduce((s, m) => s + m.ingresos, 0)
  const withData = months.filter((m) => m.reservas > 0).length || 1
  return {
    reservas: months.reduce((s, m) => s + m.reservas, 0),
    completadas: months.reduce((s, m) => s + m.completadas, 0),
    canceladas: months.reduce((s, m) => s + m.canceladas, 0),
    noAsistio: months.reduce((s, m) => s + m.noAsistio, 0),
    ingresos,
    promedioMensual: Math.round(ingresos / withData),
  }
})
// La tabla va del mes más nuevo al más viejo.
const comparisonRows = computed(() =>
  comparisonMonths.value
    .map((m) => ({ ...m, delta: deltaOf(m.ingresos, statsFor(shiftMonth(m.key, -1)).ingresos) }))
    .reverse(),
)

// Por barbero (solo "Todo el equipo"): mes elegido contra el anterior.
const barberoComparison = computed(() => {
  if (scope.value !== 'todos') return []
  const rows = new Map<string, { id: string; reservas: number; completadas: number; ingresos: number; prevIngresos: number }>()
  const row = (id: string) => {
    let r = rows.get(id)
    if (!r) {
      r = { id, reservas: 0, completadas: 0, ingresos: 0, prevIngresos: 0 }
      rows.set(id, r)
    }
    return r
  }
  for (const c of citas.value) {
    const key = c.date.slice(0, 7)
    if (key === selectedMonth.value) {
      const r = row(c.barberoId)
      r.reservas++
      if (c.status === 'completada') r.completadas++
      if (c.status !== 'cancelada') r.ingresos += c.total
    } else if (key === previousMonth.value && c.status !== 'cancelada') {
      row(c.barberoId).prevIngresos += c.total
    }
  }
  return [...rows.values()]
    .map((r) => ({ ...r, name: barberoName(r.id), delta: deltaOf(r.ingresos, r.prevIngresos) }))
    .sort((a, b) => b.ingresos - a.ingresos)
})
const maxBarberoIncome = computed(() => Math.max(1, ...barberoComparison.value.map((b) => b.ingresos)))

// Filtro opcional por día: "YYYY-MM-DD" o '' (= todo el mes).
const selectedDay = ref('')

// Mes y día se mantienen coherentes: elegir un día mueve el mes a ese día,
// y cambiar a un mes que no contiene el día elegido lo limpia.
watch(selectedDay, (day) => {
  if (day && !day.startsWith(selectedMonth.value)) selectedMonth.value = day.slice(0, 7)
})
watch(selectedMonth, (month) => {
  // El <input type="month"> puede quedar vacío o en un mes futuro.
  if (!/^\d{4}-\d{2}$/.test(month) || month > currentMonth) {
    selectedMonth.value = currentMonth
    return
  }
  if (selectedDay.value && !selectedDay.value.startsWith(month)) selectedDay.value = ''
})

const monthBounds = computed(() => {
  const [y, m] = selectedMonth.value.split('-').map(Number)
  const lastDay = new Date(y!, m!, 0).getDate()
  return { min: `${selectedMonth.value}-01`, max: `${selectedMonth.value}-${String(lastDay).padStart(2, '0')}` }
})

const tableLabel = computed(() => {
  if (!selectedDay.value) return monthLabel.value
  const [y, m, d] = selectedDay.value.split('-').map(Number)
  return new Date(y!, m! - 1, d!).toLocaleDateString('es-CO', { day: 'numeric', month: 'long', year: 'numeric' })
})

const monthCitas = computed(() =>
  citas.value
    .filter((c) => (selectedDay.value ? c.date === selectedDay.value : c.date.startsWith(selectedMonth.value)))
    .slice()
    .sort((a, b) => (a.date === b.date ? a.time.localeCompare(b.time) : a.date.localeCompare(b.date))),
)

// --- Paginación de la tabla ------------------------------------------------
const PAGE_SIZE = 10
const currentPage = ref(1)
const totalPages = computed(() => Math.max(1, Math.ceil(monthCitas.value.length / PAGE_SIZE)))
const pagedCitas = computed(() =>
  monthCitas.value.slice((currentPage.value - 1) * PAGE_SIZE, currentPage.value * PAGE_SIZE),
)
const pageStart = computed(() => (monthCitas.value.length === 0 ? 0 : (currentPage.value - 1) * PAGE_SIZE + 1))
const pageEnd = computed(() => Math.min(currentPage.value * PAGE_SIZE, monthCitas.value.length))

// Números de página a mostrar, con '…' cuando hay muchas: 1 … 4 5 6 … 12
const pageNumbers = computed<Array<number | '…'>>(() => {
  const total = totalPages.value
  const current = currentPage.value
  if (total <= 7) return Array.from({ length: total }, (_, i) => i + 1)
  const pages: Array<number | '…'> = [1]
  const from = Math.max(2, current - 1)
  const to = Math.min(total - 1, current + 1)
  if (from > 2) pages.push('…')
  for (let p = from; p <= to; p++) pages.push(p)
  if (to < total - 1) pages.push('…')
  pages.push(total)
  return pages
})

function goToPage(page: number) {
  currentPage.value = Math.min(Math.max(1, page), totalPages.value)
}

// Al cambiar filtros o barbero se vuelve a la primera página; si llegan
// datos nuevos y la página actual deja de existir, se ajusta a la última.
watch([selectedMonth, selectedDay, scope], () => (currentPage.value = 1))
watch(totalPages, (total) => {
  if (currentPage.value > total) currentPage.value = total
})

function barberoName(id: string) {
  return bookingStore.barberos.find((b) => b.id === id)?.name ?? '—'
}

function formatTableDate(dateStr: string) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y!, m! - 1, d!).toLocaleDateString('es-CO', { day: '2-digit', month: 'short' })
}
const ingresosTotales = computed(() =>
  citas.value.filter((c) => c.status !== 'cancelada').reduce((sum, c) => sum + c.total, 0),
)
const cortesHoy = computed(() => citas.value.filter((c) => c.date === todayStr && c.status === 'completada').length)
const pendientes = computed(() => citas.value.filter((c) => c.status === 'pendiente').length)

const money = (n: number) => `$${n.toLocaleString('es-CO')}`

// KPIs del mes elegido, cada uno comparado con el mes anterior.
const kpis = computed(() => {
  const s = selectedStats.value
  const p = previousStats.value
  return [
    { label: 'Reservas', value: String(s.reservas), accent: '#a78bfa', delta: deltaOf(s.reservas, p.reservas), prev: String(p.reservas) },
    { label: 'Ingresos', value: money(s.ingresos), accent: '#34d399', delta: deltaOf(s.ingresos, p.ingresos), prev: money(p.ingresos) },
    { label: 'Cortes completados', value: String(s.completadas), accent: '#4a8fe7', delta: deltaOf(s.completadas, p.completadas), prev: String(p.completadas) },
    { label: 'Ticket promedio', value: money(s.ticket), accent: '#f2b705', delta: deltaOf(s.ticket, p.ticket), prev: money(p.ticket) },
    {
      label: 'Canceladas / no asistió',
      value: String(s.canceladas + s.noAsistio),
      accent: '#f87171',
      delta: deltaOf(s.canceladas + s.noAsistio, p.canceladas + p.noAsistio, true),
      prev: String(p.canceladas + p.noAsistio),
    },
  ]
})

const generalKpis = computed(() => [
  { label: 'Ingresos totales (histórico)', value: money(ingresosTotales.value), accent: '#4a8fe7' },
  { label: 'Cortes completados hoy', value: String(cortesHoy.value), accent: '#4a8fe7' },
  { label: 'Pendientes (todas)', value: String(pendientes.value), accent: '#f2b705' },
])

// --- Ingresos día a día del mes elegido ----------------------------------------
const dailyIncome = computed(() => {
  const [y, m] = selectedMonth.value.split('-').map(Number)
  const lastDay = isCurrentMonth.value ? today.getDate() : new Date(y!, m!, 0).getDate()
  const totals = new Map<string, number>()
  for (const c of citas.value) {
    if (c.status === 'cancelada' || !c.date.startsWith(selectedMonth.value)) continue
    totals.set(c.date, (totals.get(c.date) ?? 0) + c.total)
  }
  return Array.from({ length: lastDay }, (_, i) => {
    const dateStr = `${selectedMonth.value}-${String(i + 1).padStart(2, '0')}`
    return { dateStr, dayLabel: String(i + 1), value: totals.get(dateStr) ?? 0 }
  })
})
const maxDailyIncome = computed(() => Math.max(1, ...dailyIncome.value.map((d) => d.value)))
const hasIncomeData = computed(() => dailyIncome.value.some((d) => d.value > 0))
const bestDay = computed(() =>
  dailyIncome.value.reduce<{ dateStr: string; value: number } | null>(
    (best, d) => (d.value > 0 && (!best || d.value > best.value) ? d : best),
    null,
  ),
)

const todayIncome = computed(() => dailyIncome.value.find((d) => d.dateStr === todayStr)?.value ?? 0)
const yesterdayStr = (() => {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  return formatLocalDate(d)
})()
const yesterdayIncome = computed(
  () =>
    citas.value
      .filter((c) => c.date === yesterdayStr && c.status !== 'cancelada')
      .reduce((sum, c) => sum + c.total, 0),
)
const incomeDelta = computed(() => todayIncome.value - yesterdayIncome.value)

// --- Distribución de estados ------------------------------------------------
const STATUS_LABELS: Record<CitaStatus, string> = {
  pendiente: 'Pendiente',
  confirmada: 'Confirmada',
  completada: 'Completada',
  cancelada: 'Cancelada',
  no_asistio: 'No asistió',
}
const STATUS_COLORS: Record<CitaStatus, string> = {
  pendiente: '#f2b705',
  confirmada: '#a78bfa',
  completada: '#34d399',
  cancelada: '#f87171',
  no_asistio: '#f2994a',
}
const selectedMonthCitas = computed(() => citas.value.filter((c) => c.date.startsWith(selectedMonth.value)))
const statusBreakdown = computed(() => {
  const counts: Partial<Record<CitaStatus, number>> = {}
  for (const cita of selectedMonthCitas.value) counts[cita.status] = (counts[cita.status] ?? 0) + 1
  const total = selectedMonthCitas.value.length || 1
  return (Object.keys(STATUS_LABELS) as CitaStatus[]).map((status) => ({
    status,
    label: STATUS_LABELS[status],
    color: STATUS_COLORS[status],
    count: counts[status] ?? 0,
    pct: Math.round(((counts[status] ?? 0) / total) * 100),
  }))
})

// --- Acciones de la tabla (igual que en la Agenda) --------------------------
const STATUS_ACTIONS: CitaStatus[] = ['pendiente', 'confirmada', 'completada', 'cancelada', 'no_asistio']

const actionError = ref('')

// Cambiar estado: el ajuste de stock va en el mismo lote que la cita.
const citaToStatus = ref<Cita | null>(null)
const isChangingStatus = ref(false)

function openStatus(cita: Cita) {
  actionError.value = ''
  citaToStatus.value = cita
}
function closeStatus() {
  if (isChangingStatus.value) return
  citaToStatus.value = null
}
async function setStatus(status: CitaStatus) {
  const cita = citaToStatus.value
  if (!cita || status === cita.status) return
  isChangingStatus.value = true
  actionError.value = ''
  const batch = writeBatch(db)
  updateCitaStatus(batch, authStore.auditActor, { ...cita, barberoName: barberoName(cita.barberoId) }, status)
  const delta = stockDeltaForStatusChange(cita.status, status)
  if (delta !== 0) {
    for (const productId of cita.productIds) {
      batch.update(doc(db, 'productos', productId), { stock: increment(delta), stockCitaId: cita.id })
    }
  }
  try {
    // Al cancelar, su horario queda libre en el mismo lote (si aún es suyo).
    if (status === 'cancelada') await releaseSlotIfOwned(batch, cita)
    await batch.commit()
  } catch (err) {
    console.error('No se pudo cambiar el estado de la cita', err)
    actionError.value =
      delta === -1 && cita.productIds.length
        ? `No se pudo reactivar la cita de ${cita.customerName}: alguno de sus productos no tiene stock.`
        : 'No se pudo cambiar el estado de la cita. Intenta de nuevo.'
  } finally {
    isChangingStatus.value = false
    citaToStatus.value = null
  }
}

// Eliminar: una cita pendiente o confirmada devuelve sus productos al stock.
const citaToDelete = ref<Cita | null>(null)
const isDeleting = ref(false)

function askDelete(cita: Cita) {
  actionError.value = ''
  citaToDelete.value = cita
}
function cancelDelete() {
  if (isDeleting.value) return
  citaToDelete.value = null
}
async function confirmDelete() {
  const cita = citaToDelete.value
  if (!cita) return
  isDeleting.value = true
  actionError.value = ''
  try {
    const batch = writeBatch(db)
    deleteCita(batch, authStore.auditActor, { ...cita, barberoName: barberoName(cita.barberoId) })
    if (cita.status === 'pendiente' || cita.status === 'confirmada') {
      for (const productId of cita.productIds) {
        batch.update(doc(db, 'productos', productId), { stock: increment(1), stockCitaId: cita.id })
      }
    }
    await releaseSlotIfOwned(batch, cita)
    await batch.commit()
  } catch (err) {
    console.error('No se pudo eliminar la cita', err)
    actionError.value = 'No se pudo eliminar la cita. Intenta de nuevo.'
  } finally {
    isDeleting.value = false
    citaToDelete.value = null
  }
}
</script>

<template>
  <div>
    <DashboardStats />

    <div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-4">
      <h1 class="font-serif text-xl font-bold text-white">
        Reportes <span class="text-white/40 font-normal text-base">— {{ scopeName }}</span>
      </h1>
      <select
        v-if="authStore.isAdmin"
        v-model="scope"
        class="bg-[#0e0e0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
      >
        <option value="todos">Todo el equipo</option>
        <option v-for="barbero in bookingStore.barberos" :key="barbero.id" :value="barbero.id">
          {{ barbero.name }}
        </option>
      </select>
    </div>

    <p v-if="isLoading" class="text-sm text-white/30 text-center py-10">Cargando reportes...</p>

    <template v-else>
      <!-- Selector de mes -->
      <div
        class="bg-[#0e0e0e] border border-white/10 rounded-xl px-4 py-3 mb-4 flex flex-wrap items-center justify-between gap-3"
      >
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="w-9 h-9 flex items-center justify-center rounded-lg border border-white/10 text-white/60 hover:text-white hover:border-white/30 transition"
            aria-label="Mes anterior"
            title="Mes anterior"
            @click="goMonth(-1)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="15 18 9 12 15 6" />
            </svg>
          </button>
          <div class="min-w-[170px] text-center">
            <p class="text-base font-semibold text-white">{{ monthLabel }}</p>
            <p class="text-[11px] text-white/40">
              {{ isCurrentMonth ? 'Mes en curso' : 'Mes cerrado' }} · comparado con {{ previousMonthLabel.toLowerCase() }}
            </p>
          </div>
          <button
            type="button"
            :disabled="isCurrentMonth"
            class="w-9 h-9 flex items-center justify-center rounded-lg border border-white/10 text-white/60 hover:text-white hover:border-white/30 transition disabled:opacity-30 disabled:pointer-events-none"
            aria-label="Mes siguiente"
            title="Mes siguiente"
            @click="goMonth(1)"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
        </div>
        <div class="flex items-center gap-2">
          <input
            v-model="selectedMonth"
            type="month"
            :max="currentMonth"
            title="Ir a un mes"
            class="bg-[#161616] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
          />
          <button
            v-if="!isCurrentMonth"
            type="button"
            class="px-3 py-2 text-xs rounded-lg border border-[#4a8fe7]/40 text-[#4a8fe7] hover:bg-[#4a8fe7]/10 transition"
            @click="selectedMonth = currentMonth"
          >
            Mes actual
          </button>
        </div>
      </div>

      <!-- KPIs del mes, contra el mes anterior -->
      <div class="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-4 mb-4">
        <div v-for="kpi in kpis" :key="kpi.label" class="bg-[#0e0e0e] border border-white/10 rounded-xl p-4">
          <p class="text-xs text-white/50 mb-2 leading-tight">{{ kpi.label }}</p>
          <p class="text-xl font-bold" :style="{ color: kpi.accent }">{{ kpi.value }}</p>
          <p class="text-[11px] mt-1.5">
            <span class="font-semibold" :style="{ color: DELTA_COLORS[kpi.delta.tone] }">{{ kpi.delta.text }}</span>
            <span class="text-white/30"> vs. {{ kpi.prev }}</span>
          </p>
        </div>
      </div>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-6">
        <div
          v-for="kpi in generalKpis"
          :key="kpi.label"
          class="bg-[#0e0e0e] border border-white/10 rounded-xl px-4 py-3 flex items-center justify-between gap-3"
        >
          <p class="text-xs text-white/50 leading-tight">{{ kpi.label }}</p>
          <p class="text-base font-bold" :style="{ color: kpi.accent }">{{ kpi.value }}</p>
        </div>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <!-- Ingresos día a día -->
        <div class="lg:col-span-2 bg-[#0e0e0e] border border-white/10 rounded-xl p-5">
          <div class="flex flex-wrap items-center justify-between gap-2 mb-4">
            <p class="text-sm font-semibold text-white">Ingresos día a día — {{ monthLabel }}</p>
            <p
              v-if="hasIncomeData && isCurrentMonth"
              class="text-xs"
              :class="incomeDelta >= 0 ? 'text-[#34d399]' : 'text-red-400'"
            >
              Hoy {{ money(todayIncome) }}
              <span class="text-white/30">vs. ayer {{ money(yesterdayIncome) }}</span>
              ({{ incomeDelta >= 0 ? '+' : '' }}{{ incomeDelta.toLocaleString('es-CO') }})
            </p>
            <p v-else-if="bestDay" class="text-xs text-white/40">
              Mejor día: <span class="text-[#34d399]">{{ formatTableDate(bestDay.dateStr) }} · {{ money(bestDay.value) }}</span>
            </p>
          </div>

          <div v-if="!hasIncomeData" class="h-[160px] flex items-center justify-center">
            <p class="text-sm text-white/30">Sin ingresos en este mes</p>
          </div>
          <div v-else class="flex items-end gap-[3px] h-[160px]">
            <div
              v-for="day in dailyIncome"
              :key="day.dateStr"
              class="flex-1 min-w-0 flex flex-col items-center justify-end h-full"
            >
              <div
                class="w-full rounded-t transition-all"
                :class="day.dateStr === todayStr ? 'bg-[#4a8fe7]' : 'bg-white/15 hover:bg-white/30'"
                :style="{ height: `${Math.max(2, (day.value / maxDailyIncome) * 100)}%` }"
                :title="`${formatTableDate(day.dateStr)}: ${money(day.value)}`"
              ></div>
              <span class="text-[9px] text-white/30 mt-1">{{ day.dayLabel }}</span>
            </div>
          </div>
        </div>

        <!-- Distribución de estados -->
        <div class="bg-[#0e0e0e] border border-white/10 rounded-xl p-5">
          <p class="text-sm font-semibold text-white mb-4">Estados — {{ monthLabel }}</p>
          <div v-if="selectedMonthCitas.length === 0" class="h-[140px] flex items-center justify-center">
            <p class="text-sm text-white/30">Sin citas en este mes</p>
          </div>
          <div v-else class="space-y-3">
            <div v-for="item in statusBreakdown" :key="item.status">
              <div class="flex items-center justify-between text-xs mb-1">
                <span class="text-white/60">{{ item.label }}</span>
                <span class="text-white/40">{{ item.count }}</span>
              </div>
              <div class="h-1.5 bg-white/5 rounded-full overflow-hidden">
                <div
                  class="h-full rounded-full transition-all"
                  :style="{ width: `${item.pct}%`, backgroundColor: item.color }"
                ></div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Comparativa entre meses -->
      <div class="bg-[#0e0e0e] border border-white/10 rounded-xl p-5 mt-4">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
          <div>
            <p class="text-sm font-semibold text-white">Comparativa entre meses</p>
            <p class="text-xs text-white/40 mt-0.5">
              Promedio mensual {{ money(comparisonTotals.promedioMensual) }} · toca una barra para ver ese mes
            </p>
          </div>
          <div class="inline-flex rounded-lg border border-white/10 p-0.5 text-xs self-start">
            <button
              v-for="range in RANGE_OPTIONS"
              :key="range"
              type="button"
              class="px-3 py-1.5 rounded-md transition"
              :class="
                comparisonRange === range
                  ? 'bg-[#4a8fe7]/20 text-[#4a8fe7] font-semibold'
                  : 'text-white/50 hover:text-white'
              "
              @click="comparisonRange = range"
            >
              {{ range }} meses
            </button>
          </div>
        </div>

        <!-- Barras de ingresos por mes -->
        <div class="flex items-end gap-1.5 sm:gap-2 h-[180px] mb-2">
          <button
            v-for="m in comparisonMonths"
            :key="m.key"
            type="button"
            class="group flex-1 min-w-0 flex flex-col items-center justify-end h-full"
            :title="`${monthName(m.key)}: ${money(m.ingresos)} · ${m.reservas} reservas`"
            @click="selectedMonth = m.key"
          >
            <span
              class="text-[10px] mb-1 whitespace-nowrap hidden sm:block"
              :class="m.key === selectedMonth ? 'text-[#4a8fe7] font-semibold' : 'text-white/40'"
            >
              {{ m.ingresos >= 1000000 ? `$${(m.ingresos / 1000000).toFixed(1)}M` : m.ingresos > 0 ? `$${Math.round(m.ingresos / 1000)}k` : '' }}
            </span>
            <div
              class="w-full rounded-t transition-all"
              :class="
                m.key === selectedMonth
                  ? 'bg-[#4a8fe7]'
                  : m.key === bestMonthKey
                    ? 'bg-[#34d399]/60 group-hover:bg-[#34d399]/80'
                    : 'bg-white/15 group-hover:bg-white/30'
              "
              :style="{ height: `${Math.max(2, (m.ingresos / maxComparisonIncome) * 100)}%` }"
            ></div>
          </button>
        </div>
        <div class="flex gap-1.5 sm:gap-2 mb-4">
          <span
            v-for="m in comparisonMonths"
            :key="m.key"
            class="flex-1 min-w-0 text-center text-[10px] truncate"
            :class="m.key === selectedMonth ? 'text-[#4a8fe7] font-semibold' : 'text-white/40'"
          >
            {{ monthName(m.key, 'short') }}
          </span>
        </div>
        <p v-if="bestMonthKey" class="text-[11px] text-white/40 mb-4">
          <span class="inline-block w-2 h-2 rounded-sm bg-[#34d399]/60 mr-1"></span>
          Mejor mes del periodo: <span class="text-[#34d399]">{{ monthName(bestMonthKey) }}</span>
        </p>

        <!-- Tabla mes a mes -->
        <div class="overflow-x-auto -mx-5 px-5">
          <table class="w-full text-sm min-w-[720px]">
            <thead>
              <tr class="text-left text-xs text-white/40 border-b border-white/10">
                <th class="py-2 pr-4 font-medium">Mes</th>
                <th class="py-2 pr-4 font-medium text-right">Reservas</th>
                <th class="py-2 pr-4 font-medium text-right">Completadas</th>
                <th class="py-2 pr-4 font-medium text-right">Canceladas</th>
                <th class="py-2 pr-4 font-medium text-right">No asistió</th>
                <th class="py-2 pr-4 font-medium text-right">Ticket prom.</th>
                <th class="py-2 pr-4 font-medium text-right">Ingresos</th>
                <th class="py-2 pl-2 font-medium text-right">vs. mes anterior</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="row in comparisonRows"
                :key="row.key"
                class="border-b border-white/5 cursor-pointer transition-colors"
                :class="row.key === selectedMonth ? 'bg-[#4a8fe7]/10' : 'hover:bg-white/[0.03]'"
                @click="selectedMonth = row.key"
              >
                <td class="py-2.5 pr-4" :class="row.key === selectedMonth ? 'text-[#4a8fe7] font-semibold' : 'text-white/80'">
                  {{ monthName(row.key) }}
                  <span v-if="row.key === currentMonth" class="text-[10px] text-white/40 font-normal ml-1">en curso</span>
                </td>
                <td class="py-2.5 pr-4 text-right text-white/70">{{ row.reservas }}</td>
                <td class="py-2.5 pr-4 text-right text-white/70">{{ row.completadas }}</td>
                <td class="py-2.5 pr-4 text-right text-white/50">{{ row.canceladas }}</td>
                <td class="py-2.5 pr-4 text-right text-white/50">{{ row.noAsistio }}</td>
                <td class="py-2.5 pr-4 text-right text-white/70">{{ money(row.ticket) }}</td>
                <td class="py-2.5 pr-4 text-right text-white font-medium">{{ money(row.ingresos) }}</td>
                <td class="py-2.5 pl-2 text-right text-xs font-semibold" :style="{ color: DELTA_COLORS[row.delta.tone] }">
                  {{ row.delta.text }}
                </td>
              </tr>
            </tbody>
            <tfoot>
              <tr class="text-xs text-white/60 border-t border-white/10">
                <td class="pt-3 pr-4 font-semibold">Total del periodo</td>
                <td class="pt-3 pr-4 text-right">{{ comparisonTotals.reservas }}</td>
                <td class="pt-3 pr-4 text-right">{{ comparisonTotals.completadas }}</td>
                <td class="pt-3 pr-4 text-right">{{ comparisonTotals.canceladas }}</td>
                <td class="pt-3 pr-4 text-right">{{ comparisonTotals.noAsistio }}</td>
                <td class="pt-3 pr-4"></td>
                <td class="pt-3 pr-4 text-right text-white font-semibold">{{ money(comparisonTotals.ingresos) }}</td>
                <td class="pt-3 pl-2"></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>

      <!-- Por barbero: mes elegido vs. anterior -->
      <div v-if="barberoComparison.length > 0" class="bg-[#0e0e0e] border border-white/10 rounded-xl p-5 mt-4">
        <p class="text-sm font-semibold text-white mb-1">Por barbero — {{ monthLabel }}</p>
        <p class="text-xs text-white/40 mb-4">Ingresos de cada barbero comparados con {{ previousMonthLabel.toLowerCase() }}</p>
        <div class="space-y-3">
          <div v-for="b in barberoComparison" :key="b.id">
            <div class="flex flex-wrap items-center justify-between gap-x-3 text-xs mb-1">
              <span class="text-white/80 font-medium">{{ b.name }}</span>
              <span class="text-white/50">
                {{ b.reservas }} reservas · {{ b.completadas }} completadas ·
                <span class="text-white font-semibold">{{ money(b.ingresos) }}</span>
                <span class="font-semibold ml-1" :style="{ color: DELTA_COLORS[b.delta.tone] }">{{ b.delta.text }}</span>
              </span>
            </div>
            <div class="h-1.5 bg-white/5 rounded-full overflow-hidden">
              <div
                class="h-full rounded-full bg-[#4a8fe7] transition-all"
                :style="{ width: `${(b.ingresos / maxBarberoIncome) * 100}%` }"
              ></div>
            </div>
          </div>
        </div>
      </div>

      <!-- Tabla de citas del mes -->
      <div class="bg-[#0e0e0e] border border-white/10 rounded-xl p-5 mt-4">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-4">
          <p class="text-sm font-semibold text-white">
            Citas {{ selectedDay ? 'del' : 'de' }} {{ tableLabel }}
            <span class="text-white/40 font-normal">({{ monthCitas.length }})</span>
          </p>
          <div class="flex flex-wrap items-center gap-2">
            <input
              v-model="selectedDay"
              type="date"
              title="Filtrar por día"
              :min="monthBounds.min"
              :max="monthBounds.max"
              class="bg-[#161616] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
            />
            <button
              v-if="selectedDay"
              type="button"
              class="px-3 py-2 text-xs rounded-lg border border-white/10 text-white/60 hover:text-white hover:border-white/30 transition-colors"
              @click="selectedDay = ''"
            >
              Ver todo el mes
            </button>
          </div>
        </div>

        <p v-if="monthCitas.length === 0" class="text-sm text-white/30 text-center py-8">
          {{ selectedDay ? 'No hay citas registradas en este día.' : 'No hay citas registradas en este mes.' }}
        </p>

        <p
          v-if="actionError"
          class="mb-4 text-sm text-red-400 bg-red-400/10 border border-red-400/20 rounded-lg px-4 py-2.5"
        >
          {{ actionError }}
        </p>

        <div v-if="monthCitas.length > 0" class="overflow-x-auto -mx-5 px-5">
          <table class="w-full text-sm min-w-[760px]">
            <thead>
              <tr class="text-left text-xs text-white/40 border-b border-white/10">
                <th class="py-2 pr-4 font-medium">Fecha</th>
                <th class="py-2 pr-4 font-medium">Hora</th>
                <th v-if="scope === 'todos'" class="py-2 pr-4 font-medium">Barbero</th>
                <th class="py-2 pr-4 font-medium">Cliente</th>
                <th class="py-2 pr-4 font-medium">Servicio</th>
                <th class="py-2 pr-4 font-medium">Estado</th>
                <th class="py-2 pl-4 font-medium text-right">Total</th>
                <th class="py-2 pl-4 font-medium text-right">Acciones</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="cita in pagedCitas" :key="cita.id" class="border-b border-white/5 last:border-0">
                <td class="py-2.5 pr-4 text-white/70">{{ formatTableDate(cita.date) }}</td>
                <td class="py-2.5 pr-4 text-white/70 whitespace-nowrap">{{ formatTime12(cita.time) || '—' }}</td>
                <td v-if="scope === 'todos'" class="py-2.5 pr-4 text-white/70">{{ barberoName(cita.barberoId) }}</td>
                <td class="py-2.5 pr-4 text-white/70">{{ cita.customerName || '—' }}</td>
                <td class="py-2.5 pr-4 text-white/50">{{ cita.serviceName || '—' }}</td>
                <td class="py-2.5 pr-4">
                  <span
                    class="px-2 py-0.5 rounded-full text-[11px] font-medium"
                    :style="{ backgroundColor: `${STATUS_COLORS[cita.status]}20`, color: STATUS_COLORS[cita.status] }"
                  >
                    {{ STATUS_LABELS[cita.status] }}
                  </span>
                </td>
                <td class="py-2.5 pl-4 text-right text-white/80 font-medium">${{ cita.total.toLocaleString('es-CO') }}</td>
                <td class="py-2.5 pl-4">
                  <div class="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      class="w-8 h-8 flex items-center justify-center rounded-lg border border-white/10 text-white/50 hover:text-[#4a8fe7] hover:border-[#4a8fe7]/40 transition"
                      aria-label="Cambiar estado"
                      title="Cambiar estado"
                      @click="openStatus(cita)"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="23 4 23 10 17 10" />
                        <polyline points="1 20 1 14 7 14" />
                        <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                      </svg>
                    </button>
                    <button
                      type="button"
                      class="w-8 h-8 flex items-center justify-center rounded-lg border border-white/10 text-white/50 hover:text-red-400 hover:border-red-400/30 transition"
                      aria-label="Eliminar"
                      title="Eliminar"
                      @click="askDelete(cita)"
                    >
                      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <polyline points="3 6 5 6 21 6" />
                        <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                      </svg>
                    </button>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Paginador -->
        <div
          v-if="monthCitas.length > PAGE_SIZE"
          class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mt-4 pt-4 border-t border-white/10"
        >
          <p class="text-xs text-white/40">
            Mostrando {{ pageStart }}–{{ pageEnd }} de {{ monthCitas.length }}
          </p>
          <div class="flex items-center gap-1">
            <button
              type="button"
              class="px-2.5 py-1.5 text-xs rounded-lg border border-white/10 text-white/60 hover:text-white hover:border-white/30 transition-colors disabled:opacity-30 disabled:pointer-events-none"
              :disabled="currentPage === 1"
              @click="goToPage(currentPage - 1)"
            >
              Anterior
            </button>
            <template v-for="(page, i) in pageNumbers" :key="`${page}-${i}`">
              <span v-if="page === '…'" class="px-1.5 text-xs text-white/30">…</span>
              <button
                v-else
                type="button"
                class="min-w-8 px-2 py-1.5 text-xs rounded-lg border transition-colors"
                :class="
                  page === currentPage
                    ? 'border-[#4a8fe7]/60 bg-[#4a8fe7]/15 text-[#4a8fe7] font-semibold'
                    : 'border-white/10 text-white/60 hover:text-white hover:border-white/30'
                "
                @click="goToPage(page)"
              >
                {{ page }}
              </button>
            </template>
            <button
              type="button"
              class="px-2.5 py-1.5 text-xs rounded-lg border border-white/10 text-white/60 hover:text-white hover:border-white/30 transition-colors disabled:opacity-30 disabled:pointer-events-none"
              :disabled="currentPage === totalPages"
              @click="goToPage(currentPage + 1)"
            >
              Siguiente
            </button>
          </div>
        </div>
      </div>
    </template>

    <!-- Modal: cambiar estado -->
    <Teleport to="body">
      <div
        v-if="citaToStatus"
        class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center px-4"
        @click.self="closeStatus"
      >
        <div class="w-full max-w-sm bg-[#0e0e0e] border border-white/10 rounded-2xl shadow-2xl overflow-hidden">
          <div class="px-6 pt-6 pb-4">
            <p class="text-xs tracking-wide text-[#4a8fe7] mb-1">CAMBIAR ESTADO</p>
            <h2 class="font-serif text-lg font-bold text-white mb-1">{{ citaToStatus.customerName || 'Cita' }}</h2>
            <p class="text-sm text-white/50 mb-5">
              {{ formatTableDate(citaToStatus.date) }} · {{ formatTime12(citaToStatus.time) || '—' }} · {{ citaToStatus.serviceName || '—' }}
            </p>
            <div class="space-y-2">
              <button
                v-for="status in STATUS_ACTIONS"
                :key="status"
                type="button"
                :disabled="isChangingStatus || status === citaToStatus.status"
                class="w-full flex items-center justify-between gap-2 px-4 py-2.5 text-sm font-semibold rounded-lg border transition disabled:cursor-default"
                :class="status === citaToStatus.status ? 'bg-white/5' : 'hover:bg-white/5 disabled:opacity-50'"
                :style="{ color: STATUS_COLORS[status], borderColor: `${STATUS_COLORS[status]}40` }"
                @click="setStatus(status)"
              >
                {{ STATUS_LABELS[status] }}
                <span v-if="status === citaToStatus.status" class="text-[11px] font-normal text-white/40">Actual</span>
              </button>
            </div>
          </div>
          <div class="flex items-center justify-end px-6 pb-6 pt-2">
            <button
              type="button"
              :disabled="isChangingStatus"
              class="text-sm font-semibold text-white/70 border border-white/10 rounded-lg px-4 py-2.5 hover:border-white/25 hover:text-white transition disabled:opacity-50"
              @click="closeStatus"
            >
              {{ isChangingStatus ? 'Guardando...' : 'Cerrar' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>

    <!-- Modal: confirmar eliminación -->
    <Teleport to="body">
      <div v-if="citaToDelete" class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center px-4">
        <div class="w-full max-w-sm bg-[#0e0e0e] border border-white/10 rounded-2xl shadow-2xl overflow-hidden">
          <div class="px-6 pt-6 pb-4 text-center">
            <div class="w-12 h-12 mx-auto mb-4 rounded-full bg-red-500/10 border border-red-500/30 flex items-center justify-center text-red-400">
              <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <polyline points="3 6 5 6 21 6" />
                <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
              </svg>
            </div>
            <h2 class="font-serif text-lg font-bold text-white mb-1">¿Eliminar esta cita?</h2>
            <p class="text-sm text-white/50">
              La cita de <span class="text-white font-semibold">{{ citaToDelete.customerName || 'este cliente' }}</span>
              ({{ formatTableDate(citaToDelete.date) }} {{ formatTime12(citaToDelete.time) }}, {{ citaToDelete.serviceName }}) se eliminará
              permanentemente.
            </p>
          </div>
          <div class="flex items-center gap-3 px-6 pb-6 pt-2">
            <button
              type="button"
              :disabled="isDeleting"
              class="flex-1 text-sm font-semibold text-white/70 border border-white/10 rounded-lg py-2.5 hover:border-white/25 hover:text-white transition disabled:opacity-50"
              @click="cancelDelete"
            >
              Cancelar
            </button>
            <button
              type="button"
              :disabled="isDeleting"
              class="flex-1 text-sm font-semibold text-white bg-red-600 hover:bg-red-500 rounded-lg py-2.5 transition disabled:opacity-50"
              @click="confirmDelete"
            >
              {{ isDeleting ? 'Eliminando...' : 'Eliminar' }}
            </button>
          </div>
        </div>
      </div>
    </Teleport>
  </div>
</template>