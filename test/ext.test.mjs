import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { discoverSkills, loadSkillBody } from '../dist/ext/skills.js'
import { loadPlugins } from '../dist/ext/plugins.js'
import { ToolRegistry } from '../dist/ext/registry.js'
import { connectMcpServer, mcpToolName } from '../dist/ext/mcp/bridge.js'
import { MemoryTransport } from '../dist/ext/mcp/transport.js'
import { attachSampleServer } from '../dist/ext/mcp/sample.js'
import { Logger } from '../dist/core/logger.js'

const logger = new Logger({ dir: '', level: 'error' })

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'porterai-ext-'))
}

test('技能：发现 SKILL.md、解析 frontmatter、加载正文', () => {
  const dir = tempDir()
  try {
    mkdirSync(join(dir, 'skills', 'review'), { recursive: true })
    writeFileSync(
      join(dir, 'skills', 'review', 'SKILL.md'),
      ['---', 'name: review', 'description: 代码审查清单', '---', '', '# 审查', '1. 看真实实现'].join('\n'),
      'utf8',
    )
    const result = discoverSkills([join(dir, 'skills')])
    assert.equal(result.skills.length, 1)
    assert.equal(result.skills[0].name, 'review')
    assert.equal(result.skills[0].description, '代码审查清单')
    assert.match(loadSkillBody(result.skills[0]), /看真实实现/)
    assert.equal(loadSkillBody(result.skills[0]).includes('description:'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('技能：重名与缺描述的容错', () => {
  const dir = tempDir()
  try {
    for (const name of ['a', 'b']) {
      mkdirSync(join(dir, 'skills', name), { recursive: true })
      writeFileSync(
        join(dir, 'skills', name, 'SKILL.md'),
        `---\nname: same\ndescription: from ${name}\n---\nbody\n`,
        'utf8',
      )
    }
    mkdirSync(join(dir, 'skills', 'c'), { recursive: true })
    writeFileSync(join(dir, 'skills', 'c', 'SKILL.md'), '# 没有 frontmatter\n内容\n', 'utf8')
    const result = discoverSkills([join(dir, 'skills')])
    assert.equal(result.skills.filter((skill) => skill.name === 'same').length, 1)
    assert.ok(result.warnings.some((warning) => warning.includes('重名')))
    assert.ok(result.skills.some((skill) => skill.name === 'c'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('插件：加载本地 .mjs，注册工具与提示词段落', async () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, 'plugin.mjs'),
      `
      export default {
        name: 'test-plugin',
        version: '1.0.0',
        description: '测试插件',
        apply(host) {
          host.registerTool({
            name: 'plugin_echo',
            description: 'echo from plugin',
            parameters: { type: 'object', properties: {} },
            execute: async () => 'plugin-ok',
          }, 'test-plugin')
          host.addPromptSection({ name: 'plugin-note', order: 5, text: 'plugin section' })
          host.addSkillDir('plugin-skills')
        },
      }
      `,
      'utf8',
    )
    const registry = new ToolRegistry()
    const promptSections = []
    const skillDirs = []
    const host = {
      configDir: dir,
      workspace: dir,
      tools: registry,
      preHooks: [],
      postHooks: [],
      promptSections,
      skillDirs,
      registerTool: (tool, origin) => registry.register({ tool, source: 'plugin', ...(origin ? { origin } : {}) }),
      addPreHook: (hook) => host.preHooks.push(hook),
      addPostHook: (hook) => host.postHooks.push(hook),
      addPromptSection: (section) => promptSections.push(section),
      addSkillDir: (path) => skillDirs.push(path),
      log: () => {},
    }
    const loaded = await loadPlugins(['./plugin.mjs'], host, logger)
    assert.deepEqual(loaded.loaded, ['test-plugin'])
    assert.equal(registry.has('plugin_echo'), true)
    assert.equal(await registry.get('plugin_echo').tool.execute({}, {}), 'plugin-ok')
    assert.equal(promptSections[0].name, 'plugin-note')
    assert.deepEqual(skillDirs, ['plugin-skills'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('插件：不存在的路径 / 非法模块大声失败', async () => {
  const dir = tempDir()
  try {
    const host = {
      configDir: dir,
      workspace: dir,
      tools: new ToolRegistry(),
      preHooks: [],
      postHooks: [],
      promptSections: [],
      skillDirs: [],
      registerTool: () => () => {},
      addPreHook: () => {},
      addPostHook: () => {},
      addPromptSection: () => {},
      addSkillDir: () => {},
      log: () => {},
    }
    await assert.rejects(() => loadPlugins(['./nope.mjs'], host, logger), /不存在/)
    writeFileSync(join(dir, 'bad.mjs'), 'export default { name: "bad" }', 'utf8')
    await assert.rejects(() => loadPlugins(['./bad.mjs'], host, logger), /apply/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('MCP：内存传输完成 initialize / tools-list / tools-call', async () => {
  const [clientSide, serverSide] = MemoryTransport.pair()
  attachSampleServer(serverSide)
  const registry = new ToolRegistry()
  const connection = await connectMcpServer({
    registry,
    transport: clientSide,
    serverName: 'demo',
    logger,
  })
  try {
    assert.equal(connection.serverInfo.name, 'porterai-sample')
    assert.deepEqual(connection.tools.sort(), ['mcp__demo__boom', 'mcp__demo__echo', 'mcp__demo__sum'])
    const echo = registry.get('mcp__demo__echo')
    assert.equal(await echo.tool.execute({ text: 'hi' }, {}), 'hi')
    const sum = registry.get('mcp__demo__sum')
    assert.equal(await sum.tool.execute({ a: 2, b: 40 }, {}), '42')
    const boom = registry.get('mcp__demo__boom')
    await assert.rejects(() => boom.tool.execute({}, {}), /按预期失败/)
  } finally {
    connection.client.close()
  }
})

test('MCP：工具名安全化并限制在 64 字符内', () => {
  const name = mcpToolName('server.with.dots', 'a tool with spaces and a very long name that keeps going and going')
  assert.match(name, /^mcp__/)
  assert.ok(name.length <= 64)
  assert.equal(name.includes(' '), false)
})
