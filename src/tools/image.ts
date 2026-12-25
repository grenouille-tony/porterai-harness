/**
 * PorterAI Harness · read_image 工具
 *
 * 读取本地 PNG/JPEG/WebP/GIF 图片，校验格式与大小，把图片作为 ImagePart 随工具结果
 * 返回给支持视觉输入的模型；同时附上路径、格式、尺寸与字节数等文本元信息。
 *
 * 零依赖实现：按魔数识别格式，并从文件头解析常见图片尺寸；不做像素级缩放/解码。
 * 超过上限的图片直接拒绝（避免把巨大 base64 写入会话日志与模型请求）。
 */

import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { ImageMediaType, ImagePart } from '../core/types.js'
import { PROMPT_ORDERS } from '../core/prompt.js'
import { ToolFailure, stringArg, type ToolDefinition } from './types.js'

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024

const IMAGE_EXTENSIONS: Readonly<Record<string, ImageMediaType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

function matchesBytes(data: Buffer, offset: number, expected: readonly number[]): boolean {
  if (data.length < offset + expected.length) return false
  return expected.every((byte, index) => data[offset + index] === byte)
}

function matchesAscii(data: Buffer, offset: number, value: string): boolean {
  if (data.length < offset + value.length) return false
  for (let index = 0; index < value.length; index += 1) {
    if (data[offset + index] !== value.charCodeAt(index)) return false
  }
  return true
}

/** 按文件签名识别受支持的图片格式（不信任扩展名）。 */
export function sniffImageMediaType(data: Buffer): ImageMediaType | undefined {
  if (matchesBytes(data, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (matchesBytes(data, 0, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (matchesAscii(data, 0, 'GIF87a') || matchesAscii(data, 0, 'GIF89a')) return 'image/gif'
  if (matchesAscii(data, 0, 'RIFF') && matchesAscii(data, 8, 'WEBP')) return 'image/webp'
  return undefined
}

function pngDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 24 || !matchesAscii(data, 12, 'IHDR')) return undefined
  const width = data.readUInt32BE(16)
  const height = data.readUInt32BE(20)
  return width > 0 && height > 0 ? { width, height } : undefined
}

function gifDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 10) return undefined
  const width = data.readUInt16LE(6)
  const height = data.readUInt16LE(8)
  return width > 0 && height > 0 ? { width, height } : undefined
}

function jpegDimensions(data: Buffer): { width: number; height: number } | undefined {
  let pos = 2
  while (pos + 4 <= data.length) {
    if (data[pos] !== 0xff) {
      pos += 1
      continue
    }
    let marker = data[pos + 1] ?? 0
    pos += 2
    while (marker === 0xff && pos < data.length) {
      marker = data[pos] ?? 0
      pos += 1
    }
    // 无长度的标记
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd8 || marker === 0xd9 || marker === 0xda) break
    if (pos + 2 > data.length) break
    const length = data.readUInt16BE(pos)
    if (length < 2) break
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf)
    if (isSof && pos + 7 <= data.length) {
      const height = data.readUInt16BE(pos + 3)
      const width = data.readUInt16BE(pos + 5)
      if (width > 0 && height > 0) return { width, height }
      return undefined
    }
    pos += length
  }
  return undefined
}

