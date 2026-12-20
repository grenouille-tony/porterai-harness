/**
 * 冒烟测试：走真实 CLI 入口（子进程），验证打包后的 dist 与静态资源都能用。
 * 注意用 stdio: 'inherit'：受限沙箱里 pipe 捕获会 EPERM，inherit 不受影响。
 */

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const root = process.cwd()
const cli = join(root, 'dist', 'cli', 'main.js')
if (!existsSync(cli)) {
  console.error('缺少 dist/cli/main.js，先运行 npm run build')
  process.exit(1)
}
for (const asset of ['index.html', 'app.js', 'theme.js', 'styles.css', 'markdown.js', 'favicon.svg']) {
  if (!existsSync(join(root, 'web', asset))) {
    console.error(`缺少前端资源 web/${asset}`)
    process.exit(1)
  }
}

function run(args) {
  console.log(`\n$ porterai ${args.join(' ')}`)
  const result = spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', cwd: root })
  if (result.status !== 0) {
    console.error(`命令失败（exit ${result.status}）`)
    process.exit(result.status ?? 1)
  }
}

run(['--version'])
run(['doctor', '--mock'])
run(['demo', 'tour'])
run(['demo', 'security'])
console.log('\n冒烟测试通过。')
