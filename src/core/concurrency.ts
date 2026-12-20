/**
 * PorterAI Harness · 有界并发
 *
 * 工具不是都能并发的：两个 `read_file` 可以同时跑；两个 `write_file` 同时跑会互相覆盖。
 * 规则：**只有明确声明并发安全（isConcurrencySafe === true）的调用才进并行组**，
 * 未声明一律独占——宁慢不乱。
 *
 * 实现是"分组屏障"：连续的并发安全调用一组（组内最多 N 个），独占调用自成一组。
 * 好处是结果顺序天然等于调用顺序，日志不必回溯重排。
 */

export function planGroups(safe: readonly boolean[], limit: number): number[][] {
  const groups: number[][] = []
  let index = 0
  const max = Math.max(1, limit)
  while (index < safe.length) {
    if (safe[index] !== true) {
      groups.push([index])
      index += 1
      continue
    }
    const group: number[] = []
    while (index < safe.length && safe[index] === true && group.length < max) {
      group.push(index)
      index += 1
    }
    groups.push(group)
  }
  return groups
}

/** 组与组串行、组内并发；返回数组与输入索引一一对应。 */
export async function runGroups<T>(
  groups: readonly (readonly number[])[],
  total: number,
  run: (index: number) => Promise<T>,
): Promise<T[]> {
  const results = new Array<T>(total)
  for (const group of groups) {
    const settled = await Promise.all(group.map(async (index) => ({ index, value: await run(index) })))
    for (const item of settled) results[item.index] = item.value
  }
  return results
}

/** 简单信号量：限制子代理/后台任务的并发数。 */
export class Semaphore {
  private active = 0
  private readonly queue: Array<() => void> = []
  private readonly limit: number

  constructor(limit: number) {
    this.limit = Math.max(1, limit)
  }

  get running(): number {
    return this.active
  }

  async acquire(): Promise<() => void> {
    if (this.active < this.limit) {
      this.active += 1
      return () => this.release()
    }
    await new Promise<void>((resolve) => this.queue.push(resolve))
    this.active += 1
    return () => this.release()
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1)
    const next = this.queue.shift()
    if (next !== undefined) next()
  }
}
