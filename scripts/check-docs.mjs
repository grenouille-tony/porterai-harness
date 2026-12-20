/**
 * 文档链接检查：确保 README / docs 里的相对链接都指向真实文件。
 * 在 CI 里跑，防止"文档越写越对不上代码"。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  'README.md',
  'README.en.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'CODE_OF_CONDUCT.md',
  'CHANGELOG.md',
  'examples/README.md',
]
for (const entry of readdirSync(join(root, 'docs'))) {
  if (entry.endsWith('.md')) files.push(join('docs', entry))
}

const missing = []
let checked = 0

for (const relative of files) {
  const path = join(root, relative)
  if (!existsSync(path)) {
    missing.push(`${relative}: 文件不存在`)
    continue
  }
  const text = readFileSync(path, 'utf8')
  const links = [...text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map((match) => match[1])
  const images = [...text.matchAll(/<img[^>]+src="([^"]+)"/g)].map((match) => match[1])
  for (const raw of [...links, ...images]) {
    const target = raw.trim()
    if (
      target === '' ||
      target.startsWith('#') ||
      /^(https?:|mailto:|tel:|data:)/i.test(target)
    ) {
      continue
    }
    checked += 1
    const clean = target.split('#')[0].split('?')[0]
    const absolute = resolve(dirname(path), clean)
    if (!existsSync(absolute)) {
      missing.push(`${relative} -> ${target}`)
      continue
    }
    // 目录链接必须真的存在（existsSync 已覆盖），文件链接不校验大小写（Windows 下会放过）。
    try {
      if (!statSync(absolute).isFile() && !statSync(absolute).isDirectory()) {
        missing.push(`${relative} -> ${target}（不是文件/目录）`)
      }
    } catch {
      missing.push(`${relative} -> ${target}（无法读取）`)
    }
  }
}

if (missing.length > 0) {
  console.error(`发现 ${missing.length} 个失效链接（检查了 ${checked} 个）：`)
  for (const item of missing) console.error(`  - ${item}`)
  process.exit(1)
}
console.log(`文档链接检查通过：${files.length} 个文件，${checked} 个相对链接。`)
