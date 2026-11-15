<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { collection, doc, onSnapshot, serverTimestamp, writeBatch } from 'firebase/firestore'
import { db } from '../config/firebase'
import { addAudit } from '../lib/audit'
import {
  compressImage,
  describeWeekdays,
  formatMinutes,
  isPromoCurrent,
  MAX_GIFT_MINUTES,
  MAX_OFFERS,
  MAX_QUANTITY,
  newOfferId,
  parseDurationMinutes,
  parsePromotion,
  slotsForMinutes,
  WEEKDAY_SHORT,
  type PromoOffer,
  type Promotion,
} from '../lib/promotions'
import { useAuthStore } from '../stores/auth'
import { formatCOP, useBookingStore } from '../stores/booking'
import ToggleSwitch from '../ui/ToggleSwitch.vue'

// Admin → Promociones: crear, editar, activar y eliminar promociones. Cada
// promoción (una imagen) puede traer varias ofertas, cada una con sus días,
// servicios, precio, obsequio y tiempo. Las activas con pop-up salen al entrar
// a la web, y al tocarlas se abre la reserva con la promoción aplicada.

const authStore = useAuthStore()
const bookingStore = useBookingStore() // lista en vivo de servicios activos

const promotions = ref<Promotion[]>([])
const loading = ref(true)
const loadError = ref('')
const message = ref('')
let unsubscribe: (() => void) | null = null

onMounted(() => {
  unsubscribe = onSnapshot(
    collection(db, 'promociones'),
    (snapshot) => {
      loading.value = false
      promotions.value = snapshot.docs
        .map((d) => parsePromotion(d.id, d.data()))
        .sort((a, b) => Number(b.active) - Number(a.active) || a.title.localeCompare(b.title))
    },
    (err) => {
      loading.value = false
      loadError.value = 'No se pudieron cargar las promociones.'
      console.error('Error consultando promociones', err)
    },
  )
})
onUnmounted(() => unsubscribe?.())

const allServices = computed(() => {
  const seen = new Map<string, { name: string; duration: string }>()
  for (const category of bookingStore.serviceCategories) {
    for (const item of category.items) if (!seen.has(item.name)) seen.set(item.name, item)
  }
  return Array.from(seen.values())
})

// Lunes primero en los chips.
const WEEKDAY_ORDER = [1, 2, 3, 4, 5, 6, 0]

function statusOf(promo: Promotion): { label: string; color: string } {
  if (!promo.active) return { label: 'Inactiva', color: '#94a3b8' }
  if (!isPromoCurrent(promo)) return { label: 'Vencida', color: '#f87171' }
  return { label: 'Activa', color: '#34d399' }
}

function formatDate(date: string): string {
  if (!date) return ''
  const [y, m, d] = date.split('-')
  return `${d}/${m}/${y}`
}

function describeDates(promo: Pick<Promotion, 'startDate' | 'endDate'>): string {
  if (promo.startDate && promo.endDate) return `Del ${formatDate(promo.startDate)} al ${formatDate(promo.endDate)}`
  if (promo.startDate) return `Desde el ${formatDate(promo.startDate)}`
  if (promo.endDate) return `Hasta el ${formatDate(promo.endDate)}`
  return 'Sin fecha límite'
}

/**
 * Tiempo de una oferta: servicio × cantidad + obsequio. Si aplica a varios
 * servicios con distinta duración, se muestra el rango.
 */
function describeOfferTime(offer: Pick<PromoOffer, 'serviceNames' | 'quantity' | 'giftMinutes'>): string {
  const services = offer.serviceNames.length
    ? allServices.value.filter((s) => offer.serviceNames.includes(s.name))
    : allServices.value
  const totals = services.map((s) => parseDurationMinutes(s.duration) * offer.quantity + offer.giftMinutes)
  if (totals.length === 0) return ''
  const min = Math.min(...totals)
  const max = Math.max(...totals)
  const label = min === max ? formatMinutes(min) : `${formatMinutes(min)} a ${formatMinutes(max)}`
  const slots = slotsForMinutes(max)
  return `${label} · ocupa ${slots} horario${slots > 1 ? 's' : ''} de 30 min`
}

// --- Formulario ---------------------------------------------------------------

interface OfferForm {
  id: string
  title: string
  weekdays: number[]
  serviceNames: string[]
  quantity: number
  promoPrice: string
  gift: string
  giftMinutes: number
}

