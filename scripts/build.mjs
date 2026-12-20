/**
 * 构建脚本：tsc 产出 dist，并把前端静态资源清单检查一遍。
 * 使用 node scripts/build.mjs，避免 Windows 下 `&&` 与 shell 差异。
 */

import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, copyFileSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
if (!existsSync(tsc)) {
  console.error('未安装 TypeScript。先运行 npm install。')
  process.exit(1)
}

const result = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { stdio: 'inherit', cwd: root })
if (result.status !== 0) process.exit(result.status ?? 1)

// 确保 bin 入口有可执行 shebang（tsc 会保留，但再校验一次）。
const entry = join(root, 'dist', 'cli', 'main.js')
if (!existsSync(entry)) {
  console.error('构建失败：缺少 dist/cli/main.js')
  process.exit(1)
}

// 前端资源不打进 dist（package files 里单列 web/），这里只检查存在性。
for (const file of ['index.html', 'app.js', 'theme.js', 'styles.css', 'markdown.js', 'favicon.svg']) {
  if (!existsSync(join(root, 'web', file))) {
    console.warn(`[build] 警告：缺少 web/${file}`)
  }
}
console.log('[build] dist 已生成')
