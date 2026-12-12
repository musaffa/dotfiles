import type { EngineInterface, McpContentBlock, Register, RenderInput } from 'claude-code'

const SHOW_TOOL = 'mcp__image-viewer__show'

// A person following the session from another device, such as their phone,
// sees only what the conversation holds, and a plugin's own tool call is never
// written into it, so the pictures drawn here stay in the terminal. The model
// is told to send the pictures the person should see with SendUserFile, whose
// rows this viewer draws as well.
const SEND_PICTURES_SECTION = {
  id: 'image-viewer:send-pictures',
  text:
    '# Pictures for the user\n\n' +
    'Where SendUserFile is available, the user can follow this session from another device, ' +
    'such as their phone, which shows only what is sent to it: a picture drawn in the ' +
    "terminal by a Read or by the image viewer's show tool never reaches it. Send every " +
    'picture you want the user to see with SendUserFile instead; the image viewer draws ' +
    "a send's pictures in the terminal too, under the send's caption, or each under its " +
    "file's name where one send holds several. For a choice between versions of a design, " +
    'send each version on its own, captioned the way your question names it. A send from ' +
    'a script reaches the other device only once that script ends, so never ask about its ' +
    'pictures from the script that sent them.',
  scope: 'session',
} as const
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

// Claude Code refuses to draw a tree whose pictures add up to over 2 MiB, so
// the pictures of one drawing share that budget, and only one over its share
// is shrunk.
const MAX_PNG_BYTES_PER_DRAWING = 2 * 1024 * 1024 - 64 * 1024

// Nor does it draw a picture with a side longer than this, such as three
// desktop screenshots side by side.
const MAX_IMAGE_SIDE_PIXELS = 4096
const SHRINK_ATTEMPTS = 6

// A PNG's bytes grow about as its pixels do, so a picture scaled by the square
// root of a budget over its bytes comes out near that budget; this much under
// it lands within the budget in one encode, as a rule.
const FIT_MARGIN = 0.9

// vipsthumbnail always takes a size to fit within; no picture reaches this one,
// so it converts without shrinking.
const OWN_SIZE = '100000x100000>'

// The terminal's cell size can't be measured from here. These draw a picture
// near its own size, a pixel to about a pixel, and keep its shape, since an
// Image stretches to fill its cells.
const ESTIMATED_CELL_WIDTH_PIXELS = 10
const CELL_HEIGHT_TO_WIDTH = 2
const MAX_IMAGE_CELLS = 255

// What a tool result's indent and the transcript's edge take from the width.
const MARGIN_COLUMNS = 6
const GAP_COLUMNS = 2
// A caption wraps under its picture; this keeps one under a narrow picture
// from breaking into a word a line.
const MIN_CAPTION_COLUMNS = 24

// The pictures each call's result carries, once found, so that a redraw reads
// no file again, and those fitted to a drawing's budget. Each cache lets go of
// the pictures drawn longest ago once the base64 it holds passes this.
const MAX_CACHED_BASE64_LENGTH = 32 * 1024 * 1024

type PngSize = { pixelWidth: number; pixelHeight: number }

type Picture = PngSize & { caption?: string; pngBase64: string }

class PictureCache {
  #picturesByKey = new Map<string, Picture[]>()
  #heldBase64Length = 0

  get(key: string) {
    const pictures = this.#picturesByKey.get(key)
    if (pictures) {
      this.#picturesByKey.delete(key)
      this.#picturesByKey.set(key, pictures)
    }

    return pictures
  }

