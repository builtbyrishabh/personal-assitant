# Personal Agent

```sh
pnpm install
pnpm dev
```

The server uses port 3000 by default and respects `PORT` when set.

## Telegram webhook

`POST /telegram/webhook` checks `TELEGRAM_SECRET_TOKEN` and uses Vercel AI SDK
to generate a GPT-6 Luna reply for each incoming text message. Set
`OPENAI_API_KEY` in the server environment. The dev and start scripts load
`.env` when present.

Once the app is reachable over public HTTPS, register its webhook from the
project directory using `TELEGRAM_BOT_TOKEN` and `TELEGRAM_SECRET_TOKEN`.
Replace `https://your-app.example` with the app's public origin.

```sh
node --env-file-if-exists=.env --input-type=module - https://your-app.example <<'NODE'
const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_SECRET_TOKEN: secret } = process.env
if (!token || !secret) throw new Error('Telegram credentials are required')

const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    url: new URL('/telegram/webhook', process.argv[2]).href,
    secret_token: secret,
    allowed_updates: ['message'],
  }),
})
const result = await response.json()
if (!response.ok || !result.ok) throw new Error(result.description ?? 'Webhook setup failed')
console.log('Telegram webhook registered')
NODE
```
