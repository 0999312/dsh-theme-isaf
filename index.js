/**
 * 宿主半（Host half）。
 *
 * 主题的浏览器半在 client.js 里换 token；这里只做两件浏览器半做不到的事：
 *
 *   1. 首帧启动画面：DSH 的 boot DOM（#root > [data-dsh-boot]）在 React 挂载前
 *      就由入口 bundle 建好，浏览器插件加载时已经太晚。这里通过
 *      `webserver/index-inject` 把一段 <style> 塞进 <head> 最前面，让第一帧
 *      就是 ISAF 启动动画，而不是默认的 HARNESS 字标。
 *   2. 自带资源：内置的 /plugins/<pkg>/assets 只放行 svg/png/webp/jpg/jpeg，
 *      所以壁纸、启动动画与五段交互音效由本插件注册 /theme-isaf/assets 与
 *      /theme-isaf/sounds 前缀路由自己发。资源只读包内 assets/ 与 sounds/，
 *      文件名走精确白名单，不做目录穿越。
 *
 * 浏览器半用 `/theme-isaf/assets/wallpaper.png` 作 CRT 边框与设置行预览；
 * 启动画面优先由 dsh-boot-video 播放 `startup.mp4`，boot-video 缺席时
 * 用 `startup-poster.png` 做首帧静态封面。浏览器半用 `/theme-isaf/sounds/`
 * 下的五段音效反馈开始生成、确认、取消、正常完成与失败中断。这些路由都由本文件提供。
 *
 * @param {import('cordis').Context} ctx - 宿主侧插件上下文。
 */

import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Loader 插件行 id，与 cordis.patch.yml 的 `id:`、client.js 的 ENTRY_ID 保持一致。 */
export const ENTRY_ID = 'theme-isaf'

/** 路由前缀：对外暴露主题自带的启动画面与壁纸。 */
const ASSET_PREFIX = '/theme-isaf/assets'

/** 资源清单：只认这几个文件名，其余一律 404（顺带挡住 ../ 之类的探测）。 */
const ASSETS = new Map([
  ['/startup.mp4', { file: 'startup.mp4', type: 'video/mp4' }],
  ['/startup-poster.png', { file: 'startup-poster.png', type: 'image/png' }],
  ['/wallpaper.png', { file: 'wallpaper.png', type: 'image/png' }]
])

/** 音效路由：文件名与 sounds/ 中的原始文件一致，包含原始拼写 `comfirm.wav`。 */
const SOUND_PREFIX = '/theme-isaf/sounds'

const SOUNDS = new Map([
  ['/start.wav', { file: 'start.wav', type: 'audio/wav' }],
  ['/comfirm.wav', { file: 'comfirm.wav', type: 'audio/wav' }],
  ['/cancel.wav', { file: 'cancel.wav', type: 'audio/wav' }],
  ['/complete.mp3', { file: 'complete.mp3', type: 'audio/mpeg' }],
  ['/failed.wav', { file: 'failed.wav', type: 'audio/wav' }]
])

/** 与 client.js 的 BOOT_VIDEO_FIXED_ASSET / KEY 保持一致。 */
const BOOT_VIDEO_ASSET_ID = 'u-isaf-boot'
const BOOT_VIDEO_SOURCE_KEY = 'dsh-boot-video:source'
const BOOT_VIDEO_ASSET_KEY = 'dsh-boot-video:asset'
const BOOT_VIDEO_RECOVERY_KEY = 'dsh-theme-isaf:boot-video-recovery'
const BOOT_VIDEO_STARTUP = new URL('./assets/startup.mp4', import.meta.url)

/**
 * 宿主在 boot-video 启动前补默认素材；`recoveryToken` 非空时还负责把
 * “素材刚被重装清掉、boot-video 暂时退回 HDD”的旧选择一次性修回 ISAF。
 * 标记按恢复批次变化：恢复后的下一次刷新不会覆盖用户主动改选的 HDD。
 */
export function makeBootDefaultsScript (recoveryToken = '') {
  const recovery = typeof recoveryToken === 'string' ? recoveryToken : ''
  return `
(function () {
  try {
    var storage = window.localStorage;
    var source = storage.getItem('${BOOT_VIDEO_SOURCE_KEY}');
    if (source === 'off' || source === '550c') return;
    var asset = storage.getItem('${BOOT_VIDEO_ASSET_KEY}');
    var recovery = ${JSON.stringify(recovery)};
    var canRecover = recovery !== ''
      && storage.getItem('${BOOT_VIDEO_RECOVERY_KEY}') !== recovery
      && (asset === null || asset === 'hdd' || asset === '${BOOT_VIDEO_ASSET_ID}');
    if (source === null) storage.setItem('${BOOT_VIDEO_SOURCE_KEY}', 'video');
    if (canRecover) {
      if (asset !== '${BOOT_VIDEO_ASSET_ID}') storage.setItem('${BOOT_VIDEO_ASSET_KEY}', '${BOOT_VIDEO_ASSET_ID}');
      storage.setItem('${BOOT_VIDEO_RECOVERY_KEY}', recovery);
    } else if (asset === null) {
      storage.setItem('${BOOT_VIDEO_ASSET_KEY}', '${BOOT_VIDEO_ASSET_ID}');
    }
  } catch (error) {}
})()
`
}

