import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ToolPipeline, TOOL_ERRORS } from '../dist/core/pipeline.js'
import { ToolFailure } from '../dist/tools/types.js'

const echoTool = {
  name: 'echo',
  description: 'echo',
  parameters: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  isConcurrencySafe: () => true,
  execute: async (args) => String(args.text),
}

function makePipeline(options = {}) {
  return new ToolPipeline({ timeoutMs: 200, ...options })
}

function execute(pipeline, { name = 'echo', args = { text: 'hi' }, run, tools = [echoTool], signal } = {}) {
  return pipeline.execute({
    call: { id: 'call-1', name, args },
    tools,
    cwd: process.cwd(),
    sessionId: 's-test',
    turn: 1,
    step: 1,
    ...(signal === undefined ? {} : { signal }),
    run: run ?? (async (input) => String(input.text)),
  })
}

test('pipeline：正常执行返回内容', async () => {
  const outcome = await execute(makePipeline())
  assert.equal(outcome.isError, false)
  assert.equal(outcome.content, 'hi')
})

test('pipeline：未知工具返回 UNKNOWN_TOOL', async () => {
  const outcome = await execute(makePipeline(), { name: 'nope' })
  assert.equal(outcome.isError, true)
  assert.equal(outcome.error.code, TOOL_ERRORS.UNKNOWN_TOOL)
})

test('pipeline：未知命令工具名会提示 run_cmd', async () => {
  const outcome = await execute(makePipeline(), {
    name: 'run_command',
    args: { command: 'echo hi' },
    tools: [
      { name: 'run_cmd', description: 'run', parameters: {}, execute: async () => 'ok' },
      echoTool,
    ],
  })
  assert.equal(outcome.error.code, TOOL_ERRORS.UNKNOWN_TOOL)
  assert.match(outcome.content, /run_cmd/)
  assert.match(outcome.content, /最接近的可用工具/)
})

test('pipeline：参数校验在策略与执行之前', async () => {
  let called = false
  const outcome = await execute(makePipeline(), {
    args: {},
    run: async () => {
      called = true
      return 'x'
    },
  })
  assert.equal(outcome.error.code, TOOL_ERRORS.INVALID_ARGS)
  assert.equal(called, false)
})

test('pipeline：pre deny 不执行工具体，但仍返回错误结果', async () => {
  let called = false
  const pipeline = makePipeline({
    pre: [async () => ({ kind: 'deny', code: 'DENIED_BY_POLICY', reason: 'no' })],
  })
  const outcome = await execute(pipeline, {
    run: async () => {
      called = true
      return 'x'
    },
  })
  assert.equal(outcome.error.code, 'DENIED_BY_POLICY')
  assert.equal(called, false)
})

test('pipeline：ask 没有审批通道时 fail-closed', async () => {
  const pipeline = makePipeline({ pre: [async () => ({ kind: 'ask', code: 'APPROVAL_REQUIRED', reason: 'need' })] })
  const outcome = await execute(pipeline)
  assert.equal(outcome.error.code, TOOL_ERRORS.APPROVAL_UNAVAILABLE)
})

test('pipeline：ask → 批准执行 / 拒绝不执行', async () => {
  const pre = [async () => ({ kind: 'ask', code: 'APPROVAL_REQUIRED', reason: 'need' })]
  let approved = true
  const pipeline = makePipeline({
    pre,
    approve: async () => approved,
  })
  const ok = await execute(pipeline)
  assert.equal(ok.isError, false)
  approved = false
  const rejected = await execute(pipeline)
  assert.equal(rejected.error.code, TOOL_ERRORS.APPROVAL_REJECTED)
})

test('pipeline：超时会放弃等待并 abort 信号', async () => {
  let aborted = false
  const pipeline = new ToolPipeline({ timeoutMs: 30 })
  const outcome = await execute(pipeline, {
    run: async (_args, _exec, signal) =>
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true
          resolve('late')
        })
      }),
  })
  assert.equal(outcome.error.code, TOOL_ERRORS.TOOL_TIMEOUT)
  assert.equal(aborted, true)
})

test('pipeline：ToolFailure 的错误码原样交给模型', async () => {
  const outcome = await execute(makePipeline(), {
    run: async () => {
      throw new ToolFailure('FS_NOT_OBSERVED', '先读再写', 'FsObservationError')
    },
  })
  assert.equal(outcome.isError, true)
  assert.equal(outcome.error.code, 'FS_NOT_OBSERVED')
  assert.equal(outcome.content, '先读再写')
})

test('pipeline：post hook 可替换内容或 block 成错误', async () => {
  const replace = makePipeline({
    post: [async () => ({ kind: 'accept', content: 'replaced' })],
  })
  assert.equal((await execute(replace)).content, 'replaced')

  const block = makePipeline({
    post: [async () => ({ kind: 'block', feedback: 'blocked by policy', code: 'POST_BLOCK' })],
  })
  const blocked = await execute(block)
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error.code, 'POST_BLOCK')
  assert.equal(blocked.content, 'blocked by policy')
})

test('pipeline：观察者抛错不影响结果', async () => {
  const pipeline = makePipeline({
    observers: [
      () => {
        throw new Error('observer boom')
      },
    ],
  })
  const outcome = await execute(pipeline)
  assert.equal(outcome.isError, false)
})
