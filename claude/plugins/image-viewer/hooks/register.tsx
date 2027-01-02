import type { EngineInterface, McpContentBlock, Register, RenderInput } from 'claude-code'

import type { GifSliderProps, GifStepRequest } from './gif-slider'

const SHOW_TOOL = 'mcp__image-viewer__show'
const IMAGE_FILE = /\.(png|jpe?g|webp|gif|svg)$/i
const ASKED_TOO_SOON =
  'The question window was not opened: the pictures this reply showed or sent are drawn only once ' +
  'it ends, so the user would be asked about pictures they cannot see. End this script or reply, ' +
  'then ask the same questions in your next one.'
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
// A PNG's signature, then its first chunk's length and type and the width and
// height that chunk opens with.
const PNG_HEADER_BYTES = 24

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

// vipsthumbnail's PNG compression levels. Level 0 is faster than 1 but stores
// the pixels uncompressed, and a pass that measures a picture needs a size near
// what level 9 would make of it, to aim the next pass at.
const FASTEST_PNG_COMPRESSION = 1
const SMALLEST_PNG_COMPRESSION = 9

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

// An Image draws a still picture, so a GIF plays by showing its frames one by
// one. It plays this many times each time it comes on screen, then rests on its
// last frame: every frame goes through tmux whole, which costs for as long as
// it moves.
const GIF_PLAYS = 3

// A terminal blanks an Image from the moment its next picture starts to arrive
// until all of it has, so a GIF is a strip of Images with one in view: each frame
// arrives in one out of view, and the strip then slides to it. A third holds the
// frame just left, which stays on screen until the terminal has the slide.
const GIF_IMAGES = 3

// Film's rate, near enough; a GIF with more frames than this skips some.
const MIN_GIF_FRAME_MS = 40
const GIF_SIGNATURE = 'GIF8'

// Browsers play a GIF's frame with a delay under this at ten frames a second.
const MIN_GIF_DELAY_MS = 20
const MS_FOR_A_SHORTER_DELAY = 100

// A GIF is split a run of frames at a time. Each run is decoded from the GIF's
// start, since a frame may hold only what changed from the one before, so short
// runs decode the same frames over and over; a run's pixels lie uncompressed in
// /tmp until it is split, so long ones take room there.
const GIF_FRAMES_PER_RUN = 24
const GIF_RUNS_AT_ONCE = 4

// The pictures each call's result carries, once found, so that a redraw reads
// no file again, and those fitted to a drawing's budget. Each cache lets go of
// the pictures drawn longest ago once the base64 it holds passes this.
const MAX_CACHED_BASE64_LENGTH = 16 * 1024 * 1024

// A frame of a GIF, by its place in it, and how long it shows.
type GifFrame = { index: number; ms: number }

type PngSize = { pixelWidth: number; pixelHeight: number }

// A GIF's picture is its first frame, drawn until its frames are ready.
type Picture = PngSize & { caption?: string; pngBase64: string; gifPath?: string }
type Gif = Picture & { gifPath: string }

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

// How far a play has got: the frame in view, counted on through every play, the
// Image that holds it, and when it came into view, in milliseconds from the start.
type GifPlay = {
  frames: GifFrame[]
  startedAt: number
  frame: number
  shownAt: number
  image: number
  step: number
}

type DrawnGif = { gif: Gif; rows: number; maxBytes: number; play?: GifPlay }

const drawnGifs = new Map<string, DrawnGif>()

// The GIFs being split, by path: one scrolled away and back meanwhile waits for
// the split under way, as a second would write over its files.
const gifSplits = new Map<string, Promise<GifFrame[]>>()

