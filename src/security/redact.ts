/**
 * PorterAI Harness · 脱敏
 *
 * 三类地方必须脱敏，否则开源项目最容易被一张截图卖出事故：
 *   1. 结构化日志（.porterai/logs/*.jsonl）
 *   2. `porterai config` / `doctor` 的输出
 *   3. Web API 返回的配置与工具参数预览
 *
 * 策略：按"键名像密钥"+"值像密钥"双条件匹配；宁可多打几个星号。
 */

const SECRET_KEY_PATTERN = /(api[-_]?key|token|secret|password|passwd|authorization|credential|cookie)/i
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bghp_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
]

export function redactValue(value: string): string {
  let out = value
  for (const pattern of SECRET_VALUE_PATTERNS) out = out.replace(pattern, (match) => `${match.slice(0, 4)}***`)
  return out
}

/** 递归脱敏（数组/对象/字符串）。最大深度 8，防循环引用。 */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 8) return '[depth-limit]'
  if (typeof value === 'string') return redactValue(value)
  if (Array.isArray(value)) return value.map((item) => redact(item, depth + 1))
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SECRET_KEY_PATTERN.test(key) && typeof child === 'string' ? '***' : redact(child, depth + 1)
    }
    return out
  }
  return value
}

/** 从环境变量里挑出"看起来像密钥"的名字，用于 doctor 警告。 */
export function looksLikeSecretName(name: string): boolean {
  return SECRET_KEY_PATTERN.test(name)
}
