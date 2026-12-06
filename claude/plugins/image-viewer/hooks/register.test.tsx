import { expect, test } from 'claude-code/testing'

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

// 200 columns to draw in, once a result's indent is taken.
const VIEWPORT = { columns: 206, rows: 50 }

// A Read's copy of a file, made for the model unless `originalSize` is the
// copy's own.
function readImage(base64: string, originalSize = 1) {
  return { type: 'image', file: { base64, type: 'image/png', originalSize } } as const
}

const NO_VIPS = { exitCode: 127, stdout: '', stderr: 'vipsthumbnail: not found', isStdoutTruncated: false, isStderrTruncated: false }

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

test("draws the show tool's pictures at their own size however many it shows", async $ => {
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
    props: readResult('toolu_kept_whole', PNG_600_BY_40),
    viewport: VIEWPORT,
  })

  expect((await ui.find({ type: 'Image' }))?.props).toMatchObject({ columns: 60, rows: 2 })
  await ui.unmount()
})

test('shows a PNG as the file holds it, with nothing to convert it', async ($, on) => {
  on('fs.read', () => ({ value: { base64: PNG_600_BY_40 } }))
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
