import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PorterAI } from '../dist/app.js'
import { createScriptedAdapter } from '../dist/llm/mock.js'
import { sandboxPolicy } from '../dist/security/policies.js'
import { readFileTool, writeFileTool } from '../dist/tools/fs.js'
import { runCmdTool } from '../dist/tools/shell.js'
import { TOOL_ERRORS } from '../dist/core/pipeline.js'
import { makeConfig } from './helpers.mjs'

const allow = async () => ({ kind: 'allow' })

function execFor(tool, args, cwd) {
  return {
    call: { id: 'call-1', name: tool.name, args },
    tool,
    args,
    cwd,
    sessionId: 's-approval',
    turn: 1,
    step: 1,
  }
}

test('沙箱审批：工作区外路径不再是硬拒绝，而是请求一次性授权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-approval-'))
  const outside = mkdtempSync(join(tmpdir(), 'porterai-outside-'))
  try {
    writeFileSync(join(dir, 'inside.txt'), 'inside')
    writeFileSync(join(outside, 'outside.txt'), 'outside')
    const policy = sandboxPolicy('workspace-write', dir)

    const inside = await policy(execFor(readFileTool, { path: join(dir, 'inside.txt') }, dir), allow)
    assert.equal(inside.kind, 'allow')
    const outsideRead = await policy(
      execFor(readFileTool, { path: join(outside, 'outside.txt') }, dir),
      allow,
    )
    assert.equal(outsideRead.kind, 'ask')
    assert.equal(outsideRead.code, TOOL_ERRORS.APPROVAL_REQUIRED)
    assert.match(outsideRead.reason, /工作目录之外/)
    assert.match(outsideRead.reason, /一次性授权/)

    const outsideWrite = await policy(
      execFor(writeFileTool, { path: join(outside, 'new.txt'), content: 'x' }, dir),
      allow,
    )
    assert.equal(outsideWrite.kind, 'ask')
    const commandOutside = await policy(
      execFor(runCmdTool, { command: `echo ${join(outside, 'outside.txt')}` }, dir),
      allow,
    )
    assert.equal(commandOutside.kind, 'ask')
    assert.match(commandOutside.reason, /命令引用了工作区外路径/)
    const commandInside = await policy(
      execFor(runCmdTool, { command: `echo ${join(dir, 'inside.txt')}` }, dir),
      allow,
    )
    assert.equal(commandInside.kind, 'allow')
    const traversal = await policy(execFor(runCmdTool, { command: 'cd ..' }, dir), allow)
    assert.equal(traversal.kind, 'ask')
    const workdirOutside = await policy(
      execFor(runCmdTool, { command: 'echo hi', workdir: outside }, dir),
      allow,
    )
    assert.equal(workdirOutside.kind, 'ask')
    assert.match(workdirOutside.reason, /工作目录之外/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('沙箱审批：Select-String 的 -Pattern 正则不算工作区外路径', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-approval-'))
  try {
    const policy = sandboxPolicy('workspace-write', dir)
    const result = await policy(
      execFor(runCmdTool, {
        command: 'Select-String -Path docs\\http-api.md -Pattern "/api/sessions|重命名|轨迹"',
      }, dir),
      allow,
    )
    assert.equal(result.kind, 'allow')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('沙箱审批：命令可以请求一次性提升 sandbox_permissions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-approval-'))
  try {
    const policy = sandboxPolicy('workspace-write', dir)
    const escalated = await policy(
      execFor(runCmdTool, {
        command: 'echo hi',
        sandbox_permissions: 'danger-full-access',
        justification: '需要访问工作区外的测试文件',
      }, dir),
      allow,
    )
    assert.equal(escalated.kind, 'ask')
    assert.match(escalated.reason, /danger-full-access/)
    assert.match(escalated.reason, /当前这一次调用有效/)

    const missingReason = await policy(
      execFor(runCmdTool, { command: 'echo hi', sandbox_permissions: 'danger-full-access' }, dir),
      allow,
    )
    assert.equal(missingReason.kind, 'deny')
    assert.match(missingReason.reason, /justification/)

    const narrower = await policy(
      execFor(runCmdTool, { command: 'echo hi', sandbox_permissions: 'read-only' }, dir),
      allow,
    )
    assert.equal(narrower.kind, 'deny')
    assert.match(narrower.reason, /更窄/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('沙箱审批：read-only 的写入/命令转授权，受保护目录仍是硬拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-approval-'))
  try {
    writeFileSync(join(dir, 'inside.txt'), 'inside')
    mkdirSync(join(dir, '.git'))
    const policy = sandboxPolicy('read-only', dir)
    const write = await policy(
      execFor(writeFileTool, { path: join(dir, 'inside.txt'), content: 'new' }, dir),
      allow,
    )
    assert.equal(write.kind, 'ask')
    assert.match(write.reason, /read-only/)
    const command = await policy(execFor(runCmdTool, { command: 'echo hi' }, dir), allow)
    assert.equal(command.kind, 'ask')
    assert.match(command.reason, /一次性授权/)

    const protectedWrite = await policy(
      execFor(writeFileTool, { path: join(dir, '.git', 'config'), content: 'x' }, dir),
      allow,
    )
    assert.equal(protectedWrite.kind, 'deny')
    assert.equal(protectedWrite.code, 'PROTECTED_PATH')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('沙箱审批：下游硬拒绝优先于待审批的越界请求', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-approval-'))
  try {
    const policy = sandboxPolicy('workspace-write', dir)
    const deny = await policy(execFor(readFileTool, { path: join(dir, '..', 'outside.txt') }, dir), async () => ({
      kind: 'deny',
      code: 'DENIED_BY_POLICY',
      reason: 'hard rule',
    }))
    assert.equal(deny.kind, 'deny')
    assert.equal(deny.code, 'DENIED_BY_POLICY')
    const downstreamAsk = await policy(execFor(readFileTool, { path: join(dir, '..', 'outside.txt') }, dir), async () => ({
      kind: 'ask',
      code: 'APPROVAL_REQUIRED',
      reason: 'command rule',
    }))
    assert.equal(downstreamAsk.kind, 'ask')
    assert.equal(downstreamAsk.reason, 'command rule')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('沙箱审批：Web/审批通道批准后外部读取真正执行，拒绝时不执行', async () => {
  const { config, cleanup } = makeConfig()
  const outside = mkdtempSync(join(tmpdir(), 'porterai-approval-outside-'))
  try {
    const secretPath = join(outside, 'secret.txt')
    writeFileSync(secretPath, 'approved secret\n', 'utf8')
    const script = [
      {
        text: '读取外部文件',
        toolCalls: [{ id: 'read-outside', name: 'read_file', args: { path: secretPath } }],
      },
      { text: '完成', toolCalls: [] },
    ]
    const app = await PorterAI.create(config, {
      adapterFactory: () => createScriptedAdapter(script),
      skipMcp: true,
    })
    try {
      app.approvalBroker.setChannel((request) => {
        assert.equal(request.tool, 'read_file')
        assert.match(request.reason, /工作目录之外/)
        assert.ok(request.argsPreview.includes('secret.txt'))
        app.approvalBroker.resolve(request.id, true, 'test')
      })
      const approved = await app.createSession()
      try {
        await approved.run('读取外部文件')
        const requests = approved.session.events.filter((event) => event.type === 'approval/requested')
        assert.equal(requests.length, 1)
        const decided = approved.session.events.find((event) => event.type === 'approval/decided')
        assert.equal(decided.data.approved, true)
        const result = approved.session.events.find((event) => event.type === 'tool/result')
        assert.equal(result.data.isError, false)
        assert.match(result.data.content, /approved secret/)
      } finally {
        await approved.close()
      }

      app.approvalBroker.setChannel((request) => {
        app.approvalBroker.resolve(request.id, false, 'test')
      })
      const denied = await app.createSession()
      try {
        await denied.run('读取外部文件')
        const result = denied.session.events.find((event) => event.type === 'tool/result')
        assert.equal(result.data.isError, true)
        assert.equal(result.data.error.code, 'APPROVAL_REJECTED')
        assert.equal(result.data.content.includes('approved secret'), false)
      } finally {
        await denied.close()
      }
    } finally {
      await app.close()
      cleanup()
    }
  } finally {
    rmSync(outside, { recursive: true, force: true })
  }
})

test('沙箱审批：read-only 下的命令批准后可以执行', async () => {
  const { config, cleanup } = makeConfig()
  config.sandbox = 'read-only'
  const app = await PorterAI.create(config, {
    adapterFactory: () => createScriptedAdapter([
      {
        text: '执行命令',
        toolCalls: [{ id: 'cmd-1', name: 'run_cmd', args: { command: 'echo porterai-approved-command' } }],
      },
      { text: '完成', toolCalls: [] },
    ]),
    skipMcp: true,
  })
  try {
    app.approvalBroker.setChannel((request) => {
      assert.equal(request.tool, 'run_cmd')
      assert.match(request.reason, /read-only/)
      app.approvalBroker.resolve(request.id, true, 'test')
    })
    const runtime = await app.createSession()
    try {
      await runtime.run('执行命令')
      const result = runtime.session.events.find((event) => event.type === 'tool/result')
      assert.equal(result.data.isError, false)
      assert.match(result.data.content, /porterai-approved-command/)
      const approval = runtime.session.events.find((event) => event.type === 'approval/requested')
      assert.equal(approval.data.tool, 'run_cmd')
    } finally {
      await runtime.close()
    }
  } finally {
    await app.close()
    cleanup()
  }
})
