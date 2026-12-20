/**
 * 主题初始化：在 CSS 之前执行，避免刷新时先闪一下深色再切浅色。
 *
 * - 存储值：light / dark（默认 dark）
 */
;(() => {
  try {
    const key = 'porterai.theme'
    const stored = localStorage.getItem(key)
    const mode = stored === 'light' ? 'light' : 'dark'
    const dark = mode === 'dark'
    document.documentElement.dataset.theme = dark ? 'dark' : 'light'
    document.documentElement.dataset.themeMode = mode
    const meta = document.querySelector('meta[name="theme-color"]')
    if (meta !== null) meta.setAttribute('content', dark ? '#0a0c11' : '#f6f7f9')
  } catch {
    document.documentElement.dataset.theme = 'dark'
    document.documentElement.dataset.themeMode = 'dark'
  }
})()
