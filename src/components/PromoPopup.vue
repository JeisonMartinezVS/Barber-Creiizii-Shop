<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useBookingStore } from '../stores/booking'
import type { Promotion } from '../lib/promotions'

// Pop-up de promociones al entrar a la página. Sale una vez por visita (al
// recargar vuelve a salir); al tocar la imagen se abre la reserva con la
// promoción aplicada.

const store = useBookingStore()

const dismissed = ref(false)
const index = ref(0)

const popupPromos = computed(() => store.promotions.filter((p) => p.showPopup && p.imageUrl))
const current = computed<Promotion | null>(() => popupPromos.value[index.value] ?? popupPromos.value[0] ?? null)
const visible = computed(() => !dismissed.value && !store.isOpen && current.value !== null)

watch(
  () => popupPromos.value.length,
  (length) => {
    if (index.value >= length) index.value = 0
  },
)

function close() {
  dismissed.value = true
}

function book() {
  if (!current.value) return
  const promo = current.value
  dismissed.value = true
  void store.openWithPromo(promo)
}

function move(step: number) {
  const length = popupPromos.value.length
  if (length > 1) index.value = (index.value + step + length) % length
}

function onKey(e: KeyboardEvent) {
  if (!visible.value) return
  if (e.key === 'Escape') close()
  if (e.key === 'ArrowRight') move(1)
  if (e.key === 'ArrowLeft') move(-1)
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition duration-300 ease-out"
      enter-from-class="opacity-0"
      leave-active-class="transition duration-200 ease-in"
      leave-to-class="opacity-0"
    >
      <div
        v-if="visible && current"
        class="fixed inset-0 z-50 bg-black/80 flex items-center justify-center px-4 py-6"
        role="dialog"
        aria-modal="true"
        :aria-label="current.title"
        @click.self="close"
      >
        <div class="relative w-full max-w-sm flex flex-col items-center">
          <button
            type="button"
            class="absolute -top-3 -right-3 z-10 w-9 h-9 rounded-full bg-[#0e0e0e] border border-white/20 flex items-center justify-center text-white/70 hover:text-white hover:border-white/40 transition shadow-lg"
            aria-label="Cerrar promoción"
            @click="close"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>

          <button
            type="button"
            class="block w-full rounded-2xl overflow-hidden border border-white/10 shadow-2xl focus:outline-none focus:ring-2 focus:ring-primary"
            :aria-label="`Reservar con la promoción ${current.title}`"
            @click="book"
          >
            <img
              :src="current.imageUrl"
              :alt="current.title"
              class="w-full max-h-[72vh] object-contain bg-black"
            />
          </button>

          <button
            type="button"
            class="mt-4 w-full bg-gradient-to-b from-[#3f7fd6] to-[#2b5fa8] hover:from-[#5596ea] hover:to-[#336bb8] text-white font-semibold text-sm rounded-lg py-3 transition shadow-lg"
            @click="book"
          >
            Reservar con esta promoción
          </button>

          <div v-if="popupPromos.length > 1" class="mt-3 flex items-center gap-4">
            <button
              type="button"
              class="w-8 h-8 rounded-full border border-white/15 text-white/60 hover:text-white flex items-center justify-center"
              aria-label="Promoción anterior"
              @click="move(-1)"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="15 18 9 12 15 6" /></svg>
            </button>
            <div class="flex gap-1.5">
              <span
                v-for="(promo, i) in popupPromos"
                :key="promo.id"
                class="h-1.5 rounded-full transition-all"
                :class="i === index ? 'w-5 bg-primary' : 'w-1.5 bg-white/30'"
              ></span>
            </div>
            <button
              type="button"
              class="w-8 h-8 rounded-full border border-white/15 text-white/60 hover:text-white flex items-center justify-center"
              aria-label="Siguiente promoción"
              @click="move(1)"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="9 18 15 12 9 6" /></svg>
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
