/**
 * Unslop (/tools/ai-humanizer): the pattern side of the tool.
 *
 * `detectSlop` scores a text for the stock habits of LLM prose: the AI
 * vocabulary, filler and signposting, chatbot leftovers, negative
 * parallelisms, bolded list headers and an even sentence rhythm. It runs in the
 * browser on every keystroke and again on the rewrite, so the page can show a
 * before/after without a second model call.
 *
 * It is a pattern counter, not an AI detector, and the page says so. Every
 * rule here is a habit a careful human editor would also cut; the list follows
 * Wikipedia's "Signs of AI writing" guide (WikiProject AI Cleanup), plus the
 * Russian equivalents.
 *
 * Pure and dependency-free: shared by the page, the API route and the tests.
 */

export type SlopLang = 'en' | 'ru'
export type SlopGroup = 'vocabulary' | 'phrasing' | 'structure' | 'chatbot' | 'punctuation'

export interface SlopRule {
  id: string
  label: string
  group: SlopGroup
  /** Which texts the rule applies to. Russian uses the dash as grammar, for one. */
  lang: SlopLang | 'any'
  /** Points per hit. Chatbot leftovers weigh most: no human writes them. */
  weight: number
  /** What the rewrite does about it, shown next to the hit. */
  hint: string
  patterns: RegExp[]
}

export interface SlopHit {
  id: string
  label: string
  group: SlopGroup
  hint: string
  count: number
  /** Up to three distinct matched phrases, as they appear in the text. */
  samples: string[]
}

export type SlopVerdict = 'clean' | 'light' | 'noticeable' | 'heavy'

export interface SlopReport {
  lang: SlopLang
  words: number
  sentences: number
  /** 0–100: weighted hits per 100 words, squashed. */
  score: number
  verdict: SlopVerdict
  hits: SlopHit[]
}