  set(key: string, pictures: Picture[]) {
    this.delete(key)
    this.#picturesByKey.set(key, pictures)
    this.#heldBase64Length += base64LengthOf(pictures)

    for (const oldest of this.#picturesByKey.keys()) {
      if (this.#heldBase64Length <= MAX_CACHED_BASE64_LENGTH || oldest === key) break
      this.delete(oldest)
    }
  }

  delete(key: string) {
    const pictures = this.#picturesByKey.get(key)
    if (!pictures) return

    this.#picturesByKey.delete(key)
    this.#heldBase64Length -= base64LengthOf(pictures)
  }
}

const picturesByCall = new PictureCache()
const fittedByDrawing = new PictureCache()

type Call = { id: string; tool: string; input: unknown; output: unknown }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'show',
      title: 'Show images',
      description:
        'Shows images to the user in the terminal alone, side by side with their labels; where ' +
        'SendUserFile is available, send the pictures the user should see with it instead. ' +
        'Images other tools return, such as a screenshot you Read, are already shown in the ' +
        'terminal, so never call this just to show one again. Call it for an image no tool has ' +
        'returned, and before asking the user to choose between versions of a design: show ' +
        'every version in one call, each labelled the way your question names it. Takes PNG, ' +
        'JPEG, WebP, GIF or SVG files; render HTML to a PNG screenshot first. Images are drawn ' +
        'a pixel to about a pixel, so take every screenshot, whether you show it, send it or ' +
        'Read it, at a device scale factor of 1.',
      inputSchema: {
        type: 'object',
        properties: {
          images: {
            type: 'array',
            minItems: 1,
            description: 'The images to show, in order',
            items: {
              type: 'object',
              properties: {
                path: {
                  type: 'string',
                  description: 'The image file, absolute or relative to the working directory',
                },
                label: {
                  type: 'string',
                  description:
                    "A short caption under the image, such as the version's letter and name; " +
                    'the file name when left out',
                },
              },
              required: ['path'],
            },
          },
        },
        required: ['images'],
      },
      isDeferred: false,
      isReadOnly: true,
    })

    return next(e)
  })

  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!e.surfaces.includes('terminal')) return composed

    return { ...composed, sections: [...composed.sections, SEND_PICTURES_SECTION] }
  })

  on('tool.run', { tool: SHOW_TOOL }, async ($, e) => {
    const outcomes = await Promise.allSettled(
      e.images.map((image, index) =>
        pictureOfFile($, image.path, MAX_PNG_BYTES_PER_DRAWING, `/tmp/image-viewer-${e.tool_use_id}-${index}.png`),
      ),
    )

    const blocks: McpContentBlock[] = []
    const shown: Picture[] = []
    for (const [index, outcome] of outcomes.entries()) {
      const image = e.images[index]!
      if (outcome.status === 'rejected') {
        return { deny: `Can't show ${image.path}: ${messageOf(outcome.reason)}` }
      }

      blocks.push(
        { type: 'text', text: labelOf(image) },
        { type: 'image', data: outcome.value.pngBase64, mimeType: 'image/png' },
      )
      shown.push({ ...outcome.value, caption: labelOf(image) })
    }

    try {
      await keepShownPictures($, e.tool_use_id, shown)
    } catch {
      // Drawn from the result instead, where Claude Code keeps it.
    }

    return {
      result: blocks,
      content: [{ type: 'text', text: `Showed the user ${e.images.map(labelOf).join(', ')}.` }],
    }
  })

  // The file is kept as it was read, since it may change after the read: what
  // Read hands the model may be a copy shrunk or converted for it, and the row
  // of a call a script made keeps none of its bytes.
  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const answer = await next(e)
    if (readImageIn(answer.result)) {
      try {
        await keepAsRead($, e.file_path, snapshotPath(e.tool_use_id))
      } catch {
        // Drawn from the copy Read kept instead.
      }
    }

    return answer
  })

  // A send's result holds only the paths it read, and a file may change or go
  // once sent, so each picture is kept as it was sent. One caption can't tell
  // several pictures apart: each of several takes its file's name, as one sent
  // without a caption does.
  on('tool.call', { tool: 'SendUserFile' }, async ($, e, next) => {
    const answer = await next(e)
    const paths = sentImagePathsIn(answer.result)
    if (paths.length === 0) return answer

    try {
      const pictures = await Promise.all(
        paths.map(async (path, index) => ({
          ...(await pictureOfFile($, path, Number.POSITIVE_INFINITY, `/tmp/image-viewer-${e.tool_use_id}-${index}.png`)),
          caption: paths.length === 1 && e.caption ? e.caption : fileName(path),
        })),
      )
      await keepShownPictures($, e.tool_use_id, pictures)
    } catch {
      // The send stands; its row draws no picture.
    }

    return answer
  })

  on('ui.render', { component: 'ToolResult' }, async ($, e, next) => {
    if (e.surface !== 'terminal' || e.props.isErrored) return next(e)

    const call = { id: e.props.tool_use_id, tool: e.props.tool, input: undefined, output: e.props.output }
    const pictures = await withinBudget($, await picturesOf($, call), e.props.tool_use_id)
    if (pictures.length === 0) return next(e)

    // The show tool's own result is the pictures; any other tool's keeps its
    // line above them, and its row above that names the file.
    if (e.props.tool === SHOW_TOOL) return gallery($, e, pictures)

    const { Box } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {await next(e)}
        {gallery($, e, pictures)}
      </Box>
    )
  })

  on('ui.render', { component: 'ToolGroup' }, async ($, e, next) => {
    if (e.surface !== 'terminal') return next(e)

    const calls = e.props.calls.flatMap((call, index) =>
      call.isErrored || call.output === undefined
        ? []
        : [{ id: call.tool_use_id ?? `${e.requestId}-${index}`, tool: call.tool, input: call.input, output: call.output }],
    )
    // A folded group names no file, so each picture takes its file's name.
    const found = await Promise.all(
      calls.map(async call => {
        const caption = call.tool === 'Read' ? captionOfRead(call.input) : undefined
        const pictures = await picturesOf($, call)

        return caption ? pictures.map(picture => ({ ...picture, caption })) : pictures
      }),
    )
    const pictures = await withinBudget($, found.flat(), e.requestId)
    if (pictures.length === 0) return next(e)

    const { Box } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {await next(e)}
        {gallery($, e, pictures)}
      </Box>
    )
  })
}

