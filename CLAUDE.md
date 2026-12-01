# Git Rebase Visual — Project Instructions

## Versioned Code Review Workflow

The project keeps external versioned code-review reports and project responses separate so that review history remains auditable.

### External review report

- For every released or reviewed version, create a new independent report under `docs/review/` named exactly:

  ```text
  code-review-<major>-<minor>-<patch>.md
  ```

  Example: `code-review-0-3-0.md`.

- A code-review report assesses that version's code. Do **not** edit, rewrite, rename, merge, or delete an existing `code-review-*.md` while replying to it.
- A new review always receives a new versioned filename. Never overwrite a previous review.

### Review coverage ledger

- Before beginning a code review, read `docs/review/code-review-commit.md` first.
- Treat a commit as already reviewed only when its exact full SHA is recorded in that ledger with a review report path. Do not repeat an already recorded review unless the user explicitly requests a re-review.
- Review every commit reachable from the requested target that is not covered by the ledger. State the reviewed SHA/range in the new report's baseline section.
- Immediately after completing a review, update `code-review-commit.md` in the same change with the exact commit SHA, subject, review filename, response filename (if one exists), review status, and date. Never remove historical ledger entries.
- A review response or implementation fix does not make its own commit reviewed. It requires a subsequent independent `code-review-<major>-<minor>-<patch>.md` entry.

### Review response

- Write project responses in versioned files `docs/review/review-response-<major>-<minor>-<patch>.md`.
- For a report named `code-review-X-Y-Z.md`, create/replace the response file for that version, `review-response-X-Y-Z.md`, with one top-level section named exactly:

  ```markdown
  ## X-Y-Z 回复（对应 `code-review-X-Y-Z.md`）
  ```

- Do not revise prior response files after a later review arrives. Add the next version file instead; for example `review-response-0-4-0.md` after `review-response-0-3-0.md`.
- Each response section must include:
  1. the review baseline/version;
  2. a decision for every finding: fixed, intentionally not changed, or deferred;
  3. exact implementation and test evidence for fixed findings;
  4. a concrete reason for every finding not changed or deferred;
  5. final verification commands and results.
- Mark checkboxes `[x]` only for findings actually fixed and verified. Retain `[ ]` for deferred or rejected items and write the reason directly below.

### UI 设计约束（0.9.x 经验总结）

这个侧边栏是**高频 IDE 界面**，不是营销页。以下约束来自 0.9.0–0.9.2 的修复与独立评审，新增 UI 默认必须遵守；确有例外时在提交信息里写明理由。

**动效**
- 默认不加。允许的只有：按钮按压 `scale(0.97)`、浮层从触发点生长（150/125ms）、toast 与横幅淡入（180/150ms）。
- **禁止给列表行加入场动画**：`renderList()`/`renderChanges()` 每次选择都 `innerHTML=""` 重建，动画会随每次点击重播。
- **键盘触发的浮层不播动画**（每天上百次，延迟会被感知为卡顿）；tooltip 首次延迟 400ms、同一列表内后续相邻行立即出现。
- 不使用 `@starting-style`：`engines.vscode ^1.85` 对应 Chromium 114，该特性需要 117。显隐切换用 `animation`，属性渐变用 `transition`。

**布局稳定性**
- 会显隐的条/浮层不要参与文档流，或预留固定高度——`#direction` 曾因此在拖拽起手时把整个列表顶下 24px。
- 拖拽插入线用 `inset box-shadow`，不要用 `border`：content-box 下 `border-top` 会改变行高，拖拽时下方所有行跳动。
- 浮层 `transform-origin` 取触发点，不用默认 center（modal 除外）。
- 任何浮层都要 `max-height: calc(100vh - 8px); overflow-y: auto`：`.menu` 曾只有 `max-width`，340×400 的侧栏里菜单底部 504px、危险动作区既出界又滚不到。
- 长内容横幅/浮层里，动作按钮不能跟内容一起滚：内容放内部滚动区，动作栏固定在底部且背景不透明。冲突 banner 限 45vh 后，Continue/Skip/Abort 曾整块落在 scrollport 下方。