export const BOOT_DEFAULTS_SCRIPT = makeBootDefaultsScript()

const requireFromTheme = createRequire(import.meta.url)

function makeRecoveryToken () {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
}

/**
 * 用已落盘素材的文件身份做恢复标记：同一次补回在宿主重新 apply（HMR）或
 * 重启后保持不变，文件被 boot-video 升级删掉再补回时得到新身份，恢复才再次生效。
 */
function bootVideoRecoveryToken (target) {
  try {
    const stat = statSync(target, { bigint: true })
    return [stat.dev, stat.ino, stat.birthtimeNs, stat.size].join('-')
  } catch (error) {
    return ''
  }
}

/**
 * 确保 boot-video 的用户素材目录里有主题的启动视频。
 *
 * `dsh-boot-video` 的导入素材放在自己的 `assets/user/`，插件重装/升级会清掉
 * 这个目录；浏览器里的旧选择随后也会被它的 `dropBrokenAsset` 改成默认 `hdd`。
 * 这里在宿主启动时按 boot-video 公开的素材约定自动补回固定素材，并在本次确实
 * 补回时生成一个恢复标记，交给启动脚本一次性修回选择。
 *
 * @param {{ bootVideoRoot?: string, sourceFile?: string }} [options] - 测试用路径覆盖。
 * @returns {{ available: boolean, restored: boolean, target?: string, recoveryToken?: string, error?: Error }}
 */
export function ensureBootVideoAsset (options = {}) {
  let bootVideoRoot = options.bootVideoRoot
  if (bootVideoRoot === undefined) {
    try {
      bootVideoRoot = dirname(requireFromTheme.resolve('dsh-boot-video/package.json'))
    } catch (error) {
      return { available: false, restored: false }
    }
  }

  const sourceFile = options.sourceFile ?? fileURLToPath(BOOT_VIDEO_STARTUP)
  const target = join(bootVideoRoot, 'assets', 'user', BOOT_VIDEO_ASSET_ID + '.mp4')
  if (existsSync(target)) {
    return { available: true, restored: false, target, recoveryToken: bootVideoRecoveryToken(target) || undefined }
  }

  let staging = ''
  try {
    if (!existsSync(sourceFile)) {
      return { available: false, restored: false, target, error: new Error('theme startup video is missing: ' + sourceFile) }
    }
    mkdirSync(dirname(target), { recursive: true })
    staging = target + '.isaf-seed-' + process.pid + '-' + makeRecoveryToken() + '.tmp'
    copyFileSync(sourceFile, staging)
    renameSync(staging, target)
    return { available: true, restored: true, target, recoveryToken: bootVideoRecoveryToken(target) || makeRecoveryToken() }
  } catch (error) {
    if (staging !== '') {
      try { rmSync(staging, { force: true }) } catch (cleanupError) {}
    }
    return { available: existsSync(target), restored: false, target, error }
  }
}

const ASSET_DIR = new URL('./assets/', import.meta.url)
const SOUND_DIR = new URL('./sounds/', import.meta.url)

/**
 * 首帧换皮：DSH 的 boot 节点稳定钩子是 `[data-dsh-boot]`，挂在 #root 下。
 * 这里用 ID + 属性选择器压过 dist 里的 `._boot_xxx`，并隐藏它自带的
 * wordmark / spinner / hint —— 动画本身已经包含系统字与徽章。
 *
 * 注意：不要往 boot 里塞节点。React 挂载时会 hydrateRoot 并用
 * dangerouslySetInnerHTML 复用 boot.innerHTML，塞自定义节点会破坏交接；
 * 纯 CSS 换背景是唯一安全的做法。
 */
