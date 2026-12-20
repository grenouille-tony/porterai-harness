/**
 * PorterAI Harness · 技能（skills）
 *
 * 一个技能 = 一个目录 + 一个带 frontmatter 的 `SKILL.md`。提示词里只放
 * **名字 + 一句话描述**（几十个技能也就几百 token）；模型需要时再调 `skill` 工具取正文。
 * 这叫渐进披露（progressive disclosure）。
 *
 * 为什么值得单独一层：技能是"知识"，不是"代码"。加一个技能不用改任何代码。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

export interface SkillSummary {
  name: string
  description: string
  /** SKILL.md 的绝对路径 */
  path: string
  /** 技能目录，正文里的相对路径以它为根 */
  dir: string
}

export interface DiscoverSkillsResult {
  skills: SkillSummary[]
  warnings: string[]
}

interface Frontmatter {
  name?: string
  description?: string
}

function parseFrontmatter(text: string): { meta: Frontmatter; body: string } {
  const normalized = text.replace(/^\uFEFF/, '')
  if (!normalized.startsWith('---')) return { meta: {}, body: normalized }
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(normalized)
  if (match === null) return { meta: {}, body: normalized }
  const head = match[1] ?? ''
  const body = normalized.slice(match[0].length).replace(/^\r?\n/, '')
  const meta: Frontmatter = {}
  const lines = head.split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    const keyMatch = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
    if (keyMatch === null) continue
    const [, key, rawValue = ''] = keyMatch
    if (key === undefined) continue
    let value = rawValue.trim()
    // 支持 YAML 的 `|` / `>` 多行值（技能描述经常写长）
    if (value === '|' || value === '>') {
      const collected: string[] = []
      while (index + 1 < lines.length) {
        const next = lines[index + 1] ?? ''
        if (next.trim() !== '' && !/^\s/.test(next)) break
        collected.push(next.replace(/^\s{2}/, ''))
        index += 1
      }
      value = collected.join('\n').trim()
    }
    value = value.replace(/^["']|["']$/g, '')
    if (key === 'name' && value !== '') meta.name = value
    if (key === 'description' && value !== '') meta.description = value
  }
  return { meta, body }
}

/** 扫描技能目录：递归最多 4 层，找 `SKILL.md`。 */
export function discoverSkills(dirs: readonly string[]): DiscoverSkillsResult {
  const skills: SkillSummary[] = []
  const warnings: string[] = []
  const seen = new Set<string>()

  const scan = (dir: string, depth: number): void => {
    if (depth > 4 || !existsSync(dir)) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        scan(path, depth + 1)
        continue
      }
      if (entry.name !== 'SKILL.md' || !entry.isFile()) continue
      const skillDir = dirname(path)
      let meta: Frontmatter
      let body: string
      try {
        const text = readFileSync(path, 'utf8')
        const parsed = parseFrontmatter(text)
        meta = parsed.meta
        body = parsed.body
      } catch (error) {
        warnings.push(`无法读取技能 ${path}: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      const name = (meta.name ?? basename(skillDir)).trim()
      if (name === '') {
        warnings.push(`技能缺少名字，已跳过：${path}`)
        continue
      }
      if (seen.has(name)) {
        warnings.push(`技能重名 "${name}"，已保留第一个：${path}`)
        continue
      }
      const firstLine = body.split(/\r?\n/).find((line) => line.trim() !== '')?.trim() ?? ''
      const description = (meta.description ?? firstLine).replace(/\s+/g, ' ').slice(0, 300)
      seen.add(name)
      skills.push({
        name,
        description: description === '' ? '（无描述）' : description,
        path,
        dir: skillDir,
      })
    }
  }

  for (const dir of dirs) scan(dir, 0)
  return { skills: skills.sort((a, b) => a.name.localeCompare(b.name)), warnings }
}

/** 取完整正文（去掉 frontmatter），限制大小防止一个技能撑爆上下文。 */
export function loadSkillBody(skill: SkillSummary): string {
  const text = readFileSync(skill.path, 'utf8')
  const body = parseFrontmatter(text).body.trim()
  return body.length > 100_000 ? `${body.slice(0, 100_000)}\n…（技能正文已截断）` : body
}

/** 技能目录的稳定显示名（相对工作区更短，但这里不依赖 cwd）。 */
export function skillLabel(skill: SkillSummary): string {
  return skill.name
}
