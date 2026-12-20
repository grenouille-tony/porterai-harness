/**
 * PorterAI Harness · 待办板
 *
 * 计划是"运行时状态"，但**计划的变化要能被 UI 与审计看到**，所以每当版本变化，
 * 循环会写一条 `todo/updated` 事件。工具只改板子，不需要知道日志格式。
 */

import type { TodoItem, TodoStatus } from './events.js'

const VALID: ReadonlySet<TodoStatus> = new Set(['pending', 'in_progress', 'completed'])

export class TodoBoard {
  private items: TodoItem[] = []
  private revision = 0

  get version(): number {
    return this.revision
  }

  list(): TodoItem[] {
    return this.items.map((item) => ({ ...item }))
  }

  /** 校验并替换整块计划；返回规范化后的列表。 */
  set(raw: unknown): TodoItem[] {
    if (!Array.isArray(raw)) throw new Error('todos 必须是数组')
    const normalized: TodoItem[] = raw.map((entry, index) => {
      if (typeof entry !== 'object' || entry === null) throw new Error(`todos[${index}] 必须是对象`)
      const record = entry as Record<string, unknown>
      const content = String(record.content ?? '').trim()
      if (content === '') throw new Error(`todos[${index}].content 不能为空`)
      const status = String(record.status ?? 'pending') as TodoStatus
      if (!VALID.has(status)) {
        throw new Error(`todos[${index}].status 必须是 pending|in_progress|completed`)
      }
      const id = String(record.id ?? `t${index + 1}`)
      return { id, content, status }
    })
    if (normalized.length > 50) throw new Error('todos 最多 50 项')
    this.items = normalized
    this.revision += 1
    return this.list()
  }

  clear(): void {
    this.items = []
    this.revision += 1
  }
}
