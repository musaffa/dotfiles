import { expect, mock, test, type TestBody } from 'claude-code/testing'

const PLUGIN = 'image-viewer'
const SHOW_TOOL = 'mcp__image-viewer__show'

// Solid PNGs, named by their size in pixels. A picture's own size is a cell to
// about ten of its pixels across.
const PNG_600_BY_40 =
  'iVBORw0KGgoAAAANSUhEUgAAAlgAAAAoAQMAAAAYFRZ3AAAAA1BMVEUzZpk7I4HSAAAAGUlEQVRIx+3BAQ0AAADCoPdPbQ8HFAAA8GIL4AAB3u9bsAAAAABJRU5ErkJggg=='
const PNG_1200_BY_80 =
  'iVBORw0KGgoAAAANSUhEUgAABLAAAABQAQMAAAAz5B4dAAAAA1BMVEUzZpk7I4HSAAAAIklEQVRo3u3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAA/BkvMAABciZBxQAAAABJRU5ErkJggg=='
const PNG_3000_BY_100 =
  'iVBORw0KGgoAAAANSUhEUgAAC7gAAABkAQMAAAAsIO+UAAAAA1BMVEUzZpk7I4HSAAAAO0lEQVR42u3BAQ0AAADCoPdPbQ43oAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHg2kuAAAeXzCuQAAAAASUVORK5CYII='
const PNG_4200_BY_10 =
  'iVBORw0KGgoAAAANSUhEUgAAEGgAAAAKAQMAAADMGE14AAAAA1BMVEUzZpk7I4HSAAAAHElEQVR42u3BMQEAAADCoPVPbQo/oAAAAAAA/gYUjAABXicxsgAAAABJRU5ErkJggg=='

// 200 columns to draw in, once a result's indent is taken.
const VIEWPORT = { columns: 206, rows: 50 }

// A Read's copy of a file, made for the model unless `originalSize` is the
// copy's own.
function readImage(base64: string, originalSize = 1) {
  return { type: 'image', file: { base64, type: 'image/png', originalSize } } as const
}

const NO_VIPS = { exitCode: 127, stdout: '', stderr: 'vipsthumbnail: not found', isStdoutTruncated: false, isStderrTruncated: false }

// What a row holds in place of what it kept no room for, where a script made
// the call: a Read's bytes, and a show call's whole result.
const READ_BYTES_MOVED = '[113180 base64 chars — image bytes moved to the REPL result, subject to its per-result image cap]'
const RESULT_NOT_KEPT = '[Result not kept here: it is over the 100,000 characters kept for one call.]'

// A disk the plugin writes to and reads back from.
function stubDisk(on: Parameters<TestBody>[1], fileOnDisk: string) {
  const files = new Map<string, string>()
  on('fs.write', (_, e) => {
    files.set(e.path, e.base64 ?? e.text)

    return { value: undefined }
  })
  on('fs.copy', (_, e) => {
    files.set(e.to, files.get(e.from) ?? fileOnDisk)

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.stat', (_, e) => ({ value: fileStat(files.get(e.path) ?? fileOnDisk) }))
  on('fs.read', (_, e) => {
    const held = files.get(e.path) ?? fileOnDisk

    return { value: e.as === 'bytes' ? { base64: held } : held }
  })
}

// What a stat answers of a file holding these bytes, or of one this size.
function fileStat(base64: string, size = atob(base64).length) {
  return { kind: 'file', size, mtimeMs: 0, isLink: false } as const
}

// What a send answers: each file it delivered, and whether that file is an image.
function sentFiles(paths: string[], isImage = true) {
  return { attachments: paths.map(path => ({ path, size: 1, isImage })) }
}

function readResult(toolUseId: string, base64: string) {
  return { tool_use_id: toolUseId, tool: 'Read', output: readImage(base64), isErrored: false }
}

test("draws a picture a Read returns at its own size, under the result's line", async ($, on) => {
  on('fs.exists', () => ({ value: false }))

  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: readResult('toolu_own_size', PNG_600_BY_40),
    viewport: VIEWPORT,
  })

  expect(await ui.keepsBeneath()).toBe(true)
  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 60, rows: 2 })
  await ui.unmount()
})