/** A phrase that must start and end on a letter boundary, Cyrillic included (\\b is ASCII-only). */
function phrase(source: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${source})(?![\\p{L}\\p{N}])`, 'giu')
}

function words(list: string[]): RegExp {
  return phrase(list.join('|'))
}

export const SLOP_RULES: SlopRule[] = [
  // ── English ──────────────────────────────────────────────────────────────
  {
    id: 'ai-vocabulary',
    label: 'AI vocabulary',
    group: 'vocabulary',
    lang: 'en',
    weight: 1,
    hint: 'Swapped for the plain word, or cut.',
    patterns: [words([
      'delve[sd]?',
      'delving',
      'tapestry',
      'testament',
      'intricac(?:y|ies)',
      'intricate',
      'interplay',
      'pivotal',
      'underscor(?:e|es|ed|ing)',
      'showcas(?:e|es|ed|ing)',
      'foster(?:s|ed|ing)?',
      'garner(?:s|ed)?',
      'vibrant',
      'seamless(?:ly)?',
      'leverag(?:e|es|ed|ing)',
      'robust',
      'realm',
      'embark(?:s|ed|ing)?',
      'unlock(?:s|ed|ing)? (?:the|new|your)',
      'unleash(?:es|ed|ing)?',
      'elevat(?:e|es|ed|ing)',
      'empower(?:s|ed|ing)?',
      'game[- ]changer',
      'cutting[- ]edge',
      'ever[- ]evolving',
      'holistic',
      'multifaceted',
      'paramount',
      'meticulous(?:ly)?',
      'commendable',
      'bustling',
      'nestled',
      'boasts?',
      'enduring',
      'groundbreaking',
      'transformative',
      'navigat(?:e|es|ing) the (?:complexities|landscape|world)',
      '(?:digital|evolving|ever-changing|competitive) landscape',
    ])],
  },
  {
    id: 'significance',
    label: 'Puffed-up significance',
    group: 'phrasing',
    lang: 'en',
    weight: 1.5,
    hint: 'Replaced with the concrete fact, or removed.',
    patterns: [words([
      'plays? an? (?:crucial|vital|key|pivotal|significant|important) role',
      'a (?:testament|reminder) to',
      '(?:stands|serves) as an?',
      'marks? a (?:pivotal|significant|new) (?:moment|milestone|shift|chapter)',
      'setting the stage for',
      'paving the way for',
      'indelible mark',
      'deeply rooted',
      'rich (?:history|heritage|tradition)',
      'in the heart of',
    ])],
  },
  {
    id: 'filler',
    label: 'Filler and signposting',
    group: 'phrasing',
    lang: 'en',
    weight: 1.5,
    hint: 'Cut. The sentence starts with its point.',
    patterns: [words([
      'it(?:\'s| is) (?:important|worth|crucial) (?:to note|noting|mentioning|to remember)',
      'it should be noted',
      'needless to say',
      'in today\'s (?:fast-paced|digital|modern|ever-changing) (?:world|age|era|landscape)',
      'in (?:an|the) (?:era|age) of',
      'when it comes to',
      'in the realm of',
      'at its core',
      'the real question is',
      'at the end of the day',
      'let\'s (?:dive|delve|explore|break (?:it|this) down|take a (?:closer )?look)',
      'here\'s (?:the thing|what you need to know|why it matters)',
      'without further ado',
      'buckle up',
      'in conclusion',
      'in summary',
      'to sum up',
      'all in all',
    ])],
  },
  {
    id: 'negative-parallelism',
    label: '"Not just X, but Y"',
    group: 'structure',
    lang: 'en',
    weight: 2,
    hint: 'Said once, directly.',
    patterns: [
      /\bnot (?:just|only|merely|simply)\b[^.!?\n]{1,80}?(?:\bbut\b|[,;—–-]\s*it(?:'s| is)\b)/gi,
      /\bit(?:'s| is) not (?:about|just|only|merely)\b[^.!?\n]{1,80}?[,;—–-]\s*it(?:'s| is)\b/gi,
      /\bisn't (?:just|only|merely)\b[^.!?\n]{1,60}?[,;—–-]/gi,
    ],
  },
  {
    id: 'ing-tail',
    label: 'Empty "-ing" tails',
    group: 'structure',
    lang: 'en',
    weight: 1.5,
    hint: 'Split into a real sentence or dropped.',
    patterns: [/,\s(?:highlighting|underscoring|emphasizing|showcasing|reflecting|symbolizing|ensuring|fostering|contributing to|solidifying|cementing)\b/gi],
  },
  {
    id: 'upbeat-ending',
    label: 'Generic upbeat ending',
    group: 'phrasing',
    lang: 'en',
    weight: 2,
    hint: 'Ends on the last real point instead.',
    patterns: [words([
      'the future (?:looks|is) bright',
      'exciting times (?:lie )?ahead',
      'only time will tell',
      'a step in the right direction',
      'the possibilities are endless',
      'continues? to (?:thrive|evolve|inspire)',
    ])],
  },
  {
    id: 'em-dash',
    label: 'Em dashes',
    group: 'punctuation',
    lang: 'en',
    weight: 0.75,
    hint: 'Replaced with a period, comma, colon or parentheses.',
    patterns: [/—|\s–\s|\s--\s/g],
  },
  {
    id: 'chatbot',
    label: 'Chatbot leftovers',
    group: 'chatbot',
    lang: 'en',
    weight: 4,
    hint: 'Removed: it was written to you, not to your reader.',
    patterns: [words([
      'i hope this helps',
      'great question',
      'certainly!',
      'of course!',
      'absolutely!',
      'as an ai(?: language model)?',
      'as of my (?:last|latest) (?:knowledge|training) (?:update|cutoff)',
      'let me know if',
      'feel free to',
      'would you like me to',
      'happy to help',
      'here(?:\'s| is) (?:a|an|the|your) (?:rewritten|revised|improved|polished|updated|refined) (?:version|text|draft)',
    ])],
  },

  // ── Russian ──────────────────────────────────────────────────────────────
  {
    id: 'ru-vocabulary',
    label: 'Канцелярит и AI-лексика',
    group: 'vocabulary',
    lang: 'ru',
    weight: 1,
    hint: 'Заменено простым словом или убрано.',
    patterns: [words([
      'ключев(?:ой|ая|ое|ые|ого|ую|ых|ым|ыми)',
      'уникальн(?:ый|ая|ое|ые|ого|ую|ых|ым|ыми)',
      'инновационн(?:ый|ая|ое|ые|ого|ую|ых|ым|ыми)',
      'революционн(?:ый|ая|ое|ые|ого|ую|ых|ым|ыми)',
      'бесшовн(?:ый|ая|ое|ые|ого|ую|ых|ым|ыми|о)',
      'неотъемлем(?:ой|ая|ую|ые|ых) част(?:ью|ь|и)',
      'широк(?:ий|ого|ом) спектр(?:а|е)?',
      'открыва(?:ет|ют) (?:новые )?(?:возможности|горизонты)',
      'богат(?:ое|ая|ую|ой) (?:наследие|история|историю|культуру)',
      'эффективн(?:ый|ая|ое|ые|ого|ую|ых|ым|ыми|о)',
      'оптимизир(?:овать|ует|уют|овав)',
      'погрузи(?:мся|ться)',
      'окунёмся|окунемся',
    ])],
  },
  {
    id: 'ru-filler',
    label: 'Вода и вводные',
    group: 'phrasing',
    lang: 'ru',
    weight: 1.5,
    hint: 'Убрано: предложение начинается с сути.',
    patterns: [words([
      '(?:важно|стоит|следует|необходимо) (?:отметить|подчеркнуть|учитывать|понимать)',
      'в современном мире',
      'в (?:наше|нынешнее) время',
      'в эпоху',
      'в мире, где',
      'не секрет, что',
      'ни для кого не секрет',
      'что немаловажно',
      'давайте (?:разберёмся|разберемся|рассмотрим|посмотрим|разберём|разберем)',
      'в заключение',
      'подводя (?:итог|итоги)',
      'таким образом,',
      'в целом,',
      'игра(?:ет|ют) (?:ключевую|важную|решающую|значимую|огромную) роль',
      'явля(?:ется|ются) (?:ключев\\p{L}+|важн\\p{L}+|неотъемлем\\p{L}+)',
    ])],
  },
  {
    id: 'ru-negative-parallelism',
    label: '«Не просто X, а Y»',
    group: 'structure',
    lang: 'ru',
    weight: 2,
    hint: 'Сказано один раз и прямо.',
    patterns: [
      /(?<!\p{L})(?:это )?не просто(?!\p{L})[^.!?\n]{1,80}?[,—–-]\s*(?:а|это)(?!\p{L})/giu,
      /(?<!\p{L})не только(?!\p{L})[^.!?\n]{1,80}?,\s*но и(?!\p{L})/giu,
    ],
  },
  {
    id: 'ru-chatbot',
    label: 'Следы чат-бота',
    group: 'chatbot',
    lang: 'ru',
    weight: 4,
    hint: 'Убрано: это реплика бота, а не текст.',
    patterns: [words([
      'надеюсь, (?:это|мой ответ) (?:поможет|помог|было полезно)',
      'отличный вопрос',
      'конечно!',
      'как (?:языковая модель|ии|искусственный интеллект),',
      'если (?:хотите|нужно), я (?:могу|помогу)',
      'вот (?:переписанный|исправленный|улучшенный|обновлённый|обновленный) (?:текст|вариант)',
      'дайте знать, если',
    ])],
  },

  // ── Any language ─────────────────────────────────────────────────────────
  {
    id: 'bold-list-headers',
    label: 'Bolded list headers',
    group: 'structure',
    lang: 'any',
    weight: 1.5,
    hint: 'Turned into prose or a plain list.',
    patterns: [/^\s*(?:[-*•]|\d+[.)])\s+\*\*[^*\n]{1,60}?:?\*\*:?/gmu],
  },
  {
    id: 'emoji-markers',
    label: 'Emoji as bullets',
    group: 'structure',
    lang: 'any',
    weight: 1.5,
    hint: 'Removed from headings and list items.',
    patterns: [/^\s*(?:[-*•#]+\s*)?\p{Extended_Pictographic}/gmu],
  },
]

/** Sentence-length evenness: an LLM's sentences land within a few words of each other. */
const RHYTHM_RULE = {
  id: 'even-rhythm',
  label: 'Even sentence rhythm',
  group: 'structure' as const,
  weight: 4,
  hint: 'Short and long sentences mixed.',
}

const MIN_RHYTHM_SENTENCES = 6
const RHYTHM_CV_THRESHOLD = 0.35
const MAX_SAMPLES = 3

export function detectLang(text: string): SlopLang {
  const cyr = text.match(/\p{Script=Cyrillic}/gu)?.length ?? 0
  const lat = text.match(/[a-z]/gi)?.length ?? 0
  return cyr > lat ? 'ru' : 'en'
}

export function countSlopWords(text: string): number {
  return text.match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu)?.length ?? 0
}

/** Word counts of the prose sentences: list items, headings and code are left out. */
export function sentenceLengths(text: string): number[] {
  const prose = text
    .replace(/```[\s\S]*?```/g, ' ')
    .split('\n')
    .filter(line => !/^\s*(?:[-*•#>]|\d+[.)])/.test(line))
    .join(' ')
  return prose
    .split(/(?<=[.!?…])\s+/u)
    .map(countSlopWords)
    .filter(n => n > 0)
}

/** Coefficient of variation of sentence lengths; null when there is too little text to judge. */
export function rhythmVariation(text: string): number | null {
  const lengths = sentenceLengths(text)
  if (lengths.length < MIN_RHYTHM_SENTENCES)
    return null
  const mean = lengths.reduce((a, b) => a + b, 0) / lengths.length
  const variance = lengths.reduce((a, n) => a + (n - mean) ** 2, 0) / lengths.length
  return mean === 0 ? null : Math.sqrt(variance) / mean
}

export function verdictFor(score: number): SlopVerdict {
  if (score < 15)
    return 'clean'
  if (score < 40)
    return 'light'
  if (score < 70)
    return 'noticeable'
  return 'heavy'
}

export const VERDICT_LABELS: Record<SlopVerdict, string> = {
  clean: 'Clean',
  light: 'A few tells',
  noticeable: 'Noticeable',
  heavy: 'Heavy slop',
}

// Below this many words the density is noise: two em dashes in a tweet are not
// "heavy slop". Short texts are scored as if they were this long.
const SCORE_FLOOR_WORDS = 60
// Weighted hits per 100 words at which the score reaches ~63.
const SCORE_SCALE = 6

export function detectSlop(text: string): SlopReport {
  const lang = detectLang(text)
  const wordCount = countSlopWords(text)
  const hits: SlopHit[] = []
  let points = 0

  for (const rule of SLOP_RULES) {
    if (rule.lang !== 'any' && rule.lang !== lang)
      continue
    let count = 0
    const samples: string[] = []
    for (const pattern of rule.patterns) {
      for (const m of text.matchAll(pattern)) {
        count++
        const sample = m[0].trim()
        if (sample && samples.length < MAX_SAMPLES && !samples.some(s => s.toLowerCase() === sample.toLowerCase()))
          samples.push(sample)
      }
    }
    if (count) {
      hits.push({ id: rule.id, label: rule.label, group: rule.group, hint: rule.hint, count, samples })
      points += count * rule.weight
    }
  }

  const cv = rhythmVariation(text)
  if (cv !== null && cv < RHYTHM_CV_THRESHOLD) {
    hits.push({ ...RHYTHM_RULE, count: 1, samples: [] })
    points += RHYTHM_RULE.weight
  }

  const per100 = (points / Math.max(wordCount, SCORE_FLOOR_WORDS)) * 100
  const score = wordCount === 0 ? 0 : Math.min(100, Math.round(100 * (1 - Math.exp(-per100 / SCORE_SCALE))))

  hits.sort((a, b) => b.count - a.count)

  return {
    lang,
    words: wordCount,
    sentences: sentenceLengths(text).length,
    score,
    verdict: verdictFor(score),
    hits,
  }
}

/** Per-rule difference between two reports: what the rewrite removed and what it left. */
export function compareReports(before: SlopReport, after: SlopReport): Array<{ id: string, label: string, before: number, after: number }> {
  const ids = new Set([...before.hits.map(h => h.id), ...after.hits.map(h => h.id)])
  return [...ids].map((id) => {
    const b = before.hits.find(h => h.id === id)
    const a = after.hits.find(h => h.id === id)
    return { id, label: (b ?? a)!.label, before: b?.count ?? 0, after: a?.count ?? 0 }
  }).sort((x, y) => (y.before - y.after) - (x.before - x.after))
}

// ─── Request contract, shared by the page and POST /api/unslop ─────────────

export const UNSLOP_MAX_CHARS = 8000
export const UNSLOP_MIN_CHARS = 40
export const UNSLOP_MAX_SAMPLE_CHARS = 2000

export const UNSLOP_INTENSITIES = [
  { id: 'light', label: 'Light edit', note: 'Keeps your sentences. Removes only the tells.' },
  { id: 'balanced', label: 'Rewrite', note: 'Rephrases sentences and fixes rhythm. Same order of ideas.' },
  { id: 'deep', label: 'Restructure', note: 'Free to reorder, merge and cut. Shortest result.' },
] as const

export const UNSLOP_TONES = [
  { id: 'keep', label: 'Keep the original tone' },
  { id: 'casual', label: 'Casual' },
  { id: 'professional', label: 'Professional' },
  { id: 'plain', label: 'Plain and simple' },
] as const

export type UnslopIntensity = (typeof UNSLOP_INTENSITIES)[number]['id']
export type UnslopTone = (typeof UNSLOP_TONES)[number]['id']

export interface UnslopRequest {
  text: string
  intensity: UnslopIntensity
  tone: UnslopTone
  keepFormatting: boolean
  /** Optional sample of the author's own writing to match. */
  sample?: string
}

export type UnslopValidation = { ok: true, value: UnslopRequest } | { ok: false, error: string }

export function validateUnslopRequest(body: unknown): UnslopValidation {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>
  const text = typeof b.text === 'string' ? b.text.trim() : ''
  if (text.length < UNSLOP_MIN_CHARS)
    return { ok: false, error: `Paste at least ${UNSLOP_MIN_CHARS} characters of text.` }
  if (text.length > UNSLOP_MAX_CHARS)
    return { ok: false, error: `The text is ${text.length.toLocaleString('en-US')} characters. The limit is ${UNSLOP_MAX_CHARS.toLocaleString('en-US')}: split it and run the parts one by one.` }

  const intensity = UNSLOP_INTENSITIES.some(i => i.id === b.intensity) ? b.intensity as UnslopIntensity : 'balanced'
  const tone = UNSLOP_TONES.some(t => t.id === b.tone) ? b.tone as UnslopTone : 'keep'
  const keepFormatting = b.keepFormatting !== false

  const rawSample = typeof b.sample === 'string' ? b.sample.trim() : ''
  if (rawSample.length > UNSLOP_MAX_SAMPLE_CHARS)
    return { ok: false, error: `The writing sample is limited to ${UNSLOP_MAX_SAMPLE_CHARS.toLocaleString('en-US')} characters.` }

  return {
    ok: true,
    value: { text, intensity, tone, keepFormatting, ...(rawSample ? { sample: rawSample } : {}) },
  }
}

/**
 * Last-resort tidy of the model output: a wrapping code fence or a
 * "Here is the rewritten text:" preface the prompt told it not to write.
 */
export function tidyRewrite(text: string): string {
  let out = text.trim()
  const fenced = out.match(/^```[\w-]*\n([\s\S]*?)\n```$/)
  if (fenced)
    out = fenced[1]!.trim()
  out = out.replace(/^(?:here(?:'s| is) (?:the |your )?(?:rewritten|revised|edited|improved) (?:text|version)[^\n]*:|вот (?:переписанный|исправленный|улучшенный) (?:текст|вариант)[^\n]*:)\s*\n/iu, '')
  return out.trim()
}
