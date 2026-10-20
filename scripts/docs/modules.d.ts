// Minimal declarations for the untyped packages the README diagram renderer uses.

declare module 'subset-font' {
  export default function subsetFont(
    font: Buffer,
    text: string,
    options?: { targetFormat?: 'sfnt' | 'woff' | 'woff2' },
  ): Promise<Buffer>
}

declare module 'opentype.js' {
  type BoundingBox = { x1: number; y1: number; x2: number; y2: number }
  type Path = { toPathData(decimalPlaces: number): string; getBoundingBox(): BoundingBox }
  type Glyph = { advanceWidth?: number; getPath(x: number, y: number, fontSize: number): Path }
  type Font = {
    unitsPerEm: number
    stringToGlyphs(text: string): Glyph[]
    getPath(text: string, x: number, y: number, fontSize: number): Path
  }
  const opentype: { parse(buffer: ArrayBuffer): Font }
  export default opentype
}