// As many pictures on a line as fit at their own size, the rest wrapping
// below; only the terminal's width, or the most cells an Image takes, makes
// one smaller.
function gallery(
  $: EngineInterface,
  e: RenderInput<'ToolResult' | 'ToolGroup', 'terminal'>,
  pictures: Picture[],
) {
  const { Box, Image, Text } = $.ui.resolve(e)
  const availableColumns = Math.max(MIN_CAPTION_COLUMNS, (e.viewport?.columns ?? 80) - MARGIN_COLUMNS)

  return (
    <Box flexDirection="row" flexWrap="wrap" columnGap={GAP_COLUMNS} rowGap={1}>
      {pictures.map(picture => {
        const { columns, rows } = cellsFor(picture, availableColumns)
        const slotColumns = picture.caption
          ? Math.min(availableColumns, Math.max(columns, MIN_CAPTION_COLUMNS))
          : columns

        return (
          <Box flexDirection="column" width={slotColumns}>
            <Image
              source={{ png: picture.pngBase64 }}
              columns={columns}
              rows={rows}
              alt={picture.caption ?? 'image'}
            />
            {picture.caption ? <Text bold>{picture.caption}</Text> : null}
          </Box>
        )
      })}
    </Box>
  )
}

async function picturesOf($: EngineInterface, call: Call) {
  const cached = picturesByCall.get(call.id)
  if (cached) return cached

  const pictures = await findPictures($, call)
  if (pictures.length > 0) picturesByCall.set(call.id, pictures)

  return pictures
}

async function findPictures($: EngineInterface, call: Call): Promise<Picture[]> {
  if (call.tool === 'Read') {
    const image = readImageIn(call.output)
    if (!image) return []

    // The file whole in the result is what was read; the copy was taken a
    // moment after.
    const bytes = isBase64(image.base64) ? image.base64 : undefined
    const isWhole = bytes !== undefined && image.originalSize === decodedByteLength(bytes)
    const snapshot = snapshotPath(call.id)
    if (!isWhole && (await $.fs.exists(snapshot))) return [await readPicture($, snapshot)]
    if (bytes === undefined) return []

    return [await pictureFromBytes($, bytes, `${call.id}-read`)]
  }

  if (call.tool === 'SendUserFile') return keptShownPictures($, call.id)

  if (!Array.isArray(call.output)) {
    return call.tool === SHOW_TOOL ? await keptShownPictures($, call.id) : []
  }

  const pictures: Picture[] = []
  let label: string | undefined
  for (const [index, block] of (call.output as McpContentBlock[]).entries()) {
    if (block.type === 'text' && typeof block.text === 'string') label = block.text
    if (block.type === 'image' && typeof block.data === 'string') {
      // The show tool's labels come before their pictures; another tool's
      // text says what the call did, which its row already does.
      const caption = call.tool === SHOW_TOOL ? label : undefined
      pictures.push(await pictureFromBytes($, block.data, `${call.id}-${index}`, caption))
    }
  }

  return pictures
}

function readImageIn(output: unknown) {
  if (typeof output !== 'object' || output === null) return undefined

  const { type, file } = output as { type?: unknown; file?: { base64?: unknown; originalSize?: unknown } }
  if (type !== 'image' || typeof file?.base64 !== 'string') return undefined

  return {
    base64: file.base64,
    originalSize: typeof file.originalSize === 'number' ? file.originalSize : undefined,
  }
}

function sentImagePathsIn(output: unknown) {
  const attachments = (output as { attachments?: unknown } | null | undefined)?.attachments
  if (!Array.isArray(attachments)) return []

  return attachments.flatMap((attachment: { path?: unknown; isImage?: unknown } | null) =>
    attachment?.isImage === true && typeof attachment.path === 'string' ? [attachment.path] : [],
  )
}

