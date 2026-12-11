# ravy.pro

Personal blog and portfolio of Andrei Rovniy. Built with Nuxt 4, markdown-based content via `@nuxt/content`, and TinaCMS as a visual editor layer.

**Live site:** https://ravy.pro

---

## Tech Stack

| Layer | Technology |
|---|---|
| Framework | Nuxt 4 + Vue 3 |
| Content | @nuxt/content v3 (SQLite + markdown) |
| CMS | TinaCMS 3.7 (visual editor at `/admin`) |
| Styling | Tailwind CSS v4 via @tailwindcss/postcss |
| Icons | @nuxt/icon v2 (bundled at build time) |
| Images | @nuxt/image v2 (WebP/AVIF conversion) |
| OG Images | nuxt-og-image v6 with Satori renderer |
| SEO | @nuxtjs/sitemap, @nuxtjs/robots |
| Fonts | Space Grotesk via @fontsource (self-hosted) |
| Runtime | Node.js 20 + Nitro server |
| Tests | Vitest + happy-dom |
| Hosting | Firebase App Hosting |
| Backend services | Firebase / Firestore |

---

## Local Development

### Prerequisites

- Node.js 20+
- npm 10+

### Setup

```bash
git clone https://github.com/Rovniy/ravy.pro.git
cd ravy.pro
npm ci
```

### Commands

```bash
# Dev server without CMS (faster)
npm run dev

# Dev server with TinaCMS visual editor (preferred for content work)
# Admin UI available at http://localhost:3000/admin
npm run tina

# Lint
npm run lint

# Auto-fix lint issues (run before committing)
npm run lint:fix

# Tests
npm test
npm run test:watch
npm run test:coverage

# Production build
npm run build

# Start the production server locally (after build)
npm run start
```

Dev server runs at **http://localhost:3000**.

### Environment

Local development does not require a `.env` file for the public site. All site-wide configuration (author name, social links, SEO defaults) lives in `data/index.ts`. Firebase-related features rely on credentials provided by App Hosting at runtime; see `.env.example` for any values needed locally.

---

## Content Management

There are two content stores, split by how often the content changes.

