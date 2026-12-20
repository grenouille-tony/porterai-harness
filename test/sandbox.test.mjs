import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkPath, parseSandboxMode } from '../dist/security/sandbox.js'

test('sandbox：三种模式解析，未知值回退 read-only', () => {
  assert.equal(parseSandboxMode('workspace-write'), 'workspace-write')
  assert.equal(parseSandboxMode('danger-full-access'), 'danger-full-access')
  assert.equal(parseSandboxMode('read-only'), 'read-only')
  assert.equal(parseSandboxMode('whatever'), 'read-only')
  assert.equal(parseSandboxMode(undefined), 'read-only')
})

test('sandbox：workspace-write 允许目录内读写，拒绝 .. 越界', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-sandbox-'))
  try {
    assert.equal(checkPath('workspace-write', dir, 'a.txt', true).ok, true)
    assert.equal(checkPath('workspace-write', dir, '../evil.txt', true).ok, false)
    const verdict = checkPath('workspace-write', dir, '../evil.txt', false)
    assert.equal(verdict.ok, false)
    assert.match(verdict.reason, /工作目录之外/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sandbox：read-only 拒绝写入但允许读取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-sandbox-'))
  try {
    writeFileSync(join(dir, 'a.txt'), 'x')
    assert.equal(checkPath('read-only', dir, 'a.txt', true).ok, false)
    assert.equal(checkPath('read-only', dir, 'a.txt', false).ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sandbox：受保护目录 .git / .porterai 不可写', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-sandbox-'))
  try {
    mkdirSync(join(dir, '.git'))
    const verdict = checkPath('workspace-write', dir, '.git/config', true)
    assert.equal(verdict.ok, false)
    assert.equal(verdict.code, 'PROTECTED_PATH')
    assert.equal(checkPath('workspace-write', dir, '.porterai/logs/x.jsonl', true).ok, false)
    assert.equal(checkPath('workspace-write', dir, '.porterai/logs/x.jsonl', false).ok, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sandbox：符号链接逃逸被拒绝（Windows 需管理员权限，失败则跳过）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'porterai-sandbox-'))
  const outside = mkdtempSync(join(tmpdir(), 'porterai-outside-'))
  try {
    writeFileSync(join(outside, 'secret.txt'), 'secret')
    try {
      symlinkSync(outside, join(dir, 'link'), 'junction')
    } catch {
      return // 无权限创建链接：跳过该断言
    }
    const verdict = checkPath('workspace-write', dir, 'link/secret.txt', true)
    assert.equal(verdict.ok, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('sandbox：cwd 是链接或短路径时，内部写入仍被允许', () => {
  const real = mkdtempSync(join(tmpdir(), 'porterai-sandbox-root-'))
  const holder = mkdtempSync(join(tmpdir(), 'porterai-sandbox-link-'))
  const link = join(holder, 'workspace')
  try {
    try {
      symlinkSync(real, link, 'junction')
    } catch {
      return // 无权限创建链接：跳过该断言
    }
    assert.equal(checkPath('workspace-write', link, 'a.txt', true).ok, true)
    assert.equal(checkPath('workspace-write', link, 'sub/dir/a.txt', true).ok, true)
  } finally {
    rmSync(holder, { recursive: true, force: true })
    rmSync(real, { recursive: true, force: true })
  }
})
