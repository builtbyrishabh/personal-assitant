import { extname } from 'node:path'
import type { Sandbox } from '@daytona/sdk'
import { logger } from '@trigger.dev/sdk'
import { tool } from 'ai'
import { Firecrawl } from 'firecrawl'
import { z } from 'zod'
import type { createComputerSession } from './computer-use.js'
import { applyPdfEdits, inspectPdf, pdfEditSchema } from './pdf-editing.js'
import {
  downloadTelegramAttachment, filenameSchema, sendTelegramFile, telegramDestinationSchema, telegramUploadLimit,
  type TelegramAttachment,
} from './telegram-channel.js'

const attachmentNumber = z.int().min(1)
const maxParsedCharacters = 40_000
const textExtensions = /^(\.txt|\.md|\.csv|\.tsv|\.json|\.xml|\.log|\.yaml|\.yml)$/i
const parseExtensions = /^(\.docx?|\.docm|\.xlsx?|\.xls[mb]|\.pptx?|\.pptm|\.od[tsp]|\.rtf|\.epub|\.html?|\.xhtml|\.tiff?|\.gif|\.bmp|\.jpe?g|\.png|\.webp|\.avif)$/i

export const telegramFileTools = {
  read_attachment: tool({
    description: 'Read an attached Telegram file by its attachment number. See image and PDF contents or extract text from text and Office documents.',
    inputSchema: z.object({ attachment: attachmentNumber }),
  }),
  edit_pdf: tool({
    description: 'Inspect a Telegram PDF’s page dimensions and form fields, or edit it and send the verified PDF back. Apply can prepend a text page, fill a form field, or stamp text or a user-supplied PNG or JPG onto a page. Edits run in order and page numbers are 1-based.',
    inputSchema: z.object({
      attachment: attachmentNumber,
      action: z.discriminatedUnion('type', [
        z.object({ type: z.literal('inspect'), page: z.int().positive().optional() }),
        z.object({
          type: z.literal('apply'),
          edits: z.array(pdfEditSchema).min(1).max(20),
          filename: filenameSchema.refine((name) => /\.pdf$/i.test(name), 'Use a .pdf filename.').optional(),
        }),
      ]),
    }),
  }),
  sandbox_files: tool({
    description: 'Copy a Telegram attachment into the current computer desktop and return its path, or list files in the desktop Downloads folder.',
    inputSchema: z.object({ action: z.discriminatedUnion('type', [
      z.object({ type: z.literal('stage'), attachment: attachmentNumber }),
      z.object({ type: z.literal('list_downloads') }),
    ]) }),
  }),
  send_file: tool({
    description: 'Send an actual file back to the current Telegram chat. Send an attachment, a file from the desktop Downloads folder, or a file made from text such as CSV or Markdown. For tasks requesting a file, send it and verify success before saying it was delivered.',
    inputSchema: z.object({ file: z.discriminatedUnion('source', [
      z.object({ source: z.literal('attachment'), attachment: attachmentNumber }),
      z.object({ source: z.literal('downloads'), filename: filenameSchema }),
      z.object({ source: z.literal('text'), filename: filenameSchema, content: z.string().min(1).max(40_000) }),
    ]) }),
  }),
}

function visualMediaType(data: Buffer) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  if (data.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf'
}

async function extractAttachmentText(attachment: TelegramAttachment, data: Buffer) {
  const extension = extname(attachment.filename)
  if (textExtensions.test(extension) || (attachment.mediaType?.startsWith('text/') && !parseExtensions.test(extension))) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(data)
    } catch {
      throw new Error('This text attachment could not be decoded as UTF-8.')
    }
  }
  if (!parseExtensions.test(extension)) throw new Error('This format can be opened in the desktop if a compatible app is available.')
  const apiKey = process.env.FIRECRAWL_API_KEY?.trim()
  if (!apiKey) throw new Error('Document parsing is unavailable in this environment.')

  const document = await new Firecrawl({ apiKey, timeoutMs: 25_000, maxRetries: 1 }).parse({
    data,
    filename: attachment.filename,
    contentType: attachment.mediaType,
  }, { formats: ['markdown'], timeout: 20_000 }).catch(() => {
    logger.warn('Telegram document parsing failed', { extension })
    throw new Error('This document could not be parsed.')
  })
  return document.markdown ?? ''
}

async function downloadsFolder(desktop: Sandbox) {
  const home = await desktop.getUserHomeDir()
  if (!home) throw new Error('The desktop Downloads folder is unavailable.')
  return `${home}/Downloads`
}

type AttachmentContent = { text: string } | { mediaType: string; filename: string; data: string }