test("lays a folded group's pictures side by side at their own size, each under its file's name", async ($, on) => {
  on('fs.exists', () => ({ value: false }))
  const calls = ['a.png', 'b.png', 'c.png'].map((name, index) => ({
    tool_use_id: `toolu_group_${index}`,
    tool: 'Read',
    input: { file_path: `/shots/${name}` },
    isRunning: false,
    isErrored: false,
    isInterrupted: false,
    output: readImage(PNG_600_BY_40),
  }))

  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolGroup',
    props: { calls, isActive: false, isExpanded: false },
    viewport: VIEWPORT,
  })

  expect(await ui.keepsBeneath()).toBe(true)
  const images = await ui.findAll({ type: 'Image' })
  expect(images.map(image => image.props.columns)).toEqual([60, 60, 60])
  const rows = (await ui.findAll({ type: 'Box' })).filter(box => box.props.flexWrap === 'wrap')
  expect(rows).toHaveLength(1)
  expect(rows[0]?.props.flexDirection).toBe('row')
  for (const name of ['a.png', 'b.png', 'c.png']) {
    expect(await ui.find({ type: 'Text', text: name })).toBeDefined()
  }
  await ui.unmount()
})

test("draws the show tool's pictures at their own size however many it shows", async ($, on) => {
  on('fs.exists', () => ({ value: false }))

  const blocks = ['A', 'B', 'C', 'D', 'E', 'F'].flatMap(label => [
    { type: 'text', text: label },
    { type: 'image', data: PNG_600_BY_40, mimeType: 'image/png' },
  ])

  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool_use_id: 'toolu_show', tool: SHOW_TOOL, output: blocks, isErrored: false },
    viewport: VIEWPORT,
  })

  const images = await ui.findAll({ type: 'Image' })
  expect(images.map(image => image.props.columns)).toEqual([60, 60, 60, 60, 60, 60])
  await ui.unmount()
})

test('scales a picture wider than the terminal down to its width', async ($, on) => {
  on('fs.exists', () => ({ value: false }))

  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: readResult('toolu_too_wide', PNG_3000_BY_100),
    viewport: { columns: 126, rows: 50 },
  })

  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 120, rows: 2 })
  await ui.unmount()
})

test('draws a file as it was read, at its own size, over the copy Read shrank for the model', async ($, on) => {
  // The file on disk is 1200 by 80; Read keeps a copy half that.
  const files = new Map<string, string>()
  on('tool.call', { tool: 'Read' }, () => ({ result: readImage(PNG_600_BY_40) }))
  on('process.run', (_, e) => {
    const output = e.argv[e.argv.indexOf('-o') + 1] ?? ''
    files.set(output.replace(/\[.*\]$/, ''), PNG_1200_BY_80)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: { base64: files.get(e.path) ?? '' } }))
  on('fs.stat', (_, e) => ({ value: fileStat(files.get(e.path) ?? '') }))

  await $.tool.call({ tool: 'Read', tool_use_id: 'toolu_snapshot', file_path: '/shots/page.png' })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: readResult('toolu_snapshot', PNG_600_BY_40),
    viewport: VIEWPORT,
  })

  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 120, rows: 4 })
  await ui.unmount()
})

test('draws a file Read kept whole from that copy, whatever the file holds since', async ($, on) => {
  // Read the file whole at 600 by 40; it has since become 1200 by 80, as any
  // copy taken of it now would be.
  const files = new Map<string, string>()
  on('tool.call', { tool: 'Read' }, () => ({ result: readImage(PNG_600_BY_40, atob(PNG_600_BY_40).length) }))
  on('process.run', (_, e) => {
    files.set((e.argv[e.argv.indexOf('-o') + 1] ?? '').replace(/\[.*\]$/, ''), PNG_1200_BY_80)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.read', () => ({ value: { base64: PNG_1200_BY_80 } }))
  on('fs.stat', () => ({ value: fileStat(PNG_1200_BY_80) }))
  on('fs.copy', (_, e) => {
    files.set(e.to, PNG_1200_BY_80)

    return { value: undefined }
  })
  on('fs.write', (_, e) => {
    files.set(e.path, PNG_1200_BY_80)

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))

  await $.tool.call({ tool: 'Read', tool_use_id: 'toolu_kept_whole', file_path: '/shots/page.png' })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: {
      tool_use_id: 'toolu_kept_whole',
      tool: 'Read',
      output: readImage(PNG_600_BY_40, atob(PNG_600_BY_40).length),
      isErrored: false,
    },
    viewport: VIEWPORT,
  })

  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 60, rows: 2 })
  await ui.unmount()
})

