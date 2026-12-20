/**
 * PorterAI Harness · 沙箱边界
 *
 * 三种模式：
 *   read-only          只能读工作目录，任何写入都被拒绝
 *   workspace-write    默认；只能读写工作目录，且不能改 `.git` / `.porterai`
 *   danger-full-access 不做路径限制（仍受审批与命令规则约束）
 *
 * 三个实现要点：
 *   1. **按解析后的绝对路径判断**，不是字符串前缀（`..`、符号链接都要先解析）；
 *   2. **写保护目录**（`.git`、`.porterai`）单独拦截，避免模型改坏仓库或会话日志；
 *   3. 拒绝时给出**可执行的下一步**，而不是一句 "denied"。
 */

import { basename, isAbsolute, relative, resolve } from 'node:path'
import { existsSync, realpathSync } from 'node:fs'

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

export function parseSandboxMode(raw: string | undefined): SandboxMode {
  if (raw === 'workspace-write' || raw === 'danger-full-access' || raw === 'read-only') return raw
  return 'read-only'
}

export interface PathVerdict {
  ok: boolean
  abs?: string
  code?: 'SANDBOX_DENIED' | 'PROTECTED_PATH'
  reason?: string
}

const WRITE_PROTECTED = ['.git', '.porterai'] as const

/** 找到最近的已存在祖先并解析成真实路径，用来识别符号链接/junction 逃逸。 */
function realpathOfNearest(path: string): string | undefined {
  let current = resolve(path)
  const suffix: string[] = []
  for (let depth = 0; depth < 64; depth += 1) {
    if (existsSync(current)) {
      try {
        // Windows 上 junction 只有 realpathSync.native 会解析；普通 realpathSync 会原样返回。
        const real = realpathSync.native(current)
        return suffix.length === 0 ? real : resolve(real, ...suffix.reverse())
      } catch {
        return undefined
      }
    }
    const parent = resolve(current, '..')
    if (parent === current) return undefined
    suffix.push(basename(current))
    current = parent
  }
  return undefined
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function realRoot(cwd: string): string {
  try {
    return realpathSync.native(cwd)
  } catch {
    return resolve(cwd)
  }
}

/**
 * 判断一次操作能否碰某个路径。
 * @param mode   当前会话沙箱模式
 * @param cwd    会话工作目录（workspace-write 的根）
 * @param path   工具参数里的路径（相对或绝对）
 * @param write  这次操作是否修改磁盘
 */
export function checkPath(mode: SandboxMode, cwd: string, path: string, write: boolean): PathVerdict {
  const abs = resolve(cwd, path)
  if (mode === 'danger-full-access') return { ok: true, abs }

  const root = realRoot(cwd)
  // 目标也可能从短路径（Windows 8.3）、junction 或符号链接进入；
  // 先把"已存在部分"解析为真实路径，再追加尚未创建的后缀，才能和 root 同尺度比较。
  const realTarget = existsSync(abs) && !write
    ? realpathSync.native(abs)
    : (realpathOfNearest(abs) ?? abs)

  if (!isInside(root, realTarget)) {
    return {
      ok: false,
      abs,
      code: 'SANDBOX_DENIED',
      reason:
        `路径 ${path} 在工作目录之外（或通过符号链接指向目录之外）。当前沙箱模式 ${mode} 只允许访问 ${root}。` +
        '请改用工作目录内的路径；确实需要越界时，由部署者切换 sandbox 模式或申请授权。',
    }
  }

  if (write) {
    if (mode === 'read-only') {
      return {
        ok: false,
        abs,
        code: 'SANDBOX_DENIED',
        reason:
          `当前沙箱模式是 read-only，不能写 ${path}。` +
          '请改用只读操作；需要写入时由部署者把 sandbox 改成 workspace-write。',
      }
    }
    const rel = relative(root, realTarget)
    const top = rel.split(/[\\/]/)[0]
    if (top !== undefined && (WRITE_PROTECTED as readonly string[]).includes(top)) {
      return {
        ok: false,
        abs,
        code: 'PROTECTED_PATH',
        reason:
          `${path} 位于受保护目录 ${top}/ 下，PorterAI 不允许模型写入该目录（仓库历史与会话日志必须可信）。` +
          '请写到工作目录的其他位置。',
      }
    }
  }

  return { ok: true, abs }
}

/** 给 doctor / capabilities 用的人类可读描述。 */
export function describeSandbox(mode: SandboxMode): string {
  switch (mode) {
    case 'read-only':
      return 'read-only：只能读工作目录'
    case 'workspace-write':
      return 'workspace-write：可读写工作目录（.git 与 .porterai 除外）'
    case 'danger-full-access':
      return 'danger-full-access：无路径限制（谨慎使用）'
  }
}
