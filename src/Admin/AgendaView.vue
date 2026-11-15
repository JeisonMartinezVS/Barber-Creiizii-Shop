<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { collection, doc, increment, onSnapshot, orderBy, query, where, writeBatch } from 'firebase/firestore'
import { db } from '../config/firebase'
import { useAuthStore } from '../stores/auth'
import {
  addMinutesToTime,
  formatLocalDate,
  formatTime12,
  stockDeltaForStatusChange,
  useBookingStore,
} from '../stores/booking'
import DashboardStats from '../components/dashboard/DashboardStats.vue'
import RescheduleModal from '../components/dashboard/RescheduleModal.vue'
import { deleteCita, releaseSlotIfOwned, updateCitaStatus } from '../lib/citaAudit'

const authStore = useAuthStore()
const bookingStore = useBookingStore() // reutiliza su lista en vivo de `barberos` para el filtro

type CitaStatus = 'pendiente' | 'confirmada' | 'completada' | 'cancelada' | 'no_asistio'

interface Cita {
  id: string
  barberoId: string
  barberoName: string
  serviceName: string
  promoTitle?: string
  promoGift?: string
  quantity?: number
  /** Citas de promoción que ocupan varios horarios seguidos. */
  slotTimes?: string[]
  products: Array<{ id: string; name: string; price: number }>
  productIds?: string[] // solo en citas que descontaron stock al reservarse
  total: number
  date: string // "YYYY-MM-DD"
  time: string
  dateTime: { toDate: () => Date }
  customerName: string
  customerPhone: string
  customerNotes: string
  status: CitaStatus
}

const STATUS_CONFIG: Record<CitaStatus, { label: string; color: string; icon: string }> = {
  pendiente: {
    label: 'Pendiente',
    color: '#f2b705',
    icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>`,
  },
  confirmada: {
    label: 'Confirmada',
    color: '#a78bfa',
    icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>`,
  },
  completada: {
    label: 'Completada',
    color: '#34d399',
    icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>`,
  },
  cancelada: {
    label: 'Cancelada',
    color: '#f87171',
    icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`,
  },
  no_asistio: {
    label: 'No asistió',
    color: '#f2994a',
    icon: `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>`,
  },
}
const STATUS_ACTIONS: CitaStatus[] = ['confirmada', 'completada', 'cancelada', 'no_asistio']

const WEEKDAY_ABBR = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb']
const WEEKDAY_SHORT = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const MONTH_ABBR = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sept', 'oct', 'nov', 'dic']

// La Agenda es "de hoy en adelante" — lo de fechas pasadas vive en Reportes.
const todayStr = formatLocalDate(new Date())
const todayStartOfDay = (() => {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d
})()

const citas = ref<Cita[]>([])
let unsubscribe: (() => void) | null = null

function loadCitas(){
  unsubscribe?.()
  // Un empleado SOLO puede recibir de vuelta sus propias citas — esto no es
  // solo una comodidad visual, las reglas de Firestore exigen este mismo
  // filtro para no-admins (una consulta sin él sería rechazada por permisos).
  // El where('dateTime', '>=', hoy) es lo que deja fuera lo de días pasados.
  const q = authStore.isAdmin
    ? query(collection(db, 'citas'), where('dateTime', '>=', todayStartOfDay), orderBy('dateTime', 'asc'))
    : query(
        collection(db, 'citas'),
        where('barberoId', '==', authStore.user?.uid ?? '__none__'),
        where('dateTime', '>=', todayStartOfDay),
        orderBy('dateTime', 'asc'),
      )
  unsubscribe = onSnapshot(q, (snapshot) => {
    citas.value = snapshot.docs.map((d) => ({ id: d.id, ...d.data() }) as Cita)
  })
}

onMounted(() => {
  loadCitas()
})
onUnmounted(() => unsubscribe?.())

// --- Filtros ----------------------------------------------------------
const selectedDate = ref('') // "YYYY-MM-DD" del <input type="date">
const selectedStatus = ref('todos')
const selectedBarber = ref('todos')

// Los no-admin no tienen filtro de barbero: su consulta ya devuelve solo sus
// propias citas, así que no hay nada más que elegir.
if (!authStore.isAdmin && authStore.user) {
  selectedBarber.value = authStore.user.uid
}

const filteredCitas = computed(() => {
  return citas.value.filter((cita) => {
    if (selectedDate.value && cita.date !== selectedDate.value) return false
    if (selectedStatus.value !== 'todos' && cita.status !== selectedStatus.value) return false
    if (selectedBarber.value !== 'todos' && cita.barberoId !== selectedBarber.value) return false
    return true
  })
})