interface PromoForm {
  title: string
  description: string
  imageUrl: string
  active: boolean
  showPopup: boolean
  startDate: string
  endDate: string
  offers: OfferForm[]
}

function emptyOffer(): OfferForm {
  return {
    id: newOfferId(),
    title: '',
    weekdays: [],
    serviceNames: [],
    quantity: 1,
    promoPrice: '',
    gift: '',
    giftMinutes: 0,
  }
}

function emptyForm(): PromoForm {
  return {
    title: '',
    description: '',
    imageUrl: '',
    active: true,
    showPopup: true,
    startDate: '',
    endDate: '',
    offers: [emptyOffer()],
  }
}

const showForm = ref(false)
const editingId = ref<string | null>(null)
const form = reactive<PromoForm>(emptyForm())
const formError = ref('')
const isSaving = ref(false)
const isProcessingImage = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)

function openCreate() {
  Object.assign(form, emptyForm())
  editingId.value = null
  formError.value = ''
  showForm.value = true
}

function openEdit(promo: Promotion) {
  Object.assign(form, {
    title: promo.title,
    description: promo.description,
    imageUrl: promo.imageUrl,
    active: promo.active,
    showPopup: promo.showPopup,
    startDate: promo.startDate,
    endDate: promo.endDate,
    offers: promo.offers.map((o) => ({
      id: o.id,
      title: o.title,
      weekdays: [...o.weekdays],
      serviceNames: [...o.serviceNames],
      quantity: o.quantity,
      promoPrice: o.promoPrice === null ? '' : String(o.promoPrice),
      gift: o.gift,
      giftMinutes: o.giftMinutes,
    })),
  })
  if (form.offers.length === 0) form.offers.push(emptyOffer())
  editingId.value = promo.id
  formError.value = ''
  showForm.value = true
}

function closeForm() {
  if (!isSaving.value) showForm.value = false
}

function addOffer() {
  if (form.offers.length < MAX_OFFERS) form.offers.push(emptyOffer())
}

function removeOffer(index: number) {
  form.offers.splice(index, 1)
}

function toggleWeekday(offer: OfferForm, day: number) {
  offer.weekdays = offer.weekdays.includes(day) ? offer.weekdays.filter((d) => d !== day) : [...offer.weekdays, day]
}

function toggleService(offer: OfferForm, name: string) {
  offer.serviceNames = offer.serviceNames.includes(name)
    ? offer.serviceNames.filter((n) => n !== name)
    : [...offer.serviceNames, name]
}

function digits(value: string): string {
  return value.replace(/\D/g, '')
}

async function onImageSelected(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  if (!file.type.startsWith('image/')) {
    formError.value = 'El archivo debe ser una imagen (JPG, PNG o WebP).'
    return
  }
  isProcessingImage.value = true
  formError.value = ''
  try {
    form.imageUrl = await compressImage(file)
  } catch (err) {
    formError.value = err instanceof Error ? err.message : 'No se pudo procesar la imagen.'
  } finally {
    isProcessingImage.value = false
  }
}

function validate(): string {
  const title = form.title.trim()
  if (title.length < 2 || title.length > 80) return 'El título debe tener entre 2 y 80 caracteres.'
  if (form.description.length > 500) return 'La descripción no puede pasar de 500 caracteres.'
  if (form.startDate && form.endDate && form.endDate < form.startDate)
    return 'La fecha final no puede ser anterior a la inicial.'
  if (form.showPopup && !form.imageUrl) return 'Para mostrarla como pop-up sube una imagen.'
  if (form.offers.length === 0) return 'Agrega al menos una oferta.'
  for (const [i, offer] of form.offers.entries()) {
    const n = i + 1
    if (offer.title.trim().length < 2) return `Ponle un nombre a la oferta ${n} (ej. "Corte 2 x $35.000").`
    const price = digits(offer.promoPrice)
    if (price && Number(price) > 5_000_000) return `El precio de la oferta ${n} es demasiado alto.`
    if (!price && !offer.gift.trim() && offer.quantity <= 1)
      return `La oferta ${n} necesita un precio especial, una cantidad o un obsequio.`
    if (offer.giftMinutes < 0 || offer.giftMinutes > MAX_GIFT_MINUTES)
      return `El tiempo del obsequio de la oferta ${n} debe estar entre 0 y ${MAX_GIFT_MINUTES} minutos.`
  }
  return ''
}

