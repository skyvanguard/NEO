/**
 * Builds small, valid PDF files for the tests, so the suite carries no opaque binary for the
 * ordinary cases: text pages, pages without any text, a document-information dictionary, and a
 * page tree with one damaged entry.
 */

/** What goes into a generated PDF. */
export interface PdfSpec {
  /** One entry per page: the lines of text on it. A page with no lines has no text layer. */
  readonly pages: readonly (readonly string[])[]
  /** The document's title, written to its information dictionary. */
  readonly title?: string
  /** The document's author, written to its information dictionary. */
  readonly author?: string
  /** Index of a page whose entry in the page tree points at an object the file does not have, as a damaged file can. */
  readonly damagedPage?: number
}

/** A PDF literal string: parentheses and backslashes escaped. */
function literal(text: string): string {
  return `(${text.replace(/[\\()]/g, character => `\\${character}`)})`
}

/** The content stream of one page: each line set 16 points below the last, in Helvetica 12. */
function contentStream(lines: readonly string[]): string {
  if (lines.length === 0) return ''
  const shows = lines.map((line, index) => `${index === 0 ? '72 720 Td' : '0 -16 Td'} ${literal(line)} Tj`).join('\n')
  return `BT\n/F1 12 Tf\n${shows}\nET`
}

/**
 * Build a PDF 1.4 file with one content stream per page and a cross-reference table.
 *
 * @param spec - the pages and metadata to write.
 * @returns the file's bytes (ASCII only).
 */
export function buildPdf(spec: PdfSpec): Uint8Array {
  const pageCount = spec.pages.length
  // Object numbers: 1 catalog, 2 page tree, 3 font, 4 information, then a page and its content per page.
  const pageObject = (index: number): number => 5 + index * 2
  const missingObject = pageObject(pageCount)
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${spec.pages.map((_, index) => `${index === spec.damagedPage ? missingObject : pageObject(index)} 0 R`).join(' ')}] /Count ${pageCount} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<<${spec.title === undefined ? '' : ` /Title ${literal(spec.title)}`}${spec.author === undefined ? '' : ` /Author ${literal(spec.author)}`} >>`,
  ]
  spec.pages.forEach((lines, index) => {
    const stream = contentStream(lines)
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageObject(index) + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    )
  })

  let file = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(file.length)
    file += `${index + 1} 0 obj\n${body}\nendobj\n`
  })
  const xrefOffset = file.length
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  file += offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  file += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  return new Uint8Array(Buffer.from(file, 'latin1'))
}
