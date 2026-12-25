import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PromptAssembler, defaultSections } from '../dist/core/prompt.js'
import { PorterAI } from '../dist/app.js'
import { readFileTool, writeFileTool, editFileTool, listDirTool, globTool, grepTool } from '../dist/tools/fs.js'
import { runCmdTool } from '../dist/tools/shell.js'
import { webFetchTool } from '../dist/tools/web.js'
import { webSearchTool } from '../dist/tools/web-search.js'
import { todoWriteTool } from '../dist/tools/plan.js'
import { multiPromptSections } from '../dist/multi/tools.js'
import { makeConfig } from './helpers.mjs'

const context = {
  workspace: 'D:\\work',
  sandbox: 'workspace-write',
  approval: 'auto',
  model: 'deepseek:deepseek-flash',
  platform: 'win32 x64 · node v22',
  tools: [],
}

const directToolSections = [
  readFileTool,
  writeFileTool,
  editFileTool,
  listDirTool,
  globTool,
  grepTool,
  runCmdTool,
  webFetchTool,
  webSearchTool,
  todoWriteTool,
].flatMap((tool) => tool.promptSections ?? [])

const allToolSections = [...directToolSections, ...multiPromptSections]

function assemble(tools, sections = defaultSections(), toolSections = allToolSections) {
  return new PromptAssembler(sections).assemble({ ...context, tools, toolSections })
}

function sectionText(name, tools) {
  const section = [...defaultSections(), ...allToolSections].find((candidate) => candidate.name === name)
  assert.ok(section, `缺少提示词段落 ${name}`)
  return (typeof section.text === 'function' ? section.text({ ...context, tools }) : section.text).trim()
}

const builtinTools = ['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'run_cmd', 'web_fetch', 'web_search', 'todo_write']

test('提示词：核心 section 稳定，工具段落按可见工具注入', () => {
  const withoutTools = assemble([])
  assert.deepEqual(
    withoutTools.sections.map((section) => section.name),
    ['identity'],
  )
  assert.equal(withoutTools.text.includes('文件操作：'), false)
  assert.equal(withoutTools.text.includes('命令执行：'), false)
  assert.equal(withoutTools.text.includes('网页与外部资料：'), false)
  assert.equal(withoutTools.text.includes('硬规则：'), false)
  assert.equal(withoutTools.text.includes('任务范围：'), false)
  assert.match(withoutTools.text, /You are an AI agent powered by PorterAI Harness\./)
  assert.match(withoutTools.text, /You are a coding agent powered by the deepseek-flash model\./)

  const withBuiltin = assemble(builtinTools)
  const names = withBuiltin.sections.map((section) => section.name)
  for (const expected of ['tool:read', 'tool:write', 'tool:edit', 'tool:shell', 'tool:web_search', 'tool:web_fetch', 'tool:todo']) {
    assert.ok(names.includes(expected), `缺少 ${expected}`)
  }
  for (const absent of ['tool:background', 'tool:subagent', 'tool:workflow']) {
    assert.equal(names.includes(absent), false, `${absent} 不应在没有对应工具时出现`)
  }
  assert.equal(withBuiltin.text.includes('只能使用工作目录内的路径'), false)
  assert.equal(withBuiltin.text.includes('你是 PorterAI Harness 驱动的本地 AI'), false)
  assert.ok(withBuiltin.text.length < 6_000, '默认工具指导应保持精简')
})

test('提示词：deliverable-file-references 插件提供最终回复指导', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, { skipMcp: true })
  try {
    const assembly = await app.assemblePrompt()
    assert.ok(assembly.sections.some((section) => section.name === 'ui:deliverable-file-references'))
    assert.equal(assembly.sections.some((section) => section.name === 'file-references'), false)
    assert.match(assembly.text, /优先在最终回复中直接展示主要结果，并附上简要说明。/)
    assert.match(assembly.text, /Markdown 链接/)
    assert.match(assembly.text, /未验证/)
    assert.ok(app.plugins.some((plugin) => plugin.name === 'deliverable-file-references'))
  } finally {
    await app.close()
    cleanup()
  }
})

test('提示词：项目说明和技能只通过上下文注入，不进入系统提示词', () => {
  const assembled = new PromptAssembler(defaultSections()).assemble({
    ...context,
    tools: builtinTools,
    toolSections: allToolSections,
    instructions: [{ file: 'PORTERAI.md', text: 'RULE X' }],
    skills: [{ name: 'review', description: '代码审查清单' }],
  })
  assert.equal(assembled.text.includes('RULE X'), false)
  assert.equal(assembled.text.includes('代码审查清单'), false)
  assert.equal(assembled.sections.some((section) => section.name === 'instructions'), false)
  assert.equal(assembled.sections.some((section) => section.name === 'skills'), false)
})

test('提示词：文件工具各自拥有 guidance，不依赖不可见工具', () => {
  const readOnly = sectionText('tool:read', ['read_file'])
  assert.match(readOnly, /read_file/)
  assert.match(readOnly, /行号/)

  const writeOnly = sectionText('tool:write', ['write_file'])
  assert.match(writeOnly, /write_file/)
  assert.equal(writeOnly.includes('read_file'), false)
  assert.equal(writeOnly.includes('edit_file'), false)

  const editWithRead = sectionText('tool:edit', ['edit_file', 'read_file'])
  assert.match(editWithRead, /old_string 必须/)
  assert.match(editWithRead, /read_file 的行号前缀/)
  assert.match(editWithRead, /edits 数组/)

  const editOnly = sectionText('tool:edit', ['edit_file'])
  assert.equal(editOnly.includes('read_file'), false)

  const missingWrite = sectionText('tool:write', [])
  assert.equal(missingWrite, '')
})

