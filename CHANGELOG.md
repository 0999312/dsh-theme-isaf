# Changelog

## 0.1.11 — 2026-12-18

- 修复：`dsh-boot-video` 升级会清空自己的 `assets/user`，主题的固定素材 `u-isaf-boot.mp4` 随之丢失，
  boot-video 会把旧选择退回默认 `hdd`。宿主半现在按 boot-video 的固定素材约定自动补回文件，
  并在它启动前把被回退的选择恢复到 `u-isaf-boot`，不再依赖临时手工复制或重新打开设置。
- 恢复只发生一次：标记由补回文件的身份生成，在宿主热重载 / 重启后保持不变；boot-video 再次清掉素材、
  文件重新补回后才生成新标记。恢复过的用户主动改选 HDD、其它素材或关闭开机动画时不会被反复覆盖。
- 浏览器半的导入后备仅修复空选择、`hdd` 的丢失回退与固定素材自身，不抢用户明确选择的其它素材或关闭状态。
- 自检扩到 38 项契约 + 48 项对比度（共 86 项），覆盖素材自动补回、一次性恢复、宿主二次 apply 与素材再次丢失。

## 0.1.10 — 2026-12-18

- 新增第五段交互音效 `failed.wav`：主会话的 `turn/end` 只要 `reason.kind !== 'completed'` 就播放失败音，
  覆盖强制中断（`aborted`）、报错（`error`）、阻塞（`blocked`）、输出超限（`max-tokens`），
  以及 `interrupted`、`forked`、后续扩展或缺少 reason 的结束事件；正常完成仍只播 `complete.mp3`。
- `/theme-isaf/sounds` 路由与客户端预载列表加入 `failed.wav`，素材随包发布。
- 自检扩到 34 项契约 + 48 项对比度（共 82 项），覆盖五段素材路由与所有非正常结束判定。

## 0.1.9 — 2026-12-18

- 兼容范围更新为 DSH `>=0.3.0-rc.3 <0.4.0-0`；客户端清单补上会话服务与 UI 会话依赖。
- 新增四段交互音效：开始生成播 `start.wav`，确认弹窗播 `comfirm.wav`（保留素材原始拼写），
  取消弹窗播 `cancel.wav`，主会话 `turn/end` 且 `reason.kind === 'completed'` 才播 `complete.mp3`。
- 音效跟随当前主会话的新事件，不补播历史；切换会话会解绑旧流，卸载会退订、移除监听并停音。
  确认 / 取消只认官方确认对话框底部的 primary / outline 按钮，排除设置面板与普通按钮。
- 宿主自建 `/theme-isaf/sounds` 只读前缀路由，四段素材随包发布；`/theme-isaf/assets` 不变。
- 自检扩到 33 项契约 + 48 项对比度，覆盖音效 URL / MIME / 完整字节、事件判定、弹窗判定与卸载清理。

## 0.1.8 — 2026-11-09

- 修复：开启主题后窗口顶部无法拖动。0.1.7 给 `_frame` 加的 `::before` 1px 高光线覆盖了 Windows 无边框窗口的
  `-webkit-app-region:drag` 拖拽条（布局用它撑满标题栏）；改用 frame 的 inset box-shadow 画高光，
  并加回归断言禁止再碰 `_frame::before`。
- 修复：设置里外观主题卡片、stepper、switcher 等浅色选项在 light 模式下白底浅字。新增 20 个「模块表面」token
  （`bg-module-platform`、`menu-surface-fill`、`specific-tip`、markdown 占位/引用、文件 diff、拖拽遮罩等），
  light 一律压成深蓝，token 总数 34 → 54。
- 修复：强调色 chip 选中态借用 `--dsw-alias-button-primary-dimmed`（light 近白灰）；改成用当前强调色 `color-mix` 自绘。
- 自检扩到 26 项契约 + 48 项对比度（新增模块底、菜单底、选中 chip 三组），全过。

## 0.1.7 — 2026-11-08

- 以 `startup-poster.png` 为配色参考：壁纸改为中心留亮、边缘压暗的冷蓝径向遮罩，突出 ISAF 徽章。
- 主面板外圈加入极轻的青色辉光，顶部加 1px 冷蓝高光线。
- CRT 改为 4.5% 黑扫描线 + 9 秒极轻滚动扫描 + 7 秒轻微闪烁；保留 reduced-motion 降级。
- 仍为 23 项契约 + 30 项对比度全过。
- README 按 ISAF /《皇牌空战 04》背景重写，补充战役时间线、主题设定映射、版权边界与引用来源。
- 仓库整理：收进 `WORKFLOW.md` 与 `scripts/palette.ps1`，清理主题开发临时目录。

## 0.1.6 — 2026-11-08

- 启动动画替换为新的 ISAF 预简报视频（`assets/startup.mp4`，H.264 + AAC，638×478，5.53s）。
- 新增 `assets/startup-poster.png`，作为未安装 `dsh-boot-video` 时的静态首帧封面。
- 宿主资源路由改为 `startup.mp4` + `startup-poster.png` + `wallpaper.png`，移除旧版 `startup.gif`。
- 更新 README、WORKFLOW 与自检断言，仍为 23 项契约 + 30 项对比度全过。

## 0.1.5 — 2026-11-08

- light 与 dark 都改为深蓝 HUD；主面板直角、无圆角。
- 半透明面板改为 `color-mix`，移除会吞掉壁纸的 `backdrop-filter`。
- 修复「新会话」「费用明细」等浅色组件在深色 HUD 下的白底浅字。
- CRT 扫描线减淡到 4px 周期 / 3.5% 黑线，保留 HUD 网格与轻暗角。

## 0.1.0 — 2026-11-07

- 首个可用版本：ISAF 双模 token、三种强调色、壁纸边框、设置行、启动动画与 boot-video 联动。
