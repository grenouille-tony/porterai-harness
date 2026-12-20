/**
 * CLI · init：把一个目录变成 PorterAI 工作区
 *
 * 生成：porterai.config.json、PORTERAI.md、.env.example、skills/example/SKILL.md，
 * 并把 `.porterai/` 与 `.env` 加进 .gitignore。已有文件默认不覆盖（--yes 才覆盖）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { starterConfig } from '../../core/config.js'
import type { CliOptions } from '../args.js'
import { printError } from '../context.js'
import { success, ui, warn } from '../ui.js'

const EXAMPLE_SKILL = `---
name: example
description: 演示技能：一份可复用的代码审查清单（把整个目录复制成 skills/<name>/ 即可新增技能）
---

# 示例技能：代码审查

当用户让你 review 一段代码时：

1. 先用 read_file / grep 看真实实现，不要凭文件名猜。
2. 按四个维度检查：正确性（边界/错误路径）、安全（注入/路径/密钥）、可维护性（命名/重复/复杂度）、
   可测试性（有没有可断言的接口）。
3. 每条结论给出 \`path:line\` 证据；没有证据的猜测标注"未验证"。
4. 按严重程度排序：阻断 / 应该修 / 建议。
5. 最后给一个最小修复建议（能直接落地的 diff 或伪代码）。
`

const PROJECT_DOC = `# 项目说明（给 PorterAI 的 README）

> 这个文件会在每个会话被自动加载进系统提示词。写团队约定、构建命令、禁区。

## 项目是什么

（一句话说明）

## 构建与测试

- 安装：\`npm install\`
- 开发：\`npm run dev\`
- 测试：\`npm test\`

## 约定

- 不要改 \`src/generated/\`（由代码生成）。
- 提交前必须跑测试。
- 文档与代码同一次提交更新。

## 禁区

- 不要读取或提交 \`.env\`、证书、私钥。
- 不要执行数据库迁移（需要人工确认）。
`

const ENV_EXAMPLE = `# PorterAI Harness · 本地密钥（此文件可提交，真实 .env 不要提交）
# DeepSeek: https://platform.deepseek.com/api_keys
DEEPSEEK_API_KEY=sk-...

# 可选：覆盖模型 / 端点
# LLM_MODEL=deepseek-chat
# LLM_BASE_URL=https://api.deepseek.com
`

export async function commandInit(options: CliOptions): Promise<number> {
  try {
    const target = resolve(options.positionals[0] ?? options.workspace ?? process.cwd())
    mkdirSync(target, { recursive: true })
    const overwrite = options.yes
    const created: string[] = []
    const skipped: string[] = []

    const write = (relative: string, content: string): void => {
      const path = join(target, relative)
      if (existsSync(path) && !overwrite) {
        skipped.push(relative)
        return
      }
      mkdirSync(join(path, '..'), { recursive: true })
      writeFileSync(path, content, 'utf8')
      created.push(relative)
    }

    write('porterai.config.json', `${JSON.stringify(starterConfig(), null, 2)}\n`)
    write('PORTERAI.md', PROJECT_DOC)
    write('.env.example', ENV_EXAMPLE)
    write(join('skills', 'example', 'SKILL.md'), EXAMPLE_SKILL)
    mkdirSync(join(target, '.porterai', 'sessions'), { recursive: true })
    mkdirSync(join(target, '.porterai', 'logs'), { recursive: true })

    const gitignore = join(target, '.gitignore')
    if (existsSync(gitignore)) {
      const current = readFileSync(gitignore, 'utf8')
      const additions = ['.porterai/', '.env', 'porterai.config.local.json'].filter((line) => !current.includes(line))
      if (additions.length > 0) {
        appendFileSync(gitignore, `\n# PorterAI Harness\n${additions.join('\n')}\n`, 'utf8')
        created.push('.gitignore（追加条目）')
      }
    } else {
      writeFileSync(gitignore, '# PorterAI Harness\n.porterai/\n.env\nporterai.config.local.json\n', 'utf8')
      created.push('.gitignore')
    }

    console.log(ui.bold(`PorterAI 工作区：${target}`))
    for (const file of created) success(`已创建 ${file}`)
    for (const file of skipped) warn(`已存在，跳过 ${file}（--yes 覆盖）`)
    console.log('\n下一步：')
    console.log(`  1. ${ui.cyan(`cd ${target}`)}`)
    console.log(`  2. 把 API key 写进 ${ui.cyan('.env')}（或运行 porterai auth set）`)
    console.log(`  3. ${ui.cyan('porterai doctor')} 检查环境`)
    console.log(`  4. ${ui.cyan('porterai run "先读一下 PORTERAI.md，然后总结这个项目"')}`)
    console.log(`  5. ${ui.cyan('porterai serve')} 打开 Web UI`)
    return 0
  } catch (error) {
    printError(error)
    return 1
  }
}
