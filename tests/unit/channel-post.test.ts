import { describe, expect, it } from 'vitest'
import {
  blogCaption,
  CAPTION_MAX,
  channelHashtags,
  channelImageUrl,
  channelMessageUrl,
  cleanTeaser,
  clipText,
  isQuietHour,
  noteHashtags,
  noteKeyboard,
  postHashtags,
  postKeyboard,
  responseText,
  teaserPrompt,
  tilTextMessage,
  tilVideoCaption,
  withUtm,
} from '~~/utils/channel-post'

const post = {
  slug: 'ws-tabs',
  path: '/blogs/ws-tabs',
  title: 'Одно WebSocket-соединение на все вкладки',
  description: 'Как держать одно соединение на все вкладки браузера.',
  image: '/media/blog/ws-tabs/cover.webp',
  tags: ['dev', 'tabs-broadcast'],
  locale: 'ru_RU',
  markdown: 'Текст.\n\n```ts\nconst a = 1\n```\n',
}
const note = {
  slug: 'node-hang',
  path: '/til/node-hang',
  title: 'How do I restart a hung Node container?',
  topics: ['devops', 'web'],
  markdown: 'Use a **watchdog** on the event loop.\n\n```js\nsetInterval(check, 1000)\n```\n\nSource: [docs](https://nodejs.org).',
}

describe('channel hashtags', () => {
  it('keeps letters, digits and _, and drops duplicates', () => {
    expect(channelHashtags(['Diva Rogue', 'C#', 'diva-rogue', 'AI', ''])).toEqual(['#DivaRogue', '#C', '#AI'])
  })
  it('uses display names for post tags and topic hashtags for notes', () => {
    expect(postHashtags(['dev', 'tabs-broadcast', 'unknown-tag'])).toEqual(['#Development', '#TabsBroadcast', '#unknowntag'])
    expect(noteHashtags(['devops', 'web'])).toEqual(['#DevOps', '#Firebase', '#WebDev', '#Vue', '#Nuxt'])
  })
})

describe('links and timing', () => {
  it('tags links with UTM', () => {
    expect(withUtm('https://ravy.pro/blogs/x', 'blog')).toBe('https://ravy.pro/blogs/x?utm_source=telegram&utm_medium=channel&utm_campaign=blog')
  })
  it('sends covers through IPX as JPEG, absolute URLs untouched', () => {
    expect(channelImageUrl('/media/blog/a/b.webp', 'https://ravy.pro')).toBe('https://ravy.pro/_ipx/f_jpeg&w_1280/media/blog/a/b.webp')
    expect(channelImageUrl('https://i.ytimg.com/x.jpg', 'https://ravy.pro')).toBe('https://i.ytimg.com/x.jpg')
  })
  it('is quiet from 23:00 to 09:00 Moscow time', () => {
    expect(isQuietHour(new Date('2026-12-02T19:59:00Z'))).toBe(false) // 22:59 MSK
    expect(isQuietHour(new Date('2026-12-02T20:00:00Z'))).toBe(true) // 23:00
    expect(isQuietHour(new Date('2026-12-02T05:59:00Z'))).toBe(true) // 08:59
    expect(isQuietHour(new Date('2026-12-02T06:00:00Z'))).toBe(false) // 09:00
  })
  it('links a channel message only for a public @channel', () => {
    expect(channelMessageUrl('@xploitgames', 42)).toBe('https://t.me/xploitgames/42')
    expect(channelMessageUrl('-100123', 42)).toBeNull()
  })
  it('labels the button in the post language', () => {
    expect(postKeyboard('u', 'ru_RU').inline_keyboard[0]![0]!.text).toBe('Читать статью →')
    expect(postKeyboard('u', 'en_US').inline_keyboard[0]![0]!.text).toBe('Read the post →')
    expect(noteKeyboard('u', 'abcdefghijk').inline_keyboard[0]).toHaveLength(2)
  })
})

describe('captions', () => {
  it('clips at a sentence end when there is one', () => {
    expect(clipText('One two three. Four five six seven.', 20)).toBe('One two three.')
    expect(clipText('short', 20)).toBe('short')
    expect(clipText('word '.repeat(10), 22).endsWith('…')).toBe(true)
  })
  it('builds a post caption with title, teaser and hashtags', () => {
    expect(blogCaption(post, 'Сто вкладок — сто соединений. Чиним.')).toBe('<b>Одно WebSocket-соединение на все вкладки</b>\n\nСто вкладок — сто соединений. Чиним.\n\n#Development #TabsBroadcast')
    expect(blogCaption(post, '')).toContain(post.description)
  })
  it('never exceeds the caption limit and never cuts an entity', () => {
    const caption = blogCaption({ ...post, title: 'A & B <c>' }, 'x < y & z. '.repeat(300))
    expect(caption.length).toBeLessThanOrEqual(CAPTION_MAX)
    expect(caption).toMatch(/^<b>A &amp; B &lt;c&gt;<\/b>/)
    expect(caption).not.toMatch(/&[a-z]*$/m)
    expect(caption.endsWith('#Development #TabsBroadcast')).toBe(true)
  })
  it('captions a note video with plain text, no code', () => {
    const caption = tilVideoCaption(note)
    expect(caption).toContain('<b>How do I restart a hung Node container?</b>')
    expect(caption).toContain('Use a watchdog on the event loop.')
    expect(caption).not.toContain('setInterval')
    expect(caption.length).toBeLessThanOrEqual(CAPTION_MAX)
  })
  it('sends a note without video as one formatted message', () => {
    const text = tilTextMessage(note, 'https://ravy.pro')
    expect(text).toContain('<pre><code class="language-js">setInterval(check, 1000)</code></pre>')
    expect(text).toContain('<b>watchdog</b>')
    expect(text.endsWith('#DevOps #Firebase #WebDev #Vue #Nuxt')).toBe(true)
    const long = tilTextMessage({ ...note, markdown: `${'a '.repeat(1900)}\n\n${'b '.repeat(1900)}` }, 'https://ravy.pro')
    expect(long.length).toBeLessThan(4096)
    expect(long.endsWith('…')).toBe(true)
  })
})

describe('teaser', () => {
  it('asks for the post language and fences the post', () => {
    const ru = teaserPrompt(post)
    expect(ru.instructions).toContain('Write in Russian')
    expect(ru.input).toMatch(/^<post>\nTitle: /)
    expect(ru.input).toContain('[code: ts]')
    expect(ru.input).not.toContain('const a = 1')
    expect(teaserPrompt({ ...post, locale: 'en_US' }).instructions).toContain('Write in English')
  })
  it('reads the text from a Responses body', () => {
    expect(responseText({ output: [{ type: 'reasoning' }, { content: [{ type: 'output_text', text: 'Hi ' }, { type: 'output_text', text: 'there' }] }] })).toBe('Hi there')
    expect(responseText({ output_text: 'direct' })).toBe('direct')
    expect(responseText(null)).toBe('')
  })
  it('cleans the answer and rejects an unusable one', () => {
    expect(cleanTeaser('«Сто вкладок держали сто соединений, и сервер это чувствовал. #dev Чиним одним.»')).toBe('Сто вкладок держали сто соединений, и сервер это чувствовал. Чиним одним.')
    expect(cleanTeaser('Too short')).toBe('')
    expect(cleanTeaser('word. '.repeat(200)).length).toBeLessThanOrEqual(600)
  })
})
