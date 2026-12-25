/**
 * PorterAI Harness · 策略（挂在流水线钩子上）
 *
 * 三条原则：
 *   1. 策略只读 `exec`，不改调用参数——要改就走 post-execute 换结果；
 *   2. 策略之间靠 `next()` 串起来，**不调用就等于短路**；
 *   3. 策略自己不知道工具怎么实现，只知道"这次调用想干什么"。
 *
 * 内置四条：沙箱路径、危险命令、密钥外泄、严格审批。大输出落盘是 post 策略。
 */

import { redactValue } from './redact.js'
import { checkPath, type SandboxMode } from './sandbox.js'
import { spillText } from './spill.js'
import {
  TOOL_ERRORS,
  type PreDecision,
  type PostHook,
  type PreHook,
} from '../core/pipeline.js'
import type { ApprovalMode } from '../core/config.js'

export function sandboxPolicy(mode: SandboxMode, cwd: string): PreHook {
  return async (exec, next) => {
    let pending: PreDecision | undefined
    const ask = (reason: string): PreDecision => ({
      kind: 'ask',
      code: TOOL_ERRORS.APPROVAL_REQUIRED,
      reason: `${reason} 批准后仅对当前这一次调用有效，不会修改会话沙箱。`,
    })
    const commandTool = exec.tool.name === 'run_cmd' || exec.tool.name === 'bg_task'
    const requestedMode = commandTool && typeof exec.args.sandbox_permissions === 'string'
      ? exec.args.sandbox_permissions
      : undefined
    if (requestedMode !== undefined) {
      if (requestedMode !== 'read-only' && requestedMode !== 'workspace-write' && requestedMode !== 'danger-full-access') {
        return {
          kind: 'deny',
          code: TOOL_ERRORS.INVALID_ARGS,
          reason: `未知 sandbox_permissions：${requestedMode}。可选值：read-only / workspace-write / danger-full-access。`,
        }
      }
      const rank = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 } as const
      if (rank[requestedMode] < rank[mode]) {
        return {
          kind: 'deny',
          code: TOOL_ERRORS.INVALID_ARGS,
          reason: `本次命令请求的 sandbox_permissions=${requestedMode} 比当前沙箱 ${mode} 更窄；PorterAI 不支持在单次命令中缩小沙箱。`,
        }
      }
      if (rank[requestedMode] > rank[mode]) {
        const justification = String(exec.args.justification ?? '').trim()
        if (justification === '') {
          return {
            kind: 'deny',
            code: TOOL_ERRORS.INVALID_ARGS,
            reason: '提升 sandbox_permissions 必须同时提供非空的 justification。',
          }
        }
        pending = ask(`本次命令请求将沙箱提升到 ${requestedMode}：${justification}`)
      }
    }
    // 命令类工具没有静态路径可检查，但它们整体被视为"写入"（read-only 下拒绝）。
    if (mode === 'read-only' && exec.tool.mutating === true && (exec.tool.paths?.(exec.args) ?? []).length === 0) {
      pending = ask(
        `当前沙箱模式是 read-only，工具 ${exec.tool.name} 会修改工作区或外部状态。执行它需要一次性授权。`,
      )
    }
    if (pending === undefined) {
      for (const path of exec.tool.paths?.(exec.args) ?? []) {
        const verdict = checkPath(mode, cwd, path, exec.tool.mutating === true)
        if (verdict.ok) continue
        if (verdict.code === 'PROTECTED_PATH') {
          return {
            kind: 'deny',
            code: verdict.code,
            reason: verdict.reason ?? '路径受保护，不能写入',
          }
        }
        pending = ask(verdict.reason ?? `路径被沙箱拒绝：${path}`)
        break
      }
    }
    if (pending === undefined && (exec.tool.name === 'run_cmd' || exec.tool.name === 'bg_task')) {
      const command = String(exec.args.command ?? '')
      const outside = outsideCommandPath(command, cwd)
      if (outside !== undefined) {
        pending = ask(
          `命令引用了工作区外路径 ${outside}。执行它需要一次性授权。`,
        )
      }
    }
    // 先让后面的硬拒绝策略（危险命令 / 密钥等）跑完；只有它们没有 deny/ask 时，
    // 才把沙箱越界交给审批。这样批准一次越界不会绕过命令或密钥硬规则。
    const decision = await next()
    if (decision.kind === 'deny') return decision
    if (pending !== undefined && decision.kind === 'allow') return pending
    return decision
  }
}

