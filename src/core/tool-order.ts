/**
 * PorterAI Harness · 模型可见工具顺序
 *
 * 工具注册顺序只是插件加载产物，不能直接当成模型可见顺序：它既可能在重启/连接变化后漂移，
 * 也会让相同工具集的前缀缓存无法复用。这里采用与 DSH 相同的规则：
 *   - 未配置 toolOrder 时按工具名代码单元字典序排序；
 *   - 配置 toolOrder 时按列出的顺序，未列出的工具在 '<unlisted-tools>' 位置按名称排序。
 */

import { HarnessError } from './errors.js'

/** 未列出工具的插入位置；与 DSH 的保留标记保持一致。 */
export const TOOL_ORDER_REST = '<unlisted-tools>'

/** 工具名的最小结构，方便直接复用 ToolDefinition / ToolSpec。 */
export interface NamedTool {
  name: string
}

/** 校验 toolOrder 的数组形状、重复项和 rest 标记；未注册名称在组装请求时再校验。 */
export function validateToolOrder(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || name.trim() === '')) {
    throw new HarnessError('CONFIG_INVALID', 'toolOrder 必须是工具名数组')
  }
  const seen = new Set<string>()
  for (const name of value) {
    if (seen.has(name)) throw new HarnessError('CONFIG_INVALID', `toolOrder 重复列出 "${name}"`)
    seen.add(name)
  }
  if (!seen.has(TOOL_ORDER_REST)) {
    throw new HarnessError(
      'CONFIG_INVALID',
      `toolOrder 必须包含 "${TOOL_ORDER_REST}" 以放置未列出的工具`,
    )
  }
  return [...value]
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * 规范化模型可见工具顺序。
 *
 * `knownNames` 是当前会话可能出现的工具名全集；列出的名称可以暂时不可见（例如子代理里没有
 * 多智能体工具），但不能是未知名称。不传时按当前 tools 校验。
 */
export function orderTools<T extends NamedTool>(
  tools: readonly T[],
  toolOrder: readonly string[] | undefined,
  knownNames?: ReadonlySet<string>,
): T[] {
  const normalized = validateToolOrder(toolOrder)
  if (normalized === undefined) {
    return [...tools].sort((a, b) => compareNames(a.name, b.name))
  }
  const known = knownNames ?? new Set(tools.map((tool) => tool.name))
  const unknown = normalized.filter((name) => name !== TOOL_ORDER_REST && !known.has(name))
  if (unknown.length > 0) {
    throw new HarnessError(
      'CONFIG_INVALID',
      `toolOrder 列出了未注册的工具：${unknown.map((name) => `"${name}"`).join(', ')}`,
    )
  }
  const listed = new Set(normalized)
  const rest = tools.filter((tool) => !listed.has(tool.name)).sort((a, b) => compareNames(a.name, b.name))
  return normalized.flatMap((name) =>
    name === TOOL_ORDER_REST ? rest : tools.filter((tool) => tool.name === name),
  )
}
