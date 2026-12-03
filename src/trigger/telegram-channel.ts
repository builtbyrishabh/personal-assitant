import { webhooks } from '@trigger.dev/sdk'
import { chat } from '@trigger.dev/sdk/ai'
import type { UIMessage } from 'ai'
import { z } from 'zod'

const fileSizeLimit = 20_000_000
export const telegramUploadLimit = 50_000_000
const unavailableReply = 'I couldn’t generate a reply. Please try again.'

export const filenameSchema = z.string().trim().min(1).max(180)
  .refine((name) => name !== '.' && name !== '..' && !/[\\/\p{C}]/u.test(name), 'Use a filename without a path.')

const telegramFile = z.object({
  file_id: z.string().min(1).max(512),
  file_size: z.int().nonnegative().optional(),
})
const telegramMedia = z.object({
  document: telegramFile.extend({ file_name: z.string().optional(), mime_type: z.string().optional() }).optional(),
  photo: z.array(telegramFile.extend({ width: z.int().positive(), height: z.int().positive() })).optional(),
})
export const telegramDestinationSchema = z.object({ chat_id: z.int(), message_thread_id: z.int().optional() })
const telegramUpdate = z.object({
  update_id: z.int(),
  message: telegramMedia.extend({
    chat: z.object({ id: z.int(), type: z.string() }),
    message_thread_id: z.int().optional(),
    from: z.object({ is_bot: z.boolean() }).optional(),
    text: z.string().optional(),
    caption: z.string().optional(),
    reply_to_message: telegramMedia.optional(),
  }).optional(),
})

const destinationSchema = z.object({ chat_id: z.int(), message_thread_id: z.int().optional() })
export type TelegramDestination = z.infer<typeof destinationSchema>

const attachmentSchema = z.object({
  fileId: telegramFile.shape.file_id,
  filename: filenameSchema,
  mediaType: z.string().optional(),
  size: z.int().nonnegative().optional(),
})
const telegramProvenance = z.object({ source: z.literal('channel'), connectorId: z.literal('telegram') })
export type TelegramAttachment = z.infer<typeof attachmentSchema>

export function telegramInbound(raw: unknown): UIMessage | string {
  const update = telegramUpdate.safeParse(raw)
  if (!update.success) return ''
  const { message, update_id } = update.data
  if (!message || message.from?.is_bot) return ''

  const text = (message.text ?? message.caption ?? '').trim()
  const media = message.document || message.photo?.length ? message : message.reply_to_message
  const document = media?.document
  const photo = media?.photo?.sort((a, b) => b.width * b.height - a.width * a.height)[0]
  const file = document ?? photo
  if (!file) return text

  const originalName = filenameSchema.safeParse(document?.file_name)
  const attachment: TelegramAttachment = {
    fileId: file.file_id,
    filename: originalName.data ?? (document ? 'attachment' : 'photo.jpg'),
    mediaType: document ? document.mime_type : 'image/jpeg',
    size: file.file_size,
  }
  return {
    id: `telegram-update-${update_id}`,
    role: 'user',
    parts: [
      { type: 'text', text: text || 'I sent an attachment.' },
      { type: 'data-telegram-attachment', data: attachment },
    ],
  }
}

function telegramTarget(raw: unknown) {
  const update = telegramUpdate.safeParse(raw)
  const message = update.data?.message
  if (!message || message.from?.is_bot) return
  return { chat_id: message.chat.id, message_thread_id: message.message_thread_id }
}

export function recentTelegramAttachments(history: UIMessage[]) {
  const attachments = new Map<string, TelegramAttachment>()
  for (const message of history.slice().reverse()) {
    if (message.role !== 'user' || !telegramProvenance.safeParse(message.metadata).success) continue
    for (const part of message.parts) {
      if (part.type !== 'data-telegram-attachment') continue
      const attachment = attachmentSchema.safeParse(part.data)
      if (attachment.success && !attachments.has(attachment.data.fileId)) {
        attachments.set(attachment.data.fileId, attachment.data)
        if (attachments.size === 8) return [...attachments.values()]
      }
    }
  }
  return [...attachments.values()]
}

function botToken() {
  const token = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!token) throw new Error('Telegram bot is not configured')
  return token
}

