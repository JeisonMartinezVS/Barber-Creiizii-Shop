<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { doc, onSnapshot, writeBatch } from 'firebase/firestore'
import { db } from '../config/firebase'
import { addAudit } from '../lib/audit'
import { useAuthStore } from '../stores/auth'
import {
  defaultSchedule,
  formatLocalDate,
  formatTime12,
  MAX_SCHEDULE_OVERRIDES,
  parseOverrides,
  useBookingStore,
  WEEKDAY_LABELS,
  type DaySchedule,
  type ScheduleOverride,
} from '../stores/booking'
import DashboardStats from '../components/dashboard/DashboardStats.vue'
import ToggleSwitch from '../ui/ToggleSwitch.vue'

const authStore = useAuthStore()
const bookingStore = useBookingStore()

// Igual que en Cortes: admin elige a quién editar, un empleado solo ve/edita
// el suyo.
const targetBarberoId = ref<string | null>(authStore.isAdmin ? null : (authStore.user?.uid ?? null))

watch(
  () => bookingStore.barberos,
  (list) => {
    if (authStore.isAdmin && !targetBarberoId.value && list.length > 0) {
      targetBarberoId.value = list[0]!.id
    }
  },
  { immediate: true },
)

const targetBarberoName = computed(
  () => bookingStore.barberos.find((b) => b.id === targetBarberoId.value)?.name ?? '',
)

const schedule = ref<DaySchedule[]>(defaultSchedule())
const overrides = ref<ScheduleOverride[]>([])
const loading = ref(true)
const isSaving = ref(false)
const saveError = ref('')
const savedJustNow = ref(false)

// getDay(): 0 = Domingo ... 6 = Sábado — coincide con el orden de WEEKDAY_LABELS.
const todayDate = new Date()
const todayIndex = todayDate.getDay()
const todayStr = formatLocalDate(todayDate)
const todayWeekly = computed<DaySchedule>(() => schedule.value[todayIndex] ?? schedule.value[0]!)
const todayOverride = computed(() => overrides.value.find((o) => o.date === todayStr) ?? null)

// "¿Trabaja hoy?" cambia SOLO hoy (un día especial), no todos los días de la
// semana con el mismo nombre.
const worksToday = computed<boolean>({
  get: () => (todayOverride.value ? todayOverride.value.enabled : todayWeekly.value.enabled),
  set: (value) => {
    const weekly = todayWeekly.value
    const rest = overrides.value.filter((o) => o.date !== todayStr)
    // Si vuelve a coincidir con su horario normal, el día especial sobra.
    if (value === weekly.enabled) {
      overrides.value = rest
      return
    }
    overrides.value = [
      ...rest,
      { date: todayStr, enabled: value, start: weekly.start, end: weekly.end, note: '' },
    ].sort((a, b) => a.date.localeCompare(b.date))
  },
})

let unsubscribe: (() => void) | null = null
// Horario tal como está guardado, para registrar qué cambió y avisar de
// cambios sin guardar.
let savedSchedule: DaySchedule[] = []
const savedOverridesJson = ref('[]')
const savedScheduleJson = ref('[]')

function subscribeToBarbero(barberoId: string) {
  unsubscribe?.()
  loading.value = true
  unsubscribe = onSnapshot(
    doc(db, 'empleados', barberoId),
    (snap) => {
      loading.value = false
      const data = snap.exists()
        ? (snap.data() as { schedule?: DaySchedule[]; scheduleOverrides?: unknown })
        : undefined
      schedule.value =
        Array.isArray(data?.schedule) && data.schedule.length === 7
          ? data.schedule.map((d, i) => ({ ...d, label: WEEKDAY_LABELS[i]! }))
          : defaultSchedule()
      overrides.value = parseOverrides(data?.scheduleOverrides)
      savedSchedule = schedule.value.map((d) => ({ ...d }))
      savedScheduleJson.value = JSON.stringify(schedule.value)
      savedOverridesJson.value = JSON.stringify(overrides.value)
    },
    (err) => {
      loading.value = false
      console.error('Error consultando horario:', err)
    },
  )
}