test('shows a PNG as the file holds it, with nothing to convert it', async ($, on) => {
  on('fs.read', () => ({ value: { base64: PNG_600_BY_40 } }))
  on('fs.stat', () => ({ value: fileStat(PNG_600_BY_40) }))
  on('fs.copy', () => ({ value: undefined }))
  on('process.run', () => ({ value: NO_VIPS }))

  const answer = await $.tool.call({
    tool: SHOW_TOOL,
    tool_use_id: 'toolu_show_png',
    images: [{ path: '/shots/a.png', label: 'A' }],
  })

  expect(answer.isError).toBeFalsy()
  expect(answer.result).toEqual([
    { type: 'text', text: 'A' },
    { type: 'image', data: PNG_600_BY_40, mimeType: 'image/png' },
  ])
})

test('refuses an image it cannot convert to a PNG, naming the file and why', async ($, on) => {
  on('fs.read', () => ({ value: { base64: btoa('GIF89a') } }))
  on('process.run', () => ({ value: NO_VIPS }))

  const answer = await $.tool.call({
    tool: SHOW_TOOL,
    tool_use_id: 'toolu_show_gif',
    images: [{ path: '/shots/a.gif' }],
  })

  expect(answer).toMatchObject({ isError: true, text: "Can't show /shots/a.gif: vipsthumbnail: not found" })
})

test('tells the model which images it showed by their labels alone', async ($, on) => {
  on('fs.read', () => ({ value: { base64: PNG_600_BY_40 } }))
  on('fs.stat', () => ({ value: fileStat(PNG_600_BY_40) }))
  on('fs.copy', () => ({ value: undefined }))

  const answer = await $.tool.call({
    tool: SHOW_TOOL,
    tool_use_id: 'toolu_show_labels',
    images: [{ path: '/shots/a.png', label: 'A' }, { path: '/shots/b.png' }],
  })

  expect(answer.content).toEqual([{ type: 'text', text: 'Showed the user A, b.png.' }])
})

test('leaves a result as it is where the surface draws pictures itself', async ($, on) => {
  on('fs.exists', () => ({ value: false }))

  for (const surface of ['desktop', 'mobile'] as const) {
    const ui = await $.ui.mount({
      plugin: PLUGIN,
      surface,
      component: 'ToolResult',
      props: readResult(`toolu_on_${surface}`, PNG_600_BY_40),
      viewport: VIEWPORT,
    })

    expect(await ui.keepsBeneath()).toBe(true)
    expect(await ui.find({ type: 'Image' })).toBeUndefined()
    await ui.unmount()
  }
})

test("draws a picture whose bytes a script's Read kept out of its row, from the file as it was read", async ($, on) => {
  stubDisk(on, PNG_600_BY_40)
  on('tool.call', { tool: 'Read' }, () => ({ result: readImage(PNG_600_BY_40, atob(PNG_600_BY_40).length) }))

  await $.tool.call({ tool: 'Read', tool_use_id: 'toolu_script_read', file_path: '/shots/page.png' })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: {
      tool_use_id: 'toolu_script_read',
      tool: 'Read',
      output: readImage(READ_BYTES_MOVED, atob(PNG_600_BY_40).length),
      isErrored: false,
    },
    viewport: VIEWPORT,
  })

  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 60, rows: 2 })
  await ui.unmount()
})

test("draws a group's other pictures where one has neither its bytes nor a copy", async ($, on) => {
  on('fs.exists', () => ({ value: false }))
  const calls = [readImage(READ_BYTES_MOVED, 84885), readImage(PNG_600_BY_40)].map((output, index) => ({
    tool_use_id: `toolu_group_gone_${index}`,
    tool: 'Read',
    input: { file_path: `/shots/${index}.png` },
    isRunning: false,
    isErrored: false,
    isInterrupted: false,
    output,
  }))

  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolGroup',
    props: { calls, isActive: false, isExpanded: false },
    viewport: VIEWPORT,
  })

  expect((await ui.findAll({ type: 'Image' })).map(image => image.props.columns)).toEqual([60])
  await ui.unmount()
})

