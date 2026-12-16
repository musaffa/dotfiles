import type { ClientModule } from 'claude-code'

// Where a GIF's strip of Images stands: `offset` rows of it slid out of view
// above, after this many steps.
export type GifSliderProps = { offset: number; step: number }

// What it asks the hooks module for: the next step, or a play's first where it
// has only just been drawn.
export type GifStepRequest = { isFirst: boolean }

// Pushes the strip up by being this tall beneath it. Only a Client can: Claude
// Code draws one again with every frame of the screen, and a hook's own tree
// ten times a second at most.
const GifSlider: ClientModule<GifSliderProps, number> = ({ offset, step }, surface) => {
  if (surface.state !== step) {
    const request: GifStepRequest = { isFirst: surface.state === undefined }
    surface.setState(step)
    surface.post(request)
  }
  const { Box } = surface.elements

  return <Box height={offset} width={1} />
}

export default GifSlider
