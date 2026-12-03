import { Hono } from 'hono'
import { timingSafeEqual } from 'hono/utils/buffer'

const app = new Hono()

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

  return c.json({ method: 'sendMessage', chat_id: chat.id, text: 'recieved' })
})

export default app