async function telegramRequest(method: string, body: Record<string, unknown> | FormData, signal?: AbortSignal): Promise<unknown> {
  const multipart = body instanceof FormData
  const response = await fetch(`https://api.telegram.org/bot${botToken()}/${method}`, {
    method: 'POST',
    headers: multipart ? undefined : { 'Content-Type': 'application/json' },
    body: multipart ? body : JSON.stringify(body),
    signal: AbortSignal.any([AbortSignal.timeout(multipart ? 25_000 : 8_000), ...(signal ? [signal] : [])]),
    redirect: 'error',
  }).catch(() => { throw new Error(`Telegram ${method} request failed`) })

  if (!response.ok) throw new Error(`Telegram ${method} failed (${response.status})`)
  const result = z.object({ ok: z.literal(true), result: z.unknown() }).safeParse(await response.json().catch(() => null))
  if (!result.success) throw new Error(`Telegram ${method} returned an invalid response`)
  return result.data.result
}

export async function downloadTelegramAttachment(attachment: TelegramAttachment, signal: AbortSignal) {
  const tooLarge = 'Telegram attachments must be 20 MB or smaller.'
  if ((attachment.size ?? 0) > fileSizeLimit) throw new Error(tooLarge)

  const result = z.object({
    file_path: z.string().regex(/^[\w.-]+(?:\/[\w.-]+)*$/).refine((path) => !path.split('/').some((part) => part === '.' || part === '..')),
    file_size: z.int().nonnegative().optional(),
  }).safeParse(await telegramRequest('getFile', { file_id: attachment.fileId }, signal))
  if (!result.success) throw new Error('Telegram did not provide a download for this attachment.')
  if ((result.data.file_size ?? 0) > fileSizeLimit) throw new Error(tooLarge)

  const response = await fetch(`https://api.telegram.org/file/bot${botToken()}/${result.data.file_path}`, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    redirect: 'error',
  }).catch(() => { throw new Error('Telegram attachment download failed.') })
  if (!response.ok || !response.body) throw new Error('Telegram attachment download failed.')

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    if (Number(response.headers.get('content-length')) > fileSizeLimit) throw new Error(tooLarge)
    for (;;) {
      const { value, done } = await reader.read().catch(() => { throw new Error('Telegram attachment download failed.') })
      if (done) return Buffer.concat(chunks, size)
      size += value.byteLength
      if (size > fileSizeLimit) throw new Error(tooLarge)
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

export async function sendTelegramFile(destination: z.infer<typeof telegramDestinationSchema>, file: File, signal: AbortSignal) {
  if (!file.size || file.size > telegramUploadLimit) throw new Error('Telegram documents must be between 1 byte and 50 MB.')
  const form = new FormData()
  form.set('chat_id', String(destination.chat_id))
  if (destination.message_thread_id !== undefined) form.set('message_thread_id', String(destination.message_thread_id))
  form.set('document', file)
  await telegramRequest('sendDocument', form, signal)
}

export const telegramWebhook = webhooks.endpoint.define({
  id: 'telegram',
  source: webhooks.custom<z.infer<typeof telegramUpdate>>({
    scheme: 'shared-secret',
    placement: 'header',
    fieldName: 'x-telegram-bot-api-secret-token',
  }),
})

export const telegramChannel = chat.channels.custom({
  id: 'telegram',
  endpoint: telegramWebhook,
  // Without a topic ID, the chat type gives the conversation a stable key.
  key: 'telegram-{event.message.chat.id}-{event.message.message_thread_id || event.message.chat.type}',
  filter: 'event.message != null && (event.message.text != null || event.message.document != null || event.message.photo != null) && event.message.from.is_bot != true',
  inbound: telegramInbound,
  surface: ({ event }) => ({ telegramDestination: telegramTarget(event) }),
  errorMessage: unavailableReply,
  outbound: (reply) => ({ text: reply.text.trim() || unavailableReply }),
  send: async ({ text }, { event }) => {
    const destination = telegramTarget(event)
    if (!destination) return {}
    await telegramRequest('sendMessage', { ...destination, text: Array.from(text).slice(0, 4096).join('') })
    return {}
  },
})
