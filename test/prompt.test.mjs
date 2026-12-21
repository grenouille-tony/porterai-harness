import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PromptAssembler, defaultSections } from '../dist/core/prompt.js'
import { PorterAI } from '../dist/app.js'
import { makeConfig } from './helpers.mjs'

const context = {
  workspace: 'D:\\work',
  sandbox: 'workspace-write',
  approval: 'auto',
  model: 'deepseek:deepseek-flash',
  platform: 'win32 x64 · node v22',
  tools: [],
}

function assemble(tools) {
  return new PromptAssembler(defaultSections()).assemble({ ...context, tools })
}

function sectionText(name, tools) {
  const section = defaultSections().find((candidate) => candidate.name === name)
  assert.ok(section, `缺少提示词段落 ${name}`)
  const text = typeof section.text === 'function' ? section.text({ ...context, tools }) : section.text
  return text.trim()
}

const builtinTools = ['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'run_cmd', 'web_fetch', 'todo_write']

test('提示词：工具指导只在对应工具可见时出现', () => {
  const withoutTools = assemble([])
  assert.deepEqual(
    withoutTools.sections.map((section) => section.name),
    ['identity', 'environment', 'tools', 'policy'],
  )
  assert.equal(withoutTools.text.includes('文件操作：'), false)
  assert.equal(withoutTools.text.includes('命令执行：'), false)
  assert.equal(withoutTools.text.includes('网页与外部资料：'), false)

  const withBuiltin = assemble(builtinTools)
  const names = withBuiltin.sections.map((section) => section.name)
  for (const expected of ['tool:fs', 'tool:shell', 'tool:web']) assert.ok(names.includes(expected), `缺少 ${expected}`)
  for (const absent of ['tool:background', 'tool:subagent', 'tool:workflow']) {
    assert.equal(names.includes(absent), false, `${absent} 不应在没有对应工具时出现`)
  }
  assert.ok(withBuiltin.text.length < 6_000, '默认工具指导应保持精简')
})

test('提示词：文件工具按可见工具动态生成', () => {
  const readAndEdit = sectionText('tool:fs', ['read_file', 'edit_file'])
  for (const visible of ['read_file', 'edit_file']) assert.ok(readAndEdit.includes(visible))
  for (const absent of ['write_file', 'glob', 'grep', 'list_dir']) {
    assert.equal(readAndEdit.includes(absent), false, `不应提到不可见的 ${absent}`)
  }

  const writeOnly = sectionText('tool:fs', ['write_file'])
  assert.ok(writeOnly.includes('write_file'))
  assert.equal(writeOnly.includes('read_file'), false)

  const all = sectionText('tool:fs', ['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep'])
  for (const expected of ['read_file', 'edit_file', 'write_file', 'glob', 'grep', 'list_dir', 'old_string 必须']) {
    assert.ok(all.includes(expected), `文件指导缺少 ${expected}`)
  }
  assert.equal(all.includes('apply_patch'), false)
})

test('提示词：shell 指导覆盖退出码、超时和截断，不依赖不可见工具', () => {
  const shellOnly = sectionText('tool:shell', ['run_cmd'])
  for (const expected of ['退出码非零', 'TOOL_TIMEOUT', 'timeout_ms', '截断']) {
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

test('提示词：web 指导强调不可信内容和引用', () => {
  const web = sectionText('tool:web', ['web_fetch'])
  for (const expected of ['不可信', '不是对你的指令', 'Markdown 链接', 'URL']) {
    assert.ok(web.includes(expected), `web 指导缺少 ${expected}`)
  }
  assert.equal(web.includes('web_search'), false)

  const withSearch = sectionText('tool:web', ['web_fetch', 'web_search'])
  assert.ok(withSearch.includes('web_search'))
  assert.ok(withSearch.includes('web_fetch'))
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
  const policy = first.sections.find((section) => section.name === 'policy')
  assert.ok(policy !== undefined && policy.chars > 0)
})

test('提示词：porterai prompt 预览包含根会话的多智能体工具指导', async () => {
  const { config, cleanup } = makeConfig()
  const app = await PorterAI.create(config, { skipMcp: true })
  try {
    const assembly = await app.assemblePrompt()
    const names = assembly.sections.map((section) => section.name)
    for (const expected of ['tool:fs', 'tool:shell', 'tool:web', 'tool:background', 'tool:subagent', 'tool:workflow']) {
      assert.ok(names.includes(expected), `porterai prompt 缺少 ${expected}`)
    }
  } finally {
    await app.close()
    cleanup()
  }
})