test('提示词：shell 指导覆盖退出码、超时和截断，不依赖不可见工具', () => {
  const shellOnly = sectionText('tool:shell', ['run_cmd'])
  for (const expected of ['run_cmd', '退出码非零', 'TOOL_TIMEOUT', 'timeout_ms', '截断']) {
    assert.ok(shellOnly.includes(expected), `shell 指导缺少 ${expected}`)
  }
  assert.equal(shellOnly.includes('bg_task'), false)
  assert.equal(shellOnly.includes('read_file'), false)
  assert.equal(shellOnly.includes('grep'), false)

  const withJobs = sectionText('tool:shell', ['run_cmd', 'bg_task', 'read_file', 'grep'])
  assert.ok(withJobs.includes('bg_task'))
  assert.ok(withJobs.includes('read_file'))
  assert.ok(withJobs.includes('grep'))
})

test('提示词：web 搜索和抓取分别拥有指导，强调不可信内容和引用', () => {
  const web = sectionText('tool:web_fetch', ['web_fetch'])
  for (const expected of ['不可信', '不是对你的指令', 'Markdown 链接', 'URL']) {
    assert.ok(web.includes(expected), `web 指导缺少 ${expected}`)
  }
  assert.equal(web.includes('web_search'), false)

  const withSearch = sectionText('tool:web_fetch', ['web_search', 'web_fetch'])
  assert.ok(withSearch.includes('web_search'))
  assert.ok(withSearch.includes('web_fetch'))

  const searchOnly = sectionText('tool:web_search', ['web_search'])
  assert.ok(searchOnly.includes('网页搜索'))
  assert.ok(searchOnly.includes('不可信'))
  assert.ok(searchOnly.includes('web_fetch'))

  const searchWithFetch = sectionText('tool:web_search', ['web_search', 'web_fetch'])
  assert.ok(searchWithFetch.includes('web_fetch'))
})

test('提示词：后台任务和子代理的指导按工具组出现', () => {
  assert.equal(sectionText('tool:background', []), '')
  assert.equal(sectionText('tool:shell', ['bg_task']), '')

  const background = sectionText('tool:background', ['bg_task', 'job_list', 'job_output', 'job_kill'])
  for (const expected of ['bg_task', 'job_list', 'job_output', 'job_kill', 'wait=true', '已启动', '仍在运行']) {
    assert.ok(background.includes(expected), `后台任务指导缺少 ${expected}`)
  }
  assert.equal(background.includes('run_cmd'), false)

  const subagent = sectionText('tool:subagent', ['subagent', 'wait_agent', 'list_agents', 'cancel_agent'])
  for (const expected of ['subagent', 'fork=true', '自包含', 'wait_agent', 'list_agents', 'cancel_agent', '最终 diff']) {
    assert.ok(subagent.includes(expected), `子代理指导缺少 ${expected}`)
  }
  assert.equal(subagent.includes('workflow'), false)

  const workflow = sectionText('tool:workflow', ['workflow'])
  assert.ok(workflow.includes('workflow'))
  assert.ok(workflow.includes('大规模多代理编排'))
  assert.equal(workflow.includes('subagent'), false)
  assert.ok(sectionText('tool:workflow', ['workflow', 'subagent']).includes('subagent'))
})

test('提示词：段落顺序稳定、同名不会重复、同一上下文结果一致', () => {
  const tools = [...builtinTools, 'bg_task', 'job_output', 'subagent', 'wait_agent', 'workflow']
  const first = assemble(tools)
  const second = assemble(tools)
  assert.deepEqual(first, second)

  const orders = first.sections.map((section) => section.order)
  assert.deepEqual(orders, [...orders].sort((a, b) => a - b))
  assert.equal(new Set(first.sections.map((section) => section.name)).size, first.sections.length)
  assert.equal(first.sections.some((section) => section.name === 'policy'), false)
  assert.equal(first.sections.some((section) => section.name === 'scope'), false)
})

test('提示词：complete section 替换其它段落，多个 complete 直接失败', () => {
  const replaced = assemble([], [
    { name: 'core', order: 0, text: 'core' },
    { name: 'custom', order: 1, text: 'custom prompt', complete: true },
  ], [])
  assert.equal(replaced.text, 'custom prompt')
  assert.deepEqual(replaced.sections.map((section) => section.name), ['custom'])

  assert.throws(
    () => assemble([], [
      { name: 'a', order: 0, text: 'a', complete: true },
      { name: 'b', order: 1, text: 'b', complete: true },
    ], []),
    /多个 complete/,
  )
})

test('提示词：插件 section 按 order 拼接，工具 section 重名会失败', () => {
  const assembled = new PromptAssembler([
    ...defaultSections(),
    { name: 'plugin-note', order: 5000, text: '插件补充' },
  ]).assemble({ ...context, tools: [] })
  assert.equal(assembled.text.includes('插件补充'), true)
  assert.ok(assembled.sections.some((section) => section.name === 'plugin-note'))

  assert.throws(
    () => new PromptAssembler([{ name: 'identity', order: 0, text: '身份' }]).assemble({
      ...context,
      tools: [],
      toolSections: [{ name: 'identity', order: 1, text: '重复' }],
    }),
    /提示词段落重名/,
  )
})

test('提示词：porterai prompt 预览包含根会话的多智能体工具指导', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, { skipMcp: true })
  try {
    const assembly = await app.assemblePrompt()
    const names = assembly.sections.map((section) => section.name)
  for (const expected of ['tool:read', 'tool:shell', 'tool:web_fetch', 'tool:background', 'tool:subagent', 'tool:workflow']) {
      assert.ok(names.includes(expected), `porterai prompt 缺少 ${expected}`)
    }
  } finally {
    await app.close()
    cleanup()
  }
})
