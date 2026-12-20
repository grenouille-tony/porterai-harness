/**
 * CLI · auth：API key 的存取
 *
 * 优先级：环境变量 > `~/.porterai/credentials.json` > 配置文件。
 * 写凭据文件而不是项目配置：项目会被提交，凭据不会。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { credentialsPath, loadConfig, maskSecret, saveCredential } from '../../core/config.js'
import type { CliOptions } from '../args.js'
import { buildConfigFlags, printError } from '../context.js'
import { ui } from '../ui.js'

export async function commandAuth(options: CliOptions): Promise<number> {
  const loaded = loadConfig({
    ...(options.workspace === undefined ? {} : { cwd: options.workspace }),
    flags: buildConfigFlags(options),
  })
  const config = loaded.config
  const action = options.positionals[0] ?? 'status'
  try {
    if (action === 'set') {
      let key = options.positionals[1]
      if (key === undefined) {
        const rl = createInterface({ input: process.stdin, output: process.stdout })
        try {
          key = (await rl.question(`输入 ${config.provider} 的 API key（可见输入，注意周围的人）：`)).trim()
        } finally {
          rl.close()
        }
      }
      if (key === undefined || key === '') {
        console.error('key 不能为空')
        return 1
      }
      const path = saveCredential(config.provider, key)
      console.log(`${ui.green('✓')} 已保存 ${config.provider} 的凭据：${path}`)
      console.log(ui.dim(`  ${maskSecret(key)} · 文件权限已设为仅当前用户可读写（Windows 由 ACL 控制）`))
      return 0
    }
    if (action === 'clear') {
      const path = credentialsPath()
      if (existsSync(path)) {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>
        delete parsed[config.provider]
        writeFileSync(path, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
        console.log(`${ui.green('✓')} 已移除 ${config.provider} 的本地凭据`)
      } else {
        console.log('没有本地凭据文件')
      }
      return 0
    }
    if (action === 'status') {
      const envValue = process.env[config.apiKeyEnv] ?? process.env.PORTERAI_API_KEY
      console.log(`provider   ${config.provider}`)
      console.log(`env        ${config.apiKeyEnv}=${envValue === undefined ? ui.dim('（未设置）') : maskSecret(envValue)}`)
      console.log(`key in use ${maskSecret(config.apiKey)}`)
      console.log(`file       ${existsSync(credentialsPath()) ? credentialsPath() : ui.dim('（无）')}`)
      console.log(ui.dim('\n设置：porterai auth set    清除：porterai auth clear'))
      return 0
    }
    console.error(`未知子命令 auth ${action}（可用：set / status / clear）`)
    return 1
  } catch (error) {
    printError(error)
    return 1
  }
}