watch(
  targetBarberoId,
  (id) => {
    if (id) subscribeToBarbero(id)
  },
  { immediate: true },
)

const isDirty = computed(
  () =>
    JSON.stringify(schedule.value) !== savedScheduleJson.value ||
    JSON.stringify(overrides.value) !== savedOverridesJson.value,
)

// --- Días especiales -----------------------------------------------------------
type FormMode = 'uno' | 'rango'
const formMode = ref<FormMode>('uno')
const formFrom = ref('')
const formTo = ref('')
const formEnabled = ref(false)
const formStart = ref('10:00')
const formEnd = ref('21:00')
const formNote = ref('')
const formError = ref('')
const MAX_RANGE_DAYS = 62

function resetForm() {
  formMode.value = 'uno'
  formFrom.value = ''
  formTo.value = ''
  formEnabled.value = false
  formStart.value = '10:00'
  formEnd.value = '21:00'
  formNote.value = ''
  formError.value = ''
}
watch(targetBarberoId, resetForm)

function parseDate(dateStr: string) {
  const [y, m, d] = dateStr.split('-').map(Number)
  return new Date(y!, m! - 1, d!)
}

// Al elegir un día que trabaja, se proponen sus horas normales de ese día.
watch(formFrom, (date) => {
  if (!date) return
  const weekly = schedule.value[parseDate(date).getDay()]
  if (weekly) {
    formStart.value = weekly.start
    formEnd.value = weekly.end
  }
})

function datesInRange(from: string, to: string): string[] {
  const dates: string[] = []
  const cursor = parseDate(from)
  const end = parseDate(to)
  while (cursor <= end && dates.length <= MAX_RANGE_DAYS) {
    dates.push(formatLocalDate(cursor))
    cursor.setDate(cursor.getDate() + 1)
  }
  return dates
}

function addOverride() {
  formError.value = ''
  const from = formFrom.value
  const to = formMode.value === 'rango' ? formTo.value : formFrom.value
  if (!from || !to) {
    formError.value = formMode.value === 'rango' ? 'Elige la fecha de inicio y la de fin.' : 'Elige la fecha.'
    return
  }
  if (from < todayStr) {
    formError.value = 'La fecha no puede ser anterior a hoy.'
    return
  }
  if (to < from) {
    formError.value = 'La fecha final debe ser igual o posterior a la inicial.'
    return
  }
  const dates = datesInRange(from, to)
  if (dates.length > MAX_RANGE_DAYS) {
    formError.value = `Puedes marcar hasta ${MAX_RANGE_DAYS} días seguidos a la vez.`
    return
  }
  if (formEnabled.value && formStart.value >= formEnd.value) {
    formError.value = 'La hora de inicio debe ser antes de la hora de fin.'
    return
  }
  const note = formNote.value.trim().slice(0, 60)
  const rest = overrides.value.filter((o) => !dates.includes(o.date) && o.date >= todayStr)
  if (rest.length + dates.length > MAX_SCHEDULE_OVERRIDES) {
    formError.value = `Máximo ${MAX_SCHEDULE_OVERRIDES} días especiales. Quita algunos antes de agregar más.`
    return
  }
  overrides.value = [
    ...rest,
    ...dates.map((date) => ({
      date,
      enabled: formEnabled.value,
      start: formStart.value,
      end: formEnd.value,
      note,
    })),
  ].sort((a, b) => a.date.localeCompare(b.date))
  resetForm()
}

function removeOverride(date: string) {
  overrides.value = overrides.value.filter((o) => o.date !== date)
}

const upcomingOverrides = computed(() => overrides.value.filter((o) => o.date >= todayStr))

