import {
  breakTextIntoLines, degrees, PDFCheckBox, PDFDocument, PDFDropdown, PDFName,
  PDFRadioGroup, PDFSignature, PDFTextField, StandardFonts, type PDFForm, type PDFPage,
} from '@cantoo/pdf-lib'
import { z } from 'zod'

const pageNumber = z.int().positive()
const text = z.string().trim().min(1)
const placement = {
  page: pageNumber.describe('1-based page number at this point in the edit sequence.'),
  left: z.number().min(0).lt(1).describe('Fraction across the visible page from its left edge.'),
  top: z.number().min(0).lt(1).describe('Fraction down the visible page from its top edge.'),
}

export const pdfEditSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('prepend_page'), title: text.max(120), body: text.max(2600) }),
  z.object({
    type: z.literal('stamp_text'), ...placement,
    text: text.max(160).refine((value) => !/[\r\n]/.test(value), 'Use one line for a stamp.'),
    fontSize: z.number().min(6).max(48).default(12),
  }),
  z.object({
    type: z.literal('stamp_image'), ...placement,
    imageAttachment: z.int().positive().describe('Attachment number for a PNG or JPG image supplied by the user.'),
    width: z.number().gt(0).max(1).describe('Image width as a fraction of the visible page width.'),
  }),
  z.object({
    type: z.literal('fill_field'), name: text.max(400),
    value: z.union([z.string().max(1500), z.boolean()]),
  }),
])

type PdfEdit = z.output<typeof pdfEditSchema>
type FieldValue = Extract<PdfEdit, { type: 'fill_field' }>['value']

async function loadPdf(bytes: Uint8Array) {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false, preserveXFA: true, throwOnInvalidObject: true })
    if (pdf.getPageCount()) return pdf
  } catch {
    // Invalid and password-protected inputs have the same recovery path in Telegram.
  }
  throw new Error('Use a readable PDF with at least one page and no password protection.')
}

function getPage(pdf: PDFDocument, number: number) {
  if (number > pdf.getPageCount()) throw new Error(`This PDF has ${pdf.getPageCount()} pages. Choose a page in that range.`)
  return pdf.getPage(number - 1)
}

function pageFrame(page: PDFPage) {
  const { x, y, width, height } = page.getCropBox()
  // Map displayed bottom-left coordinates to PDF coordinates, including page rotation.
  const angle = ((page.getRotation().angle % 360) + 360) % 360
  const rotate = degrees(angle)
  switch (angle) {
    case 90: return { width: height, height: width, rotate, point: (u: number, v: number) => ({ x: x + width - v, y: y + u }) }
    case 180: return { width, height, rotate, point: (u: number, v: number) => ({ x: x + width - u, y: y + height - v }) }
    case 270: return { width: height, height: width, rotate, point: (u: number, v: number) => ({ x: x + v, y: y + height - u }) }
    default: return { width, height, rotate, point: (u: number, v: number) => ({ x: x + u, y: y + v }) }
  }
}

export async function inspectPdf(bytes: Uint8Array, pageNumber = 1) {
  const pdf = await loadPdf(bytes)
  const { width, height } = pageFrame(getPage(pdf, pageNumber))
  const fields = pdf.getForm().getFields()
  return {
    pageCount: pdf.getPageCount(), page: { number: pageNumber, width, height },
    fields: fields.slice(0, 30).map((field) => ({
      name: field.getName(),
      kind: field instanceof PDFTextField ? 'text' : field instanceof PDFCheckBox ? 'checkbox' :
        field instanceof PDFDropdown || field instanceof PDFRadioGroup ? 'choice' : 'unsupported',
      options: field instanceof PDFDropdown || field instanceof PDFRadioGroup ? field.getOptions().slice(0, 30) : undefined,
    })),
    fieldCount: fields.length,
  }
}

function fillField(form: PDFForm, { name, value }: Extract<PdfEdit, { type: 'fill_field' }>) {
  const field = form.getFieldMaybe(name)
  if (field?.isReadOnly()) throw new Error(`The form field “${name}” is read-only.`)
  if (field instanceof PDFTextField && typeof value === 'string') {
    field.setText(value)
  } else if (field instanceof PDFCheckBox && typeof value === 'boolean') {
    if (value) field.check()
    else field.uncheck()
  } else if ((field instanceof PDFDropdown || field instanceof PDFRadioGroup) && typeof value === 'string' && field.getOptions().includes(value)) {
    field.select(value)
  } else {
    throw new Error(`Check the name, type, and allowed values of form field “${name}”.`)
  }
}

