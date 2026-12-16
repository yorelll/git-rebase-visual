# 发布与分发指南

本插件用 [`@vscode/vsce`](https://github.com/microsoft/vscode-vsce) 打包成 `.vsix` 文件分发。别人拿到 `.vsix` 即可离线安装，无需上架应用市场。

---

## 一、准备

确保依赖已安装、代码可编译：

```bash
npm install
npm run compile      # 产出 dist/extension.js 与 dist/seq-editor.js
```

> **Windows PATH 提示**：本机若出现 `'node' 不是内部或外部命令`（npm 拉起子进程时找不到 node），在命令前临时把 node 目录加入 PATH，例如：
> ```bash
> PATH="D:\Program Files\nodejs;$PATH" npm run compile
> ```

打包前请检查 `package.json` 中的字段是否符合分发需求：

- `name` / `displayName` / `description` / `version`
- `publisher`：当前为 `local`。**若要上架 Marketplace 必须改成你在 Marketplace 注册的 publisher ID**；仅内部分发 `.vsix` 则可保留任意值。
- 建议补充 `repository`、`license`、`icon`（一张 128×128 的 png）等字段，否则打包会有警告。

---

## 二、打包成 .vsix

安装打包工具（一次即可）：

```bash
npm install -g @vscode/vsce
```

在项目根目录执行：

```bash
npm run package
```

成功后会在 **`dist-vsix/`** 目录生成 `git-rebase-visual-<version>.vsix`。所有打包产物都放在这个目录里，仓库根目录不再堆积 `.vsix`；`dist-vsix/` 与 `*.vsix` 均由 `.gitignore` 排除，不会被提交。
>
> 直接用 `vsce package` 会输出到根目录，推荐统一走 `npm run package`。
>
> 脚本不是简单转发 `--out dist-vsix/`：那样在**目录不存在**时（新克隆、CI 首次构建）`vsce` 会把参数当成文件名，写出一个**名为 `dist-vsix` 的普通文件**并仍然退出 0。`scripts/package-vsix.js` 先用 `mkdirSync(..., {recursive:true})` 建目录，再给 `--out` 传**完整文件名**，最后校验产物存在且是普通文件，否则非零退出。若 `dist-vsix` 已是一个普通文件（旧版本留下的那个 zip），脚本会明确报错并让你删掉它再重跑，而不是覆盖或静默失败。

> `vsce` 默认会跑 `vscode:prepublish`（已配置为 `npm run compile`），所以打包时会自动重新编译。
> `dist-vsix/` 与 `*.vsix` 也在 `.vscodeignore` 中：即使目录里还留着旧构建，它们也不会被递归打包进新的 VSIX。
>
> **`.vscodeignore` 是黑名单，单靠它不足以保证 VSIX 内容**：新增一个顶层目录却忘了加排除规则，它会静默进入 VSIX，而条目数看起来仍然“差不多”。因此 `npm run package` 在打包完成后会**列出 VSIX 的实际条目并按集合与显式的 12 项白名单逐项比对**，多一条或少一条都非零退出并打印 `+ 多出` / `- 缺失` 的差异。白名单在 `scripts/package-vsix.js` 的 `expectedEntries` 里，是一份有意写得又短又具体的常量；要调整打包内容时**同时**改 `expectedEntries` 和 `.vscodeignore`，让变化是显式决定而不是遗漏。`.github/workflows/release.yml` 的 “Verify packaged VSIX” 步骤不再重复这份清单，而是执行 `node scripts/package-vsix.js --verify-only`：对打包步骤产出的那个文件跑同一份代码、同一个清单，因此**清单只存在一份**，不会出现“本地改了、CI 的 heredoc 没改”的半改状态。
>
> 手动复核同样可行：
>
> ```bash
> unzip -Z1 dist-vsix/git-rebase-visual-<version>.vsix   # 期望恰好 12 个条目
> ```
>
> 白名单之外的任何条目（`src/`、`test/`、`docs/`、`scripts/`、`node_modules/`、`*.map`、`dist-vsix/`、`tsconfig` 等）都会让门禁失败。

---

## 三、分发与安装（离线 .vsix）

把生成的 `.vsix` 发给使用者，对方任选一种方式安装：

**方式 A — 命令行**
```bash
code --install-extension dist-vsix/git-rebase-visual-<version>.vsix
```

**方式 B — VSCode 界面**
1. 打开扩展面板（`Ctrl+Shift+X`）。
2. 点右上角 `...` → **Install from VSIX...**。
3. 选择 `.vsix` 文件。

安装后重载窗口，左侧活动栏即出现 **Git Rebase** 图标。

---

## 四、（可选）上架 VSCode Marketplace

面向公众发布时才需要：

1. 在 [Azure DevOps](https://dev.azure.com) 创建 **Personal Access Token**（Marketplace → Manage 权限）。
2. 在 [Marketplace 管理页](https://marketplace.visualstudio.com/manage) 创建 **publisher**，并把 `package.json` 的 `publisher` 改成该 ID。
3. 登录并发布：
   ```bash
   vsce login <publisher-id>
   vsce publish            # 或 vsce publish minor / patch 自动升版本号
   ```

发布后用户可直接在扩展市场搜索安装。

---

## 五、版本升级流程

1. 修改代码并 `npm run compile` 验证。
2. 更新 `package.json` 的 `version`（遵循语义化版本），并在下方维护更新记录。
3. 运行完整发布门禁：`npm run test:release`（类型检查 + 逻辑/边界/真实 Git 集成测试 + 覆盖率）。
4. 重新 `npm run package`，确认 VSIX 内容正确。
5. 按 [`docs/release-template.md`](docs/release-template.md) 创建 `docs/release-notes/<version>.md`，填入面向下载者的**最终**新功能、修复、可靠性说明、使用方式、功能总览、文件和系统要求。不得保留 `{{...}}` 占位符。
6. 推送与版本一致的 `v<version>` tag。GitHub Actions 会再次执行发布门禁、校验 VSIX 不含源码/测试/文档/node_modules、校验 RELEASE.md 与 `docs/release-notes/<version>.md`，全部通过后以该 Markdown 文件作为最终 Release body 创建并上传 Release。

> Release 工作流不会以测试失败的构建发布 VSIX；本地门禁与 CI 使用相同的 `npm run test:release` 命令。Release 创建后不依赖事后 `gh release edit` 补写功能说明。`docs/release-notes/` 仅为发布输入，按 `.vscodeignore` 排除在 VSIX 外。

### 测试覆盖范围

| 测试类型 | 覆盖内容 |
|---|---|
| 逻辑测试 | trailer 拆分/保留、rebase todo 构建、refspec 模板替换 |
| 边界测试 | 空 todo、空白 refspec、无 trailer、Git 输出上限、取消信号、失效 stash |
| Git 集成测试 | 临时仓库中的 staged/unstaged 状态、stash apply/pop/drop、keep-index、提交范围、rebase edit 停靠与绝对 git-path |
| 发布测试 | TypeScript 类型检查、VSIX 内容必须与显式白名单**逐项完全一致**（多一条、少一条都失败）、Release 版本记录检查 |

测试文件位于 `test/`，运行 `npm run test` 或 `npm run test:coverage`。两者都经 `scripts/run-tests.js` 枚举全部 `test/*.test.ts` 并交给 Node 按文件调度（并发 3），不再有汇总入口文件；`npm run test:release` 仍是全量门禁，不会分成子集。

### 更新记录

- **0.9.9** — 修复围栏外写的 footer 在 AI 生成结果中被丢弃，并明确 footer 为条件式要求。**没有改变任何 Git 行为**。
  - **现象**：补充信息里提供了 issue 编号（或 skill 要求 footer），生成后 Body 里却看不到该 footer；0.9.8 之前会出现。日志证明模型本身会写 footer；代码探测定位到唯一会丢弃内容的路径：模型把整条 message 包在代码围栏里、而 footer 写在结束围栏**之外**时，0.9.8 新增的规范化只取围栏内部，把后面的行整段丢弃。
  - **解析**：围栏外还有非空内容时保留并追加到正文末尾（若正文已以该内容结尾则不重复）；其余规则不变——只剥离包住整条消息的外层围栏与行首锚定的显式导语，正文内的代码块、冒号结尾的合法 subject、更靠后的 `Body:` 字样均原样保留。
  - **提示词**：footer 是条件式的——附加要求或补充信息**可能**要求 footer（issue 编号、`Fixes:` 等）；若要求，就写在正文最后且在 message 之内；**未要求时不添加**。追加的 skill 规则只调整措辞、约定与要求的 footer，末尾再次重申纯文本输出契约。
  - **诊断**：每次生成后在会话日志记录一行结构摘要（原始与规范化后的长度、末行，保留末行尾部 80 字符），不写入完整 message；下次复现可直接判断是模型漏写还是解析处理所致。
  - **验证**：独立评审 0-9-17（无异议）→ 0-9-18（P3/P4 跟进后快速确认无异议）；新测试在旧实现上复现失败，变异测试确认非空转。完整套件 **554 项 / 554 通过、0 失败、0 取消、0 跳过**；两个类型检查零输出；VSIX 12 个条目、白名单校验通过，包内 `extension/dist/extension.js` 与现场重建逐字节相同。真实 LLM 探针（本地产物，未入库）：skill 有无、是否给编号、带额外约束、无 skill、对抗性要求围栏等 11 次请求全部按预期输出，含编号时 footer 均在正文末尾被保留。

- **0.9.8** — 修复 AI 生成的 commit message 被 Markdown 代码块包裹时 Subject/Body 解析错误。**没有改变任何 Git 行为**。
  - **现象**：AI 面板生成后，Subject 只剩 ` ``` `，真正的 subject 连同结尾围栏一起出现在 Body。原因是模型把整条 message 包进代码围栏，而面板按第一行切分 Subject/Body。
  - **提示词（输出契约）**：整段回复只能是 commit message，前后不得有任何文字；第一行永远是 subject；禁止代码围栏、禁止 `Subject:`/`Body:` 标签、禁止前言与客套话。用户附加的 guidelines（skill）只调整措辞与规范，并在追加之后**再次重申**该契约，避免被覆盖。
  - **解析（宿主 + 页面双层）**：`normalizeCommitMessage()` 剥离完整包裹（以**最后一个**匹配围栏收尾，因此正文自带的代码块不会被截断）、剥离行首锚定的显式导语（`Here is …` / `Below is …` / `The following is …` / `commit message` / `Output:`）、去掉标签、统一 CRLF 与首尾空行。Compose 页面只在整条消息被完整包裹时解包，覆盖 `genResult`、编辑面板的原始 message、恢复的草稿与 Apply 四条路径。
  - **边界**：正文内部的代码块、冒号结尾且含 `message`/`output`/`following` 字样的合法 subject（如 `Update message:`、`Fix the output:`、`Handle the following:`）、更靠后的 `Body:` 字样都原样保留；带信息串的围栏行只能开启不能结束；支持 3 个以上反引号与 `~~~`。
  - **验证**：三轮独立评审（0-9-14 阻断 3 项 → 0-9-15 阻断 2×P2 → **0-9-16 无异议，批准 push**），关键缺陷均在评审的独立副本中复现“改前必红”。新增 23 条测试；compose 家族与 webview DOM 113/113；完整套件 **549 项 / 549 通过、0 失败、0 取消、0 跳过**；两个类型检查零输出；VSIX 12 个条目、白名单校验通过，包内 `extension/dist/extension.js` 与现场重建逐字节相同。

- **0.9.7** — 改动文件支持列表与树状两种显示；High Contrast Light 可读性、刷新排队不再谎报、清除按钮与拖拽边缘滚动。**没有改变任何 Git 行为**。
  - **树状显示**：「查看改动文件」改为「源代码管理」，标题行右侧悬停出现的切换图标在平铺列表与目录树间切换；图标显示点击后将切换到的模式。同一路径在已暂存/工作区两侧各自成树、不合并；每层目录先于文件、数字感知排序；折叠状态按仓库记忆；两种模式下所有动作与消息逐字节一致。目录行用 `aria-expanded` + `role="group"` 并带「暂存目录/工作区目录 + 完整路径」名称，刻意不使用 `tree` 角色（没有树式键盘导航）。切换按钮始终可点击，只用透明度控制显示。
  - **HC Light 待重放行**：3.58:1 → 7.60:1（悬停 9.84），只为该主题补一条取色，行仍保留透明度这一“待重放”线索。
  - **清除按钮命中区**：视觉仍 21×18.8，命中区 24×24（实测 24.90×25.10），左缘恰好落在输入文本区右界，不侵入文本。
  - **刷新排队不再谎报「已刷新」**：区分「已完成」与「已排队，当前操作完成后会自动更新」；刷新仍单飞、最新优先、写锁不跨刷新。
  - **拖拽边缘自动滚动**：指针进入上下 44px 边缘带按距离比例滚动（≤16px/帧），滚动后重算目标行，松开/取消/失焦/Escape 均停止。
  - **验证工具修正**（不影响使用）：组透明度现在作用于该组自身背景（旧模型高估最多 1.29）；渐变背景不再看穿父层、也不拿最暗色标冒充真实像素，改为如实“不判定”；审计按可交互正文/静态说明/非文本/功能性图形/禁用/装饰分列；**`aria-hidden` 不再等于装饰**（拖拽把手因此被静默排除过四轮）。主题 token 改由可重新生成、带 VS Code 版本的样本文件提供。
  - **已知边界**：拖拽把手拖动过程中对比度偏低（HC Light 1.639:1，其余主题拖动态亦 <3:1，既有问题）；文件行按钮高 23.25px 略低于 24×24（行距 23px，需先调整行距）；渐变背景文字需人工复核（4 主题共 20 节点）；确认框仍在写锁内。
  - **验证**：树状与产品修复各自独立评审，工具加固经三轮评审；远程 Linux 与本地全量均 **526 项全部通过**，类型检查与打包通过。

- **0.9.6** — 多仓库切换：工作区里每个仓库都能被列出并记住选择，修复子目录仓库“无任何显示”：
  - **面板不再硬绑第一个文件夹**：此前只解析 `workspaceFolders[0]`，多个仓库同时打开、活动文件夹属于排在后面的另一个仓库时，面板可能空列表或显示别的仓库。现在逐个用 `rev-parse --show-toplevel` 解析每个文件夹的仓库根，非仓库文件夹跳过，按规范化路径去重（Windows 大小写折叠），并检查 `.git` 仍可用，已删除的仓库不会被会话缓存复用。`upstream` 范围本身没有 commit 时仍如实显示 `↑0 ↓0`。
  - **选择与持久化**：侧栏顶部「仓库」下拉列出全部仓库（多仓库或多文件夹时出现），选择写入 `workspaceState`（键 `gitRebaseVisual.selectedRepository`），重开 VS Code 后恢复；默认顺序为已保存选择 → 当前会话选择 → 活动编辑器所在仓库 → 第一个可用项。保存的仓库不在当前工作区时回退、记一次日志并更新 memento，任何操作都不会作用于陈旧 root；全部仓库消失时保留存储值但不启用任何动作。
  - **远程窗口跟随活动编辑器**：`activeEditorRepository` 原先只接受 `uri.scheme === "file"`，Remote-SSH 的 `vscode-remote` 文档被整体跳过，首次默认退回第一个文件夹。现在按“拒绝已知非文件 scheme + 要求绝对 `fsPath`”判定，`file` / `vscode-remote` / `vscode-vfs` 均生效。
  - **跨仓库暂停记录隔离**：`pendingRewrite` 增加仓库标识并改为按 root 键控的映射；Continue/Abort/跳过/追加/回退只读取当前 root 的记录。此前在 A 暂停时切到同样暂停的 B，点 Continue 会在 B 执行却完成 A 的 undo 记录、用 A 的 oldTip 审计，Abort 则会作废 A 的记录；现在切走再切回 A 的暂停上下文仍在，暂停期间允许浏览其他仓库。
  - **持久化失败不再回退选择**：`chooseRepository` 让活跃会话内的当前选择优先于 stored；`persistSelectedRepository` 串行 latest-wins，写入失败保留内存选择、写日志并在侧栏提示。此前 `workspaceState.update` 抛错或滞后时，下一次 1.5 秒刷新会把刚切到的仓库拉回旧值，只有下拉框回弹。
  - **切换竞争与写目标**：切换同步绑定新 root 并递增刷新代次，切换前在途的刷新不能发布旧仓库帧；错误帧仍携带 `repositories` / `selectedRepository` / `workspaceFolderCount`。多文件夹且无选择时 `cwd()` 返回 `undefined` 而不是回落到 folder 0，所有命令路径在缺少目标时直接结束（单文件夹保留原兜底）。
  - **本轮引入回归的收尾**：修掉每次刷新误写 `已保存的仓库 … 不在当前工作区，改选 …` 的假诊断（只有当前与已保存值都无法解析时才判定回退）；切换成功改为在宿主回显后播报，busy/未知 root 拒绝由宿主发送 `selectionRejected`，且原因只由可见 toast 播报一次，不再同时进入两个 `aria-live` 区域。
  - **验证**：三轮独立评审（0-9-11 批准但 3×P2 → 0-9-12 无异议 → 0-9-13 无异议）；每个修复都有修复前失败的红色证明。本地定向 `repositorySwitcher` 18/18、`webviewDom` 62/62；远程 Ubuntu 全量 **495 项 / 495 通过、0 失败、0 取消、0 跳过**（34.4 秒，沙箱随后清空）；VSIX 12 个条目、白名单校验通过，包内 `extension/dist/extension.js` 与现场重建逐字节相同。延后 P3 见 `docs/improvement/improvement.md` 的 0.9.6 小节。

- **0.9.5** — 新增“代码回退至工作区 / 暂存区”，并把 Compose/AI 面板的主次理清：
  - **代码回退**：右键菜单新增两项，只把选中的 commit 从历史取出，内容落到工作区或暂存区；后续 commit 重放（hash 变化属预期）。停在目标（`edit`）→ 重置到前驱（`--soft` 暂存区 / `--mixed` 工作区）→ `stash push --include-untracked` 并把快照先写为意图记录 → `rebase --skip` 丢掉该 commit 并重放后续 → 结束后先还原用户 autostash、再还原取出的内容。拒绝：锁定 commit、merge commit、范围内后代 merge、过期目标；已推送需明确确认。重放冲突保留快照并提示 Continue/Abort；成功提示不复用旧 hash；根提交回退会说明留下空根提交；内容未处理时 Undo 被阻止并说明原因。
  - **崩溃恢复**：快照与 SHA 之间的窗口用“意图记录 + 唯一 label”在启动时收养；不可读的 stash 列表**永不清除记录**（此前 `git stash list` 成功但输出为空会被误判为“没有匹配”并清除，导致内容未恢复却显示完成），可经 `refs/stash` 的 subject 找回；后台对账与状态重置也收养；仍有未恢复内容时只报“历史已改写、内容尚未恢复”。
  - **面板主次**：每个阶段只有一个主按钮。AI 面板无草稿时「生成」为主，生成/手改后「应用」为主、「生成」降为重新生成，生成流中「应用」禁用；编辑面板只有「应用」为主；新增 `aria-live` 阶段提示。修好「恢复到生成前」按钮始终不可见（内联空字符串覆盖不了 `#restore{display:none}`），测试改为断言计算样式。
  - **验证**：两个类型检查零输出；回退集成 **16/16**（真实临时仓库）；受影响套件 83/83；远端 Linux 门禁 **474 项 / 474 通过、0 失败、33.2 秒**，沙箱随后清空（三项均 `gone`）。评审三轮：0-9-8 批准（P2/P3）→ 0-9-9 阻塞（不可读列表误清记录、后台不收养）→ **0-9-10 批准**。VSIX 从删除后的 `dist-vsix/` 重建，12 个条目、白名单校验通过，包内 `dist/extension.js` 与现场重建一致。

- **0.9.4** — 修复改写后写锁被无界审计占住、界面卡到 159 秒超时：
  - **现象与原因**：Continue 或拖拽重排完成后，Continue/Abort 全部无反应，随后报“操作已超过 159s 未完成”。日志证明 Git 早已完成：`git rebase --continue` 29 毫秒返回 0 后 156 秒无任何 Git 命令；重排那次在 `完成 拖拽重排` 后两条 `rev-list`（2072 ms），紧跟 151.093 秒零日志。根因是改写后的“锁定 patch 是否丢失”审计枚举整段历史并逐 commit 算 patch-id（每个 2–3 个进程，`repoRoot` 未缓存），实测 3,664 个 commit 跑 531 秒未完；审计在写锁内，锁不释放，所有操作被判 busy；事件循环被同步阻塞，90 秒看门狗迟到约 69 秒。
  - **修复**：审计只扫本次改写区间并按一侧一次批量计算 patch-id（`git log --no-walk --stdin -p --root --no-renames | git patch-id --stable`）；根提交基座结构性识别并纳入有界；最坏 512 个 commit 批量约 2 秒。截断、枚举失败、对象不可读一律报“审计未完成”，既不报成功也不报“已丢失”。范围外锁改为一次 `cat-file --batch-check`（120 个锁约 2.3 秒）。
  - **重命名不等价**：批量曾用 `git log`（默认开启重命名检测），创建锁用 `diff-tree`（默认不开启），同一重命名 commit 的 patch-id 不同；冷缓存下丢掉锁定的重命名 commit 会静默漏报。批量已加 `--no-renames` 对齐，并补冷缓存回归。
  - **状态与恢复**：Continue/Abort 在确认变基结束后立即发布状态；轮询在写操作期间发布只读帧且不替换动作快照，弹窗后的操作重新校验目标。基座被 amend 移动后 `stash apply --index` 的三方合并（零退出）视为已恢复并结算，不再永久提示“未能在工作区复现完整内容”，也不再每 1.5 秒重复 apply；非零退出保留 stash。
  - **打开日志**：远程窗口改用 `showTextDocument` 打开当前会话文件，`revealFileInOS` 仅本地使用。
  - **验证**：两个类型检查零输出；本机完整套件 **446 项 / 57 个文件，446 通过、0 失败、0 跳过，runner 退出码 0**。新增用例覆盖：有界审计只扫改写段、根提交基座、截断必须报“未完成”、冷缓存重命名丢锁必须告警、20/120 个范围外锁、单/批量 patch-id 在根/普通/重命名/重命名+修改/跨目录重命名/copy/二进制/mode/合并/空 diff 上一致、只读刷新与动作快照竞争、移动基座 + staged + untracked 的真实恢复、远程打开日志。评审经四轮（0-9-4 阻塞 → 0-9-5 批准 → 0-9-6 阻塞于重命名不等价 → 0-9-7 批准）。VSIX 从删除后的 `dist-vsix/` 重建，12 个条目、白名单校验通过，包内 `dist/extension.js` 与现场重建逐字节相同。

- **0.9.3** — 可达性与对比度：键盘菜单焦点、破坏性文案对比度、横幅动作栏、禁用按钮语义等 10 项。**没有改变任何 Git 行为**。
  - **键盘打开上下文菜单后不可用**（两次互不可见的独立评审各自发现）：Shift+F10 时菜单出现在左上角、关闭后焦点落 `<body>`。根因是 `openMenu` 持有列表重建前的旧行节点去取 rect 和存恢复目标；改为按 hash 重新查活节点，指针与键盘两条路径都修正。
  - **破坏性文案低于 AA**：`.danger-btn` / `.menu .item.danger` 用 `errorForeground`（两个默认主题都是 `#F85149`，为深色背景挑的亮红），浅色按钮上仅 2.66:1；改用 `list.errorForeground`（深 5.15 / 浅 5.69 / 菜单 6.52 / 7.17）。
  - **禁用菜单项洗白聚焦底色**：容器 `opacity:.5` 连蓝色选中底一起淡化（浅色 1.56:1）；改为只淡化文字与图标。
  - **选中行与聚焦行不可分辨**：两者同为 1px `focusBorder`、只差 offset；选中且聚焦改画 2px 选中前景色环。
  - **长横幅动作按钮滚出视野**：30 文件冲突时 Continue/Skip/Abort 落在 45vh 滚动区下方；内容进 `.banner-body` 滚动，动作栏固定底部（340×720 下横幅仍 324px、列表 286px）。
  - **禁用按钮语义**：amend/new 原用原生 `disabled`，理由只在 `title`；改 `aria-disabled` + `aria-description`，保持可聚焦并播报原因，禁用墨色四主题 ≥4.5:1。
  - **折叠锁定区摘要英文化**：`3 lock · no push · Sa ×1` 改为与 aria 一致的中文；**「更多提交选项」**更名为「查看改动文件」；**菜单** 补 `max-height: calc(100vh - 8px)` + 滚动；**inline 提示**正文改用前景色（原用图标色，深 3.96 / 浅 2.93）。
  - **审计夹具修正**：夹具曾把 HC 列表填充钉成不透明白色，据此得出的「HC 白底白字 1:1」并不存在——真实 registry 中 hcDark `list.hoverBackground` 是 10% 白、`list.inactiveSelectionBackground` 为 null。夹具现解析 `Color.white.transparent(.1)`、变量别名与 terminal ANSI，并按类别报告未解析 token。修好后 hc_black 从「621 个失败」变为「0 原始 / 11 有效 / 610 隐藏」。
  - **已知边界**：HC Light 待重放行 meta 3.58:1（夹具修好后首次测出的既有问题）；部分点击目标约 21×19 小于 24×24；确认框仍在写锁内。
  - **验证**：两轮独立评审 + 三轮复评；新增三条回归测试在回退产品改动后精确失败。完整套件 **426 项全通过**，typecheck 通过。
  - **「+」/「↶」要按两三次才生效**（三因叠加）：① 写锁包住整次 refresh（实测 ~10s 窗口），期间的第二次点击被 `busy` 门静默丢弃，侧栏无提示——用户以为失败，其实第一次已成功、行只是等刷新才移动；现在写完成后先释放锁再刷新（窗口 9987ms→1617ms），busy 拒绝在侧栏提示并按 owner 节流。② pointerdown 与 pointerup 之间 `changes` 整表重建，click 丢失（7 档延迟实测全部 0 条）；现在按住期间只保留最新 state，抬起后重建一次（全部 1 条）。③ 动作条未 hover 时 `pointer-events:none`，冷点击的 pointerdown 落在文件名上；现在按钮始终可命中，悬停只控可见性，渐变与按钮间隙穿透到「打开 Diff」不误触发。
  - **搜索框清除按钮**：改为输入框内部右端的 `×`（`aria-label`/`title`「清除搜索」），长查询不遮挡、Tab 顺序与清空行为不变；原生取消按钮仍隐藏，只保留一个入口。
  - **`M`/`A`/`D` 状态字母偏窄**：编辑器等宽字体 700 11px 下单字母只有 6.06px（原生 SCM 用 UI 字体约 10.8px）；改用 UI 字体 600 11.5px，`M` 达 10.64px，槽宽 13px 与行高 23px 未变。
  - **已知边界**：按住动作按钮 >1s 再松开不触发（1s 兜底先应用 state 并替换按钮，是「不卡死」与「不丢点击」的取舍，有记录性测试钉住）；确认对话框仍在写锁内（后续改两阶段）。
  - **验证**：独立调查用真实 CDP 复现三因；修复分三批，各经独立评审，新增测试均要求在修复前提交上失败。完整套件 **411 项**，pass 410、fail 0、1 项因本机无 POSIX `sh` 跳过。

- **0.9.1** — 键盘与读屏可用性：焦点不再被轮询抢走、列表语义诚实、菜单在窄栏不再溢出。**没有改变任何 Git 行为**。
  - **每 1.5s 的 state 轮询会重建 DOM，把键盘焦点丢回 body**：`Alt+↓` 只能走一步、banner 的 Continue 按不到、屏幕阅读器虚拟光标被反复重置；同一原因还让相同状态每 1.5s 重写一次 `aria-live`（长错误可能被重复播报）。现在按 `data-hash` / `data-path+group` / `data-action` 恢复焦点，并用签名跳过无变化的渲染——实测连续两次 `Alt+↓` 发出两条 reorder、相同 state 各区域 mutation 为 0。焦点目标消失时回退到搜索框；**回退永不落到 `.danger-btn`**（Continue 因冲突变禁用后，过去会落到 `Skip（丢弃 patch）`，再按一次 Enter 就可能丢 patch）。
  - **时间轴 listbox 语义**：8 行全是 Tab 停靠点、方向键不移动、无多选声明、搜索框与时间轴端点混在列表项内。现在内层 listbox 只装 option/group、单一 Tab 停靠 + `↑/↓/Home/End`、`aria-multiselectable`、锁定区为具名 group；**option 的 name/posinset/setsize 按当前可达集合生成**（折叠 5 个可读作"共 5 项"，过滤后不再用原始序号），无匹配时 listbox 不再暴露游离文本。
  - **变更列表死停靠**：`.change-file` 行可聚焦但 Enter 无动作，典型状态 36 个 Tab 停靠降到 23 个，动作仍可到达。
  - **图标按钮与禁用菜单项**：tooltip 的 `⧉`/`◫` 现在读作"复制完整 message"/"打开变更"；禁用项改为 `aria-disabled` 并留在焦点循环内，聚焦读出禁用理由，Enter 不执行动作。
  - **可读性**：菜单在 200/260/300px 收窄到不溢出（322→254/294），长标签省略但完整名保留在无障碍名与 title；选中行 meta **4.36→7.36**、待重放选中有效 **3.37→5.35**、停靠行 **4.42→11.99**；次级按钮焦点环 **2.87→8.10**、停靠行 **2.93→17.14**；可滚动 banner 焦点环 **2.85→8.03**（四种横幅两主题均 ≥7.5）；compose 三字段补 `for` 标签，错误正文 light **3.35→11.20**（红色移到左边框）。
  - **已知限制（未修）**：部分目标 <24×24（文件行 23px，抬到 24 会改时间轴密度）；commit 详情浮层仍只能鼠标悬停打开（键盘可用右键菜单取得同样信息）；作者圆点与 dark 删除标记低于 AA（分别需按 12 种图表色算前景、与 VS Code 官方删除色保持一致）。
  - **验证**：真实 webview 渲染 + 逐文本节点 WCAG + 真实 CDP 键盘/指针/AX 树；三轮修复各经独立评审，新增测试均要求在修复前提交上失败。完整套件 **393 项**，pass 392、fail 0、1 项因本机无 POSIX `sh` 跳过；两个类型检查零输出。

- **0.9.0** — 界面与可用性改版：拖拽不再顶动列表、浮层动画克制、13 处可读性缺陷清零。**没有改变任何 Git 行为**，状态机、写锁、rebase 流程与推送逻辑原样保留。
  - **拖拽手感**：`#direction` 提示行原本空闲时 `display:none`，按下把手的瞬间出现并把列表推下约 24px（光标下的行在按下的一刻换行）；现在常驻且文案随状态变化（空闲 / 拖动中 / 过滤中 / 变基中 / 加载中）。插入指示线由 `border-top: 2px` 改为 `inset box-shadow`，不再撑高行；被抓起的行增加虚线边框。
  - **动效**：只给三类东西加动效——按钮按压（`scale(0.97)`，160ms）、从触发点生长的菜单/悬浮卡（150/125ms）、只淡入不位移的 toast 与横幅（180/150ms）。**键盘打开的菜单不播动画**；悬浮卡首次仍延迟 400ms、之后相邻行立即出现；系统"减弱动效"下退化为纯淡入。列表行没有任何入场动画——`renderList()` 每次点击都整表重建，加了会在每次选择时重播。
  - **可读性**（括号为改前 → 改后，深色 / 浅色）：菜单选中项图标与快捷键 **1.67:1 / 1.78:1 → 4.53:1 / 6.31:1**；危险菜单项悬停 **1.35:1 → 4.53:1**；菜单 emoji 不再被 14px 图标列裁切（改 `1.4em`）；悬浮卡统计徽标 **2.28:1 → 5.83:1**；改动列表 `M` 标记 **2.93:1 → 5.88:1**（改用 `gitDecoration`，与 A/D/R 同源）；过滤框隐藏 Chromium 原生取消按钮，只保留可 Tab 的「清除」；primary 按钮焦点环原本与按钮同色不可见，现画在填充内侧并用按钮前景色 **1.00:1 → 4.53:1 / 6.31:1**。
  - **容错与状态**：错误横幅加高度上界与内部滚动（45vh），约 900 字符的报错在 340px 下由 546px 降到 339px，列表可见高度由 64px 恢复到 271px（260px 宽时列表原本**完全不可见**，现为 271px），冲突横幅按钮滚动到底后完整可见、Tab 会自动滚入；待重放行透明度 0.62 → 0.8（悬停 0.92），元信息有效对比度 **3.31:1 → 4.65:1**（悬停 4.57:1），仍比正常行淡约 30%。
  - **记录在案的已知限制**：可滚动的错误横幅没有可聚焦子元素，纯键盘用户无法在横幅内滚动；待重放行被**选中**时元信息在深色下仍为 3.37:1（选中底色本身只有 4.36:1）；右键菜单在 ≤300px 侧边栏仍超宽 26px。
  - **验证**：界面改动通过一条新的截图管线验证——把真实 webview（真实标记、真实 CSS/JS、从本机 VS Code 解析的主题 token）渲染成 PNG，逐文本节点计算 WCAG 对比度、裁切与溢出；三条修复批次各自经独立评审，每条结论都要求可复现的数字与"改前/改后"对照。逻辑与 Git 集成测试不变：完整套件 **363 项**，pass 362、fail 0、1 项因本机无 POSIX `sh` 跳过；两个类型检查零输出。VSIX 12 个条目，白名单校验通过。

- **0.8.6** — 修复 Git 2.31–2.34 上“追加暂存区”必定失败：
  - **现象与原因**：暂存区有内容、工作区有未跟踪文件时，追加会在 amend 之前中止并提示“追加已暂停…请选择 Abort”。日志中的真实错误是 `恢复未跟踪文件 <path> 失败：fatal: only one reference expected, 2 given.`。0.8.3 的选项注入加固给 `restoreUntrackedHalf` 的 `git checkout <stash>^3 -- <path>` 加了 `--end-of-options`，而 `git checkout` 在 Git 2.31–2.34 上把它当成第二个 ref。扩展声明的最低版本是 2.31.0，因此这是兼容性回归。
  - **修复**：该站点去掉标记。安全依据是 `<stash>` 为 Git 产出的完整 40 位 commit id，路径在 `--` 之后只能是 pathspec，设置与界面输入都不进入这条命令。其余命令在 2.34.1 上实测接受该标记（rev-parse / rev-list / log / for-each-ref / show / diff / diff-tree / ls-tree / cat-file / update-ref / merge-base / show-ref / reset / rebase -i / stash apply / push），保持不变。
  - **结构性防护**：`END_OF_OPTIONS_DENIED_SUBCOMMANDS` 把 `checkout` 与 `stash store` 列为拒绝项，`withPositionals` 命中即抛错；新增静态守卫测试扫描 `src/` 下所有相关调用（含 `git(...)` 入口、多行写法、`stash <option> store` 嵌套形状），在任何 Git 版本上都会红。此前的集成测试抓不到，是因为它跑在 Git 2.53 上，而 2.53 接受该标记。
  - **默认启用提示与能力检查**：激活时执行一次只读检查（Git 是否存在、是否 >= 2.31.0、扩展依赖的参数形式是否被接受），成功显示 `Git Rebase Visual <版本> 已启用`；失败改为告警并写明原因，不报告“已启用”。只在激活时运行，不在操作过程中重复执行。
  - **诊断**：会话日志头与 OutputChannel 第一行记录 `git=<版本>`。
  - **验证**：两个类型检查零输出；完整套件 **355 项 / 52 个文件**，pass 355 / fail 0 / skipped 0，runner 退出码 0（首次全量运行时 `gitRunner.integration` 的 `an abort settles exactly once…` 因与另一进程的探针并发而偶发失败，单独重跑 7/7 通过，干净进程表下全量 355/355 通过）。新增用例覆盖：`checkout` 的 argv 形状不再包含标记、拒绝表的运行时抛错与静态扫描（含多行与 `stash --quiet store`）、激活探测唯一性与通知文本、Git 过低/缺失/版本读取失败三种告警、多根工作区取第一个仓库。VSIX 从删除后的 `dist-vsix/` 重建，12 个条目、白名单校验通过，包内 `dist/extension.js` 与现场重建逐字节相同。

- **0.8.5** — 修复“操作完成后写锁不释放”的界面卡死，并收敛 AI 入口、修复取消/Esc 与推送确认框：
  - **改写成功后插件卡住直到超时**：一次成功的改写（drop、reorder、reword、追加暂存区、编辑 message）在 Git 完成后仍会弹出带 **Undo** 的完成通知，并 **`await` 用户关闭它**。非模态通知只有用户点击或关闭时才返回，于是忽略它会让这个等待永不结束——写锁不释放，后续操作全被判为“上一个操作尚未完成”，约 90 秒后看门狗报警。真实日志显示 Git 在 `01:56:21` 已完成，随后 **156 秒没有任何 Git 命令**，158 秒后才强制解除。这是 0.6 引入的回退：此前完成提示是 8 秒自动消失的 `toast`，加 Undo 按钮时换成了被 await 的通知。现在完成提示恢复为**纯提示**（无按钮、不等待、不会被忽略后卡住），Undo 仍可从视图标题按钮与 `gitRebaseVisual.undo` 使用；缺锁告警保留 Undo，但点击后在新一轮锁内执行，锁被占用时给出可见提示，失败不会变成未处理异常；改写后无条件刷新；告警文案点明操作类型。
  - **AI 入口收敛为两个**：只保留右键 commit 的 **AI 生成 message…** 与 Staged Changes 右侧的 **✦ AI 生成 message 并提交暂存区**；edit 停靠与「更多提交选项」里的“仅生成 message（不提交）”删除，`messageOnly` 与相关放行策略一并移除。生成只产出草稿，只有 **应用** 才写入（commit 入口改写 message，暂存区入口用 `git commit -s` 创建 commit）。
  - **取消/Esc 在生成后无法退出**：面板用了 webview 不支持的 `window.confirm`，草稿变脏后守卫总提前返回，只有标签页 × 能关。现在取消与 Esc 在任何状态都能关闭；脏草稿被新目标顶替时，页面把拒绝报告给宿主、宿主跟随页面仍显示的目标，取消照常生效，而“旧保留文档不能关闭新目标”的保护原样保留并有独立用例。
  - **推送确认框补齐三要素**：确认框现在与进度标题、结果提示一致，写明推送方式、commit 短标题（非 hash）与目的地，raw refspec 作为精确细节保留；标题在弹框前从 refspec 源端读取，源端不可解析时不弹框、不推送并给出可见错误。
  - **暂停变基时右键 AI 项置灰**并说明可改用暂存区入口；多选菜单的禁用 AI 占位项移除。
  - **验证**：两个类型检查零输出；完整套件 **355 项 / 52 个文件**，pass 355 / fail 0 / skipped 0，runner 退出码 0（本次在 Git Bash 下运行，`sh` 可用，`rebaseEngine` 的 POSIX 往返用例实际执行；从 PowerShell 的 PATH 运行缺少 `sh` 时该用例按设计跳过，为 354 pass / 1 skip；本轮 checkout 回归修复新增 2 条兼容性用例，P4 跟进新增 5 条）。新增用例覆盖：永不返回的通知桩下改写仍会结束并释放锁（换回旧写法立刻变红）、缺锁告警 Undo 的忙锁/失败/成功三支、暂存区与 commit 两个 AI 流程的端到端（生成不写 Git、应用使用编辑后的 message、`Signed-off-by` 存在）、取消/Esc 的五种状态与目标被顶替状态、旧保留文档不能关闭新目标、页面“应用”发送编辑值、推送确认框对 normal/review/custom/deletion 与 `HEAD~1` 源端的文案。VSIX 从删除后的 `dist-vsix/` 重建，12 个条目、白名单校验通过，包内 `dist/extension.js` 与现场重建逐字节相同。

- **0.8.3** — 修复三处界面缺陷，并把 Push 提示改写为用户可读的三要素：
  - **未跟踪文件的 `⌫` 报“缺少要恢复的文件状态”**：webview 用分组的键（`unstaged`）充当恢复侧别，宿主只接受 `working` / `staged`，因此 Changes 分组里**每一次**单文件恢复都会被宿主拒绝——`⌫`（删除未跟踪文件）与 `↶`（恢复工作区改动）都中招。分组的键与恢复的侧别是两个概念，现在在消息边界翻译一次，宿主词表保持 `working` / `staged` 单一口径，**没有**加入 `unstaged` 别名。三个入口（`⌫`、Changes 的 `↶`、Staged Changes 的 `↶`）各有一条用例钉住真实消息形状，另有一条把同一份消息送进**真实宿主处理器**、断言文件真的被删除/恢复/撤销暂存——只改断言里的字符串而没修好宿主契约时，后一条仍然是红的。
  - **锁定的 commit 摘要少了空格**：折叠的锁定 run 摘要曾显示 `🔒 :3 lock · no push`，现为 `🔒 : 3 lock · no push`；作者列表（` · la ×1`）与 ` · replay` 后缀的拼接不受影响。同时补上了一处可访问性缺口：`aria-label` 原本不提待重放，现在包含“其中包含尚未重放的 commit”，与紧凑文本及每条 commit 的“待重放”保持一致。
  - **Push 提示只给了一个 refspec**：进度标题、**确认框**、成功提示与失败提示现在都写明**推送方式**、**commit 标题**（不是 hash）与**目标分支**，例如 `普通推送："feat(cmos_sensor): add ir ispll" → origin/fpga/rle1283_rts3923`。此前确认框仍只显示 `评审推送到 origin:refs/for/…？（HEAD:refs/for/…）`，与标题、结果提示不一致；现在四处在推送前读取 refspec 源端的 commit 标题，确认框先写三要素、再把 raw refspec 作为精确细节列在后面。源端无法解析时不弹确认框、不推送，并给出可见错误。refspec 不再出现在标题行，失败时 Git 的原始错误接在三要素之后。推送方式由选择它的那一步（`pushBranchInternal`）随 refspec 带出，**不从 refspec 字符串反推**：自定义的 refspec 可能与普通推送完全相同。标题超过 60 个字符按字符（非 UTF-16 码元）截断并加 `…`，不会切开 emoji 等代理对。
  - **推送失败时同时报告了成功**：失败路径曾用 `return` 跳出 `withProgress` 回调，而成功提示在回调之后，于是一次失败的推送会先弹红色“推送失败”、再弹绿色“已推送”。现在失败路径抛出专用控制流异常，由 `pushBranch` 吞掉并补一次 `refresh()`，**一次推送只报告一个结果**；失败用例同时断言“有失败提示”与“没有成功提示”，成功用例反向断言。
  - **评审/自定义推送报错了目标分支**：提示曾用 upstream 分支（`up.ref`）当目标，而评审推送写的是 `refs/for/<branch>`、自定义 refspec 可以写任何 ref，于是推了 `hotfix` 却报 `origin/master`。目标改为从**实际使用的 refspec 的目的端**推导：`refs/heads/*` 显示 `origin/<分支>`，其他 ref 显示 `origin:<ref>`，无法判定时如实写“（无法确定目标分支）”。宿主单测的配置桩此前对一切 key 都返回默认值，导致 `push.refspecTemplate` 永远为空、评审/自定义分支从未被执行——这正是该缺陷能发布的原因；现在桩支持按 key 覆盖配置与 quick pick / input box，两种推送各有真实 bare 远端用例，断言提示与远端上真正移动的 ref 一致。
  - **AI message 入口收敛为两个，`messageOnly` 彻底删除**：现在只有右键 commit 的 **AI 生成 message…** 与 Staged Changes 分组右侧的 **✦ AI 生成 message 并提交暂存区** 两个 AI 入口；edit 停靠横幅与「更多提交选项」里的“仅生成 message（不提交）”均已删除。两个被删按钮是 `messageOnly: true` 的唯一发送者，因此该字段、`composePolicy.ts` 的白名单与 `draft-only` DOM 一并删除，而不是留一个无人可达的模式。被删除的只是 draft-only 的“复制 message”按钮及其分支；commit 详情 tooltip 里“复制完整 message”仍走 `copyText`，`media/main.js` 的 read 白名单与宿主 `case "copyText"` 都保留，该功能没有删除。暂停 rebase 的白名单仍保留非 AI 的 amend/new 例外。edit 期间需要 AI 时先暂存文件、再点 Staged Changes 的 `✦`：生成只写草稿，应用在暂停期间继续被拒绝。取消/Esc 现在无条件关闭面板，包括脏草稿期间又打开另一个目标、页面拒绝覆盖的状态：页面把拒绝报告给宿主，宿主继续以页面仍显示的目标为 active，取消/Esc 照常关闭；未应用草稿由宿主保留，重开同一目标即恢复。
  - **推送目标分支在带斜杠的远端名下会算错**：`getUpstream` 曾把 `@{upstream}` 按第一个 `/` 切成远端与分支，远端名为 `team/origin` 时得到 `team` + `origin/master`——评审推送会打到错误的远端，而提示却写着 `team/origin`。现在改为问 Git 自己：一次 `git for-each-ref --format='%(upstream:short)%09%(upstream:remotename)%09%(upstream:remoteref)%09%(upstream:track)'` 取远端名、远端分支与上游状态；`pushDestination` 另加一道护栏，远端名不在 `git remote` 名单内时直接显示 `（无法确定目标分支）`。回归用例在同一仓库放一个名为 `team` 的诱饵远端，断言提示为 `team/origin/master` 且诱饵远端上没有任何 ref 被创建。
  - **commit 标题与空操作的措辞**：标题改由 `pushSource(refspec)` 从 refspec 的**源端**解析（去 `+` 前缀、取冒号左侧，无冒号时用整个 refspec），解析不出才回退 `HEAD`，因此 `git push origin HEAD~1:refs/heads/x` 报的是真正推送的那个 commit。`pushRefspec` 改为返回 `{ changed }`，对 `Everything up-to-date` 与 `deleting a non-existent ref` 判定为无变化，提示 `无需推送：…（远端已是该状态）` 而不是 `已推送`；判定读取的是 Git 的英文输出，因此推送子进程固定 `LC_ALL=C`。
  - **取消推送曾成为 unhandled rejection**：`gitRebaseVisual.push` 的命令注册是 fire-and-forget，`pushBranch` 在用户取消时抛错，异常直接进扩展宿主日志。现在注册处带 `.catch(...)`，经 `warnDiagnostic("push", …)` 记一条诊断（不弹窗：主动取消不是错误，真正的失败已由 provider 自己提示）。
  - **上游被 prune 后推送完全没有反馈（N-1 修复引入的回归）**：`for-each-ref` 在被 `git fetch --prune` 清掉远端跟踪 ref 后仍报告 `origin/master`，而针对它的每一次范围查询都会以 `unknown revision` 失败；N-5 的 `.catch` 只写诊断日志，于是用户点了确认框里的 Push 之后**什么都看不到**。`getUpstream` 现在用 `for-each-ref` 的 `%(upstream:track)` 确认远端跟踪 ref 真实存在（`[gone]` 即视为没有可用上游），不存在就返回 `undefined`，由调用方原有的「未配置 upstream」中文提示接住。（最初改用 `git rev-parse --verify --quiet refs/remotes/<remote>/<branch>`，它对重命名/嵌套的 fetch 命名空间会误报；第四轮复核后改为读取 Git 自己报告的原子，见下文 `%(upstream:track)` 条目。）没有放宽 `.catch`：取消仍然静默，已报告的失败不会二次报告。
  - **本地跟踪上游（`branch.<b>.remote = "."`）被当成真远端**：Git 对它返回的是字面量 `"."` 而不是空串。此前确认框写 `推送到 ./other？`、通知写 `（无法确定目标分支）`，因为只有通知拿到 `git remote` 名单。现在 `getUpstream` 把 `"."` 视为无远端，`pushDestination` 也独立拦截，三处确认框与通知共用同一份名单。
  - **删除型 refspec 不再声称推送了某个 commit**：`:refs/heads/<branch>` 不发布任何 commit，此前源端为空会回退到 `HEAD`，把 HEAD 的标题安在一次纯删除上。现在用 `describeDeletion()` 输出 `自定义推送：删除远端 ref → origin/<branch>`。
  - **`symbolic-ref` 那次调用已删除**：它只接受符号引用，而两个调用点都传短分支名，因此恒 exit 1、恒走回退；保留它会让注释与行为不符。`getUpstream` 现在明确要求短分支名并自行归一化 `refs/heads/` 前缀。
  - **验证**：两个类型检查零输出；完整套件 **355 项 / 52 个文件**，pass 355 / fail 0 / skipped 0，runner 退出码 0（本次在 Git Bash 下运行，`sh` 可用，`rebaseEngine` 的 POSIX 往返用例实际执行；从 PowerShell 的 PATH 启动缺少 `sh` 时该用例按设计跳过，为 354 pass / 1 skip；本轮 checkout 回归修复新增 2 条兼容性用例，P4 跟进新增 5 条）；本轮在上一轮 329 项的基础上删除 `test/composePolicy.test.ts` 2 项、新增 `test/composePanelClose.test.ts` 2 项、`test/composeAiFlow.test.ts` 3 项、push 确认框对源端失败的 1 项（上一轮新增的 5 条是 `test/reportRewriteNotification.integration.test.ts` 的两条用例分别钉住成功通知与缺锁告警不持有 mutation lock，另三条钉住告警 Undo 回调的忙锁 / 失败 / 成功分支；此前新增项见 `test/restoreFileProtocol.test.ts`、`test/pushNotification.test.ts`、`test/webviewDom.test.ts`、`test/pushIsolation.test.ts`、`test/composeSessionGate.test.ts` 与 `test/rebasePresentation.test.ts`；第六轮复核的四项 P3 共加 6 条：`-evil` 远端下的范围/守卫/计数三条、`getCommits` 标记一条、webview 的 `upstreamNote` 一条、`branchContext` 的 note 一条；第七轮复核的六项再加 6 条：真实损坏历史下的 provider `upstreamNote` 一条、推送范围失败的可见提示一条、Compose 会话一致性闸三条、note 单行化一条；第八轮复核的四项再加 1 条：无 `commits` 的 state 在 webview 中不再抛异常——另两项断言加进了既有用例）。在 `code-review-0-8-25.md` 跟进中再新增 3 条：`test/composeTargetSwitch.test.ts` 2 条（目标被顶替后取消关闭并恢复草稿、旧文档不能关闭新目标）与 `test/composePanelClose.test.ts` 1 条（页面“应用”使用编辑值）。VSIX 从**删除后的** `dist-vsix/` 重建，仍为 12 个条目、通过白名单校验，包内 `dist/extension.js`、`media/main.js`、`readme.md`、`package.json` 均与工作区文件逐字节相同，且产物晚于最后一次源码改动。

- **0.8.2** — 修复追加到 commit 时把后续 commit 的文件误报为冲突（`Index was not unstashed.`），并消除两处会误导/静默放弃追加的提示：
  - **假冲突的根因**：`stashPush` 保存整个工作区，`stashApplyIndexBySha` 却用 `git stash apply --index` 恢复——该命令会合并 stash 的**工作区那一半**，于是在只含目标 commit 树的停靠点上，**后续 commit 才引入的路径**变成 “Updated upstream 已删除 / Stashed changes 已修改” 的 `CONFLICT (modify/delete)`，整次恢复以 `Index was not unstashed.` 中止。每个 commit 只添加自己的文件，冲突不可能成立。**影响范围比报告更广**：目标早于 tip 即可能失败，不只是“最早那个 commit”；目标恰好是 tip 时不会触发这个 `apply --index` 合并冲突，但**路径名含非 ASCII、以空格开头或含 `*`/`?`/`[` 时仍会静默丢路径并报告成功**，因此“目标为 tip 就总能成功”同样不成立。**没有丢失任何用户数据**：stash 完整保留，Abort 后能按原暂存/未暂存状态完整放回。
  - **修复方式**：改为把快照的**三个部分各自从自己的树**恢复，只触碰快照自己的路径——工作区部分用 `git restore --source=<stash> --worktree -- <stash^1..stash>`；暂存区部分用 `git restore --source=<stash>^2 --staged -- <stash^1..stash^2>`；未跟踪文件从 `stash^3` checkout 后 `reset` 保持未跟踪。**工作区必须先于暂存区**（先做暂存删除会让该路径离开索引，`restore --worktree` 随后无法解析 pathspec）；枚举路径的 `git diff` **必须带 `--no-renames`**（否则重命名折叠成只剩目标路径）。任一步非零即保持 stash 不动并在 `message` 中写明失败步骤。
  - **被否决的方案**：`git read-tree <stash>^2` 替换整个索引，实测令 `commit --amend` 把五个文件全部提交进目标 commit；`git stash push --staged` 与 `--include-untracked` 互斥、单独使用又留下脏工作区，且需 Git 2.35+（下限 2.31.0）。两者均未采用。
  - **提示死胡同**：amend 之前失败时曾提示“请解决冲突后 Continue 或 Abort”，但 Continue 在该状态（`amended: false`）本身会被拒绝。现改为明确说明“暂存内容尚未写入目标 commit、不能 Continue，请 Abort 自动恢复”。
  - **静默放弃（第二个独立缺陷）**：照旧提示把“冲突”文件 `git add` 后，索引恰好与快照一致，对账曾判 `resolved` 清除记录——而变基仍停靠在原目标、追加从未 amend。现在只有 `stagedSnapshotInHead` 确认内容进入 HEAD（或记录标记 `amended`）才算完成；目标仍是祖先且变基仍在进行时**保留记录**并提示“追加未完成”。用户显式 Abort 后进行中的变基已不存在，同一状态正常结算、不会永久告警。
  - **Abort 永不删除任何文件**：`git rebase --abort` 会被“未跟踪文件会被回退覆盖”（`untracked working tree files would be overwritten`，128）挡住。此前实现在“删除可证明无损”时会自动删掉阻挡路径以完成 abort；**这条路径已彻底移除**。
    - **为什么放弃**：三轮审查各发现一种“证明无损、实际丢字节”的形状——① 归属证明只说明路径曾在本 HEAD 里，不说明盘上字节属于本次变基；② 预测源的属性基准：`git cat-file --filters --path=<p>` 从**工作区**解析 `.gitattributes`，而 `git reset --hard <orig>` 解析它即将写入的**目标树**里的那份；③ 相对路径的 `core.attributesFile`（Git 按进程工作目录解析，合成检出若换 `GIT_WORK_TREE` 就找不到它）与被 smudge filter 读取的工作区状态。每次修补只封住一种形状。这个类**无法穷举**：它的定义是“检出过滤器可能依赖 blob 之外的一切”，而 Git 过滤器可以执行任意命令、读取任意文件。
    - **现在的行为**：只调用一次 `git rebase --abort`；成功即返回。失败时只认 Git 自己给出的碰撞文案（`untrackedCollisions` / `directoryCollisions` → `pathsUnderHeader`），用它**列出路径**，然后抛错。函数内**没有任何删除分支**。
    - **错误信息**（`untrackedCollisionMessage` / `directoryCollisionMessage`）按五步写，面向从未读过这段代码的用户：① 发生了什么并逐条列出 Git 给出的原始路径；② **明确写明“没有删除任何文件”**；③ 下一步——把路径移出仓库或改名后重新 Abort，并给出可复制的 `mv <path> <path>.bak`（超过 5 条只列前 5 条并注明余数），同时提示 Windows 用户可在资源管理器里重命名；④ 改动没丢——**按 `git stash list` 实测结果**说明（有条目报条数，为空就明说为空并改为“工作区原封未动”），变基仍停在暂停态，停在这里没有损失；⑤ 若某个文件其实只是构建产物、用户愿意删掉，那个判断由用户做，扩展不替他决定。目录碰撞用同一套保证，并给出适合目录的处理建议。
    - **可复制命令的 shell 转义**：路径用 POSIX 单引号包裹，内部 `'` 以 `'…'\''…'` 闭合重开。旧写法只加一层单引号，`it's.txt` 会生成粘不上的命令，`pwn'; touch OWNED; echo '.txt` 这种名字则会执行别的东西。扩展从不执行这些字符串，但它们的用途就是被复制。正确性由单测证明：每个恶意文件名经 `sh -c 'printf %s <quoted>'` 往返后必须逐字节等于原名，并断言执行载荷没有真的生成 `OWNED`；换回旧写法该用例立刻变红。
    - **不认识的失败形状**原样抛出 Git 输出；因为整个函数不存在删除分支，这类形状不可能导向删除——这是结构性的，不再依赖“文案没匹配上”的巧合。
    - **代价（据实说明）**：遇到历史遗留的碰撞状态，用户需要多手动做一步（把文件移开）才能完成 Abort，而不是点一下自动完成。这是有意的取舍——一步手动操作，换掉一整类无法枚举的静默丢字节风险。追加事务本身已改为“先索引/未跟踪 → amend → 再工作区”，不再产生这类残留，所以需要这一步的情况应当很少。
    - **已删除的死代码**：`abortMayReplace`、`abortCheckoutBytes`、`attributeDirs`、`abortTarget`、`removable`/`userContent` 分类与两处删除循环，以及 `gitRunner.ts` 中只为预测器服务的 `rawStdout`/`stdoutBytes`/`stdoutChunks` 管线（已无其他调用方，一并移除以免留下无人钉住的安全辅助）。
  - **删除预检与恢复公告（第四轮复审）**：`stashRemoveBySha` 开头的独立 `git stash list` 只判断退出码，reflog 损坏（退出 0、无输出、`refs/stash` 仍解析得到）会被读成“栈为空”并返回“条目已不存在”；当时只因调用方 `removeOwnStash` 先检查 `presence.listed !== true` 才不可达。现在预检走同一个 `readStashList`：`unreadable` → **拒绝**（`refused: true`）且不写入，只有 `empty` 才算 `gone`；`git stash drop` 非零退出的 `refused: false` 也改为 `true`。公告侧（`rebaseViewProvider.announceSettled`）原先用 `removal.message.includes("git stash store")` 分类，两个方向都错：`ambiguous` 拒绝（什么都没恢复）被公告成“删到了别的条目…已原样恢复”，drop 后列表读不出来则落进残留分支并给出 `git stash drop stash@{0}`，而该槽位占用者未知。现在 `StashRemoveResult` / `StashRemoval` 带判别字段 `kind`（`removed` / `leftover` / `undo-restored` / `undo-unknown` / `ambiguous-refusal`），公告只按 `kind` 分支，全链路不再对自产文案做子串或正则判断。`removeOwnStash` 曾把“删除前列表未能读取、无法交叉核对”这句说明构造后丢弃，现在作为 `uncrosschecked` 带出并同时进入日志与弹出提示；这类结果也不再显示无条件的“已恢复…已删除”成功话术。
  - **目录碰撞显式拒绝**：Git 对目录碰撞的文案是 `Updating the following directories would lose untracked files in them`，与文件碰撞不同。旧代码不认识这种文案，只是把原始 stderr 抛出去——**恰好**没删东西，但这份安全是意外的。现在两种文案分别解析：目录碰撞明确报错、点名目录、说明未删除任何文件也没有删除任何目录，并给出“先移走再重试”的步骤。**不认识的失败形状只抛原始输出**；因为整个函数不存在删除分支，这类形状不可能导向删除。
  - **测试**：新增真实 Git 集成用例，覆盖原始形状、暂存新文件+后续文件工作区改动（修复前失败）、纯修改后续文件且无任何残留（最简形状，修复前失败）、暂存删除（修复前通过，用于固定行为）、“索引一致但追加未落地必须保持 `pending`、Abort 后能结算”，以及本轮重写的拒绝契约：未跟踪碰撞 → 抛错且文件字节不变、变基仍暂停、stash 不变、错误信息包含每个路径并写明“没有删除任何文件”；目录碰撞 → 同类保证并点名目录；干净树 → 正常成功（回归护栏）；用户把文件改名移开后第二次 Abort 成功（把文档里的恢复步骤端到端钉住）；N5-1 形状（相对 `core.attributesFile`）与 N5-2 形状（smudge filter 读取工作区状态）现在一律拒绝，只断言抛错与字节存活；不认识的失败形状不删除任何东西。另保留 `worktree.ts`/`worktreeChanges.ts` 的**全部 9 个**字面 pathspec 站点（逐个站点撤掉 `GIT_LITERAL_PATHSPECS` 都实测变红，见下方逐点对照表）、`git stash apply --index` 退出码非零时记录仍保持 `pending`（该形状下内容探测会误报 `complete`）。已实测非空转：撤掉对应修复后相应用例变红，恢复后全绿。另有 3 条本轮新增用例钉住本节新增的两处改动：`shellQuote` 的恶意文件名往返证明（换回旧的未转义写法即变红）、`abort refuses when a smudge filter reads worktree state` 的 `cat-file --filters` 前提断言（把 filter 换成恒等 `cat` 即变红）、以及 `the abort refusal describes the stash as it actually is, not as assumed`（stash 为空与有一条两种状态都要匹配 `git stash list`）。全量 **275 项**通过、0 失败、0 跳过，两个类型检查零输出。

    字面 pathspec 站点与钉住它的用例（每个站点单独撤掉 `GIT_LITERAL_PATHSPECS` 均实测变红）：

    | 站点（文件 / 符号） | 调用 | 钉住它的用例 | 用例所在文件 |
    | --- | --- | --- | --- |
    | `worktree.ts` `restoreStagedHalf` | `restore --staged`（暂存半） | `a quoted non-ASCII path, a leading space and a glob name are all appended for real` | `appendStaged.integration.test.ts` |
    | `worktree.ts` `restoreUntrackedHalf` | `checkout <stash>^3 -- <path>` | `an untracked glob-named path is restored from ^3 without checking out its decoy` | `worktree.integration.test.ts` |
    | `worktree.ts` `restoreUntrackedHalf` | `reset -q -- <path>` | 同上（诱饵在快照后已有索引条目，glob 会把它改写成 stash 内容） | `worktree.integration.test.ts` |
    | `worktree.ts` `restoreWorktreeHalf` | `restore --source=<stash> --worktree` | `the worktree half restores a glob-named path without reverting its decoy` | `worktree.integration.test.ts` |
    | `worktreeChanges.ts` `stageWorktreeChange` | `add -A -- <path>` | `a glob-named path is staged and restored literally, never touching its decoy` | `worktreeChanges.integration.test.ts` |
    | `worktreeChanges.ts` `restoreWorktreeChange`（working） | `restore --worktree -- <path>` | `single-file and bulk worktree restoration treat glob names literally` | `worktree.integration.test.ts` |
    | `worktreeChanges.ts` `restoreWorktreeChange`（staged） | `restore --staged -- <paths>` | `a glob-named path is staged and restored literally, never touching its decoy` | `worktreeChanges.integration.test.ts` |
    | `worktreeChanges.ts` `discardAllWorktreeChanges` | `restore --worktree -- <paths...>` | `single-file and bulk worktree restoration treat glob names literally` | `worktree.integration.test.ts` |
    | `worktreeChanges.ts` `unstageAllWorktreeChanges` | `restore --staged -- <paths...>` | `bulk unstage treats glob names literally and keeps the decoy's entry` | `worktree.integration.test.ts` |

    诱饵的构造原则（否则用例空转）：**错 glob 写入的字节必须与不写不同**。因此每个夹具都让诱饵在该次调用发生的那一刻持有目标永远没有的内容——例如 bulk unstage 的两条路径都是**新增文件**（`restore --staged` 会整条删掉无 HEAD 对应项的索引条目，而“已跟踪文件被回退到 HEAD 值”这种变化与“没碰它”无法区分）。

- **0.8.1** — 修复追加到 commit 时的误报冲突，日志移入用户主目录：
  - **追加误报“工作区冲突”**：edit 停靠 rebase 中的追加有时会报 `快照中未提交的部分与当前工作区冲突：<文件>`，并建议 `git stash apply --index`。这是**误判**——被判冲突的路径当时存放的正是本次追加已提交的内容（`rebase --continue` 会把该 commit 拥有的路径还原成 `stash^2` 的内容），不是用户的新改动。**没有丢失任何用户数据**：完整快照与 keep-index 残留快照都仍在 `git stash list` 中，追加本身也已成功，被跳过的只是“把未提交部分放回工作区”。旧建议是个死循环（`apply --index` 会重跑同一段比对、得到同一个“冲突”），对这类形状**不再出现**。现在 `restoreResidualSnapshot` 把“工作区 blob == `stash^2:path`”视为本次事务自己的内容并放回快照的工作区版本；判定只看 Git 状态（`ls-tree`/`hash-object`），不看持久化的 `amended` 标志，任何与 `stash^2` 不同的内容（更新的用户改动、快照中的删除）仍然拒绝覆盖。**插件永不覆盖更新的用户内容；它只删除自己创建的 stash 条目**——内容被完整确认（列表 / 索引 / 工作区与未跟踪三处）回来后，才把记录里的 sha 解析成当前槽位、复核占用者仍是自己的 sha、`drop` 后复核删掉的正是自己的 sha（不符则 `git stash store` 还原），结算后 `git stash list` 与用户原有条目按 sha 集合一致；用户自己压入的条目在任何路径上都不会被删除。
  - **日志目录移入用户主目录**：从 `<os.tmpdir()>/log/...` 改为 `<用户主目录>/tmp/log/git-rebase-visual-<version>/`（Linux/macOS 为 `~/tmp/log/...`，Windows 为 `C:\Users\<用户>\tmp\log\...`）。轮转、保留 10 个会话、脱敏与写入失败容错不变；旧临时目录中的历史日志**不迁移、不删除**，每次扩展会话首次执行 **Git Rebase: Open Logs** 时在 Output 中追加一行说明旧位置（不弹通知、不重复打扰）。
  - **残留探测误报审计**：用真实 Git 复核了 keep-index 快照的 `worktree=missing unstaged=missing` 结论——后续 commit 不触碰该路径时确实缺失且会被真实写回、报 `restored`；拥有该路径时为 `present` 不重复写；改写该路径时 `rebase --continue` 先冲突，对账走不到。不存在假 `pending`/假 `resolved`，理由已写入代码注释。
  - **测试**：新增上述形状的集成回归（复现 edit 停靠 → `apply --index` → `amend` → `keep-index` 暂存 → `rebase --continue` → 对账，断言残留回到工作区、结论非 `pending`、两份 stash 均在），文件日志路径用例改为注入 `home`/`tmpdir` 以保证可移植。另修掉 `streamChat` 中途取消用例的时序竞态：原先固定 5 ms 定时器与“首个 delta 已收到”竞速，全量套件高负载下会先取消、`chunks` 为空而失败；现在改为首个 delta 送达后立即取消，服务端有上限地继续发数据——取消失效时断言失败而不是挂住套件（已实测 sabotage 后变红）。全量 **217 项**，两个类型检查零输出。

- **0.8.0** — 详情回到侧栏、可解释的写锁与文件日志：
  - **详情与操作回到侧栏**：撤销 0.7.1 的 editor-area Commit Inspector。悬停详情重新使用侧栏内的浮动 tooltip（含复制 message、打开变更），右键/`Shift+F10` 重新使用侧栏内菜单；多选 ≥2 时的右键菜单直接提供批量锁定、批量删除与连续区间生成 Diff，不再新开编辑器面板。相关 panel/lifecycle/preview/dismiss 模块与其测试一并删除，v0.7.1 的拖拽稳定性、Refresh feedback、文件级批量 SCM 与紧凑锁定摘要全部保留。
  - **根治“上一个操作尚未完成，请稍候。”**：`runGit` 不再等待 `close` 事件——子进程 `exit` 后立即在输出排空或 50ms 宽限期结算，因此 Git hook / rebase editor 留下的、继承 stdio 的孙进程无法再永久挂住调用；超时与 Abort 只在固定宽限后结算一次，并用 `taskkill /T /F`（Windows）或进程组信号（POSIX）**尝试**回收进程树；`taskkill` 只能沿树根向下枚举，已脱离或期间新建的孙进程可能存活——那只是进程泄漏，不再阻塞结算或占用调用方 deadline。
  - **可解释的写锁**：`busy` 布尔值替换为带 `{id, action, label, source, startedAt}` 的 `MutationLock`。拒绝消息会说明具体操作、来源与耗时；释放按 owner 身份校验，迟到的 `finally` 不会误清新的 owner；owner 已结束但释放丢失时，下一条消息会自愈回收。90 秒看门狗会写入一行 `mutation-stuck ...` 诊断，并提供 **强制解除并刷新**——先重读 Git 的 rebase 标记、冲突文件与 commit 列表再释放，不盲信内存状态。
  - **文件日志**：每次扩展会话在 `<os.tmpdir()>/log/git-rebase-visual-<version>/` 下创建带时间戳的会话日志，按大小轮转并保留最近 10 个文件；记录与 Output 相同的诊断、写锁生命周期、webview 操作、每次 Git 调用（argv/退出码/耗时）、rebase 状态与异常堆栈，复用并扩展凭据脱敏；日志写入失败只会静默关闭文件日志。新增 **Git Rebase: Open Logs** 命令。
  - **只删除插件自己创建的 stash 条目**：恢复全程只用 `git stash apply`（含 `--index`），自动路径上没有任何 `git stash pop` / `git stash clear`。内容被**完整确认**重新回到索引、worktree 与未跟踪文件三处（`stashPresence().complete`）之后，插件把自己那条临时条目删除；结算后 `git stash list` 与插件动手前**按 sha 集合完全一致**。恢复与删除是两件事：恢复只用 apply（失败可重试、不吞副本），删除是记账（内容已在条目之外）。
  - **为什么删除必须按槽位、而且要检查两次**：`git stash pop <sha>` / `git stash drop <sha>` 都不是合法用法（实测 `error: '<sha>' is not a stash reference`），只能用 `stash@{n}`。而 `stash@{n}` 是**位置**：解析出槽位到真正删除之间若有并发 `git stash push`，该槽位会换成用户的条目。因此删除前重读槽位占用者、必须仍等于自己的 sha 才动手；删除后核对实际被删掉的是哪一个条目：判据是**删除前后的 sha 集合差**——自己的 sha 已不在列表即正确；仍在列表说明删掉的是别的条目，从删除前一刻的快照里找出消失的那一个。Git 的 `Dropped stash@{n} (<sha>)` 只作旁证：它是 gettext msgid、会被翻译，旧实现依赖它时在非英语环境下把“删错了”报成“删对了”，整段回滚静默失效。若不是自己的，用 `git stash store` 把它**原样恢复**（实测可完整恢复该 commit 与其 reflog 条目；复原后条目位于列表最上方、**reflog 说明 `%gs`（`git stash list` 显示的那行）**变为 `git-rebase-visual restored <sha7>`，而 stash commit 的**标题 `%s`（`git log` 显示的那行）不变**，回滚消息把两个字段都点名写出）。判断“只删掉了自己那条”还要求删除前快照里**没有别的 sha 同时消失**：删除窗口内并发删掉自己那条、自己的 drop 又删掉用户那条时，列表同样不再包含自己的 sha，但用户那条必须被认出来并用 `stash store` 复原；同时消失多条则拒绝并点名，不猜。删除前快照读不出来时仍返回已删除，但消息写明**未做交叉核对**。任一步不符都是拒绝并报告，绝不重试。
  - **为什么不是 `pop`**：自动 stash 带 `--include-untracked`，其未跟踪文件被恢复回工作区之后，对同一条目执行 `pop` 必然以 `already exists, no checkout` / `could not restore untracked files from stash` 失败且**条目仍在**（实测）。也就是说“先 apply 再 pop”永远不会成功，“先 pop 再 apply”则会让每次冲突重试都先做一次破坏性写入。
  - **对账失败即保守**：遗留记录的对账改为“正面验证才放行”。index/worktree/untracked 三部分默认 `unknown`，只有探测成功才提升为 `present`/`missing`；`complete` 要求 `git stash list` 成功且三部分全部 `present`，任何探测失败（`^1`/`^3` 对象或 `^3` 树不可读、`git diff` 非零）都只会得到 `pending`，记录与 stash 原样保留。`git stash list` 非零退出，或在 reflog 损坏时“空输出 + `refs/stash` 仍指向列表外的 sha”，都返回未知而不是 `[]`，不再被误判为 stash 已消失。`targetHash` 被改写时不再仅凭祖先关系认定 amend 已落地，而是逐路径用 `git ls-tree` 比较快照 `^2` 与 HEAD 的 **mode + object**；任何一项无法读取都判为未知。
  - **恢复与写锁、渲染路径**：恢复轮次整体在 mutation lock 内执行，锁忙时整轮跳过并在下一次空闲轮询重试，不再出现“入口检查一次、随后 6–14 次 Git 写在锁外”的窗口。对账也移出渲染路径：commit 列表先渲染，对账随后异步执行，持续失败时指数退避（最长 30 秒），不再每 1.5 秒阻塞一次渲染。`RecoveryCoordinator` 改为先登记 `inFlight` 再放行任务，同步抛出的异常不再永久占用单飞 key。`stop()` 在子进程已 `exit` 时只安排结算定时器，不再按可能被回收的 pid 追发 kill。
  - **关闭提示真正生效**：横幅文本随 `(stash sha, 原因)` 去重状态一起持久化，渲染只读取当前 banner key；`dismissRecoveryNotice` 清除状态并通知 webview 隐藏横幅，之后同一问题的刷新不会再把它画回来，只有出现不同 key 才重新提示。
  - **快照完成判定改为逐路径 mode + object 比对**：amend 之后若同一文件在后续 commit 中又被修改，最终 `HEAD:path` 内容本就不同于快照。现在对快照的每条变更路径执行 `git ls-tree -z <sha^2> -- <path>` 与 `git ls-tree -z HEAD -- <path>`，要求 **mode 与 object 同时相等**才算“内容已在 HEAD”。这一版同时退役了三代启发式：`git rev-list --objects <rev> --not <since> -- <path>`（只列区间内新引入对象，会剪掉复用 blob：仅模式变化、回退到更早内容、目录整体移动）、`git log --format= --raw -M --full-history` 扫描（revert 形状的 amend 让该路径 diff 为空、根本不产生 raw 记录）、`git log --find-object=<blob>`（同字节出现在其他文件即误判）。它们都只为“是否允许 drop”服务，随自动 drop 一起删除，没有留下死代码。锁定「无法确认就保留记录」的后果由可执行的横幅命令兜底。
  - **残留内容只在 stash 时不再清记录**：追加后的对账原先只要 `index === "present"` 就视为完成，于是“索引匹配、未跟踪文件缺失”的状态会清掉记录并 drop 唯一保本。现在要求快照的每一部分都有正面证据：未跟踪/未暂存部分缺失时只补回没人改过的路径（`git restore --source=<stash^3|stash>`），有冲突则保留记录并告警，**且不再 drop 任何 stash**——内容补回只是让记录结算，恢复副本始终留给用户。
  - **发布不再携带源码**：`esbuild.js` 的 `sourcemap` 改为仅在 `--watch`/显式 `--sourcemap` 时开启，普通打包不生成、并删除上一次遗留的 `.map`；`release.yml` 增加门禁，VSIX 中出现任何 `.map` 即失败（sourcemap 的 `sourcesContent` 会内嵌完整 TypeScript 源码）。
  - **测试与质量门禁**：新增写锁、文件日志、`exit` 结算/超时/取消尝试回收进程树、侧栏 tooltip/菜单，以及待恢复改动对账、告警去重、恢复单飞与恢复横幅的回归测试，并补充了四类探测失败、reflog 损坏、`reset --hard` 后 HEAD 缺文件、stash 槽位漂移的失败模式用例和 provider 级用例（真实 `vscode` stub + 真实 Git：关闭横幅跨刷新、reset 保留不可验证记录、恢复与写锁不重叠、看门狗只告警一次）。“是否已恢复”的测试全部改为**不变量测试**：确认已落地的追加会结算且 **stash 仍在列表里**；仅模式变化、revert + 后续编辑、目录重命名、同字节巧合四种形状都保留记录、保留 stash 并显示横幅；一次完整恢复过程中通过 Git 调用观察器断言**没有任何** `stash drop|pop|clear` argv（覆盖原先会走 drop 的分支）；reset 命令拒绝删除仍保存内容的 stash 并说明原因。保留破坏性探测用例（`^1`/`^2`/`^3` 不可读、reflog 损坏、`stash@{n}` 过期）。另把 `streamChat` deadline 用例从 20ms 放宽到 1s（原先在负载下可能先于首个 delta 超时，属用例自身不稳定）。`tsconfig.test.json` 将 `test/` 纳入 `npm run typecheck`；`npm run typecheck` 与 `npm run test` 全绿（214 项，两个类型检查均为零输出，全量套件从干净进程表运行）。横幅在槽位无法解析时改为回退到 sha（旧实现拼出的 `stash:<sha>` 在 Git 里不是有效引用），槽位名在每轮恢复检查时重新解析（不是每次界面重绘都查询 Git）；回归用例会真正执行横幅打印的命令。进程回收用例改用 `/proc/$!/winpid` 判定存活，修正了 MSYS pid 与 Windows pid 混用导致的空洞断言；断言“已回收”前先确认该 pid 确实存活，避免 pid 从未有效时空过，且把 `killProcessTree` 临时改回“先直接 kill”后该用例确实变红（已实测）。同时修掉了另一个用例自身的泄漏：其 hook 的无限等待循环在临时目录被删后仍会永久 `sleep 0.1`，现在循环有上限、清理前先等孙进程退出——多次运行后进程表干净。发布门禁仍使用 `npm run test:release`、VSIX 内容检查与版本化中文发布说明。

- **0.7.1** — review5 交互、跨编辑器详情与工作区批量操作升级：
  - **稳定拖拽与紧凑锁定显示**：工作区状态轮询不再错误地使正常拖拽 session 过期；只有仓库、分支、范围、rebase 状态、commit 顺序或锁定集合发生实际变化时才会拒绝旧 intent。连续锁定 commit 的折叠摘要改为紧凑信息，展开后不再显示贯穿整组的长黄色边线。
  - **跨编辑器详情与操作**：commit hover、右键和键盘 Context Menu 的详情/操作移到相邻 editor-area inspector，不覆盖侧栏时间线；hover preview 可移动到右侧阅读或复制，明确操作不会被慢速 preview 覆盖；点击普通 TextEditor 会关闭 inspector，之后可可靠重新打开。单项操作将“停靠在此 (edit)”置于首位。
  - **文件区与批量 SCM**：文件行静止时优先显示文件名和目录，hover/focus 时才覆盖显示 stage/restore 等动作；点击文件行直接打开 VS Code Diff，不再显示重复的打开 Diff 图标。Changes 支持全部暂存/恢复，Staged Changes 支持全部撤销暂存和基于暂存区的 AI message；所有写入在 host 重新读取 Git 状态并通过 mutation gate 串行化。删除未跟踪文件在确认后会再次验证状态，避免确认期间状态变化时误删。
  - **反馈与质量门禁**：手动 Refresh（侧栏、标题按钮和命令）都会显示“已刷新”，自动轮询保持安静。新增 canonical snapshot、inspector lifecycle/adapter、preview ownership、dismiss policy、refresh feedback 和 bulk SCM 的回归测试；发布门禁使用 `npm run test:release`、VSIX 内容检查与版本化中文发布说明。

- **0.7.0** — 多选/工作区/生成 Diff 的宿主安全闭环与交互可靠性升级：
  - **选择与批量操作语义**：普通点击仅切换 active context，Ctrl/Cmd+点击才建立多选；右击未选 commit 会先原子切换为该单项，右击已选项才保留批量集合，避免批量锁定、删除和 Diff 的目标与鼠标目标不一致。
  - **连续且只读的生成 Diff**：单项或无空洞连续多选才能生成 Diff；非连续选择在 UI 中置灰并给出原因，host 也拒绝 unknown/duplicate/stale/gapped payload。生成结果改为扩展私有、opaque token 的只读 virtual document snapshot，不再打开可编辑 `untitled:` 文档；snapshot 有 repository invalidation、TTL、LRU 和 dispose cleanup。
  - **文件级 SCM 操作保护与恢复**：`stageFile`/`restoreFile` 被正确归类为 mutation，先通过 host busy 串行化；edit stop 的文件操作由明确 paused allow-list 放行，纯 refresh/scroll/pointer/IME/selection/read Diff 不产生暂停告警。补齐单文件 staged/working restore 与经确认删除未跟踪文件；`XY=RM` 暂存只使用现存 working-side path，修复旧 rename path 导致的失败。
  - **拖拽、搜索与无障碍**：pointer/native drag 在 deferred refresh 前用 captured revision/canonical order 发送 intent，host 可拒绝过期手势；支持 Alt+Arrow 一步重排。搜索支持 `author:`、`msg:`、`hash:0x...` 与中文 IME composition；同 initial 作者在 High Contrast/forced-colors 下也使用文字前缀区分，不依赖颜色。
  - **LLM 测试稳定性**：共享 HTTP test server 按 Fetch Standard 的完整 bad-port table 进行 listen → inspect → close/retry，覆盖 `0`、`5060`、`5061`、`6000`、`6667`、`10080`，消除 Windows 动态端口导致的 `fetch failed: bad port` 随机失败。
  - **评审与测试**：初始实现、两轮独立审查、整改与最终独立复核完成；新增 webview DOM、generated-Diff snapshot、mutation gate、完整 Fetch port policy 与真实 Git 工作区回归，自动测试套件扩展至 **120 项**。

- **0.6.3** — 文件级工作区管理、左右 Diff、IME 搜索与拖拽可靠性升级：
  - **文件级变更区**：更多提交选项展示 porcelain v2 -z 结构化状态，清晰区分 staged/working/untracked 与 Modify/Add/Delete/Rename/Conflict；支持单文件暂存，处理空格路径、删除、rename 和 `XY=RM` staged rename+working modify。
  - **统一左右 Diff**：工作区文件、commit 右键/hover/Compose 的“打开变更”均通过受控 opaque content provider 打开 VS Code parent↔commit 或 index↔working 左右 Diff；支持 root/add/delete/rename/multi-file，binary/merge 提供明确 fallback；嵌套路径递归枚举避免将目录误当 diff 文件。
  - **搜索与交互状态**：支持 `author:`、`msg:`、`hash:`、`hash:0x...` 与中文 IME composition；refresh 后保持焦点/selection、搜索、locked-run 展开和更多选项状态。成功通知复用固定 branch context 区 overlay，不推动 commit 列表。
  - **可靠重排**：pointer drag 与 native drag 共用 canonical reorder intent，自动 refresh 在拖拽期间延迟；Alt+上下键作为完整 order 的键盘兜底，所有操作仍由宿主 revision/lock/order 验证和确认。
  - **edit/AI 安全**：edit stop 真实渲染 Amend/New/Draft-only 操作；Amend 保 trailer，新 commit 不继承 trailer；AI 在暂停 rebase 中仅生成 draft。Compose session/revision 保护原 message/trailer/draft 不被首次加载或 reload 丢失。
  - **评审与测试**：A 实现 → B 文档 review → A response → B 独立复核循环完成；新增状态、stage、diff、IME、drag、scroll、Compose、edit-stop、nested commit 等测试，测试套件扩展至 **103 项**。

- **0.6.2** — 第三轮 UI 交互可靠性与 Compose/拖拽修复：
  - **拖拽稳定性**：仅 grip 可拖且扩大热区，显式 `dataTransfer`、drag session 与 refresh defer 防止 1.5 秒轮询销毁原生拖拽 DOM；宿主以 source/anchor/placement/revision/完整 canonical todo 重新验证并展示具体改写确认。
  - **锁定分组与刷新状态**：`collapseLockedRuns` 默认 true，连续 ≥3 锁定 commit 才折叠；展开、搜索 focus/selection 和“更多提交选项”状态跨 refresh 保持。锁定摘要支持将提交插入整组前/后，不必先展开。
  - **Compose 可靠交付**：重构 Panel 为 session/revision/ready/ack delivery queue，修复首次打开/reload 时原 message、trailer 和 draft 为空；同 target dirty draft 不被覆盖，旧 target/session 不能写入新 target。
  - **edit 停靠与 draft-only**：实际渲染 Amend/New/Draft-only 操作；Amend 保留 trailer，新 commit 不继承目标 trailer；仅生成 message 严格不进入提交路径。
  - **通知/上下文**：成功 inline toast、错误系统通知、长任务 SourceControl progress；显示 branch/upstream/ahead/behind/range；scroll 关闭菜单不发 mutation 的协议回归测试。
  - **安全审查**：Undo/locked patch continuity、trailer 粘贴、edit-stop、drag canonical order 由独立审查修正；测试套件扩展至 **89 项**。

- **0.6.1** — rebase 面板交互稳定性修复：
  - **Compose 原 message / trailer 可靠交付**：修复首次打开或 Webview reload 时宿主在 listener 就绪前发送 payload，导致原 message 与 trailer 为空的竞态。Compose Panel 现通过 `composeReady` handshake 保存并重发最新 payload。
  - **locked run 交互稳定性**：连续 locked commit 仅在数量 **≥3** 且 `gitRebaseVisual.collapseLockedRuns=true`（默认）时折叠；用户展开状态跨 refresh 保持。折叠摘要支持将非 locked commit 拖到 run 前/后，不必展开。
  - **搜索/更多选项状态保留**：状态刷新后恢复搜索焦点和光标 selection，保持“更多提交选项”展开状态，避免轮询刷新使用户无法输入或自动收起。
  - **通知与上下文**：复制、stash 等成功反馈改为面板内 2.5 秒 inline toast；warning/error 保持 VS Code 系统通知；Push/AI/rebase 使用 SourceControl progress。面板增加 branch、upstream、ahead/behind 与 range context bar。
  - **edit 停靠 draft-only 修正**：停靠横幅中的“仅生成 message”现在严格携带 `messageOnly`，Compose 只复制/保留 message，绝不意外提交。新增 Compose delivery、暂停 Compose policy、branch context 等测试；测试套件扩展至 **70 项**。

- **0.6.0** — 大版本 rebase 状态模型、恢复能力与编辑体验升级：
  - **受控 Undo 与操作历史**：历史改写前创建私有 `refs/gitRebaseVisual/undo/<id>` checkpoint，并记录仓库、分支、before/after tip 与操作类型。工具栏、成功结果和历史入口可 Undo；Undo 会验证 rebase、分支、HEAD、工作区、checkpoint 和已推送风险，优先 `reset --keep`，不使用不安全的裸 `ORIG_HEAD + reset --hard`。
  - **真实 rebase 状态**：新增 rebase session/progress，显示步骤 N/M、edit/conflict/paused 原因、当前/待重放 commit；待重放行明确 hash 将变化，外部无法可靠解析时显示 unknown，不虚构进度。增加可点击状态栏提示。
  - **暂停工作区**：edit stop 提供 Amend 当前 commit、新建 commit、仅生成 message；conflict-only Skip 显示将丢弃 patch 的完整后果并确认；Continue 始终宿主复查冲突。
  - **提交操作升级**：新增 squash/fixup、复制 message、受控只读 Git diff；首项、locked 当前/前驱和 rebase 中操作均防御式禁用并说明原因。
  - **Compose Panel**：message 编辑迁移到编辑器区 WebviewPanel，支持 subject/body、50/72 提示、72 列参考、原 message/trailer 折叠、AI cancel/replace/append/restore、draft/session 保留和 Apply 失败保留输入。
  - **UI/无障碍**：作者 email 稳定色与首字母、状态颜色语义分离、grip-only drag、文本可选择、搜索/多选/安全 locked-run 折叠、键盘 pickup/drop、菜单 roving focus、状态栏、High Contrast fallback。
  - **安全修正与测试**：Undo journal 按仓库隔离并在淘汰时清理私有 refs；todo parser 正确处理 exec/merge workflow 并对未知语法降级；`messageOnly` 不再误提交；fixup message 丢弃语义有真实 Git 回归测试。测试套件扩展至 **64 项**。

- **0.5.1** — 后台 Git 状态轮询的 index-lock 竞争修复：
  - **终端切分支/stash 并发保护**：面板可见时后台 `git status` 刷新可能触发 Git 的可选 index metadata refresh，短暂创建 `.git/index.lock`，与终端 `git switch`、`git stash` 等写 index 操作竞争。后台 `workingStatus()` 与 `isDirty()` 现使用 `GIT_OPTIONAL_LOCKS=0`，状态结果保持正确但不再获取 optional index lock；rebase、stash、commit、push 等写操作仍保留正常 Git lock。
  - **回归测试**：真实临时仓库中预先创建 `index.lock`，验证后台状态读取仍能正确返回 staged/unstaged 状态和 dirty 结果。
  - **发布说明标准化**：新增 [`docs/release-template.md`](docs/release-template.md)；每次 tag 前必须提交 `docs/release-notes/<version>.md`。Release workflow 校验 body 存在、标题版本匹配、无未替换占位符，并以 `--notes-file` 发布最终说明，不再使用 `--generate-notes` 或依赖事后编辑。

- **0.5.0** — UI/UX 安全反馈与历史改写可靠性增强：
  - **UI 评审闭环**：基于六张实际 UI 截图、用户建议、独立 UI 审查、实施审查与主 agent 复核，新增 [`docs/ui-reivew/ui-review-0-5-0.md`](docs/ui-reivew/ui-review-0-5-0.md)；逐项记录已实施、延后与事实纠正（如 hover 已是 fixed 浮层，不存在 layout shift）。
  - **列表与菜单**：保持与 interactive-rebase todo 一致的 oldest-first，新增 Base/HEAD 方向、拖拽 grip/前后方向提示与历史改写确认；列表调整为 subject 主行、hash/author/date metadata；菜单增加目标 header、分组、危险 Drop 尾置、锁定/暂存/rebase 状态禁用原因。
  - **历史安全**：locked commit 无法直接 Drop，避免 rebase 冲突/失败/Abort 后锁丢失；Drop、reorder、edit-stop、Abort 增加明确确认和 operation old/new tip/影响范围反馈。
  - **暂停 rebase**：新增 `rebaseState`，实时显示冲突文件/数量/暂停原因；未解决冲突时 Continue 禁用且宿主二次检查；不再把 replay conflict 的 stale stopped-sha 错标为 edit stop。
  - **append Abort 修正**：修复 replay conflict → Abort 时完整 snapshot 与 keep-index stash 的双重恢复，避免重复应用未暂存改动、冲突与 pending stash 残留。
  - **Compose/无障碍**：Apply 在宿主成功前保留 dialog 和手写输入；reword 暂停/失败也走 applyFailed；新增最小 ARIA、`lang="zh-CN"`、Escape、Menu 键、Ctrl/Cmd+Enter 和 focus-visible 基线。
  - **测试**：新增真实 Git rebase 安全测试与暂停状态测试；全套扩展至 **48 项**。

- **0.4.0** — P2 高价值项落地与可靠性增强：
  - **测试覆盖扩展（P2-6）**：新增真实 bare remote 集成测试，覆盖 `--force-with-lease` 并发远端变更拒绝与 `lockedInPush` 锁定拦截/解锁放行；新增 append 前置守卫测试（目标已在 upstream / 目标被锁定均不可 append）；`streamChat` 增加流读取途中取消与超时的 HTTP mock 测试，并据此加固实现——每次 SSE read 与取消/超时竞速、吸收进行中 read 的取消拒绝、撤销时清理计时器，杜绝挂死与 unhandled rejection。
  - **大仓库性能（P2-3，部分）**：patch-id 增加按 `<repoRoot>:<hash>` 的 session 缓存（`clearPatchIdCache` 供测试重置），避免同一 hash 在 hover/lock/push 路径重复计算；hover 变更统计改用结构化 `--numstat`（`summarizeNumstat`，正确处理二进制/重命名行），`--shortstat` 文本解析仅作降级；顺带修复根提交（root commit）patch-id 恒为空的缺陷（`diff-tree --root`）。
  - **Stash 恢复可见性（P2-1）**：append/auto-stash 冲突提示精确到 `stash@{n}` + 短 sha + 可执行的手动恢复命令；新增 `gitRebaseVisual.stashList` 命令（优先调用 `git.openStash`，降级列出到 **Git Rebase Visual** OutputChannel）。
  - **安全与可移植性（P2-5，部分）**：启动时通过 `checkGitFeature` 检查最低 Git 版本（2.31.0），过旧时显示明确错误而非崩溃；SecretStorage 接入管线打通（`activate` 注入 `context.secrets`，通过 `secretsAccess.ts` 安全访问），评审推送时若 API key 仍存于 settings 会提示迁移。
  - **append 已推送保护强化**：目标 commit 已在本地 upstream 时，确认框要求显式输入「我已推送同内容，仍要改写」二次确认，杜绝静默改写已共享历史。
  - 测试套件扩展至 **40 项**；全文件行覆盖 85%。发布 CI 中发现并修复 patch-id 跨重写测试的同秒 hash 时序 flaky：不再假设 `cherry-pick` 必然换 hash，改以 `commit-tree` 构造同 diff、不同 message 的确定性 clone。
  - 回复文档改为按版本命名（`review-response-0-4-0.md`），`CLAUDE.md` 命名规则同步更新。

- **0.3.1** — 评审整改与评审归档规范：
  - 修复 commit message compose/apply 在列表更新后使用过期 hash 可能触发无意义 rebase 的问题；现在会拒绝过期 commit 操作并要求刷新。
  - 面板隐藏或 dispose 时停止 index 轮询并释放 refresh timer，重新显示时恢复自动状态同步，避免后台 Git 空转。
  - 优化 Git 输出上限计数为常数时间累计，避免大型输出场景的重复字节扫描。
  - 将版本化评审规则固化到 `CLAUDE.md`：评审原文使用 `code-review-<major>-<minor>-<patch>.md`，项目回复只追加到 `docs/review/review-response.md` 的同版本章节。
  - 将既有评审原文重命名为 `code-review-0-3-0.md`，将回复文档重命名为 `review-response.md`，并更新文档链接。
  - 测试套件扩展至 27 项。

- **0.3.0** — P1 体验、可靠性与诊断增强：
  - Push 显示可取消进度；新增 **Git Rebase Visual** OutputChannel 记录 push 与 provider 操作失败摘要。
  - 暂存状态通过文件事件与节流 index 轮询自动刷新，终端 `git add` 后无需手动 Refresh 即可使用相关菜单。
  - 删除 commit 前增加目标与历史重写确认；rebase edit 停靠横幅显示当前目标和 Continue/Abort 指引。
  - 新增 LLM HTTP mock 覆盖流式 SSE、畸形事件、deadline、取消与错误脱敏；完整测试套件扩展至 26 项。

- **0.2.1** — 历史编辑安全性、恢复可靠性与发布质量修复：
  - 历史重排和 commit 操作增加互斥与 refresh 快照版本控制，避免并发操作或旧刷新结果改写当前状态。
  - 后端校验来自 Webview 的 commit hash 及拖拽顺序，阻止过期/残缺列表导致的静默历史改写。
  - 追加暂存区文件前禁止修改锁定 commit；若目标已推送到 upstream，明确提示需要 `--force-with-lease`。
  - Git 子进程增加 50 MiB 输出上限、120 秒超时和取消支持；rebase 状态检测改用绝对 Git 路径，兼容非标准 git-dir/worktree。
  - 修复 commit message trailer 保留逻辑，避免编辑时意外丢失原 trailer 块。
  - 新增 21 项逻辑、边界和真实 Git 集成测试；版本发布前自动执行类型检查、覆盖率测试、VSIX 内容检查和版本说明检查。

- **0.2.0** — 可将暂存区文件追加到任意显示的 commit：
  - 在目标 commit 的右键菜单中选择「将暂存区文件添加到此 commit」，插件会自动停靠、`--amend --no-edit` 并重放后续提交。
  - 操作前显示改写历史确认；暂存区为空时菜单不可用。
  - 同时存在未暂存改动时自动临时 stash，完成后恢复，确保只有操作开始时暂存的文件被追加。

- **后续开发门禁** — 逻辑、边界与真实 Git 集成测试已加入发布工作流：
  - `npm run test:release` 会运行 TypeScript 类型检查及 Node 测试覆盖率测试。
  - 打版本 tag 时，Release CI 在打包前执行测试，并验证 VSIX 所含文件和 RELEASE.md 版本记录；失败时不发布。
  - 覆盖范围包括 trailer、rebase todo/refspec、stash 状态机、rebase edit 停靠、Git 输出限制及取消信号。

- **0.1.0** — 首个版本：
  - 拖拽重排、变基到此 commit（edit 停靠）、改 message、改 message 并变基、变基并 push、删除 commit、复制 hash。
  - commit 锁定/解锁（基于 git patch-id，cherry-pick / rebase 后依然生效）；push 前锁定检查。
  - 悬停查看完整 message + 变更统计，可复制。
  - Compose 弹窗：原始 message 对比、AI 补充信息输入、`Change-Id`/`Signed-off-by` trailer 自动保留。
  - AI 生成 message（批量模式）；支持为暂存区 / 工作区改动生成 message 并提交。
  - 脏工作区处理：`autoStash`（默认）自动 stash，并在变基完全结束 / Continue / Abort 后按 stash sha 恢复（兼容 hash 改写与外部 continue/pop 的状态同步）；可切换为手动模式（阻止并提示自行 stash）。
  - 顶部 Push 按钮：普通推送当前分支（与变基解耦，避免 Gerrit 因无改动拒绝），含锁定检查；可配置评审推送 refspec（如 `HEAD:refs/for/master`），推送时动态选择普通 / 评审 / 自定义。
  - 编辑器进程使用 `process.execPath`，兼容 vscode-server / 远程（PATH 无 `node` 亦可）。