**颜色与对比度**
- 只用 `--vscode-*`，并优先**成对 token**：`badge-foreground` 配 `badge-background`、`button-foreground` 配 `button-background`、`gitDecoration.*` 配文件状态、`list-activeSelectionForeground` 配选中底色。
- 前景与背景同色时（如 primary 焦点环）必须换 token 或改画到内侧，不能以"能看见"收尾。
- 门槛：正文 4.5:1；焦点指示器与图标 3:1。祖先 `opacity` 必须乘进有效对比度再判定。
- **`opacity` 不能表达容器级禁用/待定**：`.item.disabled{opacity:.5}` 会把聚焦时的蓝色底一起洗淡（禁用项聚焦后文字仅 1.56:1）。只淡化文字与图标，保留不透明的选中底。
- **High Contrast 的列表填充是 10% 叠加，不是不透明白色**：`list.hoverBackground` 在 hcDark 是 `white.transparent(.1)`，`list.inactiveSelectionBackground` 在 hcDark **没有定义**、回落到 hover。**用夹具把不透明色钉进 HC 再据此判对比度，会造出根本不存在的 1:1 缺陷**——0.9.x 的"HC 白底白字 P1"就是这么来的，代价是一次返工。
- **`errorForeground` 不是通用错误文字色**：light_modern 里它是 `#F85149`（为深色编辑器背景挑的亮红），画在 `#E5E5E5` 次按钮上只有 2.66:1。破坏性文案用 `list-errorForeground`（浅色 `#B01011`）或红底 + `button-foreground`。
- **`*IconForeground` 只用于图标**：inline toast 曾直接拿 `notificationsInfoIcon-foreground` 当正文色（深 3.96 / 浅 2.93）。正文用 `foreground`。

**焦点与键盘**
- 任何 `innerHTML` 重建前捕获焦点身份（`data-hash` / `data-path`+`group` / `data-action`），重建后恢复；`document.hasFocus()` 为假时不抢焦点。
- **fallback 永不落到 `.danger-btn`**：Continue 因冲突变 disabled 时曾自动聚焦 `Skip（丢弃 patch）`，再按一次 Enter 就可能丢 commit。
- 禁用项用 `aria-disabled` 而非原生 `disabled`，否则禁用理由读不到、焦点循环也会跳过它。
- **焦点恢复只存身份，不存节点**：菜单关闭时曾对 `renderList()` 之前那一行调用 `focus()`，节点早已脱离文档，焦点落回 BODY、方向键失灵。关闭路径和打开路径一样，要用 `data-hash` 等身份重新查找。
- **选中态与聚焦态必须一眼可辨**：两者都用 `focusBorder` 1px、只差 `outline-offset`，用户看不出哪一行"已选中但没聚焦"。选中用背景/边框，聚焦用 2px 或另一个 ≥3:1 的 token。

**语义**
- `listbox` 内只能有 `option`/`group`；用 roving tabindex + `↑/↓/Home/End`；`aria-multiselectable` 必须与真实多选行为一致。
- 播报的数量必须是**当前可达**的数量：折叠或过滤后不能仍说"共 8 项"（读屏器读 `option` 的 name，不是 `listbox` 的 label）。

**宿主与刷新**
- 写锁不得跨越 `refresh()`：写完成后先释放锁再刷新，刷新单飞并 latest-wins。
- busy 拒绝必须在侧栏可见，不能只发编辑器 warning。

**验证方式**
- 视觉结论要有真实渲染 + 计算样式 + 像素 diff；新增测试必须能在修复前的提交上失败。
- 先排除工具伪影再下产品结论（例如未求值的模板字面量会让 `\\n` 变成字面量、`getComputedStyle` 对 `::-webkit-search-cancel-button` 恒返回 UA 值；`-webkit-line-clamp` 会漏出被裁的原文，别当成真实裁切）。
- **夹具里的 token 只能来自主题文件或 registry 原值**。为了"贴近旧版本"手工钉一个颜色、或把解析不出的表达式置空，都会把工具的假设写成产品的缺陷；解析不了的 token 要显式报告，不能用近似值冒充。
- 转述别人的测量前先核对该测量成立的前提。二手数据一旦被当成既定事实派给实现方，返工成本是核实成本的十倍。
- HC 的 token 大多不在主题 JSON 里，来自 workbench registry 默认值；查 HC 对比度必须取 registry，不能只读主题文件。
- 反应式测试不要固定 sleep 等后台任务：push 结束后"先放锁再刷新"仍在跑，`t.after` 删掉临时仓库会让 git spawn ENOENT，runner 记为失败。等队列真正 idle 再清理。

### Documentation consistency

- When review-related docs are renamed, update links in `docs/`, `README.md`, `RELEASE.md`, and other project documentation in the same change.
- Keep P2 follow-up tasks in `docs/improvement/improvement.md`; reference their original review finding/version.
- Do not add review-source documents, tests, development-only assets, or local tooling state to the VSIX package.