function formatOverrideDate(dateStr: string) {
  const label = parseDate(dateStr).toLocaleDateString('es-CO', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  })
  return label.charAt(0).toUpperCase() + label.slice(1)
}

function weeklyLabelFor(dateStr: string) {
  const weekly = schedule.value[parseDate(dateStr).getDay()]
  if (!weekly?.enabled) return 'normalmente no trabaja'
  return `normalmente ${formatTime12(weekly.start)} – ${formatTime12(weekly.end)}`
}

// --- Guardar -------------------------------------------------------------------
function describeDay(d: { enabled: boolean; start: string; end: string } | undefined) {
  return d?.enabled ? `${d.start}–${d.end}` : 'no trabaja'
}

async function saveSchedule() {
  if (!targetBarberoId.value) return
  saveError.value = ''
  savedJustNow.value = false
  isSaving.value = true
  try {
    const changes: Record<string, { from: string; to: string }> = {}
    schedule.value.forEach((day, i) => {
      const from = describeDay(savedSchedule[i])
      const to = describeDay(day)
      if (from !== to) changes[WEEKDAY_LABELS[i]!] = { from, to }
    })

    // Los días especiales que ya pasaron se limpian al guardar.
    const toSave = overrides.value.filter((o) => o.date >= todayStr)
    const before = parseOverrides(JSON.parse(savedOverridesJson.value)).filter((o) => o.date >= todayStr)
    const describeSpecial = (o: ScheduleOverride | undefined) =>
      o ? `${describeDay(o)}${o.note ? ` (${o.note})` : ''}` : 'horario normal'
    const allDates = new Set([...toSave.map((o) => o.date), ...before.map((o) => o.date)])
    const specialChanged: string[] = []
    for (const date of [...allDates].sort()) {
      const from = describeSpecial(before.find((o) => o.date === date))
      const to = describeSpecial(toSave.find((o) => o.date === date))
      if (from !== to) {
        changes[`Día ${date}`] = { from, to }
        specialChanged.push(date)
      }
    }

    const parts: string[] = Object.keys(changes).filter((k) => !k.startsWith('Día '))
    if (specialChanged.length === 1) parts.push(`día especial ${specialChanged[0]}`)
    else if (specialChanged.length > 1) parts.push(`${specialChanged.length} días especiales`)

    const batch = writeBatch(db)
    batch.update(doc(db, 'empleados', targetBarberoId.value), {
      schedule: schedule.value,
      scheduleOverrides: toSave,
    })
    addAudit(batch, authStore.auditActor, {
      action: 'horario.actualizado',
      category: 'horario',
      summary: `${authStore.auditActor.actorName} actualizó el horario de ${targetBarberoName.value || 'un barbero'} (${
        parts.length ? parts.join(', ') : 'sin cambios'
      })`.slice(0, 500),
      targetId: targetBarberoId.value,
      barberoId: targetBarberoId.value,
      changes,
    })
    await batch.commit()
    savedJustNow.value = true
    setTimeout(() => (savedJustNow.value = false), 2500)
  } catch (err) {
    console.error('No se pudo guardar el horario:', err)
    saveError.value = 'No se pudo guardar el horario.'
  } finally {
    isSaving.value = false
  }
}
</script>

