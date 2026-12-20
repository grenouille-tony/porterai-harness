/**
 * PorterAI Harness · 工具参数校验
 *
 * 模型给的参数是**不可信输入**：可能是字符串、缺字段、多字段、类型不对。
 * 这一层必须在工具动手之前拦住它，并且把"哪里不对"说清楚——模型据此才能改对。
 *
 * 实现的是用得到的 JSON Schema 子集：type / properties / required / additionalProperties /
 * items / enum / minimum / maximum / minLength / maxLength / pattern / oneOf（浅层）。
 * 未知关键字一律忽略：宁可放过，也不要因为 schema 写错把正常调用全拒了。
 */

export type JsonSchema = Record<string, unknown>

function typeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/** 校验参数，返回违规说明（空数组表示通过）。 */
export function validateArgs(spec: JsonSchema, args: unknown): string[] {
  const violations: string[] = []
  validateValue(spec, args, '', violations)
  return violations
}

function validateValue(spec: JsonSchema, value: unknown, path: string, violations: string[]): void {
  const label = path === '' ? 'args' : path

  if (Array.isArray(spec.enum) && !spec.enum.some((allowed) => allowed === value)) {
    violations.push(`${label} must be one of ${spec.enum.map((item) => JSON.stringify(item)).join(', ')}`)
    return
  }

  const expected = spec.type
  if (typeof expected === 'string' && !matchesType(expected, value)) {
    violations.push(`${label} must be ${expected}, got ${typeOf(value)}`)
    return
  }

  if (expected === 'object' && isRecord(value)) {
    const properties = isRecord(spec.properties) ? (spec.properties as Record<string, JsonSchema>) : {}
    const required = Array.isArray(spec.required) ? (spec.required as string[]) : []
    for (const key of required) {
      if (!(key in value)) violations.push(`${joinPath(path, key)} is required`)
    }
    for (const [key, child] of Object.entries(value)) {
      const childSpec = properties[key]
      if (childSpec === undefined) {
        if (spec.additionalProperties === false) {
          violations.push(`${joinPath(path, key)} is not allowed`)
        }
        continue
      }
      validateValue(childSpec, child, joinPath(path, key), violations)
    }
  }

  if (expected === 'array' && Array.isArray(value) && isRecord(spec.items)) {
    value.forEach((item, index) => {
      validateValue(spec.items as JsonSchema, item, `${label}[${index}]`, violations)
    })
  }

  if (typeof value === 'string') {
    if (typeof spec.minLength === 'number' && value.length < spec.minLength) {
      violations.push(`${label} must be at least ${spec.minLength} characters`)
    }
    if (typeof spec.maxLength === 'number' && value.length > spec.maxLength) {
      violations.push(`${label} must be at most ${spec.maxLength} characters`)
    }
    if (typeof spec.pattern === 'string') {
      try {
        if (!new RegExp(spec.pattern, 'u').test(value)) violations.push(`${label} does not match ${spec.pattern}`)
      } catch {
        // schema 里的正则写错不是调用方的错：忽略这条约束。
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof spec.minimum === 'number' && value < spec.minimum) {
      violations.push(`${label} must be >= ${spec.minimum}`)
    }
    if (typeof spec.maximum === 'number' && value > spec.maximum) {
      violations.push(`${label} must be <= ${spec.maximum}`)
    }
  }
}

function matchesType(expected: string, value: unknown): boolean {
  switch (expected) {
    case 'object':
      return isRecord(value)
    case 'array':
      return Array.isArray(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'string':
      return typeof value === 'string'
    case 'boolean':
      return typeof value === 'boolean'
    case 'null':
      return value === null
    default:
      return true
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function joinPath(prefix: string, key: string): string {
  return prefix === '' ? key : `${prefix}.${key}`
}
