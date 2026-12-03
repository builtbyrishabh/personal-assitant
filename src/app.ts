import { openai } from '@ai-sdk/openai'
import { APICallError, generateText } from 'ai'
import { Hono } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'

const app = new Hono()
const telegramModel = openai('gpt-6-luna')
const unavailableReply = 'I couldn’t generate a reply. Please try again.'

app.get('/', (c) => {
  return c.text('Hello Hono!')
})

app.post('/telegram/webhook', async (c) => {
  const secret = process.env.TELEGRAM_SECRET_TOKEN
  if (!secret) return c.text('Telegram webhook is not configured', 503)

  const token = c.req.header('X-Telegram-Bot-Api-Secret-Token')
  if (!token || !(await timingSafeEqual(token, secret))) {
    return c.text('Unauthorized', 401)
  }

  const update: unknown = await c.req.json().catch(() => null)
  if (!update || typeof update !== 'object' || !('update_id' in update) ||
      !Number.isSafeInteger(update.update_id)) {
    return c.text('Invalid Telegram update', 400)
  }
  if (!('message' in update)) return c.body(null, 204)

  const { message } = update
  if (!message || typeof message !== 'object' || !('chat' in message)) {
    return c.text('Invalid Telegram message', 400)
  }

  const { chat } = message
  if (!chat || typeof chat !== 'object' || !('id' in chat) ||
      !Number.isSafeInteger(chat.id)) {
    return c.text('Invalid Telegram chat', 400)
  }

  const prompt = 'text' in message && typeof message.text === 'string' ? message.text.trim() : ''
  if (!prompt) return c.body(null, 204)

  let reply = unavailableReply
  try {
    const { text } = await generateText({
      model: telegramModel,
      instructions: 'Reply to the Telegram message in concise plain text.',
      prompt,
      reasoning: 'none',
      maxOutputTokens: 512,
      maxRetries: 0,
      timeout: 8_000,
      providerOptions: { openai: { store: false } },
    })
    reply = text.trim() || unavailableReply
  } catch (error) {
    console.error('Telegram reply generation failed', {
      updateId: update.update_id,
      error: error instanceof Error ? error.name : 'UnknownError',
      statusCode: APICallError.isInstance(error) ? error.statusCode : undefined,
    })
  }

  return c.json({
    method: 'sendMessage',
    chat_id: chat.id,
    text: Array.from(reply).slice(0, 4096).join(''),
  })
})

export default app