test("draws a show call's pictures from its own copies where Claude Code kept no result", async ($, on) => {
  stubDisk(on, PNG_600_BY_40)

  await $.tool.call({
    tool: SHOW_TOOL,
    tool_use_id: 'toolu_show_kept',
    images: [{ path: '/shots/a.png', label: 'A' }, { path: '/shots/b.png', label: 'B' }],
  })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool_use_id: 'toolu_show_kept', tool: SHOW_TOOL, output: RESULT_NOT_KEPT, isErrored: false },
    viewport: VIEWPORT,
  })

  expect((await ui.findAll({ type: 'Image' })).map(image => image.props.columns)).toEqual([60, 60])
  for (const label of ['A', 'B']) {
    expect(await ui.find({ type: 'Text', text: label })).toBeDefined()
  }
  await ui.unmount()
})

test('shrinks a picture whose side is longer than Claude Code draws, and draws it', async ($, on) => {
  const sizesAsked: string[] = []
  const files = new Map<string, string>()
  on('fs.write', (_, e) => {
    files.set(e.path, e.base64 ?? e.text)

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.read', (_, e) => ({ value: { base64: files.get(e.path) ?? '' } }))
  on('fs.stat', (_, e) => ({ value: fileStat(files.get(e.path) ?? '') }))
  on('fs.remove', (_, e) => {
    files.delete(e.path)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    sizesAsked.push(e.argv[e.argv.indexOf('--size') + 1] ?? '')
    files.set((e.argv[e.argv.indexOf('-o') + 1] ?? '').replace(/\[.*\]$/, ''), PNG_3000_BY_100)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: {
      tool_use_id: 'toolu_too_long',
      tool: SHOW_TOOL,
      output: [{ type: 'image', data: PNG_4200_BY_10, mimeType: 'image/png' }],
      isErrored: false,
    },
    viewport: VIEWPORT,
  })

  expect(sizesAsked).toHaveLength(1)
  const [width = 0, height = 0] = (sizesAsked[0] ?? '').split(/[x>]/).map(Number)
  expect(Math.max(width, height)).toBeLessThanOrEqual(4096)
  expect(await ui.find({ type: 'Image' })).toBeDefined()
  await ui.unmount()
})

test('draws the pictures a send delivers under its row, each as it was sent', async ($, on) => {
  // The file is 600 by 40 when sent, and 1200 by 80 by the time its row is drawn.
  let fileOnDisk = PNG_600_BY_40
  const files = new Map<string, string>()
  on('fs.write', (_, e) => {
    files.set(e.path, e.base64 ?? e.text)

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.stat', (_, e) => ({ value: fileStat(files.get(e.path) ?? fileOnDisk) }))
  on('fs.copy', (_, e) => {
    files.set(e.to, files.get(e.from) ?? fileOnDisk)

    return { value: undefined }
  })
  on('fs.read', (_, e) => {
    const held = files.get(e.path) ?? fileOnDisk

    return { value: e.as === 'bytes' ? { base64: held } : held }
  })
  on('tool.call', { tool: 'SendUserFile' }, () => ({ result: sentFiles(['/shots/page.png']) }))

  await $.tool.call({ tool: 'SendUserFile', tool_use_id: 'toolu_send', files: ['/shots/page.png'], status: 'normal' })
  fileOnDisk = PNG_1200_BY_80
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool_use_id: 'toolu_send', tool: 'SendUserFile', output: sentFiles(['/shots/page.png']), isErrored: false },
    viewport: VIEWPORT,
  })

  expect(await ui.keepsBeneath()).toBe(true)
  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 60, rows: 2 })
  await ui.unmount()
})