function fieldMatches(form: PDFForm, name: string, value: FieldValue) {
  const field = form.getField(name)
  if (field instanceof PDFTextField) return (field.getText() ?? '') === value
  if (field instanceof PDFCheckBox) return field.isChecked() === value
  if (field instanceof PDFDropdown) return field.getSelected()[0] === value
  return field instanceof PDFRadioGroup && field.getSelected() === value
}

function stampPosition(frame: ReturnType<typeof pageFrame>, edit: { left: number; top: number }, width: number, height: number) {
  const x = edit.left * frame.width
  const y = (1 - edit.top) * frame.height - height
  if (x + width > frame.width || y < 0) throw new Error('The stamp extends past the page. Move it inward or reduce its size.')
  return { x, y }
}

// Built-in PDF fonts use WinAnsi. Keep the INR amount readable in generated pages.
function pageText(value: string) {
  return value.replaceAll('₹', 'INR ')
}

export async function applyPdfEdits(bytes: Uint8Array, edits: PdfEdit[], getAttachment: (number: number) => Promise<Uint8Array>) {
  const pdf = await loadPdf(bytes)
  const form = pdf.getForm()
  if (form.getFields().some((field) => field instanceof PDFSignature && field.acroField.dict.has(PDFName.of('V')))) {
    throw new Error('Editing would invalidate an existing digital signature. Use an unsigned copy.')
  }
  const expectedFields = new Map<string, FieldValue>()

  for (const edit of edits) {
    switch (edit.type) {
      case 'prepend_page': {
        const { width, height } = pageFrame(getPage(pdf, 1))
        const page = pdf.insertPage(0, [width, height])
        const heading = await pdf.embedFont(StandardFonts.HelveticaBold)
        const body = await pdf.embedFont(StandardFonts.Helvetica)
        const margin = 44
        let y = height - margin - 20
        for (const [value, font, size, leading] of [[edit.title, heading, 20, 26], [edit.body, body, 11, 16]] as const) {
          for (const paragraph of pageText(value).split(/\r?\n/)) {
            const lines = paragraph ? breakTextIntoLines(paragraph, [' '], width - 2 * margin, (line) => font.widthOfTextAtSize(line, size)) : ['']
            for (const line of lines) {
              if (y < margin || font.widthOfTextAtSize(line, size) > width - 2 * margin) {
                throw new Error('The new page text does not fit. Shorten the text and try again.')
              }
              if (line) page.drawText(line, { x: margin, y, font, size })
              y -= leading
            }
          }
          y -= 10
        }
        break
      }
      case 'stamp_text': {
        const page = getPage(pdf, edit.page)
        const frame = pageFrame(page)
        const font = await pdf.embedFont(StandardFonts.Helvetica)
        const value = pageText(edit.text)
        const height = font.heightAtSize(edit.fontSize)
        const { x, y } = stampPosition(frame, edit, font.widthOfTextAtSize(value, edit.fontSize), height)
        const descent = height - font.heightAtSize(edit.fontSize, { descender: false })
        page.drawText(value, { ...frame.point(x, y + descent), font, size: edit.fontSize, rotate: frame.rotate })
        break
      }
      case 'stamp_image': {
        const page = getPage(pdf, edit.page)
        const frame = pageFrame(page)
        const imageBytes = Buffer.from(await getAttachment(edit.imageAttachment))
        const image = imageBytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
          ? await pdf.embedPng(imageBytes) : await pdf.embedJpg(imageBytes)
        const { width, height } = image.scale(frame.width * edit.width / image.width)
        const { x, y } = stampPosition(frame, edit, width, height)
        page.drawImage(image, { ...frame.point(x, y), width, height, rotate: frame.rotate })
        break
      }
      case 'fill_field':
        if (form.hasXFA()) throw new Error('This PDF uses an XFA form. Use a standard AcroForm PDF to fill fields.')
        fillField(form, edit)
        expectedFields.set(edit.name, edit.value)
        break
    }
  }

  const pageCount = pdf.getPageCount()
  const data = await pdf.save({ updateFieldAppearances: expectedFields.size > 0 })
  const verified = await loadPdf(data)
  if (verified.getPageCount() !== pageCount || [...expectedFields].some(([name, value]) => !fieldMatches(verified.getForm(), name, value))) {
    throw new Error('The edited PDF failed verification.')
  }
  return { data, pageCount }
}
