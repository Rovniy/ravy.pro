<script setup lang="ts">
import type { UnslopIntensity, UnslopTone } from '~/utils/slop'
import { useLocalStorage } from '@vueuse/core'
import {
  compareReports,
  detectSlop,
  tidyRewrite,
  UNSLOP_INTENSITIES,
  UNSLOP_MAX_CHARS,
  UNSLOP_MAX_SAMPLE_CHARS,
  UNSLOP_MIN_CHARS,
  UNSLOP_TONES,
} from '~/utils/slop'

definePageMeta({
  layout: 'default',
})

const PATH = '/tools/ai-humanizer'
const TOOL = 'ai-humanizer' as const

// The page copy follows its own rules: no em dashes, no stock AI words.
const faqItems = [
  {
    question: 'Will the result pass an AI detector?',
    answer: 'Unslop is not built to beat detectors, and no tool can honestly promise that. Detectors score statistics such as how predictable each word is, they disagree with one another, and they misfire on human writing. Unslop removes the habits a reader notices: stock vocabulary, filler, formulaic structure and chatbot leftovers. Text without them reads like a person wrote it, which is the goal.',
  },
  {
    question: 'Is my text stored anywhere?',
    answer: 'Not on this site. The text goes from your browser to this server and on to the OpenAI API for the rewrite, with response storage turned off. OpenAI does not train on API data. Your draft and settings stay in your own browser\'s local storage so a reload does not lose them, and the Clear button removes them.',
  },
  {
    question: 'Which languages does it support?',
    answer: 'Any language the model writes well. The rewrite comes back in the language of your text and is never translated. The pattern scanner has full rule sets for English and Russian; for other languages it checks formatting and rhythm only, while the rewrite still applies every rule.',
  },
  {
    question: 'What is the difference between the three modes?',
    answer: 'Light edit keeps your sentences and fixes only the patterns it finds. Rewrite rephrases freely and fixes the rhythm but keeps the order of your ideas. Restructure treats the text as a draft: it puts the main point first, merges repetition and cuts what adds nothing, so the result is the shortest of the three.',
  },
  {
    question: 'Does it change my facts or formatting?',
    answer: 'It is told to keep every fact, number, name, date, link, quotation and code block, and to add nothing you did not say. With "Keep formatting" on, headings, lists, tables and links stay as markdown; with it off you get plain paragraphs. Read the result before you publish it, as you would with any editor.',
  },
  {
    question: 'How long can the text be?',
    answer: `Up to ${UNSLOP_MAX_CHARS.toLocaleString('en-US')} characters per run, roughly 1,200 to 1,400 words. Split a longer piece at its section breaks. Each visitor gets 20 runs an hour.`,
  },
  {
    question: 'How is it different from QuillBot or Undetectable AI?',
    answer: 'Paraphrasers and detector-bypass humanizers swap words until a score moves, and the text often gets worse on the way. Unslop works from a list of specific writing habits based on Wikipedia\'s guide to the signs of AI writing, shows which of them your text has before and after, and edits for a human reader.',
  },
  {
    question: 'Is it free?',
    answer: 'Yes. There is no account, no word quota behind a paywall and no watermark.',
  },
]

useToolPageSchema({
  path: PATH,
  title: 'Unslop: AI Text Humanizer and Slop Remover',
  description: 'Free AI text humanizer. Paste a draft and get it back without the tells of AI writing: stock words, em dashes, filler, formulaic structure. No sign-up.',
  ogImage: '/open_graph/og_image_default.png',
  appName: 'Unslop',
  appCategory: 'UtilitiesApplication',
  appDescription: 'Rewrites AI-generated text without the habits of LLM prose, and scores the text for those habits before and after.',
  appIsFree: true,
  datePublished: '2026-12-01',
  dateModified: '2026-12-01',
  howTo: {
    name: 'How to remove AI slop from a text',
    description: 'Paste a draft written with ChatGPT, Claude or Gemini, choose how deep the edit goes, and copy the cleaned rewrite.',
    steps: [
      { name: 'Paste your text', text: 'Paste up to 8,000 characters. The slop score and the list of patterns found update as you type.' },
      { name: 'Choose the mode', text: 'Pick Light edit, Rewrite or Restructure, and optionally a tone, a formatting rule and a sample of your own writing to match.' },
      { name: 'Unslop it', text: 'Press Unslop it or Ctrl+Enter. The rewrite streams in, with the score before and after and the patterns it removed.' },
      { name: 'Copy the result', text: 'Copy the rewrite, or run it again from the result for another pass.' },
    ],
  },
  faq: faqItems,
})