test("labels a sent picture with the send's caption, and each of several with its file's name", async ($, on) => {
  stubDisk(on, PNG_600_BY_40)
  on('tool.call', { tool: 'SendUserFile' }, (_, e) => ({ result: sentFiles(e.files) }))

  async function mountSend(send: { tool_use_id: string; files: string[]; caption?: string }) {
    await $.tool.call({ tool: 'SendUserFile', status: 'normal', ...send })

    return $.ui.mount({
      plugin: PLUGIN,
      surface: 'terminal',
      component: 'ToolResult',
      props: { tool_use_id: send.tool_use_id, tool: 'SendUserFile', output: sentFiles(send.files), isErrored: false },
      viewport: VIEWPORT,
    })
  }

  const captioned = await mountSend({ tool_use_id: 'toolu_send_captioned', files: ['/shots/a.png'], caption: 'Version A' })
  expect(await captioned.find({ type: 'Text', text: 'Version A' })).toBeDefined()
  await captioned.unmount()

  const uncaptioned = await mountSend({ tool_use_id: 'toolu_send_uncaptioned', files: ['/shots/b.png'] })
  expect(await uncaptioned.find({ type: 'Text', text: 'b.png' })).toBeDefined()
  await uncaptioned.unmount()

  const several = await mountSend({
    tool_use_id: 'toolu_send_several',
    files: ['/shots/c.png', '/shots/d.png'],
    caption: 'Versions C and D',
  })
  for (const name of ['c.png', 'd.png']) {
    expect(await several.find({ type: 'Text', text: name })).toBeDefined()
  }
  expect(await several.find({ type: 'Text', text: 'Versions C and D' })).toBeUndefined()
  await several.unmount()
})

test("draws no picture of a file a send didn't deliver as an image", async ($, on) => {
  // Any file on this disk reads as a picture, so only the send's own word keeps this one out.
  stubDisk(on, PNG_600_BY_40)
  on('tool.call', { tool: 'SendUserFile' }, () => ({ result: sentFiles(['/shots/report.pdf'], false) }))

  await $.tool.call({ tool: 'SendUserFile', tool_use_id: 'toolu_send_pdf', files: ['/shots/report.pdf'], status: 'normal' })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: {
      tool_use_id: 'toolu_send_pdf',
      tool: 'SendUserFile',
      output: sentFiles(['/shots/report.pdf'], false),
      isErrored: false,
    },
    viewport: VIEWPORT,
  })

  expect(await ui.keepsBeneath()).toBe(true)
  expect(await ui.find({ type: 'Image' })).toBeUndefined()
  await ui.unmount()
})