<template>
  <div>
    <DashboardStats />

    <div class="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-4">
      <h1 class="font-serif text-xl font-bold text-white">
        Horarios
        <span v-if="targetBarberoName" class="text-white/40 font-normal text-base">— {{ targetBarberoName }}</span>
      </h1>
      <select
        v-if="authStore.isAdmin"
        v-model="targetBarberoId"
        class="bg-[#0e0e0e] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
      >
        <option v-for="barbero in bookingStore.barberos" :key="barbero.id" :value="barbero.id">
          {{ barbero.name }}
        </option>
      </select>
    </div>

    <p v-if="loading" class="text-sm text-white/30 text-center py-10">Cargando horario...</p>

    <template v-else>
      <!-- Estado de hoy -->
      <div class="bg-[#0e0e0e] border border-white/10 rounded-xl px-5 py-4 flex items-center justify-between mb-4">
        <div>
          <p class="text-sm font-semibold text-white">{{ targetBarberoName }} — ¿Trabaja hoy?</p>
          <p class="text-xs text-white/40 mt-0.5">
            {{ todayWeekly.label }} · solo cambia el día de hoy, no todos los {{ todayWeekly.label.toLowerCase() }}
          </p>
        </div>
        <ToggleSwitch v-model="worksToday" color="#4a8fe7" />
      </div>

      <div class="grid grid-cols-1 xl:grid-cols-2 gap-4 items-start">
        <!-- Horario semanal -->
        <div class="bg-[#0e0e0e] border border-white/10 rounded-xl overflow-hidden">
          <div class="px-5 py-3 border-b border-white/10">
            <p class="text-xs tracking-wide text-white/40">HORARIO SEMANAL</p>
          </div>
          <div
            v-for="(day, index) in schedule"
            :key="day.label"
            class="px-5 py-3 flex flex-wrap items-center gap-3 sm:gap-4"
            :class="index !== schedule.length - 1 ? 'border-b border-white/5' : ''"
          >
            <div class="w-28 shrink-0 flex items-center gap-2">
              <span class="text-sm" :class="index === todayIndex ? 'text-[#4a8fe7] font-semibold' : 'text-white/70'">
                {{ day.label }}
              </span>
              <span v-if="index === todayIndex" class="text-[10px] text-white/40">Hoy</span>
            </div>
            <ToggleSwitch v-model="day.enabled" color="#4a8fe7" />
            <template v-if="day.enabled">
              <input
                v-model="day.start"
                type="time"
                class="bg-[#151515] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
              />
              <span class="text-xs text-white/40">a</span>
              <input
                v-model="day.end"
                type="time"
                class="bg-[#151515] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
              />
            </template>
            <span v-else class="text-xs text-white/30 italic">No disponible</span>
          </div>
        </div>

        <!-- Días especiales -->
        <div class="bg-[#0e0e0e] border border-white/10 rounded-xl overflow-hidden">
          <div class="px-5 py-3 border-b border-white/10">
            <p class="text-xs tracking-wide text-white/40">DÍAS ESPECIALES</p>
            <p class="text-xs text-white/30 mt-1">
              Festivos, vacaciones o un horario distinto en fechas concretas. Reemplazan el horario semanal solo esos días.
            </p>
          </div>

          <div class="px-5 py-4 space-y-3 border-b border-white/10">
            <div class="inline-flex rounded-lg border border-white/10 p-0.5 text-xs">
              <button
                type="button"
                class="px-3 py-1.5 rounded-md transition"
                :class="formMode === 'uno' ? 'bg-[#4a8fe7]/20 text-[#4a8fe7] font-semibold' : 'text-white/50 hover:text-white'"
                @click="formMode = 'uno'"
              >
                Un día
              </button>
              <button
                type="button"
                class="px-3 py-1.5 rounded-md transition"
                :class="formMode === 'rango' ? 'bg-[#4a8fe7]/20 text-[#4a8fe7] font-semibold' : 'text-white/50 hover:text-white'"
                @click="formMode = 'rango'"
              >
                Varios días seguidos
              </button>
            </div>

            <div class="flex flex-wrap items-center gap-2">
              <label class="text-xs text-white/50">{{ formMode === 'rango' ? 'Desde' : 'Fecha' }}</label>
              <input
                v-model="formFrom"
                type="date"
                :min="todayStr"
                class="bg-[#151515] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
              />
              <template v-if="formMode === 'rango'">
                <label class="text-xs text-white/50">Hasta</label>
                <input
                  v-model="formTo"
                  type="date"
                  :min="formFrom || todayStr"
                  class="bg-[#151515] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
                />
              </template>
            </div>

            <div class="flex flex-wrap items-center gap-3">
              <ToggleSwitch v-model="formEnabled" color="#4a8fe7" />
              <span class="text-sm text-white/70">{{ formEnabled ? 'Trabaja con este horario' : 'No trabaja' }}</span>
              <template v-if="formEnabled">
                <input
                  v-model="formStart"
                  type="time"
                  class="bg-[#151515] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
                />
                <span class="text-xs text-white/40">a</span>
                <input
                  v-model="formEnd"
                  type="time"
                  class="bg-[#151515] border border-white/10 rounded-lg px-3 py-1.5 text-sm text-white/80 focus:outline-none focus:border-[#4a8fe7]/50"
                />
              </template>
            </div>

            <input
              v-model="formNote"
              type="text"
              maxlength="60"
              placeholder="Motivo (opcional): Festivo, vacaciones, horario de diciembre..."
              class="w-full bg-[#151515] border border-white/10 rounded-lg px-3 py-2 text-sm text-white/80 placeholder:text-white/25 focus:outline-none focus:border-[#4a8fe7]/50"
            />

            <p v-if="formError" class="text-xs text-red-400">{{ formError }}</p>

            <button
              type="button"
              class="text-sm font-semibold text-[#4a8fe7] border border-[#4a8fe7]/40 rounded-lg px-4 py-2 hover:bg-[#4a8fe7]/10 transition"
              @click="addOverride"
            >
              + Agregar {{ formMode === 'rango' ? 'días' : 'día' }}
            </button>
          </div>

          <p v-if="upcomingOverrides.length === 0" class="px-5 py-6 text-sm text-white/30 text-center">
            No hay días especiales configurados.
          </p>
          <ul v-else class="max-h-[420px] overflow-y-auto">
            <li
              v-for="item in upcomingOverrides"
              :key="item.date"
              class="px-5 py-3 flex items-center gap-3 border-b border-white/5 last:border-0"
            >
              <div class="flex-1 min-w-0">
                <p class="text-sm text-white/80">
                  {{ formatOverrideDate(item.date) }}
                  <span v-if="item.date === todayStr" class="text-[10px] text-[#4a8fe7] ml-1">Hoy</span>
                </p>
                <p class="text-xs mt-0.5">
                  <span v-if="item.enabled" class="text-[#34d399]">
                    {{ formatTime12(item.start) }} – {{ formatTime12(item.end) }}
                  </span>
                  <span v-else class="text-red-400">No trabaja</span>
                  <span v-if="item.note" class="text-white/40"> · {{ item.note }}</span>
                  <span class="text-white/25"> · {{ weeklyLabelFor(item.date) }}</span>
                </p>
              </div>
              <button
                type="button"
                class="w-8 h-8 shrink-0 flex items-center justify-center rounded-lg border border-white/10 text-white/50 hover:text-red-400 hover:border-red-400/30 transition"
                aria-label="Quitar día especial"
                title="Quitar día especial"
                @click="removeOverride(item.date)"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </li>
          </ul>
        </div>
      </div>

      <p v-if="saveError" class="text-xs text-red-400 mt-3">{{ saveError }}</p>
      <p v-if="savedJustNow" class="text-xs text-[#34d399] mt-3">Horario guardado.</p>
      <p v-else-if="isDirty" class="text-xs text-[#f2b705] mt-3">Tienes cambios sin guardar.</p>

      <button
        type="button"
        :disabled="isSaving"
        class="mt-5 flex items-center gap-2 bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] hover:from-[#5596ea] hover:to-[#336bb8] disabled:opacity-50 text-white font-semibold text-sm rounded-lg px-4 py-2.5 transition"
        @click="saveSchedule"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2Z" />
          <polyline points="17 21 17 13 7 13 7 21" />
          <polyline points="7 3 7 8 15 8" />
        </svg>
        {{ isSaving ? 'Guardando...' : 'Guardar horario' }}
      </button>
    </template>
  </div>
</template>
