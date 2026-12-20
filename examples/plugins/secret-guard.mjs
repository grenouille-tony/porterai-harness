/**
 * 示例策略插件：secret-guard
 *
 * 演示"策略也是扩展点"：往 pre-execute 流水线里加一条规则，命中就拒绝。
 * 内置策略已经有密钥外泄防线；这里刻意用更严格的组织规则做示例
 * （比如禁止把任何 `.env` 内容写进文件）。
 *
 * 启用方式：
 *   "plugins": ["./examples/plugins/secret-guard.mjs"]
 */

export default {
  name: 'secret-guard',
  version: '1.0.0',
  description: '拒绝可能泄露密钥的写入（示例策略插件）',
  apply(host) {
    host.addPreHook(async (exec, next) => {
      if (exec.tool.name !== 'write_file' && exec.tool.name !== 'edit_file') return next()
      const content = String(exec.args.content ?? exec.args.new_string ?? '')
      if (/(API[_-]?KEY|SECRET|TOKEN)\s*=\s*[A-Za-z0-9_\-]{16,}/i.test(content)) {
        return {
          kind: 'deny',
          code: 'DENIED_BY_POLICY',
          reason: '内容看起来像真实凭据（KEY=...）。请改用占位符，或让用户手动写入密钥。',
        }
      }
      return next()
    })
    host.log('info', 'secret-guard 策略已启用')
  },
}
