# Pi Web 里的 Worktree

Pi Web 会把同一个 Git 项目的 main checkout 和 linked worktree 放在同一个项目下。你可以用它在不同分支之间切换工作目录，同时保留统一的会话列表。

## 什么时候会看到 Worktree 控件

当左上角选择的是 Git 仓库根目录时，项目选择器下面会出现 worktree 切换控件。

以下情况不会显示：

- 当前目录不是 Git 仓库。
- 当前目录在某个 Git 仓库里面，但不是仓库根目录。
- Git 无法读取这个仓库的 worktree 列表。

如果你在仓库子目录里，先从项目选择器打开仓库根目录，再管理 worktree。

## 切换 Worktree 会影响什么

worktree 切换器决定 Pi Web 接下来使用哪个 checkout。

它会影响：

- 从侧边栏新建的会话。
- 左侧 Explorer 浏览的文件。
- 从 Explorer 插入到输入框里的文件路径。

已有会话仍然按同一个 project root 分组。点击一个已有会话时，侧边栏会回到这个会话原本所在的 checkout。

## 新建 Worktree

在 worktree 菜单里选择 `New worktree...`，输入 branch name。

Pi Web 会把 checkout 放在：

```text
<repo>/.worktrees/<branch>
```

例如 main checkout 是：

```text
/Users/alex/Documents/Workspace/pi-web
```

新建 `codex/worktree-help` 时，目录会是：

```text
/Users/alex/Documents/Workspace/pi-web/.worktrees/codex-worktree-help
```

创建前先在主 checkout 根 `.gitignore` 提交 `/.worktrees/`。Pi Web 要求该目录已被忽略且为物理目录，不自动修改目标项目的忽略规则。Projects 还需在 Syncthing 排除整个仓库；Git 忽略不能代替同步排除。

从任意 linked worktree 新建都使用同一主 checkout 的 `.worktrees/`，不在任务树内嵌套创建。分支已存在时复用；不存在时优先使用已获取的 `origin/<分支>`，否则使用主 checkout 的 `HEAD`。基线、验证、合入与清理遵循目标项目自己的 `AGENTS.md`，界面默认值不替代项目规则。已有外部工作树仍按 Git 登记路径使用。

## 删除 Worktree

在“按工作树”分组里，从工作树分组菜单选择“删除工作树”，或使用工作树图谱里的清理按钮。它删除的是这个 checkout 目录。

删除 worktree 不会删除：

- Git branch。
- Pi Web 的历史会话。
- main checkout。

Reader 不强制移除 checkout。发现未提交或未跟踪文件、未合入主线的提交、正在占用该目录的活动会话（运行中、排队中、待答 UI 或另一 Reader 通道上的活动运行）或使用该目录的进程时，拒绝移除；Git 忽略文件未在工作树管理器中明确确认（`allowIgnored`）时也拒绝移除，文件树回收删除同样不会绕过忽略文件检查。服务端在操作时重新核对目录身份与提交祖先，无法确认另一 Reader 通道、提交祖先或进程检查结果时拒绝；已结束、归档或已删除的历史会话记录不再永久锁死清理。Windows 暂时无法核验进程，故拒绝此操作。检查只是瞬时快照，不是阻止其他工具并发启动的锁；网络超时属于结果未确认，不自动重试。

## 重命名 Worktree 的分支

在“按工作树”分组里，从工作树分组菜单选择“重命名分支”。Pi Web 对这个 worktree 当前 checkout 的分支执行 `git branch -m`；checkout 目录保持不变，在其中开始的会话继续使用原工作目录。detached HEAD 的 checkout 没有可重命名的分支。

## 会话和 Worktree 的关系

Pi Web 按 project root 分组会话，所以 main checkout 和 linked worktree 里的会话会显示在一起。

但每个会话仍然记得自己创建时的 working directory：

- 在某个 worktree 创建的会话，会继续使用那个 worktree path。
- 在 main checkout 创建的会话，会继续使用 main checkout。
- 如果某个 worktree 已被删除，它的历史会话仍会显示在项目下，方便你找回上下文；在可信关联投影可用时，已没有任何现存 linked worktree 关联的 Git 会话归入主线组，不建立已删除 worktree 的历史分组。主线组的路径始终是该设备 Git 清单中的实际 main checkout，历史会话自身的 `cwd` 不会被改写。

“按工作树”分组与 Git 图谱复用同一关联投影。已核验的工作目录、创建者和任务绑定都使会话出现在对应工作树下；一个会话关联多棵现存工作树时在各组显示同一会话，不在主线重复。只有当前仍有有效关联的 linked worktree 才保留工作树归属；同路径重建后的旧结构化绑定必须通过 `{ dev, ino }` 身份核验，失效绑定不会单独恢复归属，但独立有效的当前 `cwd` 证据仍然有效。主线组显示没有 linked worktree 关联的主工作树会话，工作目录和费用归属不因分组改变。列表先应用设备、时间和收纳筛选；关联不可用或对端没有关联投影时保留原有 `cwd` 分组并显示可重试的未知计数，不把会话猜入主线。

Git 图谱详情的**关联会话**列表来自同一个 `/api/worktrees` 图谱响应，但只在选中的 linked worktree 详情中展示。主 checkout（主工作树）不显示关联会话，避免把项目根目录的历史会话全部聚合到主工作树。对于 linked worktree，会话 `cwd` 匹配所选工作树或位于其子目录内，或会话中存在已核验的结构化 `pi-web:worktree-binding`。会话、项目或设备的隐藏状态不影响工作树关联；`deleted_sessions` 不参与扫描，也不是 Reader 可打开的当前来源，会话文件从活动与归档目录移除后不再显示。子 Agent 与 Side 会话（包括嵌套子会话）投影到所属主会话，关系标签区分主会话和子会话的目录或绑定；孤儿和循环关系不单独显示。归档行明确标记为已归档，不会误报为运行中。点击一行打开主会话（隐藏和归档会话也可以打开）；再次打开 Git 时，为该会话和设备保留来源工作树。`CURRENT` 只按当前会话实际 `cwd` 和最深登记工作树计算；linked worktree 没有关联会话时显示空状态。

