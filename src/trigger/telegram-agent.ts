import { openai } from '@ai-sdk/openai'
import { webhooks } from '@trigger.dev/sdk'
import { chat } from '@trigger.dev/sdk/ai'

type TelegramUpdate = {
  update_id: number
  message?: {
    chat: { id: number; type: string }
    message_thread_id?: number
    from?: { is_bot: boolean }
    text?: string
  }
}

const unavailableReply = 'I couldn’t generate a reply. Please try again.'

export const telegramWebhook = webhooks.endpoint.define({
  id: 'telegram',
  source: webhooks.custom<TelegramUpdate>({
    scheme: 'shared-secret',
    placement: 'header',
    fieldName: 'x-telegram-bot-api-secret-token',
  }),
})

const telegramChannel = chat.channels.custom({
  id: 'telegram',
  endpoint: telegramWebhook,
  // Without a topic ID, the chat type gives the conversation a stable key.
  key: 'telegram-{event.message.chat.id}-{event.message.message_thread_id || event.message.chat.type}',
  filter: 'event.message.text != null && event.message.from.is_bot != true',
  inbound: (event) => {
    const message = event?.message
    if (!Number.isSafeInteger(event?.update_id) || !Number.isSafeInteger(message?.chat?.id) ||
        message?.from?.is_bot === true || typeof message?.text !== 'string') return ''
    return message.text.trim()
  },
  errorMessage: unavailableReply,
  outbound: (reply) => ({ text: reply.text.trim() || unavailableReply }),
  send: async ({ text }, { event }) => {
    const message = event?.message
    if (!message || !Number.isSafeInteger(message.chat?.id)) return {}

    const token = process.env.TELEGRAM_BOT_TOKEN
    if (!token) throw new Error('TELEGRAM_BOT_TOKEN is missing')

    // Avoid passing the token-bearing URL into error telemetry.
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: message.chat.id,
        message_thread_id: message.message_thread_id,
        text: Array.from(text).slice(0, 4096).join(''),
      }),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    }).catch(() => {
      throw new Error('Telegram sendMessage request failed')
    })

    if (!response.ok) throw new Error(`Telegram sendMessage failed (${response.status})`)
    return {}
  },
})

export const telegramAgent = chat.agent({
  id: 'telegram-agent',
  channels: [telegramChannel],
  system: 'Reply to the Telegram message in concise plain text.',
  run: async ({ messages, signal, streamText }) => streamText({
    model: openai('gpt-6-luna'),
    messages,
    abortSignal: signal,
    reasoning: 'none',
    maxOutputTokens: 512,
    maxRetries: 0,
    timeout: 8_000,
    providerOptions: { openai: { store: false } },
  }),
})