export function createTelegramFileTools({ attachments, computer, destination, signal }: {
  attachments: TelegramAttachment[]
  computer: ReturnType<typeof createComputerSession>
  destination: z.infer<typeof telegramDestinationSchema>
  signal: AbortSignal
}) {
  const content = new Map<string, AttachmentContent>()
  const bytes = new Map<number, Promise<Buffer>>()

  function getAttachment(number: number) {
    const attachment = attachments[number - 1]
    if (!attachment) throw new Error('That attachment is unavailable in this conversation.')
    return attachment
  }

  async function getBytes(number: number) {
    const cached = bytes.get(number)
    if (cached) return cached
    const download = downloadTelegramAttachment(getAttachment(number), signal).catch((error: unknown) => {
      bytes.delete(number)
      throw error
    })
    bytes.set(number, download)
    return download
  }

  return {
    read_attachment: tool({
      ...telegramFileTools.read_attachment,
      async execute({ attachment: number }, { toolCallId }) {
        try {
          const attachment = getAttachment(number)
          const data = await getBytes(number)
          const mediaType = visualMediaType(data)
          if (mediaType) {
            content.set(toolCallId, { mediaType, filename: attachment.filename, data: data.toString('base64') })
          } else {
            const text = (await extractAttachmentText(attachment, data)).trim()
            if (!text) return 'The attachment contained no readable text.'
            content.set(toolCallId, {
              text: text.length > maxParsedCharacters ? `${text.slice(0, maxParsedCharacters)}\n[Attachment text truncated]` : text,
            })
          }
          signal.throwIfAborted()
          return 'Attachment read.'
        } catch (error) {
          signal.throwIfAborted()
          return error instanceof Error ? error.message : 'The attachment could not be read.'
        }
      },
      toModelOutput({ output, toolCallId }) {
        const item = content.get(toolCallId)
        if (!item || 'text' in item) return { type: 'text', value: item?.text ?? output }
        return { type: 'content', value: [{
          type: 'file', mediaType: item.mediaType, filename: item.filename, data: { type: 'data', data: item.data },
        }] }
      },
    }),
    edit_pdf: tool({
      ...telegramFileTools.edit_pdf,
      async execute({ attachment, action }) {
        try {
          const source = getAttachment(attachment)
          const bytes = await getBytes(attachment)
          if (action.type === 'inspect') return await inspectPdf(bytes, action.page)

          const { data, pageCount } = await applyPdfEdits(bytes, action.edits, getBytes)
          const stem = source.filename.replace(/\.pdf$/i, '').slice(0, 169).trim() || 'document'
          const filename = action.filename ?? `${stem}-edited.pdf`
          signal.throwIfAborted()
          await sendTelegramFile(destination, new File([new Uint8Array(data)], filename, { type: 'application/pdf' }), signal)
          return { sent: filename, pageCount }
        } catch (error) {
          signal.throwIfAborted()
          return { error: error instanceof Error ? error.message : 'The PDF could not be edited or sent.' }
        }
      },
    }),
    sandbox_files: tool({
      ...telegramFileTools.sandbox_files,
      async execute({ action }) {
        try {
          if (action.type === 'stage') {
            const { filename } = getAttachment(action.attachment)
            const data = await getBytes(action.attachment)
            const desktop = await computer.getDesktop()
            signal.throwIfAborted()
            const folder = `/tmp/telegram-attachments/${action.attachment}`
            await desktop.fs.createFolder(folder, '700')
            const path = `${folder}/${filename}`
            await desktop.fs.uploadFile(data, path, 15)
            return { path }
          }

          const desktop = await computer.getDesktop()
          const folder = await downloadsFolder(desktop)
          const entries = await desktop.fs.listFiles(folder)
          return { folder, files: entries.filter((file) => !file.isDir).slice(0, 50).map(({ name, size }) => ({ name, size })) }
        } catch {
          signal.throwIfAborted()
          return { error: action.type === 'stage' ? 'The attachment could not be copied into the desktop.' : 'The desktop Downloads folder could not be listed.' }
        }
      },
    }),
    send_file: tool({
      ...telegramFileTools.send_file,
      async execute({ file }) {
        try {
          let document: File
          switch (file.source) {
            case 'attachment': {
              const attachment = getAttachment(file.attachment)
              document = new File([new Uint8Array(await getBytes(file.attachment))], attachment.filename, { type: attachment.mediaType })
              break
            }
            case 'downloads': {
              if (!computer.hasStarted()) return 'Open the desktop before sending a file from its Downloads folder.'
              const desktop = await computer.getDesktop()
              const path = `${await downloadsFolder(desktop)}/${file.filename}`
              const details = await desktop.fs.getFileDetails(path)
              if (details.isDir || !details.size || details.size > telegramUploadLimit) return 'Choose a file from Downloads between 1 byte and 50 MB.'
              document = new File([new Uint8Array(await desktop.fs.downloadFile(path, 20))], file.filename)
              break
            }
            case 'text':
              if (/\.pdf$/i.test(file.filename)) return 'Choose a text filename or use edit_pdf to produce a PDF.'
              document = new File([file.content], file.filename)
              break
          }
          signal.throwIfAborted()
          await sendTelegramFile(destination, document, signal)
          return `Sent ${document.name} to this Telegram chat.`
        } catch {
          signal.throwIfAborted()
          return 'Telegram could not send that file. Check that it is available and within the size limit.'
        }
      },
    }),
  }
}