const SAMPLE_TEXT = `In today's fast-paced digital landscape, remote work plays a crucial role in shaping how modern teams collaborate. It's not just a trend — it's a fundamental shift in the way we think about productivity.

Let's dive into the key benefits:

- 🚀 **Flexibility:** Employees can seamlessly balance work and life, fostering a healthier, more engaged workforce.
- 💡 **Talent:** Companies can leverage a global talent pool, unlocking diverse perspectives and innovative ideas.
- 📈 **Productivity:** Studies show that remote workers are more productive, highlighting the transformative power of autonomy.

It's important to note that remote work also comes with challenges. However, with the right tools and mindset, organizations can navigate these complexities and thrive. Ultimately, the future of work is bright, and remote work stands as a testament to human adaptability.

I hope this helps! Let me know if you'd like me to expand on any section.`

// Draft and options survive a reload. `initOnMounted` keeps SSR and the first
// client render identical (empty), so the textarea never mismatches.
const STORAGE = { initOnMounted: true }
const text = useLocalStorage('unslop:text', '', STORAGE)
const intensity = useLocalStorage<UnslopIntensity>('unslop:intensity', 'balanced', STORAGE)
const tone = useLocalStorage<UnslopTone>('unslop:tone', 'casual', STORAGE)
const keepFormatting = useLocalStorage('unslop:keepFormatting', true, STORAGE)
const sample = useLocalStorage('unslop:sample', '', STORAGE)
const showMore = ref(false)

const report = computed(() => detectSlop(text.value))
const chars = computed(() => text.value.trim().length)
const tooLong = computed(() => chars.value > UNSLOP_MAX_CHARS)
const tooShort = computed(() => chars.value > 0 && chars.value < UNSLOP_MIN_CHARS)

type Status = 'idle' | 'running' | 'done' | 'error'
const status = ref<Status>('idle')
const result = ref('')
const error = ref('')
const partial = ref(false)
const beforeReport = ref<ReturnType<typeof detectSlop> | null>(null)
const afterReport = computed(() => status.value === 'done' && result.value ? detectSlop(result.value) : null)
const diff = computed(() => beforeReport.value && afterReport.value ? compareReports(beforeReport.value, afterReport.value) : [])
const lengthChange = computed(() => {
  if (!beforeReport.value || !afterReport.value || !beforeReport.value.words)
    return null
  return Math.round(((afterReport.value.words - beforeReport.value.words) / beforeReport.value.words) * 100)
})

const canRun = computed(() => status.value !== 'running' && chars.value >= UNSLOP_MIN_CHARS && !tooLong.value && sample.value.length <= UNSLOP_MAX_SAMPLE_CHARS)
const activeIntensity = computed(() => UNSLOP_INTENSITIES.find(i => i.id === intensity.value) ?? UNSLOP_INTENSITIES[1])

const openHit = ref<string | null>(null)
const openHitData = computed(() => report.value.hits.find(h => h.id === openHit.value) ?? null)
watch(report, (r) => {
  if (openHit.value && !r.hits.some(h => h.id === openHit.value))
    openHit.value = null
})

const { trackTool, trackToolError } = useAnalytics()
const resultEl = ref<HTMLElement | null>(null)
let controller: AbortController | null = null

function messageFor(status: number): string {
  if (status === 429)
    return 'You have used this hour\'s runs. Try again a bit later.'
  if (status === 413 || status === 400)
    return 'The text could not be processed. Check its length and try again.'
  return 'Something went wrong on the way. Try again in a minute.'
}