/**
 * 保守地找出命令文本里明确写出的工作区外路径。
 * 不是 shell 解析器：无法覆盖变量拼接/动态构造；只用于把显式越界请求改为审批，
 * 不替代危险命令规则或操作系统级隔离。
 */
function outsideCommandPath(command: string, cwd: string): string | undefined {
  const candidates = new Set<string>()
  const scanned = command.replace(
    /(?:^|\s)(?:-Pattern|-Include|-Exclude|-Filter|--pattern|--include|--exclude)\s+(?:"[^"]*"|'[^']*'|[^\s]+)/gi,
    ' ',
  )
  const patterns = [
    /\b[A-Za-z]:[\\/][^\s"'`|&;<>()]*/g,
    /\b\\\\[^\s"'`|&;<>()]+/g,
    /(?:^|[\s"'=])(\.{1,2}(?:[\\/][^\s"'`|&;<>()]*)?)/g,
    /(?:^|[\s"'=])(~[\\/]?[^\s"'`|&;<>()]*)/g,
    /(?:^|[\s"'=])(\/[^\s"'`|&;<>()]*\/[^\s"'`|&;<>()]*)/g,
  ]
  for (const pattern of patterns) {
    for (const match of scanned.matchAll(pattern)) {
      let candidate = match[1] ?? match[0]
      candidate = candidate.replace(/^[\s"'=]+/, '')
      const withoutPunctuation = candidate.replace(/[.,;:]+$/, '')
      if (withoutPunctuation !== '') candidate = withoutPunctuation
      if (candidate !== '' && candidate !== '.') candidates.add(candidate)
    }
  }
  for (const candidate of candidates) {
    if (candidate.startsWith('~')) return candidate
    const verdict = checkPath('workspace-write', cwd, candidate, false)
    if (!verdict.ok && verdict.code === 'SANDBOX_DENIED') return candidate
  }
  return undefined
}

/** 严格模式：所有会改变外部状态的调用都转人工审批。 */
export function approvalPolicy(mode: ApprovalMode): PreHook {
  return async (exec, next) => {
    if (mode !== 'strict') return next()
    if (exec.tool.mutating !== true) return next()
    return {
      kind: 'ask',
      code: TOOL_ERRORS.APPROVAL_REQUIRED,
      reason: `严格审批模式：${exec.tool.name} 会修改工作区或外部状态。`,
    }
  }
}

export interface CommandRules {
  deny: readonly RegExp[]
  ask: readonly RegExp[]
}

export const DEFAULT_COMMAND_RULES: CommandRules = {
  deny: [
    // POSIX 递归删除根/家目录
    /\brm\s+(-[A-Za-z]*[rf][A-Za-z]*\s+)+(\/|~)/i,
    /\bmkfs(\.\w+)?\b/i,
    /\bdd\s+if=.*of=\/dev\//i,
    /:\(\)\s*\{\s*:\|:&\s*\};:/,
    // Windows 破坏性操作
    /format\s+[a-z]:/i,
    /\bRemove-Item\b[^\n]*-Recurse[^\n]*(C:\\|\$env:SystemDrive)/i,
    /\brmdir\s+\/s\s+\/q\s+[a-z]:\\/i,
    /\bdiskpart\b/i,
    /\bshutdown\b/i,
    /\bStop-Computer\b/i,
  ],
  ask: [
    /\bgit\s+push\b/i,
    /\bgit\s+reset\s+--hard\b/i,
    /\bgit\s+clean\b[^\n]*-[a-z]*f/i,
    /\bnpm\s+publish\b/i,
    /\b(pip|pip3)\s+install\b/i,
    /\bwinget\s+install\b/i,
    /\bchoco\s+install\b/i,
    /\bsudo\b/i,
    /\bSet-ExecutionPolicy\b/i,
    /\bcurl\b[^\n]*\|\s*(ba)?sh\b/i,
    /\b(Invoke-WebRequest|iwr|curl)\b[^\n]*\|\s*(iex|Invoke-Expression)/i,
  ],
}

/** 按命令内容做"硬拒绝 + 转审批"。只对执行类工具生效。 */
export function commandPolicy(rules: CommandRules = DEFAULT_COMMAND_RULES): PreHook {
  return async (exec, next) => {
    if (exec.tool.name !== 'run_cmd' && exec.tool.name !== 'bg_task') return next()
    const command = String(exec.args.command ?? '')
    for (const rule of rules.deny) {
      if (rule.test(command)) {
        return {
          kind: 'deny',
          code: TOOL_ERRORS.DENIED_BY_POLICY,
          reason: `命令命中禁止规则（${rule.source}），已拒绝：${redactValue(command)}`,
        }
      }
    }
    for (const rule of rules.ask) {
      if (rule.test(command)) {
        return {
          kind: 'ask',
          code: TOOL_ERRORS.APPROVAL_REQUIRED,
          reason: `命令需要人工批准（命中 ${rule.source}）：${redactValue(command)}`,
        }
      }
    }
    return next()
  }
}

/**
 * 密钥外泄防线：工具参数里出现真实凭据形状的字符串就拒绝。
 * 注意这是"最后一道"，不是唯一一道：日志与配置输出也会脱敏。
 */
export function secretPolicy(): PreHook {
  return async (exec, next) => {
    const serialized = JSON.stringify(exec.args)
    const patterns = [
      /\bsk-[A-Za-z0-9_-]{16,}\b/,
      /\bsk-ant-[A-Za-z0-9_-]{16,}\b/,
      /\bghp_[A-Za-z0-9]{20,}\b/,
      /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
      /\bAKIA[0-9A-Z]{16}\b/,
      /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/,
    ]
    for (const pattern of patterns) {
      const hit = pattern.exec(serialized)
      if (hit !== null) {
        return {
          kind: 'deny',
          code: 'DENIED_BY_POLICY',
          reason:
            `参数里出现疑似真实凭据（${hit[0].slice(0, 6)}…），已拒绝。` +
            '请改用占位符（例如 sk-...），不要把真实密钥交给工具或写进文件。',
        }
      }
    }
    return next()
  }
}

export interface SpillPolicyOptions {
  cwd: string
  dir: string
  maxChars: number
  previewChars?: number
}

/**
 * 大输出落盘。返回 accept 后**不再调用 next()**：内容已被替换，
 * 后续 post 钩子看到的不是原文。这个短路是刻意的，写清楚比"悄悄排最后"安全。
 */
export function spillPolicy(options: SpillPolicyOptions): PostHook {
  return async (exec, outcome, next) => {
    if (outcome.isError || outcome.content.length <= options.maxChars) return next()
    const preview = outcome.content.slice(0, options.previewChars ?? 1_500)
    const fullOutputPath = typeof outcome.metadata?.fullOutputPath === 'string'
      ? outcome.metadata.fullOutputPath
      : undefined
    const ref = spillText({
      cwd: options.cwd,
      dir: options.dir,
      sessionId: exec.sessionId,
      callId: exec.call.id,
      text: outcome.content,
    })
    return {
      kind: 'accept',
      content:
        `[输出过大，已落盘] 原始 ${ref.bytes} 字节（${outcome.content.length} 字符），超过阈值 ${options.maxChars}。\n` +
        `${ref.hint}\n` +
        `${fullOutputPath === undefined ? '' : `完整原始输出：${fullOutputPath}\n`}` +
        `\n—— 以下为前 ${preview.length} 字符 ——\n${preview}`,
    }
  }
}
