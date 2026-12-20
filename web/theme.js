/**
 * 主题初始化：在 CSS 之前执行，避免刷新时先闪一下深色再切浅色。
 *
 * - 存储值：auto / light / dark
 * - auto 跟随系统；具体解析在 app.js 里也会做一次（系统切换时更新）
 */
;(() => {
  try {
    const key = 'porterai.theme'
    const stored = localStorage.getItem(key)
    const mode = stored === 'light' || stored === 'dark' || stored === 'auto' ? stored : 'auto'
    const dark =
      mode === 'dark' ||
      (mode === 'auto' && window.matchMedia('(prefers-color-scheme: dark)').matches)
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.dataset.themeMode = mode
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta !== null) meta.setAttribute('content', dark ? '#0a0c11' : '#f6f7f9')
  } catch {
    document.documentElement.dataset.theme = 'dark'
    document.documentElement.dataset.themeMode = 'auto'
  }
})()
