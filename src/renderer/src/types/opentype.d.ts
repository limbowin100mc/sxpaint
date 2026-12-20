// The parts of opentype.js 2 that sxpaint uses (the package ships no types).
declare module 'opentype.js' {
  export interface Path {
    toPathData(decimalPlaces?: number): string
    getBoundingBox(): { x1: number; y1: number; x2: number; y2: number }
  }
  export interface Font {
    unitsPerEm: number
    ascender: number
    descender: number
    getPath(text: string, x: number, y: number, fontSize: number, options?: { kerning?: boolean; letterSpacing?: number }): Path
    getAdvanceWidth(text: string, fontSize: number, options?: { kerning?: boolean; letterSpacing?: number }): number
    charToGlyph(char: string): { index: number; unicode?: number }
  }
  export function parse(buffer: ArrayBuffer, options?: Record<string, unknown>): Font
}