// Whether the model's current reply has shown or sent a picture. Claude Code draws
// what a script shows only once the script ends, and a question window holds the
// script open until it is answered, so a window opened in that reply would ask the
// user about pictures that are not on screen yet.
let hasUndrawnPictures = false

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
        'terminal, so never call this just to show one again. Never Read an image only for the ' +
        'user to see it: a Read puts it in your context. Call it for an image no tool has ' +
        'returned, and before asking the user to choose between versions of a design: show ' +
        'every version in one call, each labelled the way your question names it, and ask in your ' +
        'next reply, once this one has drawn them: a question window in the same reply is ' +
        'refused. Takes PNG, JPEG, WebP, GIF or SVG files; render HTML to a PNG screenshot ' +
        'first, and motion to a GIF, which plays. Images are drawn a pixel to about a pixel, so take every ' +
        'screenshot, whether you show it, send it or Read it, at a device scale factor of 1, ' +
        'and do not line up so many in a row that the combined image is scaled down to fit the ' +
        'terminal: start another row. A page wider than the terminal that the user should see ' +
        'goes alone and whole, never cropped. To check something yourself, measure it instead of ' +
        'taking a screenshot where you can; otherwise crop the screenshot to that part, and say ' +
        'it is only your check.',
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

  // A reply is asked for only once the calls of the one before have been drawn.
  on('turn.step', async function* ($, e, next) {
    if (e.agentId === undefined) hasUndrawnPictures = false

    return yield* next(e)
  })

  on('tool.call', { tool: SHOW_TOOL }, ($, e, next) => {
    if (e.agentId === undefined) hasUndrawnPictures = true

    return next(e)
  })

  on('tool.call', { tool: 'AskUserQuestion' }, ($, e, next) => (hasUndrawnPictures ? { deny: ASKED_TOO_SOON } : next(e)))

  on('tool.run', { tool: SHOW_TOOL }, async ($, e) => {
    const share = shareOfDrawing(e.images.length)
    const outcomes = await Promise.allSettled(
      e.images.map(async (image, index) => {
        const kept = shownPicturePath(e.tool_use_id, index)
        await keepPicture($, image.path, kept, share)

        return readPicture($, kept)
      }),
    )

    const blocks: McpContentBlock[] = []
    for (const [index, outcome] of outcomes.entries()) {
      const image = e.images[index]!
      if (outcome.status === 'rejected') {
        return { deny: `Can't show ${image.path}: ${messageOf(outcome.reason)}` }
      }

      blocks.push(
        { type: 'text', text: labelOf(image) },
        { type: 'image', data: outcome.value.pngBase64, mimeType: 'image/png' },
      )
    }

    try {
      await keepShownCaptions($, e.tool_use_id, e.images.map(labelOf))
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
        await keepPicture($, e.file_path, snapshotPath(e.tool_use_id), MAX_PNG_BYTES_PER_DRAWING)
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
    if (e.agentId === undefined && e.files.some(path => IMAGE_FILE.test(path))) hasUndrawnPictures = true

    const answer = await next(e)
    const paths = sentImagePathsIn(answer.result)
    if (paths.length === 0) return answer

    try {
      const share = shareOfDrawing(paths.length)
      await Promise.all(paths.map((path, index) => keepPicture($, path, shownPicturePath(e.tool_use_id, index), share)))
      await keepShownCaptions(
        $,
        e.tool_use_id,
        paths.map(path => (paths.length === 1 && e.caption ? e.caption : fileName(path))),
      )
    } catch {
      // The send stands; its row draws no picture.
    }

    return answer
  })

  on('ui.message', { module: 'hooks/gif-slider.tsx' }, async ($, e) => {
    const { isFirst } = e.data as GifStepRequest
    try {
      const props = await nextGifStep($, e.requestId, e.element, isFirst)

      return props ? { props } : {}
    } catch {
      // It rests on the frame in view.
      return {}
    }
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
  const { Box, Client, Image, Text } = $.ui.resolve(e)
  const gifImageBytes = shareOfGifImage(pictures)
  const availableColumns = Math.max(MIN_CAPTION_COLUMNS, (e.viewport?.columns ?? 80) - MARGIN_COLUMNS)

  return (
    <Box flexDirection="row" flexWrap="wrap" columnGap={GAP_COLUMNS} rowGap={1}>
      {pictures.map(picture => {
        const { columns, rows } = cellsFor(picture, availableColumns)
        const slotColumns = picture.caption
          ? Math.min(availableColumns, Math.max(columns, MIN_CAPTION_COLUMNS))
          : columns
        const slider = gifSliderProps(e, picture, rows, gifImageBytes)
        const image = (key?: string) => (
          <Image
            key={key}
            source={{ png: picture.pngBase64 }}
            columns={columns}
            rows={rows}
            alt={picture.caption ?? 'image'}
          />
        )

        return (
          <Box flexDirection="column" width={slotColumns}>
            {picture.gifPath && slider ? (
              <Box flexDirection="column" height={rows} overflow="hidden">
                <Box flexDirection="column" height={rows * GIF_IMAGES} flexShrink={0} justifyContent="flex-end">
                  <Box flexDirection="column" height={rows * GIF_IMAGES} flexShrink={0}>
                    {Array.from({ length: GIF_IMAGES }, (_, index) => image(gifImageKey(picture.gifPath!, index)))}
                  </Box>
                  <Box flexShrink={0}>
                    <Client key={picture.gifPath} module="./gif-slider.tsx" props={slider} />
                  </Box>
                </Box>
              </Box>
            ) : (
              image()
            )}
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
    if (!isWhole && (await $.fs.exists(snapshot))) return [await readKeptPicture($, snapshot)]
    if (bytes === undefined) return []

    const picture = await pictureFromBytes($, bytes, `${call.id}-read`)

    return [{ ...picture, gifPath: await keptGifPath($, snapshot) }]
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
      const picture = await pictureFromBytes($, block.data, `${call.id}-${index}`, caption)
      const gifPath =
        call.tool === SHOW_TOOL ? await keptGifPath($, shownPicturePath(call.id, pictures.length)) : undefined
      pictures.push({ ...picture, gifPath })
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

// A PNG as it is; any other format converted to one a drawing takes.
async function pictureFromBytes($: EngineInterface, base64: string, scratchName: string, caption?: string) {
  const size = pngSize(base64)
  if (size) return { caption, pngBase64: base64, ...size }

  const inputPath = `/tmp/image-viewer-${scratchName}.in`
  const outputPath = `/tmp/image-viewer-${scratchName}.png`
  await $.fs.write(inputPath, { base64 })
  try {
    await copyFitted($, inputPath, outputPath, MAX_PNG_BYTES_PER_DRAWING)
    const picture = await readPicture($, outputPath, caption)
    await $.fs.remove(outputPath)

    return picture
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
  const outputPath = `/tmp/image-viewer-${scratchName}-fit.png`
  await $.fs.write(inputPath, { base64: picture.pngBase64 })
  try {
    await copyFitted($, inputPath, outputPath, maxBytes)
    const fitted = await readPicture($, outputPath, picture.caption)
    await $.fs.remove(outputPath)

    return { ...fitted, gifPath: picture.gifPath }
  } finally {
    await $.fs.remove(inputPath)
  }
}

// The pictures of one call are drawn together, so each is kept within an even
// share of what a drawing holds, and its row draws them as they were kept.
function shareOfDrawing(pictureCount: number) {
  return Math.floor(MAX_PNG_BYTES_PER_DRAWING / pictureCount)
}

// `to` made a PNG of `from` that a drawing takes within `maxBytes`: a PNG that
// fits is copied as it is, anything else converted, straight to the size it
// should fit at where its size is known, and shrunk again while it is over.
async function copyFitted($: EngineInterface, from: string, to: string, maxBytes: number) {
  const png = await pngSizeOfFile($, from)
  const known = png && { ...png, bytes: (await $.fs.stat(from)).size }
  if (known && known.bytes <= maxBytes && hasSidesAnImageTakes(known)) {
    await $.fs.copy(from, to)

    return
  }

  // A file that is no PNG has no size to go by until it is one, so it is first
  // made at the largest a drawing takes. That pass mostly measures, so it takes
  // the fastest compression; where what it makes already fits, it is kept as it is.
  let size = known
    ? sizeWithin(known, maxBytes)
    : { pixelWidth: MAX_IMAGE_SIDE_PIXELS, pixelHeight: MAX_IMAGE_SIDE_PIXELS }
  let compression = known ? SMALLEST_PNG_COMPRESSION : FASTEST_PNG_COMPRESSION
  try {
    for (let attempt = 0; attempt < SHRINK_ATTEMPTS; attempt += 1) {
      await convertToPng($, from, to, size, compression)
      const made = await pngSizeOfFile($, to)
      if (!made) throw new Error(`${to} holds no PNG`)

      const madeBytes = (await $.fs.stat(to)).size
      if (madeBytes <= maxBytes) return

      size = sizeWithin({ ...made, bytes: madeBytes }, maxBytes)
      compression = SMALLEST_PNG_COMPRESSION
    }

    throw new Error(`still over ${maxBytes} bytes after shrinking ${SHRINK_ATTEMPTS} times`)
  } catch (error) {
    // What a failed attempt left there would be drawn as if it fitted.
    await $.fs.remove(to).catch(() => undefined)

    throw error
  }
}

async function pngSizeOfFile($: EngineInterface, path: string) {
  const { base64 } = await $.fs.read(path, { as: 'bytes', length: PNG_HEADER_BYTES })

  return pngSize(base64)
}

function sizeWithin({ bytes, pixelWidth, pixelHeight }: PngSize & { bytes: number }, maxBytes: number) {
  const scale = Math.min(
    Math.sqrt(maxBytes / bytes) * FIT_MARGIN,
    MAX_IMAGE_SIDE_PIXELS / Math.max(pixelWidth, pixelHeight),
  )

  return {
    pixelWidth: Math.max(1, Math.floor(pixelWidth * scale)),
    pixelHeight: Math.max(1, Math.floor(pixelHeight * scale)),
  }
}

async function convertToPng(
  $: EngineInterface,
  from: string,
  to: string,
  { pixelWidth, pixelHeight }: PngSize,
  compression: number,
) {
  await runVips($, [
    'vipsthumbnail',
    from,
    '--size',
    `${pixelWidth}x${pixelHeight}>`,
    '-o',
    `${to}[compression=${compression}]`,
  ])
}

async function runVips($: EngineInterface, argv: string[]) {
  const { exitCode, stdout, stderr } = await $.process.run(argv)
  if (exitCode !== 0) throw new Error(stderr.trim() || `${argv[0]} exited with ${exitCode}`)

  return stdout
}

async function readPicture($: EngineInterface, path: string, caption?: string): Promise<Picture> {
  const { base64 } = await $.fs.read(path, { as: 'bytes' })
  const size = pngSize(base64)
  if (!size) throw new Error(`${path} holds no PNG`)

  return { caption, pngBase64: base64, ...size }
}

// Keeps a file as the PNG a drawing takes, and a GIF whole beside it, to play.
async function keepPicture($: EngineInterface, from: string, kept: string, maxBytes: number) {
  const { base64 } = await $.fs.read(from, { as: 'bytes', length: GIF_SIGNATURE.length })
  const isGif = atob(base64).startsWith(GIF_SIGNATURE)
  await copyFitted($, from, kept, isGif ? Math.floor(maxBytes / GIF_IMAGES) : maxBytes)
  if (isGif) await $.fs.copy(from, gifPathBeside(kept))
}

async function readKeptPicture($: EngineInterface, kept: string, caption?: string): Promise<Picture> {
  return { ...(await readPicture($, kept, caption)), gifPath: await keptGifPath($, kept) }
}

async function keptGifPath($: EngineInterface, kept: string) {
  const path = gifPathBeside(kept)

  return (await $.fs.exists(path)) ? path : undefined
}

function gifPathBeside(kept: string) {
  return kept.replace(/\.png$/, '.gif')
}

// Where a GIF's strip stands in a drawing of it. None for a picture that does
// not move, nor for a GIF off screen: its slider goes, so that back on screen
// another starts another play.
function gifSliderProps(
  { requestId, props }: RenderInput<'ToolResult' | 'ToolGroup', 'terminal'>,
  picture: Picture,
  rows: number,
  maxBytes: number,
): GifSliderProps | undefined {
  const { gifPath } = picture
  if (!gifPath || decodedByteLength(picture.pngBase64) > maxBytes) return undefined

  const id = drawnGifId(requestId, gifPath)
  if (props.onScreen === null) {
    drawnGifs.delete(id)

    return undefined
  }

  // The same one for as long as it stays on screen, since a step under way holds
  // on to it.
  const drawn: DrawnGif = Object.assign(drawnGifs.get(id) ?? {}, { gif: { ...picture, gifPath }, rows, maxBytes })
  drawnGifs.set(id, drawn)
  const { play } = drawn

  return { offset: (play?.image ?? 0) * rows, step: play?.step ?? 0 }
}

// Answers once the next frame is due and an Image out of view holds it, with
// where the strip then stands; nothing once the last play is over.
async function nextGifStep(
  $: EngineInterface,
  requestId: string,
  gifPath: string,
  isFirst: boolean,
): Promise<GifSliderProps | undefined> {
  const id = drawnGifId(requestId, gifPath)
  const drawn = drawnGifs.get(id)
  if (!drawn) return undefined

  if (isFirst) {
    const frames = await playableGifFrames($, drawn.gif, drawn.maxBytes)
    drawn.play = { frames, startedAt: await $.clock.now(), frame: 0, shownAt: 0, image: 0, step: 0 }
  }
  const { play } = drawn
  if (!play) return undefined

  const { frames } = play
  const frameEnds = gifFrameEnds(frames)
  const lastFrame = frameEnds.length - 1
  if (frames.length < 2 || play.frame >= lastFrame) return undefined

  const earliest = Math.max((await $.clock.now()) - play.startedAt, play.shownAt + MIN_GIF_FRAME_MS)
  const frameThen = frameEnds.findIndex(end => end > earliest)
  const frame = frameThen === -1 ? lastFrame : Math.max(play.frame + 1, frameThen)
  const { base64 } = await $.fs.read(gifFramePath(gifPath, frames[frame % frames.length]!.index), { as: 'bytes' })
  if (decodedByteLength(base64) > drawn.maxBytes) return undefined

  // It left the screen meanwhile: if it is back, another play has its Images.
  if (drawnGifs.get(id) !== drawn) return undefined

  const image = (play.image + 1) % GIF_IMAGES
  const { deny } = await $.ui.blit({ requestId, key: gifImageKey(gifPath, image), source: { png: base64 } })
  if (deny) return undefined

  const shownAt = Math.max(earliest, frameEnds[frame - 1]!)
  await $.clock.sleep(Math.max(0, play.startedAt + shownAt - (await $.clock.now())))
  Object.assign(play, { frame, shownAt, image, step: play.step + 1 })

  return { offset: image * drawn.rows, step: play.step }
}

function drawnGifId(requestId: string, gifPath: string) {
  return `${requestId} ${gifPath}`
}

// When each frame of every play ends, in milliseconds from the first's start.
function gifFrameEnds(frames: GifFrame[]) {
  let end = 0

  return Array.from({ length: GIF_PLAYS }, () => frames)
    .flat()
    .map(({ ms }) => (end += ms))
}

function gifImageKey(gifPath: string, index: number) {
  return `${gifPath} ${index}`
}

// What the pictures that are no GIF leave of a drawing, shared between the
// GIFs' Images.
function shareOfGifImage(pictures: Picture[]) {
  const stillBytes = pictures
    .filter(picture => !picture.gifPath)
    .reduce((sum, picture) => sum + decodedByteLength(picture.pngBase64), 0)
  const gifCount = pictures.filter(picture => picture.gifPath).length

  return Math.floor((MAX_PNG_BYTES_PER_DRAWING - stillBytes) / Math.max(1, gifCount * GIF_IMAGES))
}

// A GIF's frames, made PNGs of at most `maxBytes` the first time.
async function playableGifFrames($: EngineInterface, { gifPath, pixelWidth, pixelHeight }: Gif, maxBytes: number) {
  const listPath = gifFrameListPath(gifPath)
  if (await $.fs.exists(listPath)) return JSON.parse(await $.fs.read(listPath)) as GifFrame[]

  const underWay = gifSplits.get(gifPath)
  if (underWay) return underWay

  const split = splitToFit($, gifPath, { pixelWidth, pixelHeight }, maxBytes).finally(() => gifSplits.delete(gifPath))
  gifSplits.set(gifPath, split)

  return split
}

async function splitToFit($: EngineInterface, gifPath: string, largestSize: PngSize, maxBytes: number) {
  const split = await framesInGif($, gifPath)
  let size = largestSize
  for (let attempt = 0; attempt < SHRINK_ATTEMPTS; attempt += 1) {
    await splitGif($, gifPath, split.length, size)
    const byteLengths = await Promise.all(
      split.map(async ({ index }) => (await $.fs.stat(gifFramePath(gifPath, index))).size),
    )
    const largest = Math.max(...byteLengths)
    if (largest <= maxBytes) {
      const frames = await withoutRepeats($, gifPath, split, byteLengths)
      // Written last, so finding it finds every frame.
      await $.fs.write(gifFrameListPath(gifPath), JSON.stringify(frames))

      return frames
    }

    size = sizeWithin({ ...size, bytes: largest }, maxBytes)
  }

  throw new Error(`a frame is still over ${maxBytes} bytes after shrinking`)
}

async function framesInGif($: EngineInterface, gifPath: string): Promise<GifFrame[]> {
  const delays = await runVips($, ['vipsheader', '-f', 'delay', gifPath])

  return delays
    .trim()
    .split(' ')
    .map(Number)
    .map((ms, index) => ({ index, ms: ms < MIN_GIF_DELAY_MS ? MS_FOR_A_SHORTER_DELAY : ms }))
}

// Every frame whole and at `size`, a PNG each.
async function splitGif($: EngineInterface, gifPath: string, frameCount: number, size: PngSize) {
  const firstsOfRuns = Array.from(
    { length: Math.ceil(frameCount / GIF_FRAMES_PER_RUN) },
    (_, run) => run * GIF_FRAMES_PER_RUN,
  )
  const splitRunsInTurn = async () => {
    for (let first = firstsOfRuns.shift(); first !== undefined; first = firstsOfRuns.shift()) {
      await splitGifRun($, gifPath, first, Math.min(GIF_FRAMES_PER_RUN, frameCount - first), size)
    }
  }

  await Promise.all(Array.from({ length: GIF_RUNS_AT_ONCE }, splitRunsInTurn))
}

async function splitGifRun(
  $: EngineInterface,
  gifPath: string,
  first: number,
  length: number,
  { pixelWidth, pixelHeight }: PngSize,
) {
  // The run's frames, one under another.
  const columnPath = `${gifPath}-from-${first}.v`
  try {
    await runVips($, [
      'vipsthumbnail',
      `${gifPath}[page=${first},n=${length}]`,
      '--size',
      `${pixelWidth}x${pixelHeight}!`,
      '-o',
      columnPath,
    ])
    for (let place = 0; place < length; place += 1) {
      await runVips($, [
        'vips',
        'crop',
        columnPath,
        `${gifFramePath(gifPath, first + place)}[strip]`,
        '0',
        `${place * pixelHeight}`,
        `${pixelWidth}`,
        `${pixelHeight}`,
      ])
    }
  } finally {
    await $.fs.remove(columnPath).catch(() => undefined)
  }
}

// A frame the same as the one before it only keeps that one in view longer, so
// its time goes to that one. Frames that look the same make the same PNG.
async function withoutRepeats($: EngineInterface, gifPath: string, split: GifFrame[], byteLengths: number[]) {
  const frames: GifFrame[] = []
  for (const { index, ms } of split) {
    const last = frames.at(-1)
    if (
      last &&
      byteLengths[last.index] === byteLengths[index] &&
      (await haveSameBytes($, gifFramePath(gifPath, last.index), gifFramePath(gifPath, index)))
    ) {
      last.ms += ms
      await $.fs.remove(gifFramePath(gifPath, index))
    } else {
      frames.push({ index, ms })
    }
  }

  return frames
}

async function haveSameBytes($: EngineInterface, onePath: string, otherPath: string) {
  const [one, other] = await Promise.all(
    [onePath, otherPath].map(path => $.fs.read(path, { as: 'bytes' })),
  )

  return one!.base64 === other!.base64
}

function gifFrameListPath(gifPath: string) {
  return `${gifPath}-frames.json`
}

function gifFramePath(gifPath: string, index: number) {
  return `${gifPath}-${index}.png`
}

function snapshotPath(toolUseId: string) {
  return `/tmp/image-viewer-read-${toolUseId}.png`
}

// A call's pictures are kept where its row finds them by the call's id: Claude
// Code keeps no large result of a call a script makes, and a send's result
// holds no picture at all. Their captions are written once every picture is,
// so a row that finds them finds every picture.
async function keepShownCaptions($: EngineInterface, toolUseId: string, captions: string[]) {
  await $.fs.write(shownCaptionsPath(toolUseId), JSON.stringify(captions))
}

async function keptShownPictures($: EngineInterface, toolUseId: string) {
  const captionsPath = shownCaptionsPath(toolUseId)
  if (!(await $.fs.exists(captionsPath))) return []

  const captions = JSON.parse(await $.fs.read(captionsPath)) as string[]

  return Promise.all(
    captions.map((caption, index) => readKeptPicture($, shownPicturePath(toolUseId, index), caption)),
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
  const header = Uint8Array.from(atob(base64.slice(0, (PNG_HEADER_BYTES / 3) * 4)), char => char.charCodeAt(0))
  if (header.length < PNG_HEADER_BYTES || PNG_SIGNATURE.some((byte, index) => header[index] !== byte)) {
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