async function run() {
  if (!canRun.value)
    return
  controller?.abort()
  controller = new AbortController()
  status.value = 'running'
  result.value = ''
  error.value = ''
  partial.value = false
  beforeReport.value = report.value
  openHit.value = null
  const started = performance.now()
  trackTool(TOOL, 'rewrite', { intensity: intensity.value, tone: tone.value, chars: chars.value, score_before: report.value.score })

  if (window.innerWidth < 1024)
    nextTick(() => resultEl.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }))

  try {
    const res = await fetch('/api/unslop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: text.value,
        intensity: intensity.value,
        tone: tone.value,
        keepFormatting: keepFormatting.value,
        sample: sample.value,
      }),
      signal: controller.signal,
    })
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => null) as { statusMessage?: string, message?: string } | null
      trackToolError(TOOL, 'rewrite', String(res.status))
      error.value = data?.statusMessage || messageFor(res.status)
      status.value = 'error'
      return
    }

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done)
        break
      result.value += value
    }
    result.value = tidyRewrite(result.value)
    if (!result.value) {
      error.value = 'The model returned nothing. Run it again.'
      status.value = 'error'
      trackToolError(TOOL, 'rewrite', 'empty')
      return
    }
    status.value = 'done'
    trackTool(TOOL, 'rewrite_done', {
      intensity: intensity.value,
      score_before: beforeReport.value?.score,
      score_after: detectSlop(result.value).score,
      ms: Math.round(performance.now() - started),
    })
  }
  catch (e) {
    if ((e as Error).name === 'AbortError') {
      result.value = tidyRewrite(result.value)
      status.value = result.value ? 'done' : 'idle'
      partial.value = Boolean(result.value)
      return
    }
    trackToolError(TOOL, 'rewrite', 'stream')
    partial.value = Boolean(result.value)
    error.value = result.value
      ? 'The rewrite stopped halfway. What arrived is below; run it again for the full text.'
      : 'The connection dropped before the rewrite started. Try again.'
    status.value = 'error'
  }
  finally {
    controller = null
  }
}

function stop() {
  controller?.abort()
  trackTool(TOOL, 'stop')
}

onBeforeUnmount(() => controller?.abort())

function loadSample() {
  text.value = SAMPLE_TEXT
  trackTool(TOOL, 'load_sample')
}

function clearAll() {
  controller?.abort()
  text.value = ''
  sample.value = ''
  result.value = ''
  error.value = ''
  status.value = 'idle'
  beforeReport.value = null
}

function reuse() {
  text.value = result.value
  result.value = ''
  status.value = 'idle'
  beforeReport.value = null
  trackTool(TOOL, 'reuse')
  window.scrollTo({ top: 0, behavior: 'smooth' })
}

const copied = ref(false)
let copyTimer: ReturnType<typeof setTimeout> | null = null
async function copyResult() {
  if (!result.value || !navigator.clipboard)
    return
  try {
    await navigator.clipboard.writeText(result.value)
    copied.value = true
    trackTool(TOOL, 'copy', { chars: result.value.length })
    if (copyTimer)
      clearTimeout(copyTimer)
    copyTimer = setTimeout(() => (copied.value = false), 1500)
  }
  catch {}
}

function selectIntensity(id: UnslopIntensity) {
  intensity.value = id
  trackTool(TOOL, 'set_mode', { intensity: id })
}

const PATTERNS = [
  { name: 'AI vocabulary', before: 'This tool delves into the intricate landscape of modern logistics.', after: 'This tool looks at how modern logistics works.' },
  { name: 'Puffed-up significance', before: 'The update plays a crucial role in enhancing overall stability.', after: 'The update makes the app crash less.' },
  { name: '"Not just X, it\'s Y"', before: 'It\'s not just a framework, it\'s a philosophy.', after: 'It is a framework with strong opinions.' },
  { name: 'Em dashes', before: 'The results — while promising — need more testing.', after: 'The results are promising but need more testing.' },
  { name: 'Filler and signposting', before: 'It\'s important to note that, when it comes to pricing, let\'s dive into the details.', after: 'Pricing works like this.' },
  { name: 'Chatbot leftovers', before: 'Certainly! Here is a summary of the report. I hope this helps!', after: 'Summary of the report:' },
  { name: 'Bold headers and emoji bullets', before: '🚀 **Speed:** Builds finish faster.', after: 'Builds finish faster.' },
  { name: 'Even rhythm', before: 'Every sentence has the same length. Every sentence has the same shape. Readers notice this pattern.', after: 'Readers notice quickly when every sentence has the same length and shape.' },
]
</script>

