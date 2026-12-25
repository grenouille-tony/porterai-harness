import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { NullLogger } from '../dist/core/logger.js'
import { JobRegistry } from '../dist/multi/jobs.js'
import { runCmdTool, runShell } from '../dist/tools/shell.js'
import { makeConfig } from './helpers.mjs'

const node = 'node'

function runContext(config, extra = {}) {
  const controller = new AbortController()
  return {
    cwd: config.workspace,
    sessionId: 's-shell',
    mode: config.sandbox,
    observations: {},
    signal: controller.signal,
    workspace: config.workspace,
    stateDir: config.stateDir,
    spillDir: join(config.stateDir, 'spill'),
    todos: {},
    logger: new NullLogger(),
    config,
    callId: 'shell-call',
    ...extra,
  }
}

test('shell：输出超限时保留尾部并把完整输出落盘', async () => {
  const { config, cleanup } = makeConfig()
  try {
    const spillPath = join(config.workspace, 'shell-spill.txt')
    writeFileSync(join(config.workspace, 'output.js'), "process.stdout.write('a'.repeat(100) + 'TAIL')")
    const result = await runShell({
      command: `${node} output.js`,
      cwd: config.workspace,
      maxOutputChars: 20,
      spillPath,
    })
    assert.equal(result.truncated, true)
    assert.match(result.stdout, /TAIL$/)
    assert.equal(readFileSync(spillPath, 'utf8'), `${'a'.repeat(100)}TAIL`)
    assert.equal(result.spillPath, spillPath)
  } finally {
    cleanup()
  }
})

test('run_cmd：workdir 改变本次命令目录但不影响 ctx.cwd', async () => {
  const { config, cleanup } = makeConfig()
  try {
    const subdir = join(config.workspace, 'sub')
    mkdirSync(subdir)
    writeFileSync(join(subdir, 'marker.txt'), 'yes')
    writeFileSync(join(subdir, 'check.js'), "console.log(require('fs').existsSync('marker.txt'))")
    const output = await runCmdTool.execute(
      {
        command: `${node} check.js`,
        workdir: 'sub',
        description: '检查子目录文件',
      },
      runContext(config),
    )
    assert.match(String(output), /true/)
    assert.match(String(output), /退出码: 0/)
  } finally {
    cleanup()
  }
})

test('run_cmd：前台超时后转后台 job，不终止进程', async () => {
  const { config, cleanup } = makeConfig()
  const jobs = new JobRegistry(new NullLogger())
  try {
    config.toolTimeoutMs = 2_000
    writeFileSync(join(config.workspace, 'sleep.js'), 'setTimeout(() => {}, 1000)')
    const output = await runCmdTool.execute(
      {
        command: `${node} sleep.js`,
        timeout_ms: 100,
      },
      runContext(config, { jobs }),
    )
    assert.notEqual(typeof output, 'string')
    assert.match(output.content, /moved to background job/)
    assert.match(output.content, /still running/)
    const jobId = output.metadata?.jobId
    assert.equal(typeof jobId, 'string')
    assert.equal(jobs.get(jobId)?.status, 'running')
    jobs.kill(jobId)
    await jobs.wait(jobId)
    await new Promise((resolve) => setTimeout(resolve, 500))
  } finally {
    jobs.close()
    cleanup()
  }
})

test('run_cmd：run_in_background 立即返回 job id', async () => {
  const { config, cleanup } = makeConfig()
  const jobs = new JobRegistry(new NullLogger())
  try {
    writeFileSync(join(config.workspace, 'bg.js'), 'setTimeout(() => {}, 500)')
    const output = await runCmdTool.execute(
      {
        command: `${node} bg.js`,
        run_in_background: true,
        description: '后台等待',
      },
      runContext(config, { jobs }),
    )
    assert.match(String(output), /已启动后台任务 job-/)
    const job = jobs.list()[0]
    assert.ok(job !== undefined)
    jobs.kill(job.id)
    await jobs.wait(job.id)
    await new Promise((resolve) => setTimeout(resolve, 500))
  } finally {
    jobs.close()
    cleanup()
  }
})