function captionOfRead(input: unknown) {
  const path = (input as { file_path?: unknown } | undefined)?.file_path

  return typeof path === 'string' ? fileName(path) : undefined
}

// A PNG as it is; any other format converted to one, at its own size.
async function pictureFromBytes($: EngineInterface, base64: string, scratchName: string, caption?: string) {
  const size = pngSize(base64)
  if (size) return { caption, pngBase64: base64, ...size }

  const inputPath = `/tmp/image-viewer-${scratchName}.in`
  await $.fs.write(inputPath, { base64 })
  try {
    return await toPicture($, inputPath, Number.POSITIVE_INFINITY, `/tmp/image-viewer-${scratchName}.png`, caption)
  } finally {
    await $.fs.remove(inputPath)
  }
}

async function withinBudget($: EngineInterface, pictures: Picture[], drawingId: string) {
  const totalBytes = pictures.reduce((sum, picture) => sum + decodedByteLength(picture.pngBase64), 0)
  if (totalBytes <= MAX_PNG_BYTES_PER_DRAWING && pictures.every(hasSidesAnImageTakes)) return pictures

  // A group grows as calls join it: pictures fitted while it held fewer are
  // fitted again.
  const cached = fittedByDrawing.get(drawingId)
  if (cached?.length === pictures.length) return cached

  let remainingBytes = MAX_PNG_BYTES_PER_DRAWING
  const fitted: Picture[] = []
  for (const [index, picture] of pictures.entries()) {
    const share = Math.floor(remainingBytes / (pictures.length - index))
    const fitting =
      decodedByteLength(picture.pngBase64) <= share && hasSidesAnImageTakes(picture)
        ? picture
        : await shrunk($, picture, share, `${drawingId}-${index}`)
    fitted.push(fitting)
    remainingBytes -= decodedByteLength(fitting.pngBase64)
  }

  fittedByDrawing.set(drawingId, fitted)

  return fitted
}

async function shrunk($: EngineInterface, picture: Picture, maxBytes: number, scratchName: string) {
  const inputPath = `/tmp/image-viewer-${scratchName}-full.png`
  await $.fs.write(inputPath, { base64: picture.pngBase64 })
  try {
    return await toPicture($, inputPath, maxBytes, `/tmp/image-viewer-${scratchName}-fit.png`, picture.caption, {
      bytes: decodedByteLength(picture.pngBase64),
      pixelWidth: picture.pixelWidth,
      pixelHeight: picture.pixelHeight,
    })
  } finally {
    await $.fs.remove(inputPath)
  }
}

// A PNG within `maxBytes` as it is; any other file converted, and shrunk only
// as far as `maxBytes` forces.
async function pictureOfFile($: EngineInterface, path: string, maxBytes: number, scratchPath: string) {
  const { base64 } = await $.fs.read(path, { as: 'bytes' })
  const size = pngSize(base64)
  const bytes = decodedByteLength(base64)
  if (size && bytes <= maxBytes) return { pngBase64: base64, ...size }

  return toPicture($, path, maxBytes, scratchPath, undefined, size && { bytes, ...size })
}

// Converted to PNG at its own size, or where it is a PNG known to be over
// `maxBytes`, straight at the size it should fit at; and shrunk again while it
// is still over.
async function toPicture(
  $: EngineInterface,
  path: string,
  maxBytes: number,
  scratchPath: string,
  caption?: string,
  knownPng?: PngSize & { bytes: number },
) {
  let size = knownPng ? sizeWithin(knownPng, maxBytes) : OWN_SIZE

  for (let attempt = 0; attempt < SHRINK_ATTEMPTS; attempt += 1) {
    await convertToPng($, path, scratchPath, size)
    const picture = await readPicture($, scratchPath, caption)
    await $.fs.remove(scratchPath)
    const bytes = decodedByteLength(picture.pngBase64)
    if (bytes <= maxBytes) return picture

    size = sizeWithin({ bytes, pixelWidth: picture.pixelWidth, pixelHeight: picture.pixelHeight }, maxBytes)
  }

  throw new Error(`still over ${maxBytes} bytes after shrinking ${SHRINK_ATTEMPTS} times`)
}

function sizeWithin({ bytes, pixelWidth, pixelHeight }: PngSize & { bytes: number }, maxBytes: number) {
  const scale = Math.min(
    Math.sqrt(maxBytes / bytes) * FIT_MARGIN,
    MAX_IMAGE_SIDE_PIXELS / Math.max(pixelWidth, pixelHeight),
  )

  return `${Math.max(1, Math.floor(pixelWidth * scale))}x${Math.max(1, Math.floor(pixelHeight * scale))}>`
}