function payloadOffers() {
  return form.offers.map((o) => {
    const price = digits(o.promoPrice)
    return {
      id: o.id,
      title: o.title.trim().slice(0, 80),
      weekdays: [...o.weekdays].sort(),
      serviceNames: [...o.serviceNames],
      quantity: Math.min(MAX_QUANTITY, Math.max(1, Math.round(o.quantity) || 1)),
      promoPrice: price ? Number(price) : null,
      gift: o.gift.trim().slice(0, 120),
      giftMinutes: Math.min(MAX_GIFT_MINUTES, Math.max(0, Math.round(o.giftMinutes) || 0)),
    }
  })
}

function payload() {
  return {
    title: form.title.trim(),
    description: form.description.trim(),
    imageUrl: form.imageUrl,
    active: form.active,
    showPopup: form.showPopup,
    startDate: form.startDate,
    endDate: form.endDate,
    offers: payloadOffers(),
  }
}

// Resumen para la auditoría (sin la imagen, que es muy pesada).
function auditData(p: ReturnType<typeof payload>) {
  return {
    title: p.title,
    active: p.active,
    showPopup: p.showPopup,
    fechas: describeDates(p),
    conImagen: Boolean(p.imageUrl),
    ofertas: p.offers.map((o) =>
      [
        o.title,
        describeWeekdays(o.weekdays),
        o.serviceNames.length ? o.serviceNames.join(', ') : 'Todos los servicios',
        o.quantity > 1 ? `x${o.quantity}` : '',
        o.promoPrice !== null ? formatCOP(o.promoPrice) : '',
        o.gift ? `${o.gift}${o.giftMinutes ? ` (+${o.giftMinutes} min)` : ''}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    ),
  }
}

async function save() {
  formError.value = validate()
  if (formError.value) return
  isSaving.value = true
  try {
    const data = payload()
    const batch = writeBatch(db)
    const isNew = !editingId.value
    const promoRef = isNew ? doc(collection(db, 'promociones')) : doc(db, 'promociones', editingId.value!)
    if (isNew) {
      batch.set(promoRef, { ...data, createdAt: serverTimestamp(), updatedAt: serverTimestamp() })
    } else {
      batch.update(promoRef, { ...data, updatedAt: serverTimestamp() })
    }
    addAudit(batch, authStore.auditActor, {
      action: isNew ? 'promocion.creada' : 'promocion.editada',
      category: 'promocion',
      summary: `${authStore.auditActor.actorName} ${isNew ? 'creó' : 'editó'} la promoción "${data.title}"`,
      targetId: promoRef.id,
      data: auditData(data),
    })
    await batch.commit()
    message.value = isNew ? `Promoción "${data.title}" creada.` : `Promoción "${data.title}" actualizada.`
    showForm.value = false
  } catch (err) {
    console.error('No se pudo guardar la promoción', err)
    formError.value = 'No se pudo guardar la promoción. Revisa tu conexión e intenta de nuevo.'
  } finally {
    isSaving.value = false
  }
}

async function toggleActive(promo: Promotion) {
  const active = !promo.active
  try {
    const batch = writeBatch(db)
    batch.update(doc(db, 'promociones', promo.id), { active, updatedAt: serverTimestamp() })
    addAudit(batch, authStore.auditActor, {
      action: active ? 'promocion.activada' : 'promocion.desactivada',
      category: 'promocion',
      summary: `${authStore.auditActor.actorName} ${active ? 'activó' : 'desactivó'} la promoción "${promo.title}"`,
      targetId: promo.id,
      changes: { active: { from: promo.active, to: active } },
    })
    await batch.commit()
  } catch (err) {
    console.error('No se pudo cambiar el estado de la promoción', err)
    message.value = 'No se pudo cambiar el estado de la promoción.'
  }
}

const promoToDelete = ref<Promotion | null>(null)
const isDeleting = ref(false)

async function confirmDelete() {
  const promo = promoToDelete.value
  if (!promo) return
  isDeleting.value = true
  try {
    const batch = writeBatch(db)
    batch.delete(doc(db, 'promociones', promo.id))
    addAudit(batch, authStore.auditActor, {
      action: 'promocion.eliminada',
      category: 'promocion',
      summary: `${authStore.auditActor.actorName} eliminó la promoción "${promo.title}"`,
      targetId: promo.id,
      data: { title: promo.title, ofertas: promo.offers.map((o) => o.title) },
    })
    await batch.commit()
    message.value = `Promoción "${promo.title}" eliminada.`
    promoToDelete.value = null
  } catch (err) {
    console.error('No se pudo eliminar la promoción', err)
    message.value = 'No se pudo eliminar la promoción.'
  } finally {
    isDeleting.value = false
  }
}

const inputClass =
  'w-full bg-[#151515] border border-white/10 rounded-lg px-3 py-2.5 text-sm text-white placeholder-white/30 focus:outline-none focus:border-[#4a8fe7]/50'
</script>

<template>
  <div>
    <div class="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between mb-6">
      <div>
        <h1 class="font-serif text-2xl font-bold text-white">Promociones</h1>
        <p class="text-sm text-white/40 mt-1">
          Cada promoción puede tener varias ofertas. Las activas con pop-up salen al entrar a la página y, al tocarlas,
          el cliente reserva con la promoción aplicada.
        </p>
      </div>
      <button
        type="button"
        class="flex items-center justify-center gap-2 bg-[#4a8fe7] hover:bg-[#3a7fd7] text-white text-sm font-semibold rounded-lg px-4 py-2.5 transition shrink-0"
        @click="openCreate"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
          <line x1="12" y1="5" x2="12" y2="19" /><line x1="5" y1="12" x2="19" y2="12" />
        </svg>
        Nueva promoción
      </button>
    </div>

    <div
      v-if="message"
      class="flex items-center justify-between gap-3 text-sm text-[#8cb8f5] bg-[#4a8fe7]/10 border border-[#4a8fe7]/30 rounded-lg px-4 py-2.5 mb-5"
    >
      <span>{{ message }}</span>
      <button type="button" class="text-white/40 hover:text-white" aria-label="Cerrar aviso" @click="message = ''">✕</button>
    </div>

    <p v-if="loading" class="text-sm text-white/40 py-10 text-center">Cargando promociones...</p>
    <p v-else-if="loadError" class="text-sm text-red-400 py-10 text-center">{{ loadError }}</p>
    <div v-else-if="promotions.length === 0" class="border border-dashed border-white/10 rounded-xl py-14 text-center">
      <p class="text-sm text-white/50">Todavía no hay promociones.</p>
      <button type="button" class="mt-3 text-sm font-semibold text-[#4a8fe7] hover:underline" @click="openCreate">
        Crear la primera
      </button>
    </div>

    <div v-else class="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <article
        v-for="promo in promotions"
        :key="promo.id"
        class="bg-[#0e0e0e] border border-white/10 rounded-xl overflow-hidden flex flex-col"
        :class="promo.active ? '' : 'opacity-60'"
      >
        <div class="aspect-[4/5] bg-black flex items-center justify-center overflow-hidden">
          <img v-if="promo.imageUrl" :src="promo.imageUrl" :alt="promo.title" class="w-full h-full object-contain" />
          <span v-else class="text-xs text-white/30">Sin imagen</span>
        </div>
        <div class="p-4 flex flex-col gap-2 grow">
          <div class="flex items-start justify-between gap-2">
            <h2 class="text-sm font-semibold text-white">{{ promo.title }}</h2>
            <span
              class="text-[11px] font-semibold rounded-full border px-2 py-0.5 shrink-0"
              :style="{ color: statusOf(promo).color, borderColor: statusOf(promo).color + '66' }"
            >
              {{ statusOf(promo).label }}
            </span>
          </div>
          <p class="text-xs text-white/40">
            {{ describeDates(promo) }} · Pop-up: {{ promo.showPopup ? 'Sí' : 'No' }}
          </p>
          <ul class="space-y-2">
            <li v-for="offer in promo.offers" :key="offer.id" class="rounded-lg border border-white/5 bg-white/[0.02] px-3 py-2">
              <p class="text-xs font-semibold text-white">{{ offer.title }}</p>
              <p class="text-[11px] text-white/50">
                {{ describeWeekdays(offer.weekdays) }} ·
                {{ offer.serviceNames.length ? offer.serviceNames.join(', ') : 'Todos los servicios' }}
              </p>
              <p class="text-[11px] text-white/60">
                <span v-if="offer.quantity > 1">{{ offer.quantity }} x · </span>
                <span v-if="offer.promoPrice !== null" class="text-[#f2b705] font-semibold">{{ formatCOP(offer.promoPrice) }}</span>
                <span v-if="offer.gift"><template v-if="offer.promoPrice !== null"> · </template>{{ offer.gift }}</span>
              </p>
              <p class="text-[11px] text-white/30">{{ describeOfferTime(offer) }}</p>
            </li>
          </ul>
          <div class="flex items-center justify-between gap-2 pt-3 mt-auto border-t border-white/5">
            <label class="flex items-center gap-2 text-xs text-white/60">
              <ToggleSwitch :model-value="promo.active" @update:model-value="toggleActive(promo)" />
              {{ promo.active ? 'Activa' : 'Inactiva' }}
            </label>
            <div class="flex gap-2">
              <button
                type="button"
                class="text-xs font-semibold text-white/70 border border-white/10 rounded-lg px-3 py-1.5 hover:border-white/30 hover:text-white transition"
                @click="openEdit(promo)"
              >
                Editar
              </button>
              <button
                type="button"
                class="text-xs font-semibold text-red-400 border border-red-400/30 rounded-lg px-3 py-1.5 hover:bg-red-400/10 transition"
                @click="promoToDelete = promo"
              >
                Eliminar
              </button>
            </div>
          </div>
        </div>
      </article>
    </div>

    <Teleport to="body">
      <!-- Formulario crear / editar -->
      <div v-if="showForm" class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center px-4 py-6" @click.self="closeForm">
        <div class="w-full max-w-3xl max-h-[94vh] flex flex-col bg-[#0e0e0e] border border-white/10 rounded-2xl shadow-2xl overflow-hidden">
          <div class="flex items-center justify-between px-6 pt-5 pb-4 border-b border-white/10">
            <h2 class="font-serif text-lg font-bold text-white">{{ editingId ? 'Editar promoción' : 'Nueva promoción' }}</h2>
            <button
              type="button"
              class="w-8 h-8 rounded-full border border-white/10 flex items-center justify-center text-white/50 hover:text-white hover:border-white/30 transition"
              aria-label="Cerrar"
              @click="closeForm"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </div>

          <div class="px-6 py-5 overflow-y-auto space-y-6">
            <div class="grid gap-6 sm:grid-cols-[180px_1fr]">
              <!-- Imagen -->
              <div>
                <p class="text-xs tracking-wide text-white/40 mb-2">IMAGEN (POP-UP)</p>
                <button
                  type="button"
                  class="w-full aspect-[4/5] rounded-xl border border-dashed border-white/15 hover:border-[#4a8fe7]/60 bg-black overflow-hidden flex items-center justify-center transition"
                  :disabled="isProcessingImage"
                  @click="fileInput?.click()"
                >
                  <span v-if="isProcessingImage" class="text-xs text-white/40">Procesando...</span>
                  <img v-else-if="form.imageUrl" :src="form.imageUrl" alt="Vista previa" class="w-full h-full object-contain" />
                  <span v-else class="text-xs text-white/40 px-4 text-center">Toca para subir la imagen de la promoción</span>
                </button>
                <input ref="fileInput" type="file" accept="image/*" class="hidden" @change="onImageSelected" />
                <div v-if="form.imageUrl" class="flex justify-between mt-2">
                  <button type="button" class="text-xs text-[#4a8fe7] hover:underline" @click="fileInput?.click()">Cambiar</button>
                  <button type="button" class="text-xs text-red-400 hover:underline" @click="form.imageUrl = ''">Quitar</button>
                </div>
                <p class="text-[11px] text-white/30 mt-2">Se reduce automáticamente para que cargue rápido.</p>
              </div>

              <!-- Datos generales -->
              <div class="space-y-4">
                <div>
                  <label for="promo-title" class="block text-xs tracking-wide text-white/40 mb-2">NOMBRE DE LA PROMOCIÓN *</label>
                  <input id="promo-title" v-model="form.title" maxlength="80" placeholder="Ej: Especial de diciembre" :class="inputClass" />
                </div>
                <div>
                  <label for="promo-desc" class="block text-xs tracking-wide text-white/40 mb-2">DESCRIPCIÓN</label>
                  <textarea
                    id="promo-desc"
                    v-model="form.description"
                    maxlength="500"
                    rows="2"
                    placeholder="Ej: Ven con un amigo y paguen $35.000 por los dos cortes."
                    :class="[inputClass, 'resize-none']"
                  ></textarea>
                </div>
                <div class="grid gap-4 sm:grid-cols-2">
                  <div>
                    <label for="promo-start" class="block text-xs tracking-wide text-white/40 mb-2">DESDE</label>
                    <input id="promo-start" v-model="form.startDate" type="date" :class="inputClass" />
                  </div>
                  <div>
                    <label for="promo-end" class="block text-xs tracking-wide text-white/40 mb-2">HASTA</label>
                    <input id="promo-end" v-model="form.endDate" type="date" :class="inputClass" />
                  </div>
                </div>
                <div class="flex flex-col gap-3">
                  <label class="flex items-center gap-3 text-sm text-white/70">
                    <ToggleSwitch v-model="form.showPopup" color="#4a8fe7" />
                    Mostrar como pop-up al entrar a la página
                  </label>
                  <label class="flex items-center gap-3 text-sm text-white/70">
                    <ToggleSwitch v-model="form.active" />
                    Promoción activa
                  </label>
                </div>
              </div>
            </div>

            <!-- Ofertas -->
            <div>
              <div class="flex items-center justify-between mb-3">
                <p class="text-xs tracking-wide text-white/40">OFERTAS ({{ form.offers.length }})</p>
                <button
                  v-if="form.offers.length < MAX_OFFERS"
                  type="button"
                  class="text-xs font-semibold text-[#4a8fe7] hover:underline"
                  @click="addOffer"
                >
                  + Agregar oferta
                </button>
              </div>

              <div class="space-y-4">
                <div
                  v-for="(offer, index) in form.offers"
                  :key="offer.id"
                  class="rounded-xl border border-white/10 bg-white/[0.02] p-4 space-y-4"
                >
                  <div class="flex items-center justify-between">
                    <p class="text-xs font-semibold text-[#f2b705]">OFERTA {{ index + 1 }}</p>
                    <button
                      v-if="form.offers.length > 1"
                      type="button"
                      class="text-xs text-red-400 hover:underline"
                      @click="removeOffer(index)"
                    >
                      Quitar oferta
                    </button>
                  </div>

                  <div>
                    <label :for="`offer-title-${offer.id}`" class="block text-xs tracking-wide text-white/40 mb-2">NOMBRE *</label>
                    <input
                      :id="`offer-title-${offer.id}`"
                      v-model="offer.title"
                      maxlength="80"
                      placeholder="Ej: Corte 2 x $35.000"
                      :class="inputClass"
                    />
                  </div>

                  <div>
                    <p class="text-xs tracking-wide text-white/40 mb-2">DÍAS <span class="normal-case text-white/30">(ninguno = todos)</span></p>
                    <div class="flex flex-wrap gap-2">
                      <button
                        v-for="day in WEEKDAY_ORDER"
                        :key="day"
                        type="button"
                        class="text-xs font-semibold rounded-lg border px-3 py-1.5 transition"
                        :class="offer.weekdays.includes(day) ? 'bg-[#4a8fe7] border-[#4a8fe7] text-white' : 'border-white/10 text-white/60 hover:border-white/30'"
                        @click="toggleWeekday(offer, day)"
                      >
                        {{ WEEKDAY_SHORT[day] }}
                      </button>
                    </div>
                  </div>

                  <div>
                    <p class="text-xs tracking-wide text-white/40 mb-2">SERVICIOS <span class="normal-case text-white/30">(ninguno = todos)</span></p>
                    <p v-if="allServices.length === 0" class="text-xs text-white/30">No hay servicios activos.</p>
                    <div class="flex flex-wrap gap-2 max-h-32 overflow-y-auto">
                      <button
                        v-for="service in allServices"
                        :key="service.name"
                        type="button"
                        class="text-xs rounded-lg border px-3 py-1.5 transition"
                        :class="offer.serviceNames.includes(service.name) ? 'bg-[#4a8fe7] border-[#4a8fe7] text-white' : 'border-white/10 text-white/60 hover:border-white/30'"
                        @click="toggleService(offer, service.name)"
                      >
                        {{ service.name }} <span class="opacity-60">· {{ service.duration }}</span>
                      </button>
                    </div>
                  </div>

                  <div class="grid gap-4 sm:grid-cols-2">
                    <div>
                      <label :for="`offer-qty-${offer.id}`" class="block text-xs tracking-wide text-white/40 mb-2">CANTIDAD DEL SERVICIO</label>
                      <select :id="`offer-qty-${offer.id}`" v-model.number="offer.quantity" :class="inputClass">
                        <option v-for="n in MAX_QUANTITY" :key="n" :value="n">{{ n === 1 ? '1 (normal)' : `${n} x` }}</option>
                      </select>
                    </div>
                    <div>
                      <label :for="`offer-price-${offer.id}`" class="block text-xs tracking-wide text-white/40 mb-2">PRECIO ESPECIAL (TOTAL)</label>
                      <input
                        :id="`offer-price-${offer.id}`"
                        v-model="offer.promoPrice"
                        inputmode="numeric"
                        placeholder="Ej: 35000 (vacío = precio normal)"
                        :class="inputClass"
                      />
                      <p v-if="digits(offer.promoPrice)" class="text-[11px] text-[#f2b705] mt-1">
                        {{ formatCOP(Number(digits(offer.promoPrice))) }}{{ offer.quantity > 1 ? ` por los ${offer.quantity}` : '' }}
                      </p>
                    </div>
                    <div>
                      <label :for="`offer-gift-${offer.id}`" class="block text-xs tracking-wide text-white/40 mb-2">OBSEQUIO / EXTRA</label>
                      <input
                        :id="`offer-gift-${offer.id}`"
                        v-model="offer.gift"
                        maxlength="120"
                        placeholder="Ej: Mascarilla de puntos negros gratis"
                        :class="inputClass"
                      />
                    </div>
                    <div>
                      <label :for="`offer-gift-min-${offer.id}`" class="block text-xs tracking-wide text-white/40 mb-2">TIEMPO DEL OBSEQUIO (MIN)</label>
                      <input
                        :id="`offer-gift-min-${offer.id}`"
                        v-model.number="offer.giftMinutes"
                        type="number"
                        min="0"
                        :max="MAX_GIFT_MINUTES"
                        step="5"
                        :disabled="!offer.gift.trim()"
                        :class="[inputClass, 'disabled:opacity-40']"
                      />
                    </div>
                  </div>

                  <p v-if="describeOfferTime(offer)" class="text-xs text-white/50">
                    Duración de la cita: <span class="text-white/80">{{ describeOfferTime(offer) }}</span>
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div class="px-6 pb-5 pt-3 border-t border-white/10">
            <p v-if="formError" class="text-xs text-red-400 bg-red-400/10 border border-red-400/20 rounded-lg px-3 py-2 mb-3">
              {{ formError }}
            </p>
            <div class="flex gap-3">
              <button
                type="button"
                :disabled="isSaving"
                class="flex-1 text-sm font-semibold text-white/70 border border-white/10 rounded-lg py-2.5 hover:border-white/25 hover:text-white transition disabled:opacity-50"
                @click="closeForm"
              >
                Cancelar
              </button>
              <button
                type="button"
                :disabled="isSaving || isProcessingImage"
                class="flex-1 text-sm font-semibold text-white bg-[#4a8fe7] hover:bg-[#3a7fd7] rounded-lg py-2.5 transition disabled:opacity-50"
                @click="save"
              >
                {{ isSaving ? 'Guardando...' : editingId ? 'Guardar cambios' : 'Crear promoción' }}
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Confirmar eliminación -->
      <div
        v-if="promoToDelete"
        class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center px-4"
        @click.self="!isDeleting && (promoToDelete = null)"
      >
        <div class="w-full max-w-sm bg-[#0e0e0e] border border-white/10 rounded-2xl p-6">
          <h2 class="font-serif text-lg font-bold text-white mb-2">¿Eliminar promoción?</h2>
          <p class="text-sm text-white/50 mb-5">
            "{{ promoToDelete.title }}" se eliminará permanentemente. Las citas ya reservadas con ella no cambian. Si solo
            quieres pausarla, desactívala.
          </p>
          <div class="flex gap-3">
            <button
              type="button"
              :disabled="isDeleting"
              class="flex-1 text-sm font-semibold text-white/70 border border-white/10 rounded-lg py-2.5 hover:border-white/25 transition disabled:opacity-50"
              @click="promoToDelete = null"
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