<template>
  <div class="px-6 lg:px-10 py-12 mx-auto w-full max-w-6xl">
    <header class="mb-8 flex flex-col gap-y-4 sm:flex-row sm:items-start sm:justify-between gap-x-6">
      <div class="min-w-0 flex-1">
        <p class="eyebrow mb-2">
          AI text humanizer
        </p>
        <h1 class="text-4xl md:text-5xl font-display font-extrabold uppercase leading-none">
          Unslop
        </h1>
        <p class="text-sm text-fg-muted mt-2 max-w-2xl">
          Paste a draft written with AI. Unslop rewrites it without the habits that give it away and shows what it removed.
        </p>
      </div>
      <ToolRatingWidget />
    </header>

    <!-- Options -->
    <div class="mb-4 border border-line bg-panel p-4">
      <div class="flex flex-wrap items-end gap-x-8 gap-y-4">
        <div>
          <span id="unslop-mode" class="block text-xs font-medium text-fg-muted mb-1.5">Mode</span>
          <div class="inline-flex border border-line-strong p-0.5" role="radiogroup" aria-labelledby="unslop-mode">
            <button
              v-for="m in UNSLOP_INTENSITIES"
              :key="m.id"
              type="button"
              role="radio"
              :aria-checked="intensity === m.id"
              class="px-3 py-1.5 text-sm font-medium transition-colors hover:cursor-pointer"
              :class="intensity === m.id ? 'bg-fg text-bg' : 'text-fg-muted hover:bg-panel-raised'"
              @click="selectIntensity(m.id)"
            >
              {{ m.label }}
            </button>
          </div>
        </div>

        <div>
          <label for="unslop-tone" class="block text-xs font-medium text-fg-muted mb-1.5">Tone</label>
          <select
            id="unslop-tone"
            v-model="tone"
            class="border border-line-strong bg-panel py-1.5 pl-3 pr-8 text-sm text-fg"
          >
            <option v-for="t in UNSLOP_TONES" :key="t.id" :value="t.id">
              {{ t.label }}
            </option>
          </select>
        </div>

        <label class="inline-flex items-center gap-2 pb-1.5 text-sm text-fg cursor-pointer">
          <input v-model="keepFormatting" type="checkbox" class="accent-accent-500">
          Keep formatting
        </label>

        <button
          type="button"
          class="inline-flex items-center gap-1 pb-1.5 text-sm text-fg-muted hover:text-fg hover:cursor-pointer"
          :aria-expanded="showMore"
          aria-controls="unslop-voice"
          @click="showMore = !showMore"
        >
          <Icon :name="showMore ? 'mdi:chevron-up' : 'mdi:chevron-down'" size="16" aria-hidden="true" />
          Match my voice
          <span v-if="sample.trim()" class="font-spacemono text-micro text-accent-ink">· on</span>
        </button>
      </div>

      <p class="mt-3 text-xs text-fg-subtle">
        {{ activeIntensity.note }}
      </p>

      <div v-show="showMore" id="unslop-voice" class="mt-4 border-t border-line pt-4">
        <label for="unslop-sample" class="block text-sm font-medium text-fg">
          A sample of your own writing <span class="font-normal text-fg-subtle">(optional)</span>
        </label>
        <p class="mt-0.5 text-xs text-fg-muted">
          A few paragraphs you wrote yourself. The rewrite copies its sentence length, word choice and punctuation, not its content.
        </p>
        <textarea
          id="unslop-sample"
          v-model="sample"
          rows="4"
          :maxlength="UNSLOP_MAX_SAMPLE_CHARS"
          class="mt-2 w-full border border-line-strong bg-bg px-3 py-2 text-sm text-fg focus:border-accent focus:ring-0"
          placeholder="Paste something you wrote without AI…"
        />
        <p class="mt-1 text-right font-spacemono text-micro text-fg-subtle">
          {{ sample.length.toLocaleString('en-US') }} / {{ UNSLOP_MAX_SAMPLE_CHARS.toLocaleString('en-US') }}
        </p>
      </div>
    </div>

    <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <!-- Input -->
      <section class="flex flex-col border border-line bg-panel transition-colors focus-within:border-accent" aria-labelledby="unslop-input-label">
        <div class="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          <h2 id="unslop-input-label" class="eyebrow">
            Your text
          </h2>
          <div class="flex items-center gap-3 text-xs">
            <button type="button" class="text-fg-muted underline underline-offset-2 hover:text-fg hover:cursor-pointer" @click="loadSample">
              Try an example
            </button>
            <button v-if="text" type="button" class="text-fg-muted underline underline-offset-2 hover:text-fg hover:cursor-pointer" @click="clearAll">
              Clear
            </button>
          </div>
        </div>

        <textarea
          v-model="text"
          aria-labelledby="unslop-input-label"
          spellcheck="true"
          class="min-h-80 lg:min-h-96 w-full grow resize-y border-0 bg-transparent p-4 text-base leading-relaxed text-fg placeholder:text-fg-subtle focus:ring-0"
          placeholder="Paste the text you want cleaned up. Any language: the rewrite keeps it."
          @keydown.ctrl.enter.prevent="run"
          @keydown.meta.enter.prevent="run"
        />

        <div class="border-t border-line px-4 py-3">
          <ToolSlopMeter v-if="chars" :report="report" label="Slop score" />

          <template v-if="report.hits.length">
            <ul class="mt-3 flex flex-wrap gap-1.5" aria-label="Patterns found">
              <li v-for="hit in report.hits" :key="hit.id">
                <button
                  type="button"
                  class="inline-flex items-center gap-1.5 border px-2 py-1 text-xs transition-colors hover:cursor-pointer"
                  :class="openHit === hit.id ? 'border-accent text-fg' : 'border-line text-fg-muted hover:border-line-strong'"
                  :aria-expanded="openHit === hit.id"
                  @click="openHit = openHit === hit.id ? null : hit.id"
                >
                  {{ hit.label }}
                  <span class="font-spacemono text-fg-subtle">×{{ hit.count }}</span>
                </button>
              </li>
            </ul>
            <div v-if="openHitData" class="mt-2 border-l-2 border-accent pl-3 text-xs leading-relaxed">
              <p v-if="openHitData.samples.length" class="text-fg">
                <span v-for="(s, i) in openHitData.samples" :key="s">
                  <span class="bg-warn/10 px-1 font-medium">{{ s }}</span><span v-if="i < openHitData.samples.length - 1">, </span>
                </span>
              </p>
              <p class="mt-1 text-fg-muted">
                {{ openHitData.hint }}
              </p>
            </div>
          </template>
          <p v-else-if="chars >= UNSLOP_MIN_CHARS" class="mt-2 text-xs text-fg-muted">
            No stock patterns found. A Rewrite pass can still even out the rhythm and wording.
          </p>

          <div class="mt-4 flex flex-wrap items-center gap-3">
            <UiButton v-if="status !== 'running'" :disabled="!canRun" @click="run">
              <Icon name="mdi:auto-fix" size="18" aria-hidden="true" />
              Unslop it
            </UiButton>
            <UiButton v-else variant="secondary" @click="stop">
              <Icon name="mdi:stop" size="18" aria-hidden="true" />
              Stop
            </UiButton>
            <span class="font-spacemono text-micro text-fg-subtle">
              <span :class="tooLong ? 'text-danger' : ''">{{ chars.toLocaleString('en-US') }} / {{ UNSLOP_MAX_CHARS.toLocaleString('en-US') }}</span>
              <span class="hidden sm:inline"> · Ctrl+Enter</span>
            </span>
          </div>
          <p v-if="tooLong" class="mt-2 text-xs text-danger">
            That is over the {{ UNSLOP_MAX_CHARS.toLocaleString('en-US') }}-character limit. Split the text at a section break and run the parts one by one.
          </p>
          <p v-else-if="tooShort" class="mt-2 text-xs text-fg-muted">
            Paste at least {{ UNSLOP_MIN_CHARS }} characters.
          </p>
        </div>
      </section>

      <!-- Result -->
      <section ref="resultEl" class="flex flex-col border border-line bg-panel scroll-mt-24" aria-labelledby="unslop-result-label">
        <div class="flex items-center justify-between gap-3 border-b border-line px-4 py-2.5">
          <h2 id="unslop-result-label" class="eyebrow">
            Result
          </h2>
          <div v-if="result && status !== 'running'" class="flex items-center gap-3 text-xs">
            <button type="button" class="text-fg-muted underline underline-offset-2 hover:text-fg hover:cursor-pointer" @click="reuse">
              Edit again
            </button>
            <button type="button" class="inline-flex items-center gap-1 font-medium text-fg hover:text-accent-ink hover:cursor-pointer" @click="copyResult">
              <Icon :name="copied ? 'mdi:check' : 'mdi:content-copy'" size="14" :class="copied ? 'text-ok' : ''" aria-hidden="true" />
              {{ copied ? 'Copied' : 'Copy' }}
            </button>
          </div>
        </div>

        <div class="min-h-80 lg:min-h-96 grow p-4" aria-live="polite" :aria-busy="status === 'running'">
          <p v-if="result" class="whitespace-pre-wrap break-words text-base leading-relaxed text-fg">
            {{ result }}<span v-if="status === 'running'" class="ml-0.5 inline-block h-4 w-2 translate-y-0.5 animate-pulse bg-accent" aria-hidden="true" />
          </p>
          <p v-else-if="status === 'running'" class="inline-flex items-center gap-2 text-sm text-fg-muted">
            <Icon name="svg-spinners:3-dots-fade" size="20" aria-hidden="true" />
            Reading your text…
          </p>
          <div v-else-if="status !== 'error'" class="flex h-full flex-col justify-center gap-3 text-sm text-fg-subtle">
            <Icon name="mdi:text-box-check-outline" size="32" aria-hidden="true" />
            <p class="max-w-sm">
              The rewrite appears here as it is written, with the score before and after and a list of what was removed.
            </p>
          </div>
        </div>

        <div v-if="error" class="mx-4 mb-4 border border-danger/40 bg-danger/10 p-3 text-sm text-danger" role="alert">
          {{ error }}
        </div>
        <p v-else-if="partial" class="mx-4 mb-4 text-xs text-warn">
          Stopped early: this is only part of the rewrite.
        </p>

        <div v-if="afterReport && beforeReport" class="border-t border-line px-4 py-3">
          <ToolSlopMeter :report="afterReport" label="After" />
          <p class="mt-2 text-xs text-fg-muted">
            Score {{ beforeReport.score }} → {{ afterReport.score }}<template v-if="lengthChange !== null">
              · length {{ lengthChange > 0 ? '+' : '' }}{{ lengthChange }}%
            </template>
          </p>
          <ul v-if="diff.length" class="mt-3 space-y-1 text-sm" aria-label="Patterns before and after">
            <li v-for="row in diff" :key="row.id" class="flex items-center justify-between gap-4">
              <span class="text-fg-muted">{{ row.label }}</span>
              <span class="font-spacemono text-xs" :class="row.after === 0 ? 'text-ok' : row.after < row.before ? 'text-fg' : 'text-warn'">
                {{ row.before }} → {{ row.after }}
              </span>
            </li>
          </ul>
        </div>
      </section>
    </div>

    <p class="mt-4 flex items-start gap-2 text-xs text-fg-subtle">
      <Icon name="mdi:shield-lock-outline" size="16" class="shrink-0" aria-hidden="true" />
      <span>The rewrite runs on the OpenAI API with storage off. Nothing is saved on this site; your draft stays in this browser until you clear it.</span>
    </p>

    <!-- Reference / SEO content -->
    <section class="mt-14 border-t border-line pt-8">
      <span class="eyebrow">How it works</span>
      <h2 class="mt-2 text-2xl font-bold tracking-tight text-fg">
        An editor for AI drafts, not a synonym spinner
      </h2>
      <div class="mt-4 max-w-3xl space-y-4 leading-relaxed text-fg-muted">
        <p>
          Language models write in a recognisable house style. They reach for the same words ("delve", "pivotal", "seamless"), announce what they are about to say, frame every point as "not just X, but Y", wrap the ending in optimism and decorate lists with bold labels and emoji. Readers have learned to spot it, and once they do, they stop trusting the text.
        </p>
        <p>
          Unslop does two things. A scanner in your browser counts those habits as you type and turns them into a score, so you can see what is wrong before anything is sent. Then a language model rewrites the text with a long list of rules: keep every fact, cut the patterns the scanner found, vary the sentence length, write in the language of the original. The scanner runs again on the result, so the before and after are measured the same way.
        </p>
        <p>
          The pattern list follows
          <a href="https://en.wikipedia.org/wiki/Wikipedia:Signs_of_AI_writing" target="_blank" rel="noopener noreferrer" class="text-accent-ink underline underline-offset-2 hover:no-underline">Wikipedia's guide to the signs of AI writing</a>,
          kept by the volunteers who clean machine-written text out of the encyclopedia, with Russian equivalents added.
        </p>
      </div>
    </section>

    <section class="mt-14 border-t border-line pt-8">
      <span class="eyebrow">What it removes</span>
      <h2 class="mt-2 text-2xl font-bold tracking-tight text-fg">
        The patterns, with before and after
      </h2>
      <ul class="mt-6 grid grid-cols-1 md:grid-cols-2 gap-4">
        <li v-for="p in PATTERNS" :key="p.name" class="border border-line bg-panel p-4">
          <h3 class="font-semibold text-fg">
            {{ p.name }}
          </h3>
          <p class="mt-2 text-sm text-fg-muted">
            <span class="font-spacemono text-micro uppercase text-danger">Before</span>
            <span class="block mt-0.5 line-through decoration-danger/50">{{ p.before }}</span>
          </p>
          <p class="mt-2 text-sm text-fg">
            <span class="font-spacemono text-micro uppercase text-ok">After</span>
            <span class="block mt-0.5">{{ p.after }}</span>
          </p>
        </li>
      </ul>
    </section>

    <section class="mt-14 border-t border-line pt-8">
      <span class="eyebrow">Compared</span>
      <h2 class="mt-2 text-2xl font-bold tracking-tight text-fg">
        Unslop and the usual AI humanizers
      </h2>
      <p class="mt-4 max-w-3xl leading-relaxed text-fg-muted">
        Most humanizers are sold on one number: the score an AI detector gives the output. To move it they swap in rarer synonyms, shuffle clauses and sometimes add small errors on purpose. The score moves; the text often reads worse. Unslop starts from the reader instead.
      </p>
      <div class="mt-6 overflow-x-auto">
        <table class="w-full min-w-xl border-collapse text-left text-sm">
          <thead>
            <tr class="border-b border-line-strong">
              <th scope="col" class="py-2 pr-4 font-spacemono text-micro uppercase text-fg-subtle" />
              <th scope="col" class="py-2 pr-4 font-semibold text-fg">
                Detector-bypass humanizer
              </th>
              <th scope="col" class="py-2 font-semibold text-accent-ink">
                Unslop
              </th>
            </tr>
          </thead>
          <tbody class="text-fg-muted">
            <tr class="border-b border-line">
              <th scope="row" class="py-2.5 pr-4 font-medium text-fg">
                Aims for
              </th>
              <td class="py-2.5 pr-4">
                A lower detector score
              </td>
              <td class="py-2.5">
                Text a person wants to read
              </td>
            </tr>
            <tr class="border-b border-line">
              <th scope="row" class="py-2.5 pr-4 font-medium text-fg">
                Method
              </th>
              <td class="py-2.5 pr-4">
                Synonym swaps, clause shuffling, injected noise
              </td>
              <td class="py-2.5">
                A rewrite against a named list of writing habits
              </td>
            </tr>
            <tr class="border-b border-line">
              <th scope="row" class="py-2.5 pr-4 font-medium text-fg">
                Shows its work
              </th>
              <td class="py-2.5 pr-4">
                A percentage from a detector
              </td>
              <td class="py-2.5">
                Which patterns were found, and how many are left
              </td>
            </tr>
            <tr class="border-b border-line">
              <th scope="row" class="py-2.5 pr-4 font-medium text-fg">
                Control
              </th>
              <td class="py-2.5 pr-4">
                Strength slider
              </td>
              <td class="py-2.5">
                Edit depth, tone, formatting and your own voice sample
              </td>
            </tr>
            <tr>
              <th scope="row" class="py-2.5 pr-4 font-medium text-fg">
                Price
              </th>
              <td class="py-2.5 pr-4">
                Usually a word quota, then a subscription
              </td>
              <td class="py-2.5">
                Free, no account
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>

    <!-- FAQ -->
    <section class="mt-14 border-t border-line pt-8">
      <span class="eyebrow">FAQ</span>
      <dl class="mt-4 grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-6">
        <div v-for="item in faqItems" :key="item.question">
          <dt class="font-semibold text-fg">
            {{ item.question }}
          </dt>
          <dd class="mt-1 text-sm text-fg-muted leading-relaxed">
            {{ item.answer }}
          </dd>
        </div>
      </dl>
    </section>
  </div>
</template>
