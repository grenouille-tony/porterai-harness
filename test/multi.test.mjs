import { test } from 'node:test'
import assert from 'node:assert/strict'
import { JobRegistry } from '../dist/multi/jobs.js'
import { SubagentRegistry } from '../dist/multi/subagent.js'
import { runWorkflowScript } from '../dist/multi/workflow.js'
import { Logger } from '../dist/core/logger.js'
import { Semaphore, planGroups, runGroups } from '../dist/core/concurrency.js'

const logger = new Logger({ dir: '', level: 'error' })

test('并发：连续并发安全调用分组，独占调用自成一组', () => {
  assert.deepEqual(planGroups([true, true, true, false, true, true], 2), [[0, 1], [2], [3], [4, 5]])
  assert.deepEqual(planGroups([false, false], 4), [[0], [1]])
  assert.deepEqual(planGroups([], 4), [])
})

test('并发：结果顺序等于调用顺序（即使完成顺序相反）', async () => {
  const results = await runGroups([[0], [1], [2]], 3, async (index) => {
    await new Promise((resolve) => setTimeout(resolve, (3 - index) * 5))
    return index * 10
  })
  assert.deepEqual(results, [0, 10, 20])
})

test('并发：信号量限制同时运行数量', async () => {
  const semaphore = new Semaphore(2)
  let active = 0
  let max = 0
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      const release = await semaphore.acquire()
      active += 1
      max = Math.max(max, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      active -= 1
      release()
    }),
  )
  assert.equal(max, 2)
})

test('jobs：完成结算 + 通知只取一次 + kill', async () => {
  const jobs = new JobRegistry(logger)
  const done = jobs.start({ label: 'ok', run: async () => 'done' })
  await jobs.wait(done.id)
  assert.equal(done.status, 'done')
  const settled = jobs.takeSettled()
  assert.equal(settled.length, 1)
  assert.equal(jobs.takeSettled().length, 0)

  const slow = jobs.start({
    label: 'slow',
    run: async (signal) =>
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve('late'), 1000)
        signal.addEventListener('abort', () => {
          clearTimeout(timer)
          reject(new Error('killed'))
        })
      }),
  })
  assert.equal(jobs.kill(slow.id), true)
  await jobs.wait(slow.id)
  assert.equal(jobs.get(slow.id).status, 'killed')
  jobs.close()
})

test('子代理：spawn / wait / takeSettled / cancel', async () => {
  let counter = 0
  const registry = new SubagentRegistry({
    logger,
    maxConcurrent: 2,
    parentSessionId: 'parent',
    runner: async (request) => {
      counter += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return { sessionId: `sub-${counter}`, answer: `answer:${request.task}`, history: 3 }
    },
  })
  const first = registry.spawn({ task: 'a', fork: false })
  const second = registry.spawn({ task: 'b', fork: true })
  const done = await registry.wait(first.name)
  assert.equal(done.status, 'done')
  assert.match(done.output, /answer:a/)
  await registry.wait(second.name)
  assert.equal(registry.list().length, 2)
  const settled = registry.takeSettled()
  assert.equal(settled.length, 2)
  assert.equal(registry.takeSettled().length, 0)
  assert.equal(registry.cancel('agent-1'), true)
})

test('workflow：agent / parallel / pipeline / phase / log / args', async () => {
  const calls = []
  const outcome = await runWorkflowScript(
    `
    phase('scan')
    log(args.mode)
    const a = await agent('a')
    const many = await parallel([async () => await agent('b'), async () => await agent('c')])
    const mapped = await pipeline([1, 2], async (value) => value * 10, async (value) => value + 1)
    return [a, many.length, mapped, args.mode]
    `,
    { mode: 'fast' },
    {
      runAgent: async (task) => {
        calls.push(task)
        return `done:${task}`
      },
    },
  )
  assert.deepEqual(outcome.value, ['done:a', 2, [11, 21], 'fast'])
  assert.deepEqual(outcome.logs, ['fast'])
  assert.deepEqual(outcome.phases, ['scan'])
  assert.equal(calls.length, 3)
})

test('workflow：空脚本与超长脚本被拒绝', async () => {
  await assert.rejects(() => runWorkflowScript('', null, { runAgent: async () => 'x' }), /不能为空/)
  await assert.rejects(
    () => runWorkflowScript('x'.repeat(30_000), null, { runAgent: async () => 'x' }),
    /上限/,
  )
})
