/**
 * PorterAI Harness · 观测登记（写前必读）
 *
 * 规则比"写之前必须读过"多一点，都是真实系统需要的：
 *   - 没读过就改 → `FS_NOT_OBSERVED`，告诉模型"先读再重试"；
 *   - 读过之后文件又变了（mtime/大小不同）→ `FS_STALE_VERSION`，要求重读；
 *   - 读一个不存在的路径 = 确认它不存在，于是随后的写入是"受保护的创建"，
 *     不会覆盖别人刚建出来的同名文件。
 *
 * 观测是**运行时状态**，不是会话状态：恢复会话后观测为空，必须重新读——
 * 因为重启期间文件可能已经变了。
 */

export interface Observation {
  path: string
  exists: boolean
  mtimeMs: number
  size: number
}

export type ObservationVerdict =
  | { ok: true }
  | { ok: false; code: 'FS_NOT_OBSERVED' | 'FS_STALE_VERSION'; reason: string }

export class Observations {
  private readonly seen = new Map<string, Observation>()

  record(observation: Observation): void {
    this.seen.set(observation.path, observation)
  }

  get(path: string): Observation | undefined {
    return this.seen.get(path)
  }

  check(path: string, current: { exists: boolean; mtimeMs: number; size: number }): ObservationVerdict {
    const observed = this.seen.get(path)
    if (observed === undefined) {
      return {
        ok: false,
        code: 'FS_NOT_OBSERVED',
        reason:
          `cannot modify "${path}": the file has not been read in this session. ` +
          'Call read_file first (reading a missing path confirms it does not exist), then retry.',
      }
    }
    if (observed.exists !== current.exists) {
      return {
        ok: false,
        code: 'FS_STALE_VERSION',
        reason: `"${path}" changed since it was read (existence differs). Read it again, then retry.`,
      }
    }
    if (observed.exists && (observed.mtimeMs !== current.mtimeMs || observed.size !== current.size)) {
      return {
        ok: false,
        code: 'FS_STALE_VERSION',
        reason: `"${path}" changed since it was read (mtime/size differs). Read it again, then retry.`,
      }
    }
    return { ok: true }
  }

  clear(): void {
    this.seen.clear()
  }
}
