import { describe, expect, it } from 'vitest'
import {
  compareReports,
  countSlopWords,
  detectLang,
  detectSlop,
  rhythmVariation,
  tidyRewrite,
  UNSLOP_MAX_CHARS,
  UNSLOP_MAX_SAMPLE_CHARS,
  validateUnslopRequest,
  verdictFor,
} from '~/utils/slop'

const SLOPPY_EN = [
  'In today\'s fast-paced digital world, AI plays a crucial role in shaping how we work.',
  'It\'s not just a tool — it\'s a partner. Let\'s dive in.',
  '',
  '- **Speed:** Tasks finish faster.',
  '- **Accuracy:** Fewer mistakes.',
  '',
  'It\'s important to note that this seamless integration fosters collaboration, highlighting the transformative power of technology. I hope this helps!',
].join('\n')

const SLOPPY_RU = 'В современном мире искусственный интеллект играет ключевую роль. Это не просто инструмент, а настоящий партнёр. Важно отметить, что он открывает новые возможности. Давайте разберёмся. Надеюсь, это поможет!'

const HUMAN_EN = 'I fixed the bug at 2am. The cache key ignored the locale, so German users saw English prices for a day. Nobody noticed until a customer in Hamburg wrote in, annoyed and slightly amused. Lesson learned: the locale goes in the key.'

function ids(text: string) {
  return detectSlop(text).hits.map(h => h.id)
}

describe('detectSlop', () => {
  it('flags the stock English patterns', () => {
    const found = ids(SLOPPY_EN)
    for (const id of ['ai-vocabulary', 'significance', 'filler', 'negative-parallelism', 'ing-tail', 'em-dash', 'chatbot', 'bold-list-headers'])
      expect(found).toContain(id)
  })

  it('scores sloppy text high and plain human text low', () => {
    const sloppy = detectSlop(SLOPPY_EN)
    const human = detectSlop(HUMAN_EN)
    expect(sloppy.score).toBeGreaterThanOrEqual(70)
    expect(sloppy.verdict).toBe('heavy')
    expect(human.score).toBeLessThan(15)
    expect(human.hits).toEqual([])
  })

  it('applies the Russian rules to Russian text and not the English ones', () => {
    const report = detectSlop(SLOPPY_RU)
    expect(report.lang).toBe('ru')
    const found = report.hits.map(h => h.id)
    for (const id of ['ru-filler', 'ru-vocabulary', 'ru-negative-parallelism', 'ru-chatbot'])
      expect(found).toContain(id)
    expect(found.every(id => id.startsWith('ru-') || id === 'even-rhythm')).toBe(true)
    expect(report.score).toBeGreaterThanOrEqual(70)
  })

  it('does not count the Russian grammatical dash as slop', () => {
    expect(ids('Москва — столица России. Расстояние — десять километров. Мы поехали туда в пятницу утром, вернулись поздно.')).not.toContain('em-dash')
  })

  it('matches Cyrillic phrases on letter boundaries, not inside words', () => {
    // "ключевой" must not fire inside a longer, unrelated word.
    expect(ids('Переключевойка — не слово, но проверка нужна. Пишем дальше спокойно и без воды, как обычно.')).not.toContain('ru-vocabulary')
  })

  it('keeps up to three distinct samples per rule', () => {
    const hit = detectSlop('Delve. delve. Tapestry. Testament. Pivotal. Vibrant.').hits.find(h => h.id === 'ai-vocabulary')!
    expect(hit.count).toBe(6)
    expect(hit.samples).toHaveLength(3)
    expect(hit.samples.filter(s => s.toLowerCase() === 'delve')).toHaveLength(1)
  })

  it('flags an even sentence rhythm only with enough sentences', () => {
    const even = Array.from({ length: 8 }, (_, i) => `This sentence number ${i} has exactly eight words.`).join(' ')
    expect(ids(even)).toContain('even-rhythm')
    expect(rhythmVariation('One. Two words here.')).toBeNull()
    expect(ids(HUMAN_EN)).not.toContain('even-rhythm')
  })

  it('does not penalise a short text for density alone', () => {
    // Two dashes in eight words would be 25 per 100; the floor keeps it light.
    expect(detectSlop('Fast — and cheap — for now. Ship it.').score).toBeLessThan(40)
  })

  it('returns zero for empty text', () => {
    expect(detectSlop('')).toMatchObject({ score: 0, words: 0, hits: [], verdict: 'clean' })
  })

  it('flags emoji used as bullets', () => {
    expect(ids('🚀 Launch fast\n✅ Ship often\n- 🔥 Iterate')).toContain('emoji-markers')
  })
})

describe('helpers', () => {
  it('detects the language by script', () => {
    expect(detectLang('Hello world')).toBe('en')
    expect(detectLang('Привет, мир, it is')).toBe('ru')
  })

  it('counts words across scripts and contractions', () => {
    expect(countSlopWords('It\'s a well-known fact, правда?')).toBe(5)
  })

  it('maps scores to verdicts', () => {
    expect([0, 14, 15, 39, 40, 69, 70, 100].map(verdictFor)).toEqual(['clean', 'clean', 'light', 'light', 'noticeable', 'noticeable', 'heavy', 'heavy'])
  })

  it('compares two reports per rule, biggest removal first', () => {
    const diff = compareReports(detectSlop(SLOPPY_EN), detectSlop(HUMAN_EN))
    expect(diff.length).toBeGreaterThan(3)
    expect(diff.every(d => d.after === 0)).toBe(true)
    expect(diff[0]!.before).toBeGreaterThanOrEqual(diff.at(-1)!.before)
  })
})

describe('validateUnslopRequest', () => {
  const text = 'A paragraph long enough to be worth rewriting, with a few words in it.'

  it('fills defaults', () => {
    expect(validateUnslopRequest({ text })).toEqual({
      ok: true,
      value: { text, intensity: 'balanced', tone: 'keep', keepFormatting: true },
    })
  })

  it('keeps known options and drops unknown ones', () => {
    const r = validateUnslopRequest({ text, intensity: 'deep', tone: 'pirate', keepFormatting: false, sample: '  my voice  ' })
    expect(r).toEqual({ ok: true, value: { text, intensity: 'deep', tone: 'keep', keepFormatting: false, sample: 'my voice' } })
  })

  it('rejects text that is too short or too long', () => {
    expect(validateUnslopRequest({ text: 'hi' }).ok).toBe(false)
    expect(validateUnslopRequest({ text: 'x'.repeat(UNSLOP_MAX_CHARS + 1) }).ok).toBe(false)
    expect(validateUnslopRequest(null).ok).toBe(false)
  })

  it('rejects an oversized writing sample', () => {
    expect(validateUnslopRequest({ text, sample: 'y'.repeat(UNSLOP_MAX_SAMPLE_CHARS + 1) }).ok).toBe(false)
  })
})

describe('tidyRewrite', () => {
  it('strips a preface and a wrapping fence', () => {
    expect(tidyRewrite('Here is the rewritten text:\n\nHello there.')).toBe('Hello there.')
    expect(tidyRewrite('```markdown\nHello there.\n```')).toBe('Hello there.')
    expect(tidyRewrite('Вот переписанный текст:\nПривет.')).toBe('Привет.')
  })

  it('leaves ordinary text alone', () => {
    expect(tidyRewrite('  Here is the plan. It works.  ')).toBe('Here is the plan. It works.')
  })
})
