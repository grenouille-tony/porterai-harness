/**
 * PorterAI Harness · 插件系统
 *
 * 插件就是一个导出 `apply(host)` 的模块（本地 .mjs 或 npm 包）。它能做四类贡献：
 *   1. 注册工具；
 *   2. 往 pre/post 流水线加策略（组织自己的合规规则）；
 *   3. 加系统提示词段落；
 *   4. 加技能目录。
 *
 * 为什么策略也算扩展点：安全策略每家公司都不一样，写死在主程序里意味着每换一个部署
 * 就要 fork 一份代码。把策略和工具放在同一个 host 上，扩展就不需要改内核。
 *
 * 纪律：**插件名/路径不认识就加载失败**（不是静默跳过）——配置错误要在大声的地方失败。
 */

import { existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { HarnessError } from '../core/errors.js'
import type { Logger } from '../core/logger.js'
import type { PluginHost, PluginModule } from './registry.js'

export interface LoadedPlugins {
  loaded: string[]
  /** 已加载插件的描述，供 capabilities 展示 */
  descriptions: Array<{ name: string; version?: string; description?: string; spec: string }>
}

export async function loadPlugins(
  specs: readonly string[],
  host: PluginHost,
  logger: Logger,
): Promise<LoadedPlugins> {
  const loaded: LoadedPlugins = { loaded: [], descriptions: [] }
  for (const spec of specs) {
    const module = await importPlugin(spec, host.configDir, logger)
    if (loaded.loaded.includes(module.name)) {
      throw new HarnessError('CONFIG_INVALID', `插件重名: ${module.name}（检查 porterai.config.json 的 plugins）`)
    }
    try {
      await module.apply(host)
    } catch (error) {
      throw new HarnessError(
        'CONFIG_INVALID',
        `插件 "${module.name}" 初始化失败：${error instanceof Error ? error.message : String(error)}`,
        { cause: error, details: { spec } },
      )
    }
    loaded.loaded.push(module.name)
    loaded.descriptions.push({
      name: module.name,
      ...(module.version === undefined ? {} : { version: module.version }),
      ...(module.description === undefined ? {} : { description: module.description }),
      spec,
    })
    logger.info('plugin loaded', { name: module.name, spec })
  }
  return loaded
}

async function importPlugin(spec: string, baseDir: string, logger: Logger): Promise<PluginModule> {
  const location = resolvePluginSpec(spec, baseDir)
  let imported: Record<string, unknown>
  try {
    imported = (await import(location)) as Record<string, unknown>
  } catch (error) {
    throw new HarnessError(
      'CONFIG_INVALID',
      `无法加载插件 "${spec}"（${location}）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
  const candidate =
    (imported.default as PluginModule | undefined) ??
    (imported.plugin as PluginModule | undefined) ??
    (imported as unknown as PluginModule)
  if (typeof candidate !== 'object' || candidate === null || typeof candidate.apply !== 'function') {
    throw new HarnessError(
      'CONFIG_INVALID',
      `插件 "${spec}" 必须导出 { name, apply(host) }（或 default 导出）。`,
    )
  }
  const name = typeof candidate.name === 'string' && candidate.name !== '' ? candidate.name : spec
  logger.debug('plugin resolved', { spec, location, name })
  return {
    name,
    ...(typeof candidate.version === 'string' ? { version: candidate.version } : {}),
    ...(typeof candidate.description === 'string' ? { description: candidate.description } : {}),
    apply: candidate.apply.bind(candidate),
  }
}

/** 相对路径 → 绝对路径；裸包名 → 从工作目录解析（再回退到本进程解析）。 */
function resolvePluginSpec(spec: string, baseDir: string): string {
  const looksLikePath =
    isAbsolute(spec) || spec.startsWith('./') || spec.startsWith('../') || /\.(mjs|cjs|js)$/i.test(spec)
  if (looksLikePath) {
    const abs = resolve(baseDir, spec)
    if (!existsSync(abs)) {
      throw new HarnessError('CONFIG_INVALID', `插件文件不存在：${abs}`)
    }
    if (!statSync(abs).isFile()) {
      throw new HarnessError('CONFIG_INVALID', `插件路径不是文件：${abs}`)
    }
    return pathToFileURL(abs).href
  }
  try {
    const requireFromWorkspace = createRequire(join(baseDir, 'porterai-plugin-host.cjs'))
    const resolved = requireFromWorkspace.resolve(spec)
    return pathToFileURL(resolved).href
  } catch {
    // ESM-only 包没有 require 入口：交给 import() 按包名解析。
    return spec
  }
}
