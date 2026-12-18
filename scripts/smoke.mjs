/**
 * 骨架自检（不需要浏览器、不需要装进 profile）：
 *
 *   1. 在 vm 里加载 client.js，假装 `window.__ModuleLoader__`，把 bundle 跑起来；
 *   2. 用一个假的 cordis ctx 调 apply()，验证：
 *      - 只 require('react')（其它模块直接抛错）；
 *      - overrideTokens 收到 PACKAGE_ID + 一整套 light/dark 双值 token；
 *      - settings.general.item 上注册了一行，id/order/locale 齐全；
 *      - 换强调色会重下一层（token 值确实变了）并写进 localStorage；
 *      - 行组件真的能渲染出三个按钮；
 *      - 五段音效的 URL、预载、开始 / 完成 / 失败事件、确认弹窗判定和卸载清理。
 *   3. 对实际 token 值做 WCAG 对比度体检（正文 ≥ 4.5:1，主文本 ≥ 7:1）。
 *
 * 跑法：node scripts/smoke.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import assert from 'node:assert/strict'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGE_ID = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).name
const ENTRY_ID = (/- id:\s*([^\s]+)/.exec(fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8')) || [])[1]
const STORAGE_KEY = PACKAGE_ID + '/accent'
const ROW_SLOT = 'settings.general.item'
const SOURCE = path.join(ROOT, 'client.js')

const failures = []
const notes = []

function check(label, fn) {
  try {
    fn()
    notes.push('  ok   ' + label)
  } catch (error) {
    failures.push(label + ': ' + (error && error.message ? error.message : String(error)))
    notes.push('  FAIL ' + label)
  }
}

async function checkAsync(label, fn) {
  try {
    await fn()
    notes.push('  ok   ' + label)
  } catch (error) {
    failures.push(label + ': ' + (error && error.message ? error.message : String(error)))
    notes.push('  FAIL ' + label)
  }
}

// ---------------------------------------------------------------- 假的运行时

const store = new Map()
const requireLog = []
const React = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children: children.flat(Infinity) }
  },
  useState(initial) {
    return [initial, function noopSetState() {}]
  }
}
function fakeRequire(name) {
  requireLog.push(name)
  if (name === 'react') return React
  throw new Error('bundle require an undeclared module: ' + name)
}

const soundAudio = []
const soundPlays = []
class FakeAudio {
  constructor(src) {
    this.src = src
    this.preload = ''
    this.currentTime = 0
    this.pauseCalls = 0
    this.playFailure = null
    soundAudio.push(this)
  }
  play() {
    soundPlays.push({ src: this.src, at: this.currentTime })
    if (this.playFailure !== null) return Promise.reject(this.playFailure)
    return Promise.resolve()
  }
  pause() {
    this.pauseCalls += 1
  }
}

const docListeners = new Map()
const appended = []
const sandbox = {
  console,
  Audio: FakeAudio,
  window: {
    __ModuleLoader__: {
      load(definition) {
        sandbox.__definition = definition
      }
    },
    localStorage: {
      getItem(key) {
        return store.has(key) ? store.get(key) : null
      },
      setItem(key, value) {
        store.set(key, String(value))
      }
    }
  },
  document: {
    addEventListener(type, handler, capture) {
      const listeners = docListeners.get(type) || []
      listeners.push({ handler, capture: Boolean(capture) })
      docListeners.set(type, listeners)
    },
    removeEventListener(type, handler, capture) {
      const listeners = docListeners.get(type) || []
      docListeners.set(type, listeners.filter((entry) => entry.handler !== handler || entry.capture !== Boolean(capture)))
    },
    head: {
      appendChild(node) {
        appended.push(node)
      }
    },
    body: {
      appendChild(node) {
        appended.push(node)
      }
    },
    querySelector() {
      return null
    },
    createElement() {
      return {
        dataset: {},
        className: '',
        textContent: '',
        setAttribute() {},
        remove() {}
      }
    }
  }
}
sandbox.globalThis = sandbox

vm.runInNewContext(fs.readFileSync(SOURCE, 'utf8'), sandbox, { filename: SOURCE })

const definition = sandbox.__definition
const plugin = definition ? definition.factory(fakeRequire) : null

// ---------------------------------------------------------------- 假的 ctx

const calls = { override: [], rows: [], locale: [], effects: [], injects: [] }

function makeObservable(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot() { return value },
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    listenerCount() { return listeners.size }
  }
}

function makeFeed(history) {
  const initial = history.slice()
  const windowState = makeObservable({
    entries: initial,
    hasMore: false,
    revision: 0,
    change: { kind: 'replace', entries: initial }
  })
  return {
    eventSource: { getSnapshot: windowState.getSnapshot, subscribe: windowState.subscribe },
    emit(entry) {
      const previous = windowState.getSnapshot()
      const entries = previous.entries.concat([entry])
      windowState.set({
        entries,
        hasMore: false,
        revision: previous.revision + 1,
        change: { kind: 'append', entries: [entry] }
      })
    },
    listenerCount: windowState.listenerCount
  }
}

const turnEvent = (type, turn, reason) => ({
  type: 'event',
  event: { type, seq: turn, time: turn, data: type === 'turn/end' ? { turn, reason } : { turn } }
})
const feedMain = makeFeed([turnEvent('turn/start', 0), turnEvent('turn/end', 0, { kind: 'completed' })])
const feedOther = makeFeed([turnEvent('turn/start', 0)])
const soundBindings = new Map([
  ['main', { sessionId: 'main', eventSource: feedMain.eventSource }],
  ['other', { sessionId: 'other', eventSource: feedOther.eventSource }]
])
const soundSessions = { binding(id) { return soundBindings.get(id) } }
const currentSession = makeObservable({ key: 'main' })
const soundUiSession = { adapter: { current: currentSession } }
const soundDisposers = []

function makeChildContext() {
  return {
    sessions: soundSessions,
    uiSession: soundUiSession,
    effect(fn, label) {
      calls.effects.push(label)
      const dispose = fn()
      if (label === 'theme-isaf: sound effects' && typeof dispose === 'function') soundDisposers.push(dispose)
      return function disposeEffect() {
        if (typeof dispose === 'function') dispose()
      }
    },
    locale: {
      register(namespace, dictionaries) {
        calls.locale.push({ namespace, dictionaries })
        return function unregister() {}
      }
    },
    slots: {
      inject(name, callback) {
        calls.injects.push('slot:' + name)
        return callback()
      },
      register(options, Component) {
        calls.rows.push({ options, Component })
        return function unregister() {}
      }
    }
  }
}

const ctx = {
  theme: {
    overrideTokens(source, tokens) {
      calls.override.push({ source, tokens })
      return function disposeLayer() {}
    }
  },
  effect(fn, label) {
    calls.effects.push(label)
    const dispose = fn()
    return function disposeEffect() {
      if (typeof dispose === 'function') dispose()
    }
  },
  inject(deps, callback) {
    calls.injects.push(deps.join(','))
    return callback(makeChildContext())
  }
}

// ---------------------------------------------------------------- 1. bundle 与插件对象

check('bundle 通过 __ModuleLoader__ 注册且 id 正确', () => {
  assert.ok(definition, '__ModuleLoader__.load 没有被调用')
  assert.equal(definition.id, PACKAGE_ID)
})

check('插件对象 = { name, inject, apply }', () => {
  assert.equal(plugin.name, PACKAGE_ID)
  assert.deepEqual([...plugin.inject], ['theme'])
  assert.equal(typeof plugin.apply, 'function')
})

// ---------------------------------------------------------------- 2. apply 行为

plugin.apply(ctx)

check('factory 只 require 了 react', () => {
  assert.deepEqual([...new Set(requireLog)], ['react'])
})

const BOOT_SOURCE_KEY = 'dsh-boot-video:source'
const BOOT_ASSET_KEY = 'dsh-boot-video:asset'
const BOOT_RECOVERY_KEY = 'dsh-theme-isaf:boot-video-recovery'
const savedBootKeys = new Map([BOOT_SOURCE_KEY, BOOT_ASSET_KEY, BOOT_RECOVERY_KEY].map((key) => [key, store.get(key)]))

function resetBootStorage(initial) {
  for (const key of [BOOT_SOURCE_KEY, BOOT_ASSET_KEY, BOOT_RECOVERY_KEY]) store.delete(key)
  for (const [key, value] of Object.entries(initial)) store.set(key, value)
}

await checkAsync('boot-video 联动：选中的固定素材缺失时自动导入并选回', async () => {
  const calls = []
  let hasAsset = false
  sandbox.window.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url === '/dsh-boot-video/asset/u-isaf-boot.mp4') return { ok: hasAsset }
    if (url === '/theme-isaf/assets/startup.mp4') return { ok: true, blob: async () => ({ size: 1234 }) }
    if (url === '/dsh-boot-video/import') return { ok: true, json: async () => ({ asset: { id: 'u-isaf-boot' } }) }
    throw new Error('unexpected fetch: ' + url)
  }
  try {
    resetBootStorage({ [BOOT_ASSET_KEY]: 'hdd' })
    await plugin.__internals.linkBootVideo()
    assert.equal(store.get(BOOT_ASSET_KEY), 'u-isaf-boot')
    assert.equal(store.get(BOOT_SOURCE_KEY), 'video')
    const upload = calls.find((call) => call.url === '/dsh-boot-video/import')
    assert.equal(upload && upload.method, 'POST')

    resetBootStorage({ [BOOT_ASSET_KEY]: 'u-isaf-boot' })
    calls.length = 0
    await plugin.__internals.linkBootVideo()
    assert.equal(store.get(BOOT_ASSET_KEY), 'u-isaf-boot')
    assert.ok(calls.some((call) => call.url === '/dsh-boot-video/import'))
  } finally {
    delete sandbox.window.fetch
  }
})

await checkAsync('boot-video 联动：已有文件且明确选 HDD / 其它素材 / 关闭时不抢选择', async () => {
  const calls = []
  let hasAsset = false
  sandbox.window.fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET' })
    if (url === '/dsh-boot-video/asset/u-isaf-boot.mp4') return { ok: hasAsset }
    throw new Error('unexpected fetch: ' + url)
  }
  try {
    resetBootStorage({ [BOOT_ASSET_KEY]: 'hdd', [BOOT_SOURCE_KEY]: 'video' })
    hasAsset = true
    await plugin.__internals.linkBootVideo()
    assert.equal(store.get(BOOT_ASSET_KEY), 'hdd')
    assert.equal(calls.some((call) => call.url === '/dsh-boot-video/import'), false)

    resetBootStorage({ [BOOT_ASSET_KEY]: 'u-someone' })
    hasAsset = false
    calls.length = 0
    await plugin.__internals.linkBootVideo()
    assert.equal(store.get(BOOT_ASSET_KEY), 'u-someone')
    assert.equal(store.has(BOOT_SOURCE_KEY), false)
    assert.equal(calls.some((call) => call.url === '/dsh-boot-video/import'), false)

    resetBootStorage({ [BOOT_ASSET_KEY]: 'hdd', [BOOT_SOURCE_KEY]: 'off' })
    calls.length = 0
    await plugin.__internals.linkBootVideo()
    assert.equal(calls.length, 0)
    assert.equal(store.get(BOOT_ASSET_KEY), 'hdd')
    assert.equal(store.get(BOOT_SOURCE_KEY), 'off')
  } finally {
    delete sandbox.window.fetch
    for (const [key, value] of savedBootKeys) {
      if (value === undefined) store.delete(key)
      else store.set(key, value)
    }
  }
})

check('apply 下了一层 override，source = 包名', () => {
  assert.equal(calls.override.length, 1)
  assert.equal(calls.override[0].source, PACKAGE_ID)
  assert.equal(calls.override[0].tokens['--dsw-alias-brand-primary'].light, '#3e6bac')
  assert.equal(calls.override[0].tokens['--dsw-alias-label-primary'].light, '#d8ecff')
  assert.equal(calls.override[0].tokens['--dsw-alias-label-caption'].light, '#86a7c6')
})

check('装了外壳样式与 CRT 扫描线层', () => {
  const shellStyle = appended.find((node) => node.dataset && node.dataset.pluginCss === PACKAGE_ID + '/shell-v7')
  assert.ok(shellStyle, '没有外壳 <style>')
  assert.match(shellStyle.textContent, /tsk-crt/)
  assert.match(shellStyle.textContent, /padding:12px/)
  assert.match(shellStyle.textContent, /radial-gradient\(ellipse 92% 78%/)
  assert.match(shellStyle.textContent, /rgba\(233,239,247,\.10\)/)
  assert.match(shellStyle.textContent, /color-mix\(in srgb,var\(--dsw-alias-bg-base\) 84%,transparent\)/)
  assert.match(shellStyle.textContent, /color-mix\(in srgb,var\(--dsw-specific-sidebar-fill\) 86%,transparent\)/)
  assert.doesNotMatch(shellStyle.textContent, /backdrop-filter:blur/)
  assert.match(shellStyle.textContent, /#root\{background:transparent/) 
  assert.match(shellStyle.textContent, /border-radius:0/)
  assert.match(shellStyle.textContent, /repeating-linear-gradient\(to right/)
  assert.match(shellStyle.textContent, /rgba\(0,0,0,\.045\)/)
  assert.match(shellStyle.textContent, /tsk-crt-sweep/)
  assert.match(shellStyle.textContent, /tsk-crt::after/)
  assert.ok(appended.some((node) => node.className === 'tsk-crt'), '没有 CRT 扫描线层')
})

check('外壳样式不再碰 _frame 的 ::before（Windows 标题栏拖拽区）', () => {
  const shellStyle = appended.find((node) => node.dataset && node.dataset.pluginCss === PACKAGE_ID + '/shell-v7')
  assert.ok(shellStyle, '没有外壳 <style>')
  // 布局用 [data-windows-titlebar] ._frame::before 撑出 -webkit-app-region:drag
  // 的标题栏拖拽条；主题再用 ID 选择器覆盖 height 就会让整窗无法拖动。
  assert.doesNotMatch(shellStyle.textContent, /_frame"\]::before/, '主题又给 _frame 加了 ::before，会压扁拖拽条')
  // 顶部 1px 冷蓝高光改用 inset box-shadow 保留。
  assert.match(shellStyle.textContent, /inset 0 1px 0 rgba\(126,183,230,\.45\)/, '顶部高光应改用 inset box-shadow')
})

check('强调色 chip 选中态用自身强调色，不再借浅色 dimmed token', () => {
  const rowStyle = appended.find((node) => node.dataset && node.dataset.pluginCss === PACKAGE_ID + '/settings-row')
  assert.ok(rowStyle, '没有设置行 <style>')
  assert.doesNotMatch(rowStyle.textContent, /button-primary-dimmed/)
  assert.match(rowStyle.textContent, /color-mix\(in srgb,var\(--tsk-dot-light\) 24%,transparent\)/)
})

check('设置 / 菜单 / 提示等表面 token 在 light 下也是深底', () => {
  const tokens = calls.override[0].tokens
  const surfaceNames = [
    '--dsw-alias-bg-module-platform',
    '--dsw-alias-bg-multi-select',
    '--dsw-alias-interactive-bg-hover-solid',
    '--dsw-alias-button-ghost-active-fill',
    '--dsw-alias-button-ghost-active-hover',
    '--dsw-specific-tip',
    '--dsw-menu-surface-fill',
    '--dsw-alias-menu-group-header-fill',
    '--dsw-alias-bg-document-preview',
    '--dsw-specific-login-input',
    '--dsw-alias-markdown-citation',
    '--dsw-alias-markdown-placeholder',
    '--dsw-alias-markdown-code-segment-unselected',
    '--dsw-alias-file-diff-added-bg',
    '--dsw-alias-file-diff-added-gutter',
    '--dsw-alias-file-diff-deleted-bg',
    '--dsw-alias-file-diff-deleted-gutter',
    '--dsw-alias-bg-mask-drop'
  ]
  for (const name of surfaceNames) {
    const pair = tokens[name]
    assert.ok(pair, '缺少表面 token：' + name)
    assert.ok(luminance(pair.light) < 0.2, name + ' 的 light 值太亮：' + pair.light + '（浅字会被吞掉）')
    assert.ok(luminance(pair.dark) < 0.2, name + ' 的 dark 值太亮：' + pair.dark)
    assert.ok(contrast(tokens['--dsw-alias-label-primary'].light, pair.light) >= 4.5, name + ' 上的浅字对比度不足')
  }
})

check('token 每个都是 { light, dark } 双值、6/8 位 hex', () => {
  const tokens = calls.override[0].tokens
  const names = Object.keys(tokens)
  assert.equal(names.length, 54, '应当是 48 个中性 + 6 个强调派生，实际 ' + names.length)
  for (const name of names) {
    assert.match(name, /^--dsw-[a-z0-9-]+$/, '不是 --dsw-* token：' + name)
    const pair = tokens[name]
    assert.equal(typeof pair, 'object', name + ' 不是对象')
    for (const mode of ['light', 'dark']) {
      assert.match(pair[mode], /^(#[0-9a-f]{6}|#[0-9a-f]{8})$/, name + ' 的 ' + mode + ' 值必须是 6/8 位 hex：' + pair[mode])
    }
  }
})

check('注册了 settings.general.item 一行', () => {
  assert.equal(calls.rows.length, 1)
  const options = calls.rows[0].options
  assert.equal(options.name, ROW_SLOT)
  assert.equal(options.id, ENTRY_ID)
  assert.equal(typeof options.order, 'number')
  assert.equal(options.locale, PACKAGE_ID)
  assert.equal(typeof calls.rows[0].Component, 'function')
  assert.ok(calls.injects.includes('slot:' + ROW_SLOT), '没有 inject 到 ' + ROW_SLOT)
})

check('注册了 zh + en 词典', () => {
  assert.equal(calls.locale.length, 1)
  const dictionaries = calls.locale[0].dictionaries
  assert.ok(dictionaries.zh['accent.title'])
  assert.ok(dictionaries.en['accent.title'])
})

check('行组件渲染出 3 个强调色按钮', () => {
  const Component = calls.rows[0].Component
  const element = Component({ t: (key) => key, getAccent: () => 'isaf', setAccent() {} })
  const buttons = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      node.forEach(walk)
      return
    }
    if (typeof node !== 'object') return
    if (node.type === 'button') buttons.push(node)
    if (node.children) walk(node.children)
  }
  walk(element)
  assert.equal(buttons.length, 3)
  for (const button of buttons) {
    assert.equal(typeof button.props.onClick, 'function')
    assert.match(button.props.style['--tsk-dot-light'], /^#[0-9a-f]{6}$/)
    assert.match(button.props.style['--tsk-dot-dark'], /^#[0-9a-f]{6}$/)
  }
  const pressed = buttons.filter((button) => button.props['aria-pressed'] === true)
  assert.equal(pressed.length, 1, '默认应当只有一个被选中')
})

check('点按钮会回写选中值', () => {
  const Component = calls.rows[0].Component
  const written = []
  const element = Component({ t: (key) => key, getAccent: () => 'isaf', setAccent: (id) => written.push(id) })
  const buttons = []
  const walk = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) return node.forEach(walk)
    if (typeof node !== 'object') return
    if (node.type === 'button') buttons.push(node)
    if (node.children) walk(node.children)
  }
  walk(element)
  buttons[1].props.onClick()
  assert.deepEqual(written, ['cyan'])
})

check('换色会重下 override 层并持久化', () => {
  const actions = calls.rows[0].options.inject()
  assert.equal(typeof actions.setAccent, 'function')
  assert.equal(actions.getAccent(), 'isaf')
  actions.setAccent('cyan')
  assert.equal(calls.override.length, 2, '第二次没有重新覆盖')
  assert.equal(calls.override[1].tokens['--dsw-alias-brand-primary'].light, '#0b6470')
  assert.equal(store.get(STORAGE_KEY), 'cyan')
  actions.setAccent('cyan')
  assert.equal(calls.override.length, 2, '同一个值不该重下')
  actions.setAccent('nope')
  assert.equal(calls.override.length, 2, '未知值应被忽略')
})

check('五段音效预载，订阅当前主会话，不补播历史', () => {
  assert.ok(calls.injects.includes('sessions,uiSession'))
  assert.deepEqual(soundAudio.map((audio) => audio.src), [
    '/theme-isaf/sounds/start.wav',
    '/theme-isaf/sounds/comfirm.wav',
    '/theme-isaf/sounds/cancel.wav',
    '/theme-isaf/sounds/complete.mp3',
    '/theme-isaf/sounds/failed.wav'
  ])
  assert.ok(soundAudio.every((audio) => audio.preload === 'auto'))
  assert.equal(feedMain.listenerCount(), 1)
  assert.equal(feedOther.listenerCount(), 0)
  assert.equal(currentSession.listenerCount(), 1)
  assert.equal(soundPlays.length, 0)
})

check('turn/start 播开始，completed 播完成，异常 turn/end 播失败', () => {
  const nameOf = (play) => play.src.split('/').pop()
  const startAudio = soundAudio.find((audio) => audio.src.endsWith('/start.wav'))
  startAudio.currentTime = 9
  feedMain.emit(turnEvent('turn/start', 1))
  assert.equal(soundPlays.length, 1)
  assert.equal(nameOf(soundPlays[0]), 'start.wav')
  assert.equal(soundPlays[0].at, 0)
  feedMain.emit({ type: 'transient', event: { type: 'assistant/live-chunk' } })
  feedMain.emit(turnEvent('turn/end', 1, { kind: 'error' }))
  feedMain.emit(turnEvent('turn/end', 2, { kind: 'aborted', reason: { kind: 'user' } }))
  assert.deepEqual(soundPlays.slice(1).map(nameOf), ['failed.wav', 'failed.wav'], '错误/强制中断应播失败音')
  feedMain.emit(turnEvent('turn/start', 2))
  assert.deepEqual(soundPlays.slice(3).map(nameOf), ['start.wav'])
  feedMain.emit(turnEvent('turn/end', 2, { kind: 'completed' }))
  assert.deepEqual(soundPlays.slice(4).map(nameOf), ['complete.mp3'])
})

check('所有非 completed 的 turn/end 都播失败音', () => {
  const before = soundPlays.length
  const reasons = [
    { kind: 'blocked' },
    { kind: 'max-tokens' },
    { kind: 'interrupted' },
    { kind: 'forked' },
    { kind: 'future-reason' },
    undefined
  ]
  for (let i = 0; i < reasons.length; i += 1) feedMain.emit(turnEvent('turn/end', 100 + i, reasons[i]))
  assert.equal(soundPlays.length, before + reasons.length)
  assert.ok(soundPlays.slice(before).every((play) => play.src.endsWith('/failed.wav')))
})

check('切换主会话退订旧事件流，切回只跟新增量', () => {
  const before = soundPlays.length
  currentSession.set({ key: 'other' })
  assert.equal(feedMain.listenerCount(), 0)
  assert.equal(feedOther.listenerCount(), 1)
  assert.equal(soundPlays.length, before, '切到含历史的会话不该补播')
  feedOther.emit(turnEvent('turn/end', 1, { kind: 'completed' }))
  assert.equal(soundPlays[soundPlays.length - 1].src, '/theme-isaf/sounds/complete.mp3')
  currentSession.set({ key: 'missing' })
  assert.equal(feedOther.listenerCount(), 0)
  currentSession.set({ key: 'main' })
  assert.equal(feedMain.listenerCount(), 1)
  assert.equal(soundPlays.length, before + 1)
})

function dom(tag, className = '', attributes = {}) {
  return {
    tagName: tag.toUpperCase(),
    className,
    attributes,
    children: [],
    parentElement: null,
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) },
    closest(selector) {
      let cursor = this
      while (cursor !== null) {
        if (selector === 'button' && cursor.tagName === 'BUTTON') return cursor
        if (selector === '[role="dialog"][aria-modal="true"]' && cursor.attributes.role === 'dialog' && cursor.attributes['aria-modal'] === 'true') return cursor
        cursor = cursor.parentElement
      }
      return null
    },
    querySelectorAll(selector) {
      assert.equal(selector, 'button')
      const found = []
      const walk = (node) => {
        for (const child of node.children) {
          if (child.tagName === 'BUTTON') found.push(child)
          walk(child)
        }
      }
      walk(this)
      return found
    }
  }
}

function attach(parent, child) {
  child.parentElement = parent
  parent.children.push(child)
  return child
}

function makeDialog({ shortcut = false, primary = true, outline = true, ghost = false } = {}) {
  const dialog = dom('div', 'X_dialog', {
    role: 'dialog',
    'aria-modal': 'true',
    ...(shortcut ? { 'data-shortcut-modal': '' } : {})
  })
  const footer = attach(dialog, dom('div', 'X_footer'))
  const buttons = {}
  if (primary) buttons.primary = attach(footer, dom('button', 'X_primary'))
  if (outline) buttons.outline = attach(footer, dom('button', 'X_outline'))
  if (ghost) buttons.ghost = attach(footer, dom('button', 'X_ghost'))
  return { dialog, footer, buttons }
}

function dispatchClick(target) {
  for (const listener of [...(docListeners.get('click') || [])]) listener.handler({ target })
}

check('确认弹窗 primary / outline 分别播确认 / 取消，其他按钮不播', () => {
  const confirm = makeDialog({ ghost: true })
  const icon = attach(confirm.buttons.primary, dom('span', 'icon'))
  const before = soundPlays.length
  dispatchClick(icon)
  dispatchClick(confirm.buttons.outline)
  assert.deepEqual(soundPlays.slice(before).map((play) => play.src.split('/').pop()), ['comfirm.wav', 'cancel.wav'])
  dispatchClick(confirm.buttons.ghost)
  const outside = attach(dom('div'), dom('button', 'X_primary'))
  dispatchClick(outside)
  const single = makeDialog({ outline: false })
  dispatchClick(single.buttons.primary)
  const settings = makeDialog({ shortcut: true })
  dispatchClick(settings.buttons.primary)
  dispatchClick(settings.buttons.outline)
  const noFooter = dom('div', '', { role: 'dialog', 'aria-modal': 'true' })
  const stray = attach(noFooter, dom('button', 'X_primary'))
  dispatchClick(stray)
  assert.equal(soundPlays.length, before + 2)
})

check('卸载退订会话、移除点击监听并停音，重复卸载安全', () => {
  assert.equal(soundDisposers.length, 1)
  soundDisposers[0]()
  assert.equal(feedMain.listenerCount(), 0)
  assert.equal(currentSession.listenerCount(), 0)
  assert.equal((docListeners.get('click') || []).length, 0)
  assert.ok(soundAudio.every((audio) => audio.pauseCalls === 1))
  const before = soundPlays.length
  feedMain.emit(turnEvent('turn/start', 3))
  dispatchClick(makeDialog().buttons.primary)
  assert.equal(soundPlays.length, before)
  soundDisposers[0]()
  assert.ok(soundAudio.every((audio) => audio.pauseCalls === 1))
})

// ---------------------------------------------------------------- 3. 对比度体检

function luminance(hex) {
  const n = parseInt(hex.slice(1, 7), 16)
  const channels = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  const linear = channels.map((channel) => {
    const s = channel / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
}
function contrast(a, b) {
  const [x, y] = [luminance(a), luminance(b)].sort((left, right) => right - left)
  return (x + 0.05) / (y + 0.05)
}

function blendOver(foreground, background, alpha) {
  const fg = parseInt(foreground.slice(1), 16)
  const bg = parseInt(background.slice(1), 16)
  const channels = [16, 8, 0].map((shift) => {
    const f = (fg >> shift) & 255
    const b = (bg >> shift) & 255
    return Math.round(f * alpha + b * (1 - alpha))
  })
  return '#' + channels.map((channel) => channel.toString(16).padStart(2, '0')).join('')
}
const table = []
const expectContrast = (label, foreground, background, minimum) => {
  const value = contrast(foreground, background)
  const passed = value >= minimum
  check(label + ' 对比度 ' + value.toFixed(2) + ':1 >= ' + minimum, () => {
    assert.ok(passed, label + ' 只有 ' + value.toFixed(2) + ':1')
  })
  return value
}

const actions = calls.rows[0].options.inject()
for (const accentId of ['isaf', 'cyan', 'amber']) {
  actions.setAccent(accentId)
  const tokens = calls.override[calls.override.length - 1].tokens
  for (const mode of ['light', 'dark']) {
    const bg = tokens['--dsw-alias-bg-base'][mode]
    const row = { accent: accentId, mode, tokens }
    row.primary = expectContrast('[' + accentId + '·' + mode + '] label-primary / bg-base', tokens['--dsw-alias-label-primary'][mode], bg, 7)
    row.secondary = expectContrast('[' + accentId + '·' + mode + '] label-secondary / bg-base', tokens['--dsw-alias-label-secondary'][mode], bg, 4.5)
    row.tertiary = expectContrast('[' + accentId + '·' + mode + '] label-tertiary / bg-base', tokens['--dsw-alias-label-tertiary'][mode], bg, 4.5)
    row.caption = expectContrast('[' + accentId + '·' + mode + '] label-caption / bg-base', tokens['--dsw-alias-label-caption'][mode], bg, 4.5)
    row.onBrand = expectContrast(
      '[' + accentId + '·' + mode + '] label-primary-foreground / brand-primary',
      tokens['--dsw-alias-label-primary-foreground'][mode],
      tokens['--dsw-alias-brand-primary'][mode],
      4.5
    )
    // 设置卡片 / 菜单 / chip 选中态：这三处曾出现「白底 + #d8ecff 浅字」。
    const chipAlpha = mode === 'light' ? 0.24 : 0.22
    const chipBg = blendOver(tokens['--dsw-alias-brand-primary'][mode], bg, chipAlpha)
    row.module = expectContrast('[' + accentId + '·' + mode + '] label-primary / bg-module-platform', tokens['--dsw-alias-label-primary'][mode], tokens['--dsw-alias-bg-module-platform'][mode], 4.5)
    row.menu = expectContrast('[' + accentId + '·' + mode + '] label-primary / menu-surface-fill', tokens['--dsw-alias-label-primary'][mode], tokens['--dsw-menu-surface-fill'][mode], 4.5)
    row.chip = expectContrast('[' + accentId + '·' + mode + '] label-primary / chip-selected', tokens['--dsw-alias-label-primary'][mode], chipBg, 4.5)
    table.push(row)
  }
}

// ---------------------------------------------------------------- 4. host 半

const host = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)

check('host 半 ENTRY_ID 与 cordis id 一致', () => {
  assert.equal(host.ENTRY_ID, ENTRY_ID)
})

const hostEvents = []
const hostRoutes = []
const hostCtx = {
  on(event, handler, options) {
    hostEvents.push({ event, handler, options })
    return function off() {}
  },
  inject(deps, callback) {
    return callback({
      effect(fn) {
        return fn()
      },
      webServer: {
        register(route) {
          hostRoutes.push(route)
          return function unregister() {}
        }
      }
    })
  }
}
// 自检不碰真实 profile 的 boot-video 目录：给它一个临时 user 素材根。
const hostFixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-isaf-host-'))
process.on('exit', () => {
  try { fs.rmSync(hostFixtureRoot, { recursive: true, force: true }) } catch {}
})
host.apply(hostCtx, { bootVideoRoot: hostFixtureRoot, sourceFile: path.join(ROOT, 'assets', 'startup.mp4') })
assert.equal(fs.existsSync(path.join(hostFixtureRoot, 'assets', 'user', 'u-isaf-boot.mp4')), true)

check('host 半向 webserver/index-inject 推了首帧样式', () => {
  assert.ok(hostEvents.length >= 1, '没有 index-inject 监听器')
  const styleEvent = hostEvents.find((event) => {
    const table = []
    event.handler(table)
    return table.some((row) => row.kind === 'style')
  })
  assert.ok(styleEvent, '没有推 style 的监听器')
  assert.equal(styleEvent.event, 'webserver/index-inject')
  assert.equal(styleEvent.options.prepend, true)
  const table = []
  styleEvent.handler(table)
  const styleRow = table.find((row) => row.kind === 'style')
  assert.match(styleRow.text, /\[data-dsh-boot\]/)
  assert.match(styleRow.text, /startup-poster\.png/)
  assert.doesNotMatch(styleRow.text, /startup\.gif/)
  assert.match(styleRow.text, /opacity: 0/)
})

check('host 半导出 boot-video 默认素材脚本，只补 null', () => {
  assert.equal(typeof host.BOOT_DEFAULTS_SCRIPT, 'string')
  assert.match(host.BOOT_DEFAULTS_SCRIPT, /dsh-boot-video:source/)
  assert.match(host.BOOT_DEFAULTS_SCRIPT, /dsh-boot-video:asset/)
  assert.match(host.BOOT_DEFAULTS_SCRIPT, /u-isaf-boot/)
  assert.match(host.BOOT_DEFAULTS_SCRIPT, /=== null/)
})

check('BOOT_DEFAULTS_SCRIPT 只补 null，不覆盖 off', () => {
  const run = (initial) => {
    const storage = new Map(Object.entries(initial))
    vm.runInNewContext(host.BOOT_DEFAULTS_SCRIPT, {
      window: { localStorage: {
        getItem(key) { return storage.has(key) ? storage.get(key) : null },
        setItem(key, value) { storage.set(key, String(value)) }
      } }
    })
    return storage
  }
  const empty = run({})
  assert.equal(empty.get('dsh-boot-video:source'), 'video')
  assert.equal(empty.get('dsh-boot-video:asset'), 'u-isaf-boot')
  const off = run({ 'dsh-boot-video:source': 'off' })
  assert.equal(off.get('dsh-boot-video:source'), 'off')
  assert.equal(off.has('dsh-boot-video:asset'), false)
  const chosen = run({ 'dsh-boot-video:source': 'video', 'dsh-boot-video:asset': 'u-someone' })
  assert.equal(chosen.get('dsh-boot-video:asset'), 'u-someone')
})

function runBootScript(script, initial) {
  const storage = new Map(Object.entries(initial))
  vm.runInNewContext(script, {
    window: { localStorage: {
      getItem(key) { return storage.has(key) ? storage.get(key) : null },
      setItem(key, value) { storage.set(key, String(value)) }
    } }
  })
  return storage
}

check('boot 恢复脚本：素材被清后把 hdd 选回 ISAF，标记后不覆盖用户改选', () => {
  const recovery = host.makeBootDefaultsScript('boot-recovery-1')
  const repaired = runBootScript(recovery, { [BOOT_SOURCE_KEY]: 'video', [BOOT_ASSET_KEY]: 'hdd' })
  assert.equal(repaired.get(BOOT_ASSET_KEY), 'u-isaf-boot')
  assert.equal(repaired.get(BOOT_RECOVERY_KEY), 'boot-recovery-1')

  // boot-video 再次挂载/刷新会复用同一份宿主脚本；用户改选 HDD 后必须尊重它。
  repaired.set(BOOT_ASSET_KEY, 'hdd')
  const chosenBack = runBootScript(recovery, Object.fromEntries(repaired))
  assert.equal(chosenBack.get(BOOT_ASSET_KEY), 'hdd')
  assert.equal(chosenBack.get(BOOT_RECOVERY_KEY), 'boot-recovery-1')

  // 下一次 boot-video 升级清掉文件时，宿主会换新标记，恢复再次生效。
  const nextRecovery = host.makeBootDefaultsScript('boot-recovery-2')
  const repairedAgain = runBootScript(nextRecovery, { [BOOT_SOURCE_KEY]: 'video', [BOOT_ASSET_KEY]: 'hdd' })
  assert.equal(repairedAgain.get(BOOT_ASSET_KEY), 'u-isaf-boot')
  assert.equal(repairedAgain.get(BOOT_RECOVERY_KEY), 'boot-recovery-2')

  const custom = runBootScript(nextRecovery, { [BOOT_ASSET_KEY]: 'u-someone' })
  assert.equal(custom.get(BOOT_ASSET_KEY), 'u-someone')
  assert.equal(custom.get(BOOT_SOURCE_KEY), 'video')
  assert.equal(custom.has(BOOT_RECOVERY_KEY), false)

  const off = runBootScript(nextRecovery, { [BOOT_SOURCE_KEY]: 'off', [BOOT_ASSET_KEY]: 'hdd' })
  assert.equal(off.get(BOOT_ASSET_KEY), 'hdd')
  assert.equal(off.has(BOOT_RECOVERY_KEY), false)

  const defaultOnly = runBootScript(host.BOOT_DEFAULTS_SCRIPT, { [BOOT_ASSET_KEY]: 'hdd' })
  assert.equal(defaultOnly.get(BOOT_ASSET_KEY), 'hdd')
  assert.equal(defaultOnly.has(BOOT_RECOVERY_KEY), false)
})

await checkAsync('宿主首次发现 boot-video 用户素材缺失时自动补回并注入一次性恢复脚本', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-isaf-boot-'))
  try {
    const sourceFile = path.join(ROOT, 'assets', 'startup.mp4')
    const first = host.ensureBootVideoAsset({ bootVideoRoot: tempRoot, sourceFile })
    assert.equal(first.available, true)
    assert.equal(first.restored, true)
    assert.equal(typeof first.recoveryToken, 'string')
    assert.ok(first.recoveryToken.length > 0)
    const seeded = path.join(tempRoot, 'assets', 'user', 'u-isaf-boot.mp4')
    assert.equal(fs.readFileSync(first.target).equals(fs.readFileSync(sourceFile)), true)
    assert.equal(first.target, seeded)

    const second = host.ensureBootVideoAsset({ bootVideoRoot: tempRoot, sourceFile })
    assert.equal(second.available, true)
    assert.equal(second.restored, false)
    assert.equal(second.recoveryToken, first.recoveryToken)

    // 模拟 boot-video 升级再次清空素材：新文件是新身份，需要一份新的恢复标记。
    fs.unlinkSync(seeded)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const third = host.ensureBootVideoAsset({ bootVideoRoot: tempRoot, sourceFile })
    assert.equal(third.available, true)
    assert.equal(third.restored, true)
    assert.notEqual(third.recoveryToken, first.recoveryToken)

    const tempRoot2 = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-isaf-boot-apply-'))
    try {
      const events = []
      const routes = []
      host.apply({
        on(event, handler, options) {
          events.push({ event, handler, options })
          return function off() {}
        },
        inject(deps, callback) {
          return callback({
            effect(fn) { return fn() },
            webServer: { register(route) { routes.push(route); return function unregister() {} } }
          })
        }
      }, { bootVideoRoot: tempRoot2, sourceFile })
      assert.equal(routes.length, 2)
      let script = null
      for (const entry of events) {
        if (entry.event !== 'webserver/index-inject') continue
        const rows = []
        entry.handler(rows)
        const row = rows.find((candidate) => candidate.kind === 'script')
        if (row) script = row.text
      }
      assert.ok(script, '缺失素材自动补回后没有注册 boot 恢复脚本')
      const recovery = /var recovery = "([^"]+)"/.exec(script)
      assert.ok(recovery, '恢复脚本没有带当前批次的标记')
      const state = runBootScript(script, { [BOOT_SOURCE_KEY]: 'video', [BOOT_ASSET_KEY]: 'hdd' })
      assert.equal(state.get(BOOT_ASSET_KEY), 'u-isaf-boot')
      assert.equal(state.get(BOOT_RECOVERY_KEY), recovery[1])
      assert.equal(fs.existsSync(path.join(tempRoot2, 'assets', 'user', 'u-isaf-boot.mp4')), true)

      // 宿主热重载再次 apply 时文件已存在，但同一批恢复的标记不能丢。
      const eventsAgain = []
      host.apply({
        on(event, handler, options) {
          eventsAgain.push({ event, handler, options })
          return function off() {}
        },
        inject(deps, callback) {
          return callback({
            effect(fn) { return fn() },
            webServer: { register() { return function unregister() {} } }
          })
        }
      }, { bootVideoRoot: tempRoot2, sourceFile })
      let scriptAgain = null
      for (const entry of eventsAgain) {
        if (entry.event !== 'webserver/index-inject') continue
        const rows = []
        entry.handler(rows)
        const row = rows.find((candidate) => candidate.kind === 'script')
        if (row) scriptAgain = row.text
      }
      assert.ok(scriptAgain, '二次 apply 后没有注入 boot 恢复脚本')
      const recoveryAgain = /var recovery = "([^"]+)"/.exec(scriptAgain)
      assert.ok(recoveryAgain)
      assert.equal(recoveryAgain[1], recovery[1])
      const stateAgain = runBootScript(scriptAgain, { [BOOT_SOURCE_KEY]: 'video', [BOOT_ASSET_KEY]: 'hdd' })
      assert.equal(stateAgain.get(BOOT_ASSET_KEY), 'u-isaf-boot')
      assert.equal(stateAgain.get(BOOT_RECOVERY_KEY), recovery[1])
    } finally {
      fs.rmSync(tempRoot2, { recursive: true, force: true })
    }
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
})

check('host 半注册了前缀资源路由', () => {
  assert.equal(hostRoutes.length, 2)
  for (const route of hostRoutes) {
    assert.equal(route.kind, 'prefix')
    assert.equal(typeof route.resource, 'function')
  }
  assert.deepEqual(hostRoutes.map((route) => route.path), ['/theme-isaf/assets', '/theme-isaf/sounds'])
})

const serve = hostRoutes.find((route) => route.path === '/theme-isaf/assets').resource
const serveSound = hostRoutes.find((route) => route.path === '/theme-isaf/sounds').resource
const assetUrl = (name) => 'http://127.0.0.1:3080/theme-isaf/assets/' + name
const soundUrl = (name) => 'http://127.0.0.1:3080/theme-isaf/sounds/' + name

await checkAsync('GET wallpaper.png 返回 image/png 与完整字节数', async () => {
  const response = await serve(new Request(assetUrl('wallpaper.png')))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.match(response.headers.get('cache-control'), /max-age=\d+/)
  const bytes = await response.arrayBuffer()
  assert.equal(bytes.byteLength, fs.statSync(path.join(ROOT, 'assets', 'wallpaper.png')).size)
  assert.equal(response.headers.get('content-length'), String(bytes.byteLength))
})

await checkAsync('GET startup-poster.png 返回 image/png 与完整字节数', async () => {
  const expected = fs.statSync(path.join(ROOT, 'assets', 'startup-poster.png')).size
  const response = await serve(new Request(assetUrl('startup-poster.png')))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
  assert.equal((await response.arrayBuffer()).byteLength, expected)
})

await checkAsync('GET startup.mp4 返回 video/mp4 与完整字节数', async () => {
  const expected = fs.statSync(path.join(ROOT, 'assets', 'startup.mp4')).size
  const response = await serve(new Request(assetUrl('startup.mp4')))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'video/mp4')
  assert.equal((await response.arrayBuffer()).byteLength, expected)
})

await checkAsync('HEAD 只回头、不带 body', async () => {
  const response = await serve(new Request(assetUrl('wallpaper.png'), { method: 'HEAD' }))
  assert.equal(response.status, 200)
  assert.equal(response.body, null)
  assert.equal(response.headers.get('content-type'), 'image/png')
})

await checkAsync('相对 URL 也能取到资源', async () => {
  const response = await serve({ url: '/theme-isaf/assets/wallpaper.png', method: 'GET' })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'image/png')
})

await checkAsync('未知资源与目录探测返回 404', async () => {
  const unknown = await serve(new Request(assetUrl('nope.png')))
  assert.equal(unknown.status, 404)
  const traversal = await serve(new Request('http://127.0.0.1:3080/theme-isaf/assets/%2e%2e/package.json'))
  assert.equal(traversal.status, 404)
})

await checkAsync('非 GET/HEAD 返回 405 且带 allow', async () => {
  const response = await serve(new Request(assetUrl('wallpaper.png'), { method: 'POST' }))
  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'GET, HEAD')
})

await checkAsync('五段音效按原文件名、MIME 与完整字节返回', async () => {
  const expected = [
    ['start.wav', 'audio/wav'],
    ['comfirm.wav', 'audio/wav'],
    ['cancel.wav', 'audio/wav'],
    ['complete.mp3', 'audio/mpeg'],
    ['failed.wav', 'audio/wav']
  ]
  for (const [name, type] of expected) {
    const response = await serveSound(new Request(soundUrl(name)))
    assert.equal(response.status, 200, name)
    assert.equal(response.headers.get('content-type'), type, name)
    assert.equal(response.headers.get('cache-control'), 'public, max-age=86400', name)
    const bytes = await response.arrayBuffer()
    assert.equal(bytes.byteLength, fs.statSync(path.join(ROOT, 'sounds', name)).size, name)
  }
})

await checkAsync('音效支持 HEAD，404/目录探测与 POST 的处理同资源路由', async () => {
  const head = await serveSound(new Request(soundUrl('complete.mp3'), { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.equal(head.body, null)
  assert.equal(head.headers.get('content-type'), 'audio/mpeg')
  for (const target of ['nope.wav', 'confirm.wav', '%2e%2e/package.json', '../package.json', 'start.wav/extra']) {
    const response = await serveSound(new Request(soundUrl(target)))
    assert.equal(response.status, 404, target)
  }
  const post = await serveSound(new Request(soundUrl('start.wav'), { method: 'POST' }))
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')
  const relative = await serveSound({ url: '/theme-isaf/sounds/start.wav', method: 'GET' })
  assert.equal(relative.status, 200)
})

// ---------------------------------------------------------------- 输出

console.log('\nbundle / host 自检')
for (const line of notes.filter((line) => !line.includes('对比度'))) console.log(line)

console.log('\n对比度体检（全部三个强调色）')
console.log('  ' + ['强调色·模式', '主文本', '次级', '三级', '说明文字', '品牌色上的文字', '模块底', '菜单底', '选中 chip'].join(' | '))
for (const row of table) {
  console.log('  ' + [
    row.accent + '·' + row.mode,
    row.primary.toFixed(2),
    row.secondary.toFixed(2),
    row.tertiary.toFixed(2),
    row.caption.toFixed(2),
    row.onBrand.toFixed(2),
    row.module.toFixed(2),
    row.menu.toFixed(2),
    row.chip.toFixed(2)
  ].join(' | '))
}

const contrastChecks = notes.filter((line) => line.includes('对比度'))
console.log('  (' + contrastChecks.length + ' 项对比度断言，' + (contrastChecks.length - failures.filter((f) => f.includes('对比度')).length) + ' 通过)')

if (failures.length > 0) {
  console.error('\n' + failures.length + ' 项失败：')
  for (const failure of failures) console.error(' - ' + failure)
  process.exitCode = 1
} else {
  console.log('\n全部通过。')
}
