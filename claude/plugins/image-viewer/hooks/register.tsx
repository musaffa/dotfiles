import type { EngineInterface, McpContentBlock, Register, RenderInput } from 'claude-code'

const SHOW_TOOL = 'mcp__image-viewer__show'
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

// Claude Code refuses to draw a tree whose pictures add up to over 2 MiB, so
// the pictures of one drawing share that budget, and only one over its share
// is shrunk.
const MAX_PNG_BYTES_PER_DRAWING = 2 * 1024 * 1024 - 64 * 1024
const SHRINK_ATTEMPTS = 6
const SHRINK_FACTOR = 0.75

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

// A picture each call's result carries, once found, so that a redraw reads no
// file again. A snapshot is kept for each image a Read returns, since the file
// may change after the read, and Read keeps only a copy shrunk for the model.
const MAX_CACHED_CALLS = 64
const picturesByCall = new Map<string, Picture[]>()
const fittedByDrawing = new Map<string, Picture[]>()

type Picture = { caption?: string; pngBase64: string; pixelWidth: number; pixelHeight: number }

type Call = { id: string; tool: string; input: unknown; output: unknown }

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'show',
      title: 'Show images',
      description:
        'Shows images to the user in the conversation, side by side with their labels. Images ' +
        'other tools return, such as a screenshot you Read, are already shown, so never call ' +
        'this just to show one again. Call it for an image no tool has returned, and before ' +
        'asking the user to choose between versions of a design: show every version in one ' +
        'call, each labelled the way your question names it. Takes PNG, JPEG, WebP, GIF or SVG ' +
        'files; render HTML to a PNG screenshot first. Images are drawn a pixel to about a ' +
        'pixel, so take every screenshot, whether you show it or Read it, at a device scale ' +
        'factor of 1.',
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

  on('tool.run', { tool: SHOW_TOOL }, async ($, e) => {
    const blocks: McpContentBlock[] = []

    for (const [index, image] of e.images.entries()) {
      const scratchPath = `/tmp/image-viewer-${e.tool_use_id}-${index}.png`
      try {
        const { pngBase64 } = await toPicture($, image.path, MAX_PNG_BYTES_PER_DRAWING, scratchPath)
        blocks.push(
          { type: 'text', text: image.label ?? fileName(image.path) },
          { type: 'image', data: pngBase64, mimeType: 'image/png' },
        )
      } catch (error) {
        return { deny: `Can't show ${image.path}: ${messageOf(error)}` }
      }
    }

    const shown = e.images.map(image => `${image.label ?? fileName(image.path)} (${image.path})`)

    return {
      result: blocks,
      content: [{ type: 'text', text: `Showed the user ${shown.join(', ')}.` }],
    }
  })

  on('tool.call', { tool: 'Read' }, async ($, e, next) => {
    const answer = await next(e)
    if (readImageIn(answer.result)) {
      try {
        await convertToPng($, e.file_path, snapshotPath(e.tool_use_id))
      } catch {
        // Drawn from the copy Read kept instead.
      }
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
  picturesByCall.set(call.id, pictures)
  if (picturesByCall.size > MAX_CACHED_CALLS) {
    picturesByCall.delete(picturesByCall.keys().next().value as string)
  }

  return pictures
}

async function findPictures($: EngineInterface, call: Call): Promise<Picture[]> {
  if (call.tool === 'Read') {
    const image = readImageIn(call.output)
    if (!image) return []

    const snapshot = snapshotPath(call.id)
    if (await $.fs.exists(snapshot)) return [await readPicture($, snapshot)]

    return [await pictureFromBytes($, image.base64, `${call.id}-read`)]
  }

  if (!Array.isArray(call.output)) return []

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

  const { type, file } = output as { type?: unknown; file?: { base64?: unknown } }
  if (type !== 'image' || typeof file?.base64 !== 'string') return undefined

  return { base64: file.base64 }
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
  if (totalBytes <= MAX_PNG_BYTES_PER_DRAWING) return pictures

  // A group grows as calls join it, so its count is part of what was fitted.
  const key = `${drawingId}:${pictures.length}`
  const cached = fittedByDrawing.get(key)
  if (cached) return cached

  let remainingBytes = MAX_PNG_BYTES_PER_DRAWING
  const fitted: Picture[] = []
  for (const [index, picture] of pictures.entries()) {
    const share = Math.floor(remainingBytes / (pictures.length - index))
    const fitting =
      decodedByteLength(picture.pngBase64) <= share
        ? picture
        : await shrunk($, picture, share, `${drawingId}-${index}`)
    fitted.push(fitting)
    remainingBytes -= decodedByteLength(fitting.pngBase64)
  }

  fittedByDrawing.set(key, fitted)
  if (fittedByDrawing.size > MAX_CACHED_CALLS) {
    fittedByDrawing.delete(fittedByDrawing.keys().next().value as string)
  }

  return fitted
}

async function shrunk($: EngineInterface, picture: Picture, maxBytes: number, scratchName: string) {
  const inputPath = `/tmp/image-viewer-${scratchName}-full.png`
  await $.fs.write(inputPath, { base64: picture.pngBase64 })
  try {
    return await toPicture($, inputPath, maxBytes, `/tmp/image-viewer-${scratchName}-fit.png`, picture.caption)
  } finally {
    await $.fs.remove(inputPath)
  }
}

// Converted to PNG at its own size, and shrunk only as far as `maxBytes` forces.
async function toPicture(
  $: EngineInterface,
  path: string,
  maxBytes: number,
  scratchPath: string,
  caption?: string,
) {
  let size = OWN_SIZE

  for (let attempt = 0; attempt < SHRINK_ATTEMPTS; attempt += 1) {
    await convertToPng($, path, scratchPath, size)
    const picture = await readPicture($, scratchPath, caption)
    await $.fs.remove(scratchPath)
    if (decodedByteLength(picture.pngBase64) <= maxBytes) return picture

    size = `${Math.floor(picture.pixelWidth * SHRINK_FACTOR)}x${Math.floor(picture.pixelHeight * SHRINK_FACTOR)}>`
  }

  throw new Error(`still over ${maxBytes} bytes after shrinking ${SHRINK_ATTEMPTS} times`)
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

function pngSize(base64: string) {
  const header = Uint8Array.from(atob(base64.slice(0, 32)), char => char.charCodeAt(0))
  if (header.length < 24 || PNG_SIGNATURE.some((byte, index) => header[index] !== byte)) {
    return undefined
  }

  const view = new DataView(header.buffer)

  return { pixelWidth: view.getUint32(16), pixelHeight: view.getUint32(20) }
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

function decodedByteLength(base64: string) {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0

  return (base64.length / 4) * 3 - padding
}

function fileName(path: string) {
  return path.slice(path.lastIndexOf('/') + 1)
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