// A PNG copied as it is, any other format converted to one.
async function keepAsRead($: EngineInterface, path: string, snapshot: string) {
  const { base64 } = await $.fs.read(path, { as: 'bytes' })
  if (pngSize(base64)) {
    await $.fs.write(snapshot, { base64 })
  } else {
    await convertToPng($, path, snapshot)
  }
}

async function convertToPng($: EngineInterface, from: string, to: string, size = OWN_SIZE) {
  const { exitCode, stderr } = await $.process.run([
    'vipsthumbnail',
    from,
    '--size',
    size,
    '-o',
    `${to}[compression=9]`,
  ])
  if (exitCode !== 0) throw new Error(stderr.trim() || `vipsthumbnail exited with ${exitCode}`)
}

async function readPicture($: EngineInterface, path: string, caption?: string): Promise<Picture> {
  const { base64 } = await $.fs.read(path, { as: 'bytes' })
  const size = pngSize(base64)
  if (!size) throw new Error(`${path} holds no PNG`)

  return { caption, pngBase64: base64, ...size }
}

function snapshotPath(toolUseId: string) {
  return `/tmp/image-viewer-read-${toolUseId}.png`
}

// A call's pictures, kept where its row finds them by the call's id: Claude
// Code keeps no large result of a call a script makes, and a send's result
// holds no picture at all. The captions go last: a row that finds them finds
// every picture.
async function keepShownPictures($: EngineInterface, toolUseId: string, pictures: Picture[]) {
  await Promise.all(
    pictures.map((picture, index) =>
      $.fs.write(shownPicturePath(toolUseId, index), { base64: picture.pngBase64 }),
    ),
  )
  await $.fs.write(shownCaptionsPath(toolUseId), JSON.stringify(pictures.map(picture => picture.caption ?? '')))
}

async function keptShownPictures($: EngineInterface, toolUseId: string) {
  const captionsPath = shownCaptionsPath(toolUseId)
  if (!(await $.fs.exists(captionsPath))) return []

  const captions = JSON.parse(await $.fs.read(captionsPath)) as string[]

  return Promise.all(
    captions.map((caption, index) => readPicture($, shownPicturePath(toolUseId, index), caption)),
  )
}

function shownPicturePath(toolUseId: string, index: number) {
  return `/tmp/image-viewer-show-${toolUseId}-${index}.png`
}

function shownCaptionsPath(toolUseId: string) {
  return `/tmp/image-viewer-show-${toolUseId}.json`
}

// A result keeps a note in brackets where it holds no bytes.
function isBase64(text: string) {
  return /^[A-Za-z0-9+/]+={0,2}$/.test(text)
}

function pngSize(base64: string): PngSize | undefined {
  const header = Uint8Array.from(atob(base64.slice(0, 32)), char => char.charCodeAt(0))
  if (header.length < 24 || PNG_SIGNATURE.some((byte, index) => header[index] !== byte)) {
    return undefined
  }

  const view = new DataView(header.buffer)

  return { pixelWidth: view.getUint32(16), pixelHeight: view.getUint32(20) }
}

function hasSidesAnImageTakes({ pixelWidth, pixelHeight }: PngSize) {
  return Math.max(pixelWidth, pixelHeight) <= MAX_IMAGE_SIDE_PIXELS
}

function cellsFor(picture: Picture, maxColumns: number) {
  const { pixelWidth, pixelHeight } = picture
  const widest = Math.min(maxColumns, MAX_IMAGE_CELLS)
  let columns = Math.min(widest, Math.ceil(pixelWidth / ESTIMATED_CELL_WIDTH_PIXELS))
  let rows = Math.round((columns * pixelHeight) / pixelWidth / CELL_HEIGHT_TO_WIDTH)
  if (rows > MAX_IMAGE_CELLS) {
    rows = MAX_IMAGE_CELLS
    columns = Math.round((rows * CELL_HEIGHT_TO_WIDTH * pixelWidth) / pixelHeight)
  }

  return { columns: Math.max(1, Math.min(widest, columns)), rows: Math.max(1, rows) }
}

function base64LengthOf(pictures: Picture[]) {
  return pictures.reduce((sum, picture) => sum + picture.pngBase64.length, 0)
}

function decodedByteLength(base64: string) {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0

  return (base64.length / 4) * 3 - padding
}

function labelOf(image: { path: string; label?: string }) {
  return image.label ?? fileName(image.path)
}

function fileName(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
