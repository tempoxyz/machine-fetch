export type ImageSize = Readonly<{
  width: number
  height: number
  type: 'gif' | 'png'
}>

export declare function imageSize(input: Uint8Array): ImageSize

export default imageSize
