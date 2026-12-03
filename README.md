# Personal Agent

```sh
pnpm install
pnpm dev
```

The server uses port 3000 by default and respects `PORT` when set.

## Telegram webhook

Telegram posts directly to the `telegram` webhook in Trigger.dev Production.
Trigger.dev verifies `X-Telegram-Bot-Api-Secret-Token`, deduplicates identical
deliveries, and routes text, photo, and document messages to `telegram-agent`.
The agent replies with GPT-6.1 Terra through the Telegram Bot API.

The agent uses Trigger.dev's default transcript storage. Trigger.dev saves
messages and replies in managed object storage for each Telegram chat and
topic. A new run can reload the conversation and use it to answer follow-up
questions. The Telegram feature requires no application database.

To set up the webhook, add `OPENAI_API_KEY` and `TELEGRAM_BOT_TOKEN` to
Trigger.dev Production, deploy, then set the webhook's signing secret from the
local `TELEGRAM_SECRET_TOKEN`.

```sh
pnpm dlx trigger.dev@4.9.1 deploy --env prod
pnpm dlx trigger.dev@4.9.1 webhooks set-secret telegram --env prod --from-env TELEGRAM_SECRET_TOKEN
```

Copy the full webhook URL from **Webhooks → telegram** in Trigger.dev
Production and pass it to the registration command.

```sh
node --env-file-if-exists=.env --input-type=module - "$TRIGGER_TELEGRAM_WEBHOOK_URL" <<'NODE'
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_SECRET_TOKEN: secret } = process.env
if (!token || !secret) throw new Error('Telegram credentials are required')

const url = new URL(process.argv[2])
if (url.protocol !== 'https:') throw new Error('A public HTTPS webhook URL is required')

const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: url.href,
    secret_token: secret,
    allowed_updates: ['message'],
  }),
})
const result = await response.json()
if (!response.ok || !result.ok) throw new Error(result.description ?? 'Webhook setup failed')
console.log('Telegram webhook registered')
NODE
```

## Web lookups in Telegram

The agent chooses when to search the web, read a link, or look up live records
through a Firecrawl Alexandria provider. Try asking it to summarize a public URL
or find recently posted jobs and include links to the listings.

Set `FIRECRAWL_API_KEY` in the Trigger.dev environment that runs `telegram-agent`.
For local Trigger.dev development, set it in the project's `.env`. For Telegram
production, add it to Trigger.dev Production and deploy using the command above.

## Telegram attachments

Send a photo or document with a caption, or give instructions in a follow-up
message in the same chat or topic. The agent can read images, PDFs, and UTF-8
text such as CSV and JSON. Office document parsing uses Firecrawl and requires
`FIRECRAWL_API_KEY` in the Trigger.dev worker environment.

For PDF edits, ask the bot to add a first page, fill an interactive form field,
or stamp text or an attached PNG or JPG onto a page. The Trigger.dev worker edits
and verifies the PDF locally, then sends it back to Telegram.

For desktop work, the agent can copy an attachment into its Daytona sandbox and
send files from the desktop's Downloads folder back to the original chat and
topic. It can also send a new text file directly. Telegram's hosted Bot API
accepts downloads of up to 20 MB and document uploads of up to 50 MB.

## Computer use in Telegram

Try “Open https://github.com/daytona/skills in a browser and tell me what you
see.” The agent starts a fresh Daytona desktop when the task needs one. It can
open pages, inspect screenshots, click, drag, scroll, and type. It deletes the
desktop when that turn ends. Each desktop starts from Daytona's default snapshot.
Files and packages added during a turn are scoped to that desktop. To preinstall
tools for future desktops, build a reusable Daytona snapshot and start new
sandboxes from it.

The Daytona organization’s network policy controls which sites the browser can
reach. See [Daytona’s network limits](https://www.daytona.io/docs/en/network-limits/).

Set `DAYTONA_API_KEY` in the Trigger.dev environment that runs `telegram-agent`.
The integration targets Daytona v0 and uses `DAYTONA_APP_URL` when provided.
The project's `.env` supplies these values for local Trigger.dev development.
For the deployed Telegram bot, set them in Trigger.dev Production and deploy.