interface CitaGroup {
  dateKey: string
  label: string
  citas: Cita[]
  count: number
  total: number
}

const groupedCitas = computed<CitaGroup[]>(() => {
  const groups = new Map<string, Cita[]>()
  for (const cita of filteredCitas.value) {
    const list = groups.get(cita.date) ?? []
    list.push(cita)
    groups.set(cita.date, list)
  }
  return Array.from(groups.entries()).map(([dateKey, list]) => {
    const d = list[0]!.dateTime.toDate()
    return {
      dateKey,
      label: `${WEEKDAY_ABBR[d.getDay()]}, ${d.getDate()} de ${MONTH_ABBR[d.getMonth()]}`,
      citas: list,
      count: list.length,
      total: list.reduce((sum, c) => sum + c.total, 0),
    }
  })
})



// --- Menú de acciones por fila ---------------------------------------------
const openMenuId = ref<string | null>(null)
function toggleMenu(id: string) {
  openMenuId.value = openMenuId.value === id ? null : id
}
function closeMenu() {
  openMenuId.value = null
}
// Se registra al montar y se quita al salir de la vista (antes se acumulaba un
// listener nuevo cada vez que se abría la agenda).
function onDocumentClick(e: MouseEvent) {
  if (!(e.target as HTMLElement).closest('[data-acciones-menu]')) closeMenu()
}
onMounted(() => document.addEventListener('click', onDocumentClick))
onUnmounted(() => document.removeEventListener('click', onDocumentClick))

// Mensaje visible cuando una acción de la agenda falla (p. ej. sin stock).
const actionError = ref('')

