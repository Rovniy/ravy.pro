<script setup lang="ts">
import type { SlopReport } from '~/utils/slop'
import { VERDICT_LABELS } from '~/utils/slop'

/**
 * The slop score of one text: number, bar and verdict. Used twice on
 * /tools/ai-humanizer, for the input and for the rewrite. Status colours
 * because the score is a status: clean is ok, heavy is danger.
 */
const props = defineProps<{
  report: SlopReport
  label: string
}>()

const TONE = {
  clean: { bar: 'bg-ok', text: 'text-ok' },
  light: { bar: 'bg-accent', text: 'text-accent-ink' },
  noticeable: { bar: 'bg-warn', text: 'text-warn' },
  heavy: { bar: 'bg-danger', text: 'text-danger' },
} as const

const tone = computed(() => TONE[props.report.verdict])
</script>

<template>
  <div>
    <div class="flex items-baseline justify-between gap-3">
      <span class="eyebrow">{{ label }}</span>
      <span class="font-display text-2xl font-bold leading-none text-fg tabular-nums">
        {{ report.score }}<span class="text-sm font-normal text-fg-subtle">/100</span>
      </span>
    </div>
    <div
      class="mt-2 h-1.5 bg-panel-raised"
      role="meter"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="report.score"
      :aria-label="`${label}: ${report.score} of 100`"
    >
      <div class="h-full transition-[width] duration-300" :class="tone.bar" :style="{ width: `${Math.max(report.score, 2)}%` }" />
    </div>
    <p class="mt-1.5 text-xs">
      <span class="font-semibold" :class="tone.text">{{ VERDICT_LABELS[report.verdict] }}</span>
      <span class="text-fg-subtle"> · {{ report.words.toLocaleString('en-US') }} words</span>
    </p>
  </div>
</template>
