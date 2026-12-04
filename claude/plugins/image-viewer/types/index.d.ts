export type ShowImagesInput = {
  images: { path: string; label?: string }[]
}

declare module 'claude-code' {
  interface McpToolInputs {
    'mcp__image-viewer__show': ShowImagesInput
  }
}
