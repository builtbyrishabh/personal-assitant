# Personal Agent

```sh
pnpm install
pnpm dev
```

The server uses port 3000 by default and respects `PORT` when set.

## Telegram webhook

Telegram posts directly to the `telegram` webhook in Trigger.dev Production.
Trigger.dev verifies `X-Telegram-Bot-Api-Secret-Token`, deduplicates identical
deliveries, and routes text messages to `telegram-agent`. The agent replies
with GPT-6 Luna through the Telegram Bot API.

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