test('keeps a sent picture too large to read whole fitted to what its row draws', async ($, on) => {
  // A PNG of 10 MiB, which no read takes whole.
  const photo = '/shots/photo.png'
  const sizesAsked: string[] = []
  const files = new Map<string, string>()
  on('tool.call', { tool: 'SendUserFile' }, () => ({ result: sentFiles([photo]) }))
  on('fs.read', (_, e) => {
    if (e.path === photo && e.length === undefined) throw new Error('over 4 MiB')
    const held = files.get(e.path) ?? PNG_1200_BY_80

    return { value: e.as === 'bytes' ? { base64: held } : held }
  })
  on('fs.stat', (_, e) => ({
    value: fileStat(files.get(e.path) ?? PNG_1200_BY_80, e.path === photo ? 10 * 1024 * 1024 : undefined),
  }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.base64 ?? e.text)

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('process.run', (_, e) => {
    sizesAsked.push(e.argv[e.argv.indexOf('--size') + 1] ?? '')
    files.set((e.argv[e.argv.indexOf('-o') + 1] ?? '').replace(/\[.*\]$/, ''), PNG_600_BY_40)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  await $.tool.call({ tool: 'SendUserFile', tool_use_id: 'toolu_send_large', files: [photo], status: 'normal' })
  const ui = await $.ui.mount({
    plugin: PLUGIN,
    surface: 'terminal',
    component: 'ToolResult',
    props: { tool_use_id: 'toolu_send_large', tool: 'SendUserFile', output: sentFiles([photo]), isErrored: false },
    viewport: VIEWPORT,
  })

  expect(sizesAsked).toHaveLength(1)
  expect(Number(sizesAsked[0]?.split('x')[0])).toBeLessThan(1200)
  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 60, rows: 2 })
  await ui.unmount()
})

test("fits each of a show's pictures to its share of the drawing", async ($, on) => {
  // Each file is 1.5 MiB: within what a drawing holds, and over half of it.
  const sizesAsked: string[] = []
  const files = new Map<string, string>()
  on('fs.read', (_, e) => ({ value: { base64: files.get(e.path) ?? PNG_1200_BY_80 } }))
  on('fs.stat', (_, e) => ({
    value: fileStat(files.get(e.path) ?? PNG_1200_BY_80, files.has(e.path) ? undefined : 1.5 * 1024 * 1024),
  }))
  on('fs.write', (_, e) => {
    files.set(e.path, e.base64 ?? e.text)

    return { value: undefined }
  })
  on('process.run', (_, e) => {
    sizesAsked.push(e.argv[e.argv.indexOf('--size') + 1] ?? '')
    files.set((e.argv[e.argv.indexOf('-o') + 1] ?? '').replace(/\[.*\]$/, ''), PNG_600_BY_40)

    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  const answer = await $.tool.call({
    tool: SHOW_TOOL,
    tool_use_id: 'toolu_show_shares',
    images: [{ path: '/shots/a.png', label: 'A' }, { path: '/shots/b.png', label: 'B' }],
  })

  expect(answer.isError).toBeFalsy()
  expect(sizesAsked).toHaveLength(2)
  for (const size of sizesAsked) {
    expect(Number(size.split('x')[0])).toBeLessThan(1200)
  }
})

// A GIF whose frames last these hundredths of a second, sent, and its row drawn.
// `look` answers the picture in view; `arrivals` says of each that came into
// view whether an Image out of view held it first.
async function drawSentGif(
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  toolUseId: string,
  frames: { png: string; delay: number }[],
  { splitReady = Promise.resolve() } = {},
) {
  const clock = mock.clock(on)
  const files = new Map([['/shots/film.gif', btoa('GIF89a')]])
  on('fs.write', (_, e) => {
    files.set(e.path, e.base64 ?? e.text)

    return { value: undefined }
  })
  on('fs.copy', (_, e) => {
    files.set(e.to, files.get(e.from) ?? '')

    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: files.has(e.path) }))
  on('fs.stat', (_, e) => ({ value: fileStat(files.get(e.path) ?? '') }))
  on('fs.read', (_, e) => {
    const held = files.get(e.path) ?? ''

    return { value: e.as === 'bytes' ? { base64: held } : held }
  })
  // A run's column of frames is kept as the place of its first, for each frame cut
  // from it to be found by.
  const runsSplit: string[] = []
  on('process.run', async (_, e) => {
    const [program] = e.argv
    if (program === 'vips') {
      const [, , column = '', cut = '', , top, , height] = e.argv
      files.set(cut.replace(/\[.*\]$/, ''), frames[Number(files.get(column)) + Number(top) / Number(height)]!.png)
    } else if (program === 'vipsthumbnail') {
      const first = /\[page=(\d+),/.exec(e.argv[1] ?? '')?.[1]
      if (first) {
        runsSplit.push(first)
        await splitReady
      }
      files.set((e.argv[e.argv.indexOf('-o') + 1] ?? '').replace(/\[.*\]$/, ''), first ?? frames[0]!.png)
    }
    const stdout = program === 'vipsheader' ? frames.map(({ delay }) => `${delay * 10} `).join('') : ''

    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('fs.remove', (_, e) => {
    files.delete(e.path)

    return { value: undefined }
  })
  on('tool.call', { tool: 'SendUserFile' }, () => ({ result: sentFiles(['/shots/film.gif']) }))

  let keyInView: string | undefined
  const swappedIn = new Map<string, string>()
  const swapsOutOfView: boolean[] = []
  on('ui.blit', (_, e) => {
    if ('source' in e && 'png' in e.source) swappedIn.set(e.key, e.source.png)
    swapsOutOfView.push(e.key !== keyInView)

    return { value: {} }
  })

  await $.tool.call({ tool: 'SendUserFile', tool_use_id: toolUseId, files: ['/shots/film.gif'], status: 'normal' })
  const props = { tool_use_id: toolUseId, tool: 'SendUserFile', output: sentFiles(['/shots/film.gif']), isErrored: false }
  const ui = await $.ui.mount({ plugin: PLUGIN, surface: 'terminal', component: 'ToolResult', props, viewport: VIEWPORT })
  const look = async () => {
    await clock.settle()
    const images = await ui.findAll({ type: 'Image' })
    const slider = await ui.find({ type: 'Client' })
    const push = slider && (await ui.find({ type: 'Box', in: String(slider.props.key) }))
    const offset = Number(push?.props.height ?? 0)
    const image = images[offset / Number(images[0]!.props.rows)]!
    keyInView = image.props.key as string | undefined

    return swappedIn.get(keyInView ?? '') ?? (image.props.source as { png: string }).png
  }
  const scroll = async (isOnScreen: boolean) => {
    swappedIn.clear()
    await ui.redraw({ ...props, onScreen: isOnScreen ? { first: 0, last: 2, of: 3 } : null })
  }

  return { ui, clock, look, scroll, swapsOutOfView, runsSplit }
}

test('plays a GIF three times at its own speed, then rests on its last frame', async ($, on) => {
  const { ui, clock, look } = await drawSentGif($, on, 'toolu_gif', [
    { png: PNG_600_BY_40, delay: 8 },
    { png: PNG_1200_BY_80, delay: 4 },
  ])

  const inView: string[] = []
  for (let frame = 0; frame < 12; frame += 1) {
    inView.push((await look()) === PNG_600_BY_40 ? 'first' : 'last')
    await clock.advance(40)
  }

  const play = ['first', 'first', 'last']
  expect(inView).toEqual([...play, ...play, ...play, 'last', 'last', 'last'])
  await ui.unmount()
})

test("loads each of a GIF's frames out of view", async ($, on) => {
  const { ui, clock, look, swapsOutOfView } = await drawSentGif($, on, 'toolu_gif_loaded', [
    { png: PNG_600_BY_40, delay: 4 },
    { png: PNG_1200_BY_80, delay: 4 },
    { png: PNG_3000_BY_100, delay: 4 },
  ])

  for (let frame = 0; frame < 10; frame += 1) {
    await look()
    await clock.advance(40)
  }

  expect(swapsOutOfView).toEqual(Array(8).fill(true))
  await ui.unmount()
})

test('keeps a frame in view through those that repeat it, loading none of them', async ($, on) => {
  // Another picture of as many bytes.
  const recoloured = PNG_600_BY_40.replace('UzZpk7', 'UzZpk8')
  const { ui, clock, look, swapsOutOfView } = await drawSentGif($, on, 'toolu_gif_still', [
    { png: PNG_600_BY_40, delay: 4 },
    { png: PNG_600_BY_40, delay: 4 },
    { png: recoloured, delay: 4 },
  ])

  const inView: string[] = []
  for (let frame = 0; frame < 9; frame += 1) {
    inView.push((await look()) === PNG_600_BY_40 ? 'still' : 'moved')
    await clock.advance(40)
  }

  const play = ['still', 'still', 'moved']
  expect(inView).toEqual([...play, ...play, ...play])
  expect(swapsOutOfView).toHaveLength(5)
  await ui.unmount()
})

test('plays the frames of a GIF too long to split in one run in their order', async ($, on) => {
  const { ui, clock, look } = await drawSentGif($, on, 'toolu_gif_long', [
    ...Array.from({ length: 24 }, () => ({ png: PNG_600_BY_40, delay: 4 })),
    { png: PNG_1200_BY_80, delay: 4 },
    { png: PNG_3000_BY_100, delay: 4 },
  ])
  await look()

  await clock.advance(24 * 40)
  expect(await look()).toBe(PNG_1200_BY_80)
  await clock.advance(40)
  expect(await look()).toBe(PNG_3000_BY_100)
  await ui.unmount()
})

test('skips frames of a GIF faster than 25 a second, to keep its speed', async ($, on) => {
  const { ui, clock, look, swapsOutOfView } = await drawSentGif($, on, 'toolu_gif_fast', [
    ...Array.from({ length: 10 }, () => ({ png: PNG_600_BY_40, delay: 2 })),
    ...Array.from({ length: 10 }, () => ({ png: PNG_1200_BY_80, delay: 2 })),
  ])

  const inView: string[] = []
  for (let frame = 0; frame < 10; frame += 1) {
    inView.push((await look()) === PNG_600_BY_40 ? 'first half' : 'second half')
    await clock.advance(40)
  }

  expect(inView).toEqual([...Array(5).fill('first half'), ...Array(5).fill('second half')])
  expect(swapsOutOfView.length).toBeLessThanOrEqual(11)
  await ui.unmount()
})

test('plays a GIF from its start each time it comes back on screen', async ($, on) => {
  const { ui, clock, look, scroll } = await drawSentGif($, on, 'toolu_gif_away', [
    { png: PNG_600_BY_40, delay: 20 },
    { png: PNG_1200_BY_80, delay: 500 },
  ])
  await look()
  await clock.advance(200)
  expect(await look()).toBe(PNG_1200_BY_80)

  await scroll(false)
  expect(await look()).toBe(PNG_600_BY_40)
  expect(await ui.find({ type: 'Client' })).toBeUndefined()

  await scroll(true)
  expect(await look()).toBe(PNG_600_BY_40)
  await clock.advance(200)
  expect(await look()).toBe(PNG_1200_BY_80)
  await ui.unmount()
})

test('splits and plays a GIF once that leaves the screen and comes back before it is split', async ($, on) => {
  let finishSplit = () => {}
  const splitReady = new Promise<void>(resolve => (finishSplit = resolve))
  const { ui, clock, look, scroll, runsSplit, swapsOutOfView } = await drawSentGif(
    $,
    on,
    'toolu_gif_split_once',
    [
      { png: PNG_600_BY_40, delay: 4 },
      { png: PNG_1200_BY_80, delay: 4 },
    ],
    { splitReady },
  )
  await clock.settle()

  await scroll(false)
  await scroll(true)
  await clock.settle()
  finishSplit()
  await look()
  await clock.advance(40)

  expect(await look()).toBe(PNG_1200_BY_80)
  expect(runsSplit).toEqual(['0'])
  expect(swapsOutOfView).toEqual([true, true])
  await ui.unmount()
})

test('plays a GIF whose row is drawn again before it is split', async ($, on) => {
  let finishSplit = () => {}
  const splitReady = new Promise<void>(resolve => (finishSplit = resolve))
  const { ui, clock, look, scroll } = await drawSentGif(
    $,
    on,
    'toolu_gif_drawn_again',
    [
      { png: PNG_600_BY_40, delay: 4 },
      { png: PNG_1200_BY_80, delay: 4 },
      { png: PNG_3000_BY_100, delay: 4 },
    ],
    { splitReady },
  )
  await clock.settle()

  await scroll(true)
  finishSplit()
  await look()
  await clock.advance(40)
  await look()
  await clock.advance(40)

  expect(await look()).toBe(PNG_3000_BY_100)
  await ui.unmount()
})

// The start of the model's next reply, in a subagent's loop where `agentId` names one.
async function startReply($: Parameters<TestBody>[0], agentId?: string) {
  const reply = $.turn.step({ turnId: 'turn', index: 0, model: 'opus', messageCount: 1, ...(agentId && { agentId }) })
  for await (const _ of reply) {
    // Only its start matters.
  }
}

const QUESTION = {
  tool: 'AskUserQuestion' as const,
  questions: [
    {
      header: 'Design',
      question: 'Which version?',
      multiSelect: false,
      options: [
        { label: 'A', description: '' },
        { label: 'B', description: '' },
      ],
    },
  ],
}

function stubQuestions(on: Parameters<TestBody>[1]) {
  on('turn.step', async function* (_, e) {
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses: [],
      serverToolUses: [],
      stopReason: 'end_turn',
      usage: null,
    }
  })
  on('tool.call', { tool: 'AskUserQuestion' }, () => ({ result: { questions: [], answers: { 'Which version?': 'A' } } }))
}

test('refuses a question window in the reply that showed a picture, and opens it in the next', async ($, on) => {
  stubQuestions(on)
  stubDisk(on, PNG_600_BY_40)
  await startReply($)
  await $.tool.call({ tool: SHOW_TOOL, images: [{ path: '/shots/a.png' }] })

  expect((await $.tool.call(QUESTION)).deny).toContain('ask the same questions in your next one')

  await startReply($, 'agent_1')
  expect((await $.tool.call(QUESTION)).deny).toBeDefined()

  await startReply($)
  expect((await $.tool.call(QUESTION)).deny).toBeUndefined()
})

test('refuses a question window in the reply that sent a picture, and not after a file that is none', async ($, on) => {
  stubQuestions(on)
  stubDisk(on, PNG_600_BY_40)
  on('tool.call', { tool: 'SendUserFile' }, (_, e) => ({ result: sentFiles(e.files, e.files[0] !== '/report.pdf') }))

  await startReply($)
  await $.tool.call({ tool: 'SendUserFile', files: ['/report.pdf'], status: 'normal' })
  expect((await $.tool.call(QUESTION)).deny).toBeUndefined()

  await $.tool.call({ tool: 'SendUserFile', files: ['/shots/a.PNG'], status: 'normal' })
  expect((await $.tool.call(QUESTION)).deny).toBeDefined()
})