function webpDimensions(data: Buffer): { width: number; height: number } | undefined {
  if (data.length < 30) return undefined
  const fourcc = data.subarray(12, 16).toString('ascii')
  if (fourcc === 'VP8X') {
    const width = 1 + (data[24] ?? 0) + ((data[25] ?? 0) << 8) + ((data[26] ?? 0) << 16)
    const height = 1 + (data[27] ?? 0) + ((data[28] ?? 0) << 8) + ((data[29] ?? 0) << 16)
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  if (fourcc === 'VP8 ') {
    if (!matchesBytes(data, 23, [0x9d, 0x01, 0x2a])) return undefined
    const width = (data.readUInt16LE(26) & 0x3fff)
    const height = (data.readUInt16LE(28) & 0x3fff)
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  if (fourcc === 'VP8L') {
    if (data[20] !== 0x2f) return undefined
    const bits = data.readUInt32LE(21)
    const width = (bits & 0x3fff) + 1
    const height = ((bits >> 14) & 0x3fff) + 1
    return width > 0 && height > 0 ? { width, height } : undefined
  }
  return undefined
}

/** 从文件头解析图片宽高；无法识别时返回 undefined（不影响读图）。 */
export function imageDimensions(
  data: Buffer,
  mediaType: ImageMediaType,
): { width: number; height: number } | undefined {
  switch (mediaType) {
    case 'image/png':
      return pngDimensions(data)
    case 'image/gif':
      return gifDimensions(data)
    case 'image/jpeg':
      return jpegDimensions(data)
    case 'image/webp':
      return webpDimensions(data)
  }
}

function declaredMediaType(path: string): ImageMediaType | undefined {
  const lower = path.toLowerCase()
  for (const [extension, mediaType] of Object.entries(IMAGE_EXTENSIONS)) {
    if (lower.endsWith(extension)) return mediaType
  }
  return undefined
}

export const readImageTool: ToolDefinition = {
  name: 'read_image',
  description:
    '读取本地图片文件（PNG/JPEG/WebP/GIF），把图片本身附在工具结果中返回给支持视觉输入的模型，' +
    '并附带路径、格式、宽高与字节数。用于查看截图、UI、图表、图片素材等；' +
    '不要为了看图片而用 run_cmd 安装图片库或生成缩略图。图片超过 5MB 会被拒绝（不做自动缩放）。',
  category: 'fs',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: '相对于工作目录的图片路径' },
    },
    required: ['path'],
    additionalProperties: false,
  },
  paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
  promptSections: [
    {
      name: 'tool:read_image',
      order: PROMPT_ORDERS.TOOL_READ_IMAGE,
      text: (ctx) => {
        if (!ctx.tools.includes('read_image')) return ''
        return (
          '需要查看本地图片（截图、UI、图表、图片素材）时用 read_image（支持 PNG/JPEG/WebP/GIF），' +
          '它会返回图片本身与尺寸信息；不要用 run_cmd 安装图片库或生成缩略图。' +
          '读图需要当前模型支持视觉输入。'
        )
      },
    },
  ],
  isConcurrencySafe: () => true,
  async execute(args, ctx) {
    const path = stringArg(args, 'path')
    const abs = resolve(ctx.cwd, path)
    let info: Awaited<ReturnType<typeof stat>>
    try {
      info = await stat(abs)
    } catch {
      throw new ToolFailure('ENOENT', `read_image: ${path} 不存在`, 'FileNotFoundError')
    }
    if (!info.isFile()) {
      throw new ToolFailure('EISDIR', `read_image: ${path} 不是普通文件`, 'IsDirectoryError')
    }
    if (info.size === 0) {
      throw new ToolFailure('IMAGE_UNSUPPORTED_FORMAT', `read_image: ${path} 是空文件`, 'ImageFormatError')
    }
    if (info.size > MAX_IMAGE_BYTES) {
      throw new ToolFailure(
        'IMAGE_TOO_LARGE',
        `read_image: ${path} 有 ${info.size} 字节，超过 ${MAX_IMAGE_BYTES} 字节上限；请先缩小图片后重试。`,
        'ImageTooLargeError',
      )
    }
    const buffer = await readFile(abs)
    const mediaType = sniffImageMediaType(buffer)
    if (mediaType === undefined) {
      const declared = declaredMediaType(path)
      const supported = declared === undefined
        ? '仅支持 PNG/JPEG/WebP/GIF'
        : `文件扩展名声明为 ${declared}，但内容不是有效图片`
      throw new ToolFailure(
        'IMAGE_UNSUPPORTED_FORMAT',
        `read_image: ${path} 无法识别为受支持的图片（${supported}）。`,
        'ImageFormatError',
      )
    }
    const dimensions = imageDimensions(buffer, mediaType)
    const image: ImagePart = {
      mediaType,
      dataBase64: buffer.toString('base64'),
      name: path,
      bytes: buffer.length,
      ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
    }
    ctx.observations.record({ path: abs, exists: true, mtimeMs: info.mtimeMs, size: info.size })

    const sizeText = dimensions === undefined ? '' : `${dimensions.width}x${dimensions.height} px, `
    const content = [
      `<path>${path}</path>`,
      '<type>image</type>',
      '<content>',
      `${mediaType} image, ${sizeText}${buffer.length} bytes`,
      '</content>',
    ].join('\n')
    return {
      content,
      images: [image],
      metadata: {
        path,
        mediaType,
        bytes: buffer.length,
        ...(dimensions === undefined ? {} : { width: dimensions.width, height: dimensions.height }),
      },
    }
  },
}