async function setStatus(cita: Cita, status: CitaStatus) {
  closeMenu()
  actionError.value = ''
  // El cambio de estado y el ajuste de stock van en el mismo lote: si la cita
  // se cancela o "no asistió" el producto vuelve al inventario; si se
  // reactiva, se descuenta de nuevo.
  const batch = writeBatch(db)
  updateCitaStatus(batch, authStore.auditActor, cita, status)
  const delta = stockDeltaForStatusChange(cita.status, status)
  if (delta !== 0) {
    for (const productId of cita.productIds ?? []) {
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
      delta === -1 && cita.productIds?.length
        ? `No se pudo reactivar la cita de ${cita.customerName}: alguno de sus productos no tiene stock.`
        : 'No se pudo cambiar el estado de la cita. Intenta de nuevo.'
    return
  }
}

// --- Cambiar hora (p. ej. el cliente llegó antes) -----------------------------
// Solo citas activas: las canceladas o "no asistió" ya no ocupan horario.
const RESCHEDULABLE: CitaStatus[] = ['pendiente', 'confirmada', 'completada']
const citaToReschedule = ref<Cita | null>(null)
const actionMessage = ref('')

function openReschedule(cita: Cita) {
  closeMenu()
  actionError.value = ''
  actionMessage.value = ''
  citaToReschedule.value = cita
}
function onRescheduled(message: string) {
  citaToReschedule.value = null
  actionMessage.value = message
}

const citaToDelete = ref<Cita | null>(null)
const isDeleting = ref(false)

const citaToProducts = ref<Cita | null>(null)

// Imagen actual de cada producto (productos/{id}.image). La cita solo guarda
// id, nombre y precio; la imagen se busca en vivo, así un cambio de foto se ve
// también en las citas ya agendadas.
const productImages = ref<Record<string, string>>({})
let unsubscribeProductImages: (() => void) | null = null
onMounted(() => {
  unsubscribeProductImages = onSnapshot(
    collection(db, 'productos'),
    (snapshot) => {
      const images: Record<string, string> = {}
      for (const d of snapshot.docs) {
        const image = d.data().image
        if (typeof image === 'string' && image) images[d.id] = image
      }
      productImages.value = images
    },
    (err) => console.error('No se pudieron cargar las imágenes de productos', err),
  )
})
onUnmounted(() => unsubscribeProductImages?.())

function openProducts(cita: Cita) {
  citaToProducts.value = cita
}

function closeProducts() {
  citaToProducts.value = null
}

function askDelete(cita: Cita) {
  closeMenu()
  citaToDelete.value = cita
}
function cancelDelete() {
  if (isDeleting.value) return
  citaToDelete.value = null
}
async function confirmDelete() {
  if (!citaToDelete.value) return
  isDeleting.value = true
  actionError.value = ''
  const cita = citaToDelete.value
  try {
    // Eliminar una cita pendiente o confirmada devuelve sus productos al stock.
    const batch = writeBatch(db)
    deleteCita(batch, authStore.auditActor, cita)
    if (cita.status === 'pendiente' || cita.status === 'confirmada') {
      for (const productId of cita.productIds ?? []) {
        batch.update(doc(db, 'productos', productId), { stock: increment(1), stockCitaId: cita.id })
      }
    }
    await releaseSlotIfOwned(batch, cita)
    await batch.commit()
    citaToDelete.value = null
  } catch (err) {
    console.error('No se pudo eliminar la cita', err)
    actionError.value = 'No se pudo eliminar la cita. Intenta de nuevo.'
    citaToDelete.value = null
  } finally {
    isDeleting.value = false
  }
}

function refresh() {
  console.log('Refrescando agenda...')
  loadCitas()
}
</script>

<template>
  <div>
    <DashboardStats />

    <p
      v-if="actionError"
      class="mb-4 text-sm text-red-400 bg-red-400/10 border border-red-400/20 rounded-lg px-4 py-2.5"
    >
      {{ actionError }}
    </p>
    <p
      v-if="actionMessage"
      class="mb-4 flex items-center justify-between gap-3 text-sm text-emerald-400 bg-emerald-400/10 border border-emerald-400/20 rounded-lg px-4 py-2.5"
    >
      {{ actionMessage }}
      <button type="button" class="text-xs text-white/50 hover:text-white" aria-label="Cerrar" @click="actionMessage = ''">✕</button>
    </p>

    <!-- Barra de herramientas -->
    <div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-4">
      <h1 class="font-serif text-xl font-bold text-white">Agenda de Citas</h1>
      <div class="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <div class="flex items-center gap-2">
          <input
            v-model="selectedDate"
            type="date"
            :min="todayStr"
            class="flex-1 sm:flex-none bg-[#0e0e0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/70 focus:outline-none focus:border-[#4a8fe7]/50"
          />
        </div>
        <select
          v-model="selectedStatus"
          class="w-full sm:w-auto bg-[#0e0e0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/70 focus:outline-none focus:border-[#4a8fe7]/50"
        >
          <option value="todos">Todos los estados</option>
          <option value="pendiente">Pendiente</option>
          <option value="confirmada">Confirmada</option>
          <option value="completada">Completada</option>
          <option value="cancelada">Cancelada</option>
          <option value="no_asistio">No asistió</option>
        </select>
        <select
          v-if="authStore.isAdmin"
          v-model="selectedBarber"
          class="w-full sm:w-auto bg-[#0e0e0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/70 focus:outline-none focus:border-[#4a8fe7]/50"
        >
          <option value="todos">Todos los barberos</option>
          <option v-for="barbero in bookingStore.barberos" :key="barbero.id" :value="barbero.id">{{ barbero.name }}</option>
        </select>
      </div>
    </div>

    <!-- Lista de la agenda -->
    <div v-if="groupedCitas.length === 0" class="bg-[#0e0e0e] border border-white/10 rounded-xl min-h-[280px] flex items-center justify-center">
      <div class="text-center py-16">
        <svg class="mx-auto mb-3 text-white/20" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5">
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
        <p class="text-sm text-white/40">No hay citas que mostrar</p>
      </div>
    </div>

    <div v-else class="space-y-8">
      <div v-for="group in groupedCitas" :key="group.dateKey">
        <div class="flex items-center gap-3 mb-3">
          <span class="text-sm font-semibold text-white bg-white/5 border border-white/10 rounded-lg px-3 py-1.5">
            {{ group.label }}
          </span>
          <span class="flex-1 h-px border-t border-dashed border-white/10"></span>
          <span class="text-sm text-white/40">
            {{ group.count }} {{ group.count === 1 ? 'cita' : 'citas' }}
            <span class="text-white/70 font-semibold ml-1">${{ group.total.toLocaleString('es-CO') }}</span>
          </span>
        </div>

        <div class="bg-[#0e0e0e] border border-white/10 rounded-xl divide-y divide-white/5">
          <div v-for="cita in group.citas" :key="cita.id" class="px-4 sm:px-5 py-4">
            <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div class="flex items-center gap-4">
                <div class="text-center w-16 shrink-0">
                  <p class="text-[#4a8fe7] font-bold text-sm whitespace-nowrap">{{ formatTime12(cita.time) }}</p>
                  <p v-if="(cita.slotTimes?.length ?? 0) > 1" class="text-white/40 text-[11px] whitespace-nowrap">
                    a {{ formatTime12(addMinutesToTime(cita.time, cita.slotTimes!.length * 30)) }}
                  </p>
                  <p class="text-white/30 text-xs">{{ WEEKDAY_SHORT[cita.dateTime.toDate().getDay()] }}</p>
                </div>
                <div class="min-w-0">
                  <p class="text-sm font-semibold text-white truncate">{{ cita.customerName }}</p>
                  <p class="text-xs text-white/50 truncate">
                    {{ cita.serviceName }}<template v-if="(cita.quantity ?? 1) > 1"> x{{ cita.quantity }}</template> —
                    {{ cita.barberoName }}
                  </p>
                  <p v-if="cita.promoTitle" class="text-xs text-[#f2b705] truncate">
                    Promo: {{ cita.promoTitle }}<template v-if="cita.promoGift"> · {{ cita.promoGift }}</template>
                  </p>
                  <p class="text-xs text-white/30">{{ cita.customerPhone }}</p>
                </div>
              </div>

              <div class="flex items-center justify-between sm:justify-end gap-3 flex-wrap sm:ml-auto pl-[5rem] sm:pl-0">
                <div class="text-right">
  <p class="text-sm font-bold text-[#4a8fe7]">${{ cita.total.toLocaleString('es-CO') }}</p>
  <button
    v-if="cita.products?.length"
    type="button"
    class="text-xs text-white/30 hover:text-[#4a8fe7] transition underline underline-offset-2"
    @click="openProducts(cita)"
  >
    incl. {{ cita.products.length }} producto{{ cita.products.length > 1 ? 's' : '' }}
  </button>
</div>

                <!-- El estado es también el botón que abre las acciones de la cita -->
                <div class="relative" data-acciones-menu>
                  <button
                    type="button"
                    class="flex items-center gap-1.5 text-xs font-semibold rounded-lg border px-3 py-1.5 shrink-0 transition hover:bg-white/5"
                    :style="{ color: STATUS_CONFIG[cita.status].color, borderColor: STATUS_CONFIG[cita.status].color + '66' }"
                    :aria-expanded="openMenuId === cita.id"
                    aria-haspopup="menu"
                    @click="toggleMenu(cita.id)"
                  >
                    <span v-html="STATUS_CONFIG[cita.status].icon"></span>
                    {{ STATUS_CONFIG[cita.status].label }}
                    <svg
                      width="12"
                      height="12"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      stroke-width="2.5"
                      class="transition-transform"
                      :class="openMenuId === cita.id ? 'rotate-180' : ''"
                    >
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>

                  <template v-if="openMenuId === cita.id">
                    <!-- En móvil el menú sale como hoja inferior con fondo oscuro -->
                    <div class="sm:hidden fixed inset-0 bg-black/60 z-30" @click="closeMenu"></div>
                    <div
                      role="menu"
                      class="fixed inset-x-0 bottom-0 z-40 rounded-t-2xl pb-[max(1rem,env(safe-area-inset-bottom))] sm:pb-0 sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:mt-2 sm:w-64 sm:rounded-xl bg-[#151515] border border-white/10 shadow-2xl overflow-hidden"
                    >
                      <div class="px-4 pt-4 pb-2 sm:pt-3">
                        <div class="sm:hidden mx-auto mb-3 h-1 w-10 rounded-full bg-white/20"></div>
                        <p class="text-sm font-semibold text-white truncate">{{ cita.customerName }}</p>
                        <p class="text-xs text-white/40">{{ formatTime12(cita.time) }} · {{ cita.serviceName }}</p>
                      </div>

                      <p class="px-4 pt-2 pb-1 text-[10px] font-semibold tracking-wider text-white/30 uppercase">Estado</p>
                      <div class="px-2">
                        <button
                          v-for="status in STATUS_ACTIONS"
                          :key="status"
                          type="button"
                          role="menuitem"
                          :disabled="status === cita.status"
                          class="w-full flex items-center gap-3 px-3 py-3 sm:py-2.5 rounded-lg text-sm font-medium transition hover:bg-white/5 disabled:cursor-default"
                          :class="status === cita.status ? 'bg-white/5' : ''"
                          @click="setStatus(cita, status)"
                        >
                          <span
                            class="w-7 h-7 shrink-0 rounded-full flex items-center justify-center"
                            :style="{ color: STATUS_CONFIG[status].color, backgroundColor: STATUS_CONFIG[status].color + '1f' }"
                            v-html="STATUS_CONFIG[status].icon"
                          ></span>
                          <span class="flex-1 text-left" :style="{ color: STATUS_CONFIG[status].color }">
                            {{ STATUS_CONFIG[status].label }}
                          </span>
                          <svg
                            v-if="status === cita.status"
                            width="16"
                            height="16"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            stroke-width="2.5"
                            class="text-white/60"
                          >
                            <polyline points="20 6 9 17 4 12" />
                          </svg>
                        </button>
                      </div>

                      <div class="my-2 border-t border-white/10"></div>
                      <div class="px-2 pb-2">
                        <button
                          v-if="RESCHEDULABLE.includes(cita.status)"
                          type="button"
                          role="menuitem"
                          class="w-full flex items-center gap-3 px-3 py-3 sm:py-2.5 rounded-lg text-sm font-medium text-white/80 hover:bg-white/5 transition"
                          @click="openReschedule(cita)"
                        >
                          <span class="w-7 h-7 shrink-0 rounded-full flex items-center justify-center bg-[#4a8fe7]/15 text-[#4a8fe7]">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" />
                            </svg>
                          </span>
                          Cambiar hora
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          class="w-full flex items-center gap-3 px-3 py-3 sm:py-2.5 rounded-lg text-sm font-medium text-red-400 hover:bg-red-500/10 transition"
                          @click="askDelete(cita)"
                        >
                          <span class="w-7 h-7 shrink-0 rounded-full flex items-center justify-center bg-red-500/15">
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                              <polyline points="3 6 5 6 21 6" />
                              <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            </svg>
                          </span>
                          Eliminar cita
                        </button>
                      </div>
                    </div>
                  </template>
                </div>
              </div>
            </div>

            <p v-if="cita.customerNotes" class="text-xs text-white/30 italic mt-2 pt-2 border-t border-white/5">
              {{ cita.customerNotes }}
            </p>
          </div>
        </div>
      </div>
    </div>

    <!-- Modal: productos de la cita -->
<Teleport to="body">
  <div
    v-if="citaToProducts"
    class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center px-4"
    @click.self="closeProducts"
  >
    <div class="w-full max-w-sm bg-[#0e0e0e] border border-white/10 rounded-2xl shadow-2xl overflow-hidden">
      <div class="px-6 pt-6 pb-4">
        <div class="flex items-start justify-between gap-4 mb-5">
          <div>
            <p class="text-xs tracking-wide text-[#4a8fe7] mb-1">PRODUCTOS</p>
            <h2 class="font-serif text-lg font-bold text-white">
              Productos de la cita
            </h2>
          </div>

          <button
              type="button"
              class="w-8 h-8 rounded-full border border-white/10 flex items-center justify-center text-white/50 hover:text-white hover:border-white/30 transition"
              aria-label="Cerrar"
              @click="closeProducts"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
        </div>

        <div class="space-y-3">
          <div
            v-for="product in citaToProducts.products"
            :key="product.id"
            class="flex items-center justify-between gap-4 bg-white/[0.03] border border-white/10 rounded-xl px-4 py-3"
          >
            <div class="flex items-center gap-3 min-w-0">
              <img
                v-if="productImages[product.id]"
                :src="productImages[product.id]"
                :alt="product.name"
                class="w-14 h-14 shrink-0 rounded-lg object-cover border border-white/10"
              />
              <div
                v-else
                class="w-14 h-14 shrink-0 rounded-lg flex items-center justify-center bg-[#0f2140] text-[#4a8fe7] border border-[#4a8fe7]/20"
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4Z" />
                  <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                  <line x1="12" y1="22.08" x2="12" y2="12" />
                </svg>
              </div>

              <div class="min-w-0">
                <p class="text-sm font-semibold text-white truncate">
                  {{ product.name }}
                </p>
                <p class="text-xs text-white/40">
                  Producto
                </p>
              </div>
            </div>

            <p class="text-sm font-semibold text-[#4a8fe7] shrink-0">
              ${{ product.price.toLocaleString('es-CO') }}
            </p>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-end px-6 pb-6 pt-2">
        <button
          type="button"
          class="text-sm font-semibold text-white/70 border border-white/10 rounded-lg px-4 py-2.5 hover:border-white/25 hover:text-white transition"
          @click="closeProducts"
        >
          Cerrar
        </button>
      </div>
    </div>
  </div>
</Teleport>
    <!-- Modal: cambiar la hora de la cita -->
    <RescheduleModal
      v-if="citaToReschedule"
      :cita="citaToReschedule"
      @close="citaToReschedule = null"
      @saved="onRescheduled"
    />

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
              La cita de <span class="text-white font-semibold">{{ citaToDelete.customerName }}</span>
              ({{ formatTime12(citaToDelete.time) }}, {{ citaToDelete.serviceName }}) se eliminará permanentemente.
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
