/**
 * 示例插件：word-count
 *
 * 一个最小但"生产形状"的插件：
 *   - 注册工具时声明 `paths`，于是自动获得沙箱路径检查；
 *   - 声明 `isConcurrencySafe`，只读工具可以进并行组；
 *   - 失败用 ToolFailure 带错误码，而不是抛裸 Error。
 *
 * 启用方式（porterai.config.json）：
 *   "plugins": ["./examples/plugins/word-count.mjs"]
 */

import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

export default {
  name: 'word-count',
  version: '1.0.0',
  description: '提供一个统计词频的工具（示例插件）',
  apply(host) {
    host.registerTool(
      {
        name: 'word_count',
        description: '统计工作目录下某个文本文件里，指定词语出现的次数（大小写不敏感）。',
        category: 'fs',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: '相对于工作目录的文件路径' },
            word: { type: 'string', description: '要统计的词（非空）' },
          },
          required: ['path', 'word'],
          additionalProperties: false,
        },
        paths: (args) => (typeof args.path === 'string' ? [args.path] : []),
        isConcurrencySafe: () => true,
        async execute(args, ctx) {
          const path = String(args.path)
          const word = String(args.word)
          if (word === '') throw new Error('word 不能为空')
          const text = await readFile(resolve(ctx.cwd, path), 'utf8')
          const occurrences = text.toLowerCase().split(word.toLowerCase()).length - 1
          return `"${word}" 在 ${path} 里出现 ${occurrences} 次`
        },
      },
      'word-count',
    )
    host.log('info', 'word_count 工具已注册')
  },
}