活动和归档会话根共用增量 JSONL 扫描器及 v2 `pi-web-session-index.json` 文件条目。Reader 启动时先监听文件变化，再用同一索引恢复登记；文件追加、移动和删除只更新受影响的登记，目录变化按项目对账。进程内按工作树路径反向查询候选会话，返回前核验会话文件身份、结构化绑定的工作树物理身份及关联关系。无法核验 `{ dev, ino }` 的结构化绑定不参与投影；`cwd` 关联独立计算。监听失效或登记不完整时保守报错，受影响条目以有界退避使用同一套扫描器重试，运行时关闭时取消重试。

普通 `/api/worktrees` 请求只返回 Git 清单；`associations=1` 的成功响应显式返回 `associationsAvailable: true`，并返回 linked worktree 的轻量会话 ID 与关系，图谱请求只在 `graph.worktrees` 中返回完整关联行。已有合法 `worktreeAssociations` 但尚未返回新标志的旧对端仍可使用；缺少关联投影、响应非法或请求失败时保持不可用。确认 Git 能力后可预热图谱。页面快照最多保留五分钟，只用于显示；图谱刷新成功前禁用工作树操作，对端缺少关联字段时显示保守的不可用提示。Git 清单与删除安全校验仍是各自唯一真源。

结构化绑定是会话记录中的追加式 `pi-web:worktree-binding` 条目。普通 Reader 会话可通过 `reader_worktree_create` 在当前项目创建并记录创建者；受管创建在执行 Git 前持久化意图，确认 Git 登记、会话身份和落盘后才写入绑定。`task-root` 和显式 bind 写入前都会验证目标是当前登记的真实 Git worktree 目录：拒绝缺失目录、符号链接和未登记路径，并写入 `{ dev, ino }` 物理身份。读取时再次核验身份，因此删除后同路径重建不会误命中旧绑定。中断或无法确认的结果必须先检查，不能自动重试或放行删除。外部终端和任意 shell 不保证自动归属；工作树移除仍只依据实时占用、Git 脏状态和提交祖先校验。

在同一页面短时间内重新打开图谱时，可先显示按设备隔离的内存快照和此前已确认的当前会话定位；快照最多保留五分钟，不写入浏览器存储。快照期间工作区状态显示未知，任何工作树操作都要等图谱刷新成功，即使手动选择也不能提前操作。刷新失败时保留只读快照并提示失败。

### 如何阅读工作树标签

“按工作树”分组里，主 checkout 显示为“主工作树”；其他 linked worktree 显示其当前 checkout 的完整 Git branch 名称，detached HEAD 时显示目录路径。没有会话的 linked worktree 也会列出，便于直接在其中新建会话；新建会话不会再创建 Git worktree。

### 如何阅读工作树图谱状态

图谱默认显示“全部”。`CURRENT` 标记包含当前会话实际工作目录的 checkout，子目录也归属其工作树；多棵工作树嵌套时选最深的一棵。旧设备不能解析子目录时不猜测标记。选中的节点可以与 `CURRENT` 不同，结构化绑定和关联会话活动状态不会触发该标记。

图谱时间线顶部的每一条提交行代表一个 Git commit，不是另一棵工作树：当前主线 HEAD 会标有 `HEAD`；较旧的 commit 是工作树扇出的基线或历史节点。该节点下面的工作树行才是具体 checkout。

图谱把 Git 位置和整合历史分开：

- **暂无提交增量**：当前 `HEAD` 位于主线的 first-parent 历史上，且分支 reflog 中没有自身提交并入主线的记录。这不能证明工作区干净；未提交文件请看右侧详情。
- **有未合入提交**：当前 `HEAD` 含有尚未进入主线的 commit。这是 Git 关系，不单独代表候选已经达到待整合条件。
- **已合入主线**：这棵工作树的提交已经通过合并提交或 reflog 记录的 rebase/快进进入主线，但 checkout 仍然保留。

时间只用于显示或排序活动时间，不定义这些状态。

图谱里的 `领先 N、落后 M` 是明确的工作树拓扑估算：`落后` 是所选扇出基线到当前主线 HEAD 的 first-parent commit 距离；脱离主线 first-parent 的 HEAD 会统计越过主线边界可达的提交，仍在主线上的 HEAD 领先为 0。这不是远端 upstream 对称差集，也不是文件数或未提交修改数。列表里的 `WIP` 表示存在一个或多个未忽略的未提交条目；这些计数随图谱请求批量返回，右侧详情按需读取经过脱敏的文件名。Git 状态无法读取时会显示“状态未知”，不会伪装成干净工作区。

## 常见问题

**为什么我看不到 worktree 切换器？**
请确认当前选择的是 Git 仓库根目录。非 Git 目录和仓库子目录会显示一行轻提示，而不是切换器。

**为什么某个 branch 不能创建 worktree？**
Git 不允许同一个 branch 同时被多个 worktree checkout。你可以切到已有的 worktree，或者先删除那个 checkout。

**Git 里还有已经消失的 worktree 记录怎么办？**
Git 有时会保留 prunable worktree 记录。Pi Web 会过滤这些记录，不在切换器里显示。

**Explorer 和当前聊天看起来不在同一个分支？**
Explorer 跟随当前选择的 worktree；聊天跟随打开的会话。重新点击会话，可以把侧边栏切回这个会话所在的 checkout。