**Blog posts live in Firestore** and are written at [`/studio`](https://ravy.pro/studio) — no rebuild, no repo checkout, works from a phone. Everything else is still markdown with YAML frontmatter under `/content`:

```
content/
  docs/      # Documentation pages (Privacy Policy, Terms of Use, etc.)
  instagram/ # Photo entries
  pages/     # Static pages (About, Links)
```

### Adding a Blog Post

1. Sign in and open `/studio` (requires the `studio` grant — admins have it implicitly; others are granted at `/account` → Access)
2. **New post** → title, description, tags, cover image, body
3. **Show preview** renders through the same pipeline the published page uses
4. Tick **Published** and **Save** — it is live within a minute

Drafts are saved with **Published** off and are invisible to everyone else: the public API 404s them.

### Tags

Available tags are the `BlogPostTag` enum in `data/index.ts`. Add a tag there — and a display name in `categoryNames` — before using it. (`tina/config.ts` no longer defines blog collections.)

### Images

Post images are uploaded from `/studio` straight into **Cloud Storage** and served from this origin at `/media/blog/**`. The panel converts them to WebP and downscales to 1600px in the browser before uploading, so nothing needs preparing by hand.

No blog image belongs in `/public` any more. The old `/public/blog-cover`, `/public/blog-content` and `/public/blog-opengraph` folders were imported into Storage; their URLs now 301 to the new locations.

### Games, music and animation

These are typed registries in `data/`, not markdown: `data/games.ts`, `data/music.ts` and `data/animation.ts`. Add a game, album or episode there and its page, the `/projects` hub, the sitemap, `/llms.txt` and the prerender list all pick it up.

Their images are committed with the repo, unlike blog images:

```
public/
  games/<slug>/cover.webp          # 16:9 cover for the card and the page hero
  games/<slug>/screenshot-N.webp   # gallery, in the order listed in data/games.ts
  music/covers/<artist>/<album>.webp
```

Convert to WebP and keep the long side at 1600px or less. `npm test` fails if a listed screenshot or album cover is missing from `public/`.

### Editing docs and pages

1. Run `npm run tina`
2. Open http://localhost:3000/admin
3. Pick Documents or Pages

Or edit the markdown in `/content` directly.

---

## Posting to Telegram and Discord

The MCP server at `/mcp` (the one Claude uses to write blog posts) also has tools that publish outside the site:

| Tool | What it does |
|---|---|
| `send_telegram_message` | Posts to your Telegram channel: text (markdown or Telegram HTML), optionally with a photo or video by URL. Returns `message_id` and the post's `t.me` link. |
| `send_discord_message` | Posts to your Discord channel through its webhook, optionally with an embed (title, link, image). Returns the message `id`. |
| `upload_media` | Stores an image (JPEG, PNG, WebP, GIF) or an MP4 from a public URL (up to 200 MB) or base64 (up to 10 MB) and returns a direct public https link to the file, for the Instagram and LinkedIn APIs. |
| `start_media_upload` / `finish_media_upload` | The same for a file on your disk, up to 200 MB: you PUT the file to a one-file upload URL, then finish checks it and returns the link. |

They need the same sign-in as the blog tools: an OAuth token for `/mcp`, the `studio` grant and an address in `NUXT_MCP_ALLOWED_EMAILS` (see "Who can connect to /mcp" below). Neither send tool takes a destination: the channel and the webhook come only from server config, so a model cannot post anywhere else. Each channel takes at most 10 posts per hour. Every post is logged to Cloud Logging and to the Firestore collection `channel_publications` (time, channel, first 100 characters, message id).

### Environment variables

| Variable | Used for | Production |
|---|---|---|
| `NUXT_TELEGRAM_BOT_TOKEN` | The bot that posts | Already set: Secret Manager `SHORTS_TELEGRAM_BOT_TOKEN` |
| `NUXT_TELEGRAM_CHANNEL_ID` | The channel it posts to: `@username`, or `-100…` for a private channel | Already set: `@xploitgames` in `apphosting.yaml` |
| `NUXT_DISCORD_WEBHOOK_URL` | The Discord channel's webhook | Set: Secret Manager `RAVY_DISCORD_WEBHOOK_URL` |
| `NUXT_MCP_ALLOWED_EMAILS` | Google accounts that may connect AI clients to `/mcp` | Set in `apphosting.yaml` |
| `NUXT_FIREBASE_STORAGE_BUCKET` | Where uploaded media goes | Already set |

The names carry the `NUXT_` prefix because Nuxt reads runtime config only from such variables. The Telegram tools reuse the bot and channel the automatic post announcements already use. `NUXT_TELEGRAM_CHAT_ID` is a different thing: your private chat with the bot, where draft notices go. Without a variable, the tool answers with an error that names the missing one.

### Getting a Telegram bot token

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the prompts. It replies with a token like `123456789:AA…`. (Skip this to reuse the existing bot.)
2. Add the bot to your channel as an administrator with the **Post messages** right.
3. For a public channel the channel id is its `@username`. A private channel has a numeric id starting with `-100`: forward any post from the channel to a bot such as [@userinfobot](https://t.me/userinfobot) to read it. (`getUpdates` does not work for this bot while the site's webhook is registered.)
4. Locally, put both in `.env`. In production nothing needs doing: the token is the Secret Manager secret `SHORTS_TELEGRAM_BOT_TOKEN`, which the shorts bot uses too, so replacing it changes the bot for both.

### Getting a Discord webhook

1. In Discord: **Server Settings → Integrations → Webhooks → New Webhook** (you need the Manage Webhooks permission).
2. Pick the channel, optionally set a name and avatar, then **Copy Webhook URL**. It looks like `https://discord.com/api/webhooks/<id>/<token>`. Treat it as a password: anyone who has it can post to that channel.
3. Store it and give the backend access:

```bash
firebase apphosting:secrets:set RAVY_DISCORD_WEBHOOK_URL
firebase apphosting:secrets:grantaccess RAVY_DISCORD_WEBHOOK_URL --backend ravy-pro
```

4. `apphosting.yaml` already maps the secret to `NUXT_DISCORD_WEBHOOK_URL`. If the backend has no access to the secret (step 3), the rollout fails.

Locally, set `NUXT_DISCORD_WEBHOOK_URL` in `.env`.

### Media links

Uploaded files go to the `public-media/` folder of the Firebase Storage bucket under random names. Each one gets a Firebase download token, so the link is a `firebasestorage.googleapis.com` URL that returns the file itself with its content type, not a page. Nothing can be listed: `storage.rules` stays deny-all and the bucket is not public. Files are stored as uploaded (no conversion), and only real images and MP4s get in, checked by their bytes. Instagram's publishing API takes only JPEG images and MP4 video.

The links are public and do not expire, so don't upload anything private. Telegram fetches media by URL itself, up to 5 MB for a photo and 20 MB for a video.

### Who can connect to /mcp

Three checks have to pass, and the last two are repeated on every call:

- **The client's callback.** Only Claude (`claude.ai` / `claude.com`) and apps on your own computer (`http://localhost`: Claude Code, Codex, Gemini CLI, mcp-remote) can receive a sign-in code. A client registered with any other callback is refused. This also covers an app that only calls itself "Claude".
- **The Google account.** You sign in on the consent page. The account must hold the `studio` grant **and** be in `NUXT_MCP_ALLOWED_EMAILS` (comma-separated). If that variable is empty, only `NUXT_SHORTIFY_ADMIN_EMAIL` gets in. Giving someone Studio does not give them MCP.
- **Your eyes.** Every approval sends you a Telegram message with the client, where the code went and which account approved it. If you did not do it, open `/account` → MCP → **Disconnect all**.

---

## Deployment

The site is hosted on **Firebase App Hosting** (backend `ravy-pro` in Firebase project `xploit-games`). Pushes to `master` trigger an automatic rebuild via App Hosting's GitHub connector — there is no GitHub Actions workflow in this repo.

### Configuration files

| File | Purpose |
|---|---|
| `apphosting.yaml` | Runtime config: instance count, CPU/memory, env vars (`HOST`, `NITRO_HOST`) |
| `firebase.json` | Backend wiring and Firestore rules path |
| `.firebaserc` | Firebase project alias (`xploit-games`) |
| `firestore.rules` | Firestore security rules |

### Manual operations

Most changes flow through `git push`. For ad-hoc operations use the Firebase CLI:

```bash
# Install CLI (one-time)
npm i -g firebase-tools
firebase login

# Deploy Firestore rules without touching App Hosting
firebase deploy --only firestore:rules

# Tail backend logs
firebase apphosting:backends:logs ravy-pro
```

Tune scaling (instance count, CPU, memory) by editing `apphosting.yaml` and pushing — App Hosting picks up the change on the next deploy.

---

## Project Structure

```
ravy.pro/
├── assets/css/          # Tailwind CSS entry point + custom base styles
├── components/          # Vue components (auto-imported)
│   ├── OgImage/         # Satori OG image templates
│   ├── archive/         # Blog list page components
│   ├── blog/            # Single post components (header, TOC, card)
│   ├── footer/          # Footer sub-components
│   ├── main/            # Layout components (header, hero, recent, trending)
│   └── content/         # Markdown renderer overrides
├── content/             # Markdown content (blogs, docs, pages)
├── data/                # Site-wide config (navbarData, seoData, footerData, etc.)
├── layouts/             # Nuxt layouts (default)
├── middleware/          # Route middlewares (legacy URL redirects)
├── pages/               # File-based routing
├── public/              # Static assets (images, icons, robots.txt, rss.xml)
├── server/
│   ├── routes/          # Nitro server routes (rss.xml)
│   └── api/             # API endpoints (__sitemap__/urls.ts)
├── tina/                # TinaCMS config and schema
├── types/               # TypeScript types
└── utils/               # Auto-imported utility functions
```

---

## Useful URLs (local)

| URL | Description |
|---|---|
| http://localhost:3000 | Homepage |
| http://localhost:3000/admin | TinaCMS editor (requires `npm run tina`) |
| http://localhost:3000/rss.xml | RSS feed |
| http://localhost:3000/sitemap.xml | Sitemap |
| http://localhost:3000/__og_image__ | OG image debug (Nuxt DevTools) |