export const BOOT_CSS = `
html:has(#root > [data-dsh-boot]),
body:has(#root > [data-dsh-boot]) {
  background-color: #000 !important;
}

#root > [data-dsh-boot] {
  position: relative !important;
  background-color: #000 !important;
  background-image:
    repeating-linear-gradient(to bottom, rgba(0, 0, 0, 0) 0px, rgba(0, 0, 0, 0) 2px, rgba(0, 0, 0, 0.22) 2px, rgba(0, 0, 0, 0.22) 3px),
    radial-gradient(ellipse at 50% 50%, rgba(24, 72, 128, 0.5) 0%, rgba(2, 8, 18, 0) 66%),
    radial-gradient(ellipse at center, rgba(0, 0, 0, 0) 52%, rgba(0, 0, 0, 0.62) 100%),
    url("/theme-isaf/assets/startup-poster.png") !important;
  background-position: center, center, center, center !important;
  background-size: cover, cover, cover, contain !important;
  background-repeat: no-repeat, no-repeat, no-repeat, no-repeat !important;
}

#root > [data-dsh-boot] > * {
  opacity: 0 !important;
  pointer-events: none !important;
}

#root > [data-dsh-boot]::before {
  content: "I.S.A.F. T.C. SYSTEM  //  BOOT SEQUENCE 4.03";
  position: absolute;
  left: 26px;
  bottom: 22px;
  z-index: 2;
  font: 500 10px/1.6 "Cascadia Mono", "Consolas", "SFMono-Regular", ui-monospace, monospace;
  letter-spacing: 0.22em;
  color: rgba(146, 198, 240, 0.64);
  text-shadow: 0 0 10px rgba(88, 163, 224, 0.55);
  pointer-events: none;
}

@media (max-width: 520px) {
  #root > [data-dsh-boot]::before {
    left: 14px;
    bottom: 14px;
    font-size: 8px;
    letter-spacing: 0.14em;
  }
}

@media (prefers-reduced-motion: reduce) {
  #root > [data-dsh-boot] {
    background-image:
      radial-gradient(ellipse at 50% 50%, rgba(24, 72, 128, 0.5) 0%, rgba(2, 8, 18, 0) 66%),
      url("/theme-isaf/assets/startup-poster.png") !important;
  }
}
`

/** 一个静态资源对应的 Response；HEAD 只回头。 */
async function assetResponse(request, asset, directory) {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return new Response('Method Not Allowed', {
      status: 405,
      headers: { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' }
    })
  }
  const data = await readFile(new URL(asset.file, directory))
  const headers = {
    'content-type': asset.type,
    'content-length': String(data.byteLength),
    // 本地资源，版本随包走；给一天缓存，避免每次刷新重拉启动视频。
    'cache-control': 'public, max-age=86400'
  }
  return new Response(request.method === 'HEAD' ? null : data, { status: 200, headers })
}

/** 按精确路径白名单从包内目录发一个文件；命中不了的一律 404。 */
async function serveResource(request, prefix, directory, entries) {
  let suffix = ''
  try {
    suffix = new URL(request.url, 'http://theme.local').pathname.slice(prefix.length)
  } catch (error) {
    return new Response('Bad Request', { status: 400 })
  }
  const asset = entries.get(suffix)
  if (asset === undefined) {
    return new Response('Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }
  return assetResponse(request, asset, directory)
}

/**
 * 挂载宿主半。
 * @param {import('cordis').Context} ctx
 */
export function apply (ctx, options = {}) {
  // 首帧样式：prepend 保证它排在 dist 的 CSS 之前，第一帧就生效。
  ctx.on('webserver/index-inject', function injectBootStyle (table) {
    table.push({ kind: 'style', text: BOOT_CSS })
  }, { prepend: true })

  // 先自动补素材（含 boot-video 重装后的空目录），再让启动脚本在它挂载前修回选择。
  const bootVideo = ensureBootVideoAsset(options)
  if (bootVideo.error) console.warn('[theme-isaf] boot-video asset auto-seed failed', bootVideo.error)
  if (bootVideo.available) {
    // 素材已存在也要带上它自己的标记：宿主升级后可能连续 apply 两次，第一次
    // 已把文件补回，第二次不能因此丢掉还未送达浏览器的恢复脚本。
    const bootstrap = bootVideo.recoveryToken ? makeBootDefaultsScript(bootVideo.recoveryToken) : BOOT_DEFAULTS_SCRIPT
    ctx.on('webserver/index-inject', function injectBootDefaults (table) {
      table.push({ kind: 'script', text: bootstrap })
    }, { prepend: true })
  }

  // webServer 可能晚于本插件就绪；ctx.inject 会等它出现，插件不因此挂起。
  ctx.inject(['webServer'], function registerAssets (child) {
    const routes = [
      { prefix: ASSET_PREFIX, directory: ASSET_DIR, entries: ASSETS, label: 'theme-isaf: boot assets' },
      { prefix: SOUND_PREFIX, directory: SOUND_DIR, entries: SOUNDS, label: 'theme-isaf: sounds' }
    ]
    for (const route of routes) {
      child.effect(function assetRouteEffect () {
        return child.webServer.register({
          kind: 'prefix',
          path: route.prefix,
          resource: function serveAsset (request) {
            return serveResource(request, route.prefix, route.directory, route.entries)
          }
        })
      }, route.label)
    }
  })
}
