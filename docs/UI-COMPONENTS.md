# 共享 UI 组件（写界面前先查这里）

> 结论先放前面：**页面里不要自己画基础控件**。按钮、输入框、开关、分段、弹窗、空态、
> 骨架、设置行、加载指示器都已有唯一实现，从 `@/components/ui` 导入即可。
> 新增一份 `<button className="rounded-md border ...">` 就是在制造下一条债务。

## 0. 三条规则

1. **先查本文件**：写页面前在这一页搜一遍要用的交互，能找到就直接用；找不到再往下走 2。
2. **新组件进 `src/components/ui/`**：确实缺一种交互时，新建 `ui/xxx.tsx` → 在 `ui/index.ts` 导出 →
   在本文档登记。**不要**塞进某个页面文件里当「局部组件」（正是这样长出了 66 种按钮外观）。
3. **页面只做业务**：页面文件里出现 `fixed inset-0 bg-black/40`、`rounded-md border border-border px-3 py-1.5`、
   `h-3.5 w-3.5 animate-spin`、`py-10 text-center text-sm text-muted-foreground` 这类基础外观，
   都说明该用下面的组件（或说明本层还缺一个）。

历史入口仍可用（`@/components/common/*`、`@/components/settings/controls`），内部已转调本层；
**新代码统一从 `@/components/ui` 导入**。

## 1. 组件清单

2026-11-28 按钮与选择状态统一：以外观页「主题」选择器为基准，所有普通控件共用中性底槽、独立选中表面、轻阴影与主题色文字。`CONTROL_TRACK` / `CONTROL_SURFACE` / `CONTROL_FOCUS` 由 `ui/button.tsx` 统一提供；默认、Codex 和深浅色均使用同一套组件，页面不再复制选中样式。

`Button variant="choice" selected` 承载可选按钮与卡片，`Segmented` 的每个选项直接复用它；原生跨行单选使用 `RadioChoice`，保留 `name`、键盘与表单语义。`IconButton` 和 `Switch` 内部也复用 `Button`。开关开启使用实色主色轨道与对比色滑块，关闭使用不透明中性灰轨道与白色滑块；轨道颜色和滑块位置共同表达状态，悬停保持状态颜色。默认、Codex 与深浅色沿用主题令牌，不再仅靠状态点区分开关。普通 `primary` 使用浅表面和主色文字；媒体播放键、收藏状态等保留各自的业务表达，危险操作保留危险色。

外观/播放/下载/网络/AI/插件设置、账号登录、搜索与歌单筛选、反馈类型、播放风格、音质与倍速菜单、投屏、分享卡片、导入和确认操作均接入公共控件。分段器支持整组与单项禁用，方向键及 Home/End 切换时跳过禁用项；窄容器保持横向滚动，选项标签不互相挤压。原有业务回调、弹窗 60% 限高与内部滚动保持。本次仅人工核对源码并同步已有回归源码，未运行测试、类型检查、构建或界面验收。

2026-11-28：「听歌上报」（Last.fm / ListenBrainz）暂时隐藏，设置分类不再展示或挂载该分节；旧地址 `/settings/scrobble` 替换跳转到通用设置。分节源码、已有连接配置与后台逻辑保留，便于后续恢复。听歌报告继续保留。qt-uniappx 当前没有对应的上报功能或入口，无需隐藏。此次仅人工核对源码和差异，未运行测试或构建。

2026-11-28 可选 Codex 主题：右上角「皮肤 → 主题」提供「默认 / Codex」。主题偏好 `uiTheme` 与既有 `skinId` 独立保存，旧配置缺少该字段时使用默认主题。Codex 同时切换布局和控件外观：

- 应用框架采用贯穿窗口的侧栏，展开宽度 200px、折叠 64px。品牌、折叠与搜索放在侧栏顶部；导航分为收听、发现、音乐库、助手；设置、音源平台管理和账号固定在侧栏底部。主区顶部保留返回、音源、辅助工具、通知、皮肤与窗口操作。
- 折叠侧栏的导航滚动区采用 `scrollbar-gutter: stable both-edges` 与窄内边距，让图标始终对齐顶部按钮及底部账号的中心线；滚动条出现或消失不改变对齐，保留鼠标拖动与滚轮操作。默认主题的折叠导航也采用此规则。
- 首页发现入口改为小封面横卡，按所在容器宽度显示 1/2/3 列，FM 和广播沿用原来的播放状态与控制动作；其余歌单、曲目和榜单内容保持原入口与能力判定，使用更克制的分隔与表面。
- 设置正文所在主区达到 42rem 时，分类在左、正文在右，分别滚动；不足时退回横向分类。使用 `@container/workspace` 判断实际内容宽度，侧栏和播放队列占用的空间也计入适配。
- 常规音乐/FM 播放栏与主区底部衔接，以一条细分隔线收边。左侧为 44px 封面与两行歌曲信息，用户启用的工具按原配置分列在播放键两侧，与投屏、音量保持同行；不再设置三个点入口或额外的工具展开行。进度条位于中间控制区下方。根据实际底栏宽度收紧按钮间距、图标按钮尺寸和音量轨道，歌名过长时省略显示；弹层继续向上打开，不在工具外层增加滚动或裁切。广播播放栏采用相同的纯色底栏与封面尺寸。专属播放页继续使用沉浸布局和原播放栏结构。
- Codex 主界面使用固定的浅/深中性表面、黑白主按钮和细边框，不叠加全局壁纸或封面取色。外观设置中的封面取色、皮肤配色、自定义颜色及壁纸控件在该主题下禁用，并提示仅默认主题可用；原保存值不被清空或覆盖，切回默认主题后恢复。亮暗模式、字号、减弱动效以及专属播放页的背景与播放风格继续使用各自偏好。

专属令牌与 `codex:` 变体限定于 `data-ui-theme="codex"`。切换主题不切换音源、队列或音频引擎，也不创建第二套播放状态。此次仅人工核对源码和差异，未运行测试、构建或界面验收。

2026-11-28 全站版式统一：首页、侧栏、列表、详情、设置、FM 与广播共用更克制的层级。普通页面标题采用 `text-xl font-semibold`，首页小节采用 `text-lg`；主要内容横向留白 24px，小节间距 24–32px。封面是内容焦点，减少装饰叠层、厚阴影和重复描边；内容卡片使用 12px 圆角与轻边框，封面和控件按用途保留 8px 圆角。

普通页面共用 `PageHeader`：顶部留白 20px，标题和说明间距 6px，页头底部 16px 与正文顶部 8px 合成 24px 的内容间隔。若页头与正文在同一个带内边距的容器内，页头使用 `px-0`，由父容器提供同样的 24px 横向留白，并合并相邻间距。工具栏在标题说明后间隔 16px，无工具栏时不占位；操作区允许换行，长标题随可用宽度换行。默认与 Codex 主题遵循相同的间距，不再分别叠加页头留白。

首页、私人 FM、广播、播客、排行榜、歌单广场、我的收藏、本地音乐、最近播放、下载管理、音源平台管理、听歌报告及设置页已接入该页头；搜索、文件夹、合辑、反馈和个人资料页按同一边距对齐。私人 FM 移除空状态上方额外叠加的留白。曲目行自身的 16px 内边距由列表外层补 8px，加载骨架与实际内容对齐，避免重复缩进。专辑、歌手、歌单等封面详情和沉浸播放页保留独立版式。本次仅人工核对源码、滚动层级和差异，未运行测试、构建或设备验收；已有设置间距回归用例已适配新的页头结构，未执行。

`PageContainer` 固定标题与正文之间保留小间距，默认主题的设置导航保持单行横向滚动并显示当前页签。共享曲目行统一封面、标题和次要信息间距；广播目录复用 `IconButton`、列表骨架和可重试 `EmptyState`。默认播放栏主按钮使用实色主题主色与 `shadow-surface`，FM/广播播放页保持清楚的主操作和次级工具层级。`EmptyState` 采用中性底色，错误态仍有独立语义；骨架屏尊重减少动态效果偏好。

本轮为源码与文档调整，人工核对尺寸、主题引用、滚动容器和既有业务入口；按用户要求未运行测试、构建或界面验收。主题、壁纸、播放偏好与账号能力判定沿用原实现。

2026-11-28：常规按钮、输入和下拉框统一 8px 圆角与轻边框，次级操作保持中性底色，分段选择采用浅底与选中表面；对话框统一内边距，普通 `card` 使用实色主题表面，显式 `glass` 保留玻璃外观。图标按钮与文字按钮共用焦点环。广播筛选、播放/下载/音效/桌面歌词设置、音源音质、歌词搜索、导入歌单和实时字幕均复用共享 `Select`。

`Select` 保留原生选项、键盘、禁用和表单语义，只统一触发器外观与箭头。`className` 仍作用于真实 select；新增 `wrapperClassName` 负责外层宽度、间距及 flex 布局，行内下拉使用它限制宽度。`multiple` / `size > 1` 保留列表形式，不绘制下拉箭头。此次按用户要求未运行测试或构建。

歌单导入与账号歌单同步统一使用主题实色 `Modal`、标准标题区和固定页脚，正文只保留一个滚动区。导入方式复用 `Segmented`，平台、目标、歌单名称及链接复用共享表单控件；输入、次级解析与主要提交动作保持清楚层级。同步列表统一封面、行间距、复选框和收藏徽标。处理中禁用相关输入与选择，并禁止关闭弹窗，防止提交目标变化。

`Segmented` 支持整组 `disabled`，禁用时保留选中值；`Textarea` 合并调用方 `className`，不再由原生属性展开覆盖基础边框、焦点和禁用样式。本地曲库的搜索、视图切换和批量标签操作也复用同一套控件。本轮只人工核对源码与差异，相关回归源码同步更新，未运行测试、构建或界面验收。

2026-11-29：播客、私人 FM、网络广播与搜索页进一步收紧版式，统一使用主题表面与文字令牌，深色模式不混入浅色卡片。断点依据正文容器宽度，侧栏与播放队列占用的空间也参与适配：

- 播客：订阅地址与按钮集中在页头；正文达到 48rem 时采用 13.5rem 订阅侧栏与单集详情双栏，不足时订阅卡片横向滚动。刷新与取消订阅位于当前节目标题旁，单集区独立滚动。
- 私人 FM：正文达到 50rem 时，当前歌曲与接下来队列并排，默认 1200px 窗口展开侧栏时即可生效；不足时上下排列。两列使用主题卡片底色，当前封面随空间调整为 144–176px；推荐来源使用紧凑的折叠行。
- 网络广播：来源切换保持内容宽度，筛选与数量同排；正文达到 52rem 时电台列表分为两列，较窄时回到单列。当前电台通过中性表面及直播状态标记区分。
- 搜索：图标置于输入框内，联想浮层与输入框等宽对齐并使用实色主题背景；历史为紧凑标签，热搜为编号列表，正文达到 32rem 时展示两列。

后续页面沿用同一套排版：收藏创建、历史搜索、合辑排序与文件夹管理优先并入页头操作区；本地音乐搜索可随可用宽度伸缩。下载行区分标题、进度与失败状态；听歌报告和有声榜按正文容器分列。个人资料、认证和反馈使用主题卡片，音乐助手将输入与发送合并为一个编辑区。登录表单在窗口较矮时可完整滚动，避免垂直居中裁掉顶部字段。

2026-12-01：整体简约化（默认主题；Codex 观感不变）。

- 表面中性化：默认皮肤深色底 `#0f0f23` → `#161618`、侧栏 `#14142b` → `#121214`，浅色侧栏 `#f7f7f8`。卡片、弹层、次级填充、描边不再写死一套颜色，由 `skins.ts` 的 `surfaceTokens()` 按当前皮肤底色派生（浅色混入 `#18181b`、深色混入白），`useAppearanceEffect` 写到根节点；樱花、暖阳等暖色皮肤的卡片与底色同族。`index.css` 的 `:root` / `.dark` 只是默认皮肤的首帧回退，数值须与 `surfaceTokens` 输出一致。
- 主色只用于播放键、进度 / 音量、当前导航图标、开关与主操作。侧栏、设置页签、列表与队列的选中态改为中性底（`bg-foreground/[0.07]`、`bg-secondary`），`Button variant="choice"` 选中项改用正文色。
- 圆角令牌 `--radius` 0.75 → 0.625rem（`rounded-xl` 为 14px）；深色阴影改用纯黑，浅色阴影减一档。
- 标题栏高 44px（`h-11`），搜索入口去描边；侧栏分组标题去字距，导航项 `min-h-9`。首页入口卡去掉底部色条、同心圆与角标，说明文字落在页面底色上。
- 测试勿按圆角类名定位元素（圆角随令牌调整），改按结构或语义选择。

默认主题启用壁纸时，普通主内容区增加 75% 主题底色衬层，保持背景可见并提高列表、设置文字的可读性；沉浸播放页继续使用自己的背景。`Card` 默认采用 90% 主题表面，Codex 使用实色。输入占位符采用完整次要文字色，避免透明度叠加后过淡。响应式验收按主区实际宽度进行，覆盖侧栏占用、深浅色、壁纸及字号缩放。

2026-12-03：全站壳层与共享控件进一步统一（默认主题为主，Codex 保留 `codex:` 覆盖）：

- 壳层结构统一：默认主题 3×3 网格以 `--sidebar-surface` 铺底（取消边框分割线），品牌与侧栏折叠按钮移入侧栏顶部，主内容区为带 `rounded-xl border shadow-surface` 的内嵌画布，播放队列为右侧悬浮画布，底部播放条 / 广播条为 8px 内嵌的圆角停靠栏；设置页在全主题下主区达到 42rem 时均采用左侧导航、右侧正文的双栏布局。
- 新增 `Pagination`（`ui/pagination.tsx`）与 `Tabs`（`ui/tabs.tsx`），统一曲库维护、听歌报告详情、播客字幕的分页器以及曲库维护、AI 设置的页签栏（`role="tablist"` / `role="tab"`、`aria-controls`、roving `tabIndex`、方向键与 Home/End 导航）。
- 圆角与返回/空态收口：全站页面内圆角统一为 `rounded-xl`，`ProfileEditPage` 复用 `BackButton`，`EmptyState` 支持 `role="status" | "alert"`；`IconButton` 新增 `hover="chrome"` 用于标题栏与侧栏顶部无框图标按钮。

2026-12-04：默认主题向极简通透毛玻璃风格收敛（Codex 主题不变，功能零缩减）：

- 表面材质统一：消除外框硬对比与各页面纯白/半透明混用问题；默认态与壁纸态下主内容画布、侧栏、队列与停靠底栏统一采用半透明磨砂层，弹窗与表单控件保持清晰不透明。
- 停靠式毛玻璃底栏：`PlayerBar` 与 `BroadcastBar` 均以独立网格行停靠在主区下方，统一使用圆角毛玻璃（`backdrop-blur-xl` + 轻内高光与轻阴影），彻底消除悬浮底栏对底部列表项的遮挡与点击拦截。
- 首页重构与可视区扩容：「发现音乐」改为「每日推荐」大横幅 Hero + 右侧 2×2 轻量化快捷卡 + 下方 3 个快捷条，首屏同时呈现「为你整理」与「榜单精选」；收紧通用页头与容器留白以扩大每页有效滚动区域。
- 控件对比度收口：`CONTROL_TRACK`（`bg-muted/75 ring-1 ring-inset ring-border/45`）与 `Button variant="choice"` 选中态（`ring-1 ring-inset ring-border/55`）在浅色与毛玻璃背景下保持清晰胶囊边界。

### 1.1 按钮与状态

| 组件 | 用途 | 关键点 |
| --- | --- | --- |
| `Button` | 唯一的文字按钮 | `variant`：`primary` 浅表面主操作 / `secondary`（默认）/ `outline` 次级 / `ghost` 工具条 / `danger` 破坏性 / `link` 文字链 / `choice` 配合 `selected` 的选项；`size`：`xs` 26px、`sm` 32px、`md` 36px、`lg` 40px；`shape`：`rect` / `pill` / `block`；`loading` 自动禁用+转圈；图标走 `icon` / `iconRight` |
| `buttonClass()` | 给 `<a>` / 路由 `<Link>` 套同一套外观 | `buttonClass({ variant: "outline" })`；**不要**手抄类名 |
| `IconButton`（common） | 纯图标按钮 | 必须给 `label`（读屏 + 悬浮提示）；`size` `sm/md/lg`；`hover`：`background` / `secondary` / `chrome`；`danger` 悬停变红 |
| `Badge` | 标签 / 计数 / 状态 | `tone`：`neutral` / `primary` / `success` / `danger` / `outline`；可带 `icon` |
| `Spinner` | 局部加载指示 | `size`：`xs`/`sm`/`md`/`lg`；`role="status"`；按钮内加载直接用 `Button loading`，别自己塞图标 |
| `LoadingState` | **没有形状可占位**的加载中（弹层内容、弹窗里的子页面） | 转圈 + 「加载中…」一行，`label` 换成场景文案（「正在读取报告…」）；`role="status"` 自带播报。**列表页 / 网格页不要用它**——用骨架屏，否则数据到达时「一行小字 → 一整屏内容」会跳一下 |
| `EmptyState`（common） | 空态 | `title` 必填，`description` 给下一步，`action` 给出口；`variant` `plain`（列表内） / `block`（整页或卡片位）；`tone="destructive"` 表示错误而非空 |
| `RowsSkeleton` | **列表页首次加载态**（曲目 / 歌单 / 下载 / 消息 / 文件夹） | `rows` 行数；`cover` `square`（曲目、歌单）/ `circle`（歌手）/ `none`（纯文本行）；`coverSize` 默认 36；`label` 是读屏播报（默认「正在加载…」）；骨架本体 `aria-hidden` |
| `GridSkeleton` | **网格页首次加载态**（榜单 / 歌单广场 / 有声榜） | `count` 块数；`minTile` 最小列宽（默认 128，宽卡片给 220）；`padded` 默认自带 `p-4`，容器已有内边距时传 `false` |
| `Skeleton` | 单块占位（自定义形状时自己拼） | 只有 `className`，已带 `animate-pulse rounded bg-secondary`，别手写这三样 |
| `TrackRowsSkeleton` / `CoverGridSkeleton`（discovery/Skeletons） | 旧名，形状已委托给上面两个 | 新代码直接用 `RowsSkeleton` / `GridSkeleton` |
| `LoadBar` / `ListLoadProgress` / `ErrorRetry`（discovery/Skeletons） | 一次性加载进度、底部已加载条数、错误重试 | 数据已在屏上、只是还在换档 / 续拉时用它，**不要再叠骨架**（会闪） |
| `Pagination` | 列表 / 弹层底部翻页 | `prevLabel` / `nextLabel`、`status`、`canPrev` / `canNext`、`onPrev` / `onNext`、`align`（`between` / `center`）；复用 `Button variant="outline" size="xs"`，保留各业务原按钮文案 |

### 1.2 表单

| 组件 | 用途 | 关键点 |
| --- | --- | --- |
| `Field` | 表单行的标签 + 提示 + 错误 | 自动用 `useId` 生成 id 并注入给子控件（`aria-describedby` / `aria-invalid`），不要再手写 `htmlFor` |
| `Input` / `Textarea` / `Select` / `Checkbox` | 唯一的输入控件 | `controlSize`：`xs` 26px / `sm` 32px / `md` 36px；`Checkbox` 可带 `label`（点文字也能勾） |
| `FormRow` | 设置项「左标题+说明、右控件」 | 右列已约束 `max-w-[60%]`；设置页里历史名字叫 `SettingRow`（同一实现） |
| `RadioChoice` | 跨行原生单选 | `label`、`name`、`checked`、`disabled`、`onChange`；选中外观复用 Button choice，焦点落在原生 radio |
| `Switch` | 开关 | `role="switch"` + `aria-checked`；`label` 用于读屏；开启实色主色轨道、关闭不透明中性灰轨道，滑块位置同步区分状态 |
| `Segmented` | 分段选择 | `role="radiogroup"`；`block` 撑满；`disabled` 禁用整组；选项 `{value,label,title?,disabled?}[]`；方向键和 Home/End 切换可用项 |
| `Tabs` | 面板切换页签 | `role="tablist"` / `role="tab"`；自动绑定 `id` 与 `aria-controls`、roving `tabIndex`、方向键与 Home/End 切换；复用 `CONTROL_TRACK` 与 `Button variant="choice"` |
| `DirPicker` / `NumberField` / `ExternalLinkButton`（settings/controls） | 目录选择、数字输入、外链按钮 | 设置页专用，已基于 `Button` / `Input` |

### 1.3 弹层

2026-11-28：所有应用内对话框与浮层的**整个面板**最多占当前可视窗口高度的 60%，包括标题、正文、操作区、内边距与边框。短内容自然收缩，长内容在面板内滚动。`Modal`、公告、免责声明和命令面板使用 `useViewportClamp`，随窗口及可视区域缩放重新计算像素上限；普通菜单、消息、筛选和鼠标跟随浮层也受相同的高度规则约束。

普通对话框优先滚动正文，标题和操作区保持可见；窗口过矮或标题、按钮因大字号占满空间时，面板整体仍能滚动，所有内容和操作均可到达。不得再用更大的业务 `max-height` 绕过公共上限。焦点、关闭权限与异步业务不变。已有弹窗与浮层回归源码已同步调整；本轮仅人工核对源码及差异，未运行测试、构建或界面验收。

| 组件 | 用途 | 关键点 |
| --- | --- | --- |
| `Modal` | **唯一的对话框外壳** | `useFocusTrap` 管 Tab 循环 / Esc（Esc 同时挂到 document，焦点跑到外面也能关）/ 关闭后归还焦点；`createPortal` 到 `body`（不会被滚动容器的 `overflow` / `transform` 裁切）；`size` `sm` 24rem / `md` 28rem / `lg` 42rem / `xl` 56rem；`tone` `card`（跟随主题）/ `glass`（半透明玻璃）；`dismissible={false}` 关掉 Esc 与 ×；`closeOnBackdrop` 控制点遮罩；`title` / `description` / `icon` 走标准 header，children 优先滚动，极矮窗口允许整面板滚动；`closeLabel` 定制读屏文案；`headerLeft` 放返回键之类，`footerClassName` 覆写底部布局 |
| `ConfirmDialog` | 二次确认（删除、退出、覆盖安装） | 只有取消 / 确认两个出口；`tone="danger"` 用于破坏性操作且**不会**自动聚焦确认键（防手快回车） |
| `Popover` | 锚定浮层（菜单、筛选、消息列表） | 支持受控 `open` / `onOpenChange`，可程序化打开 |

### 1.4 布局与内容

| 组件 | 用途 |
| --- | --- |
| `PageContainer`（layout） | 页面骨架：固定标题 + `stickyHeader` + 可滚动内容区；`headerLayout="side"` 在主区容器达到 42rem 时将 header 放到左侧独立滚动列，默认 `top` 保留原纵向布局 |
| `PageHeader` | 普通页面的共享页头：`title` / `description` / `actions`；`children` 放工具栏。统一页面边距、h1 字号和自适应操作区，不限制页面采用整体滚动或固定页头 |
| `DetailHero` + `HeroBackdrop` / `HeroCover` / `HeroEyebrow` / `HeroTitle` / `HeroMeta` / `HeroPlayButton` | 详情页 Hero（专辑 / 歌手 / 日报 / 歌单）：模糊封面铺底、封面块、小字、标题、统计行、播放键一次给齐；`DetailHero` 本身**不裁切**（批量条要 absolute 展开） |
| `SectionHeader` | 区块标题（`eyebrow` 小字 / `title` / `description` / `actions`；`size` `page` 与 `section`） |
| `Card` | 带边框的容器（`padding` `none` / `sm` / `md`；`as` 换语义标签） |
| `RowActions` / `BatchDeleteButton`（common） | 列表行悬停操作、批量删除按钮 |
| `SourceTag` / `ArtistAvatar`（common） | 音源角标、歌手头像（尺寸 / 平台已内建） |
| `Hint` / `ContextMenu`（common） | 行内提示、右键菜单 |
| `CommandPalette` / `ToastHost` / `ErrorBoundary` / `FirstRunDisclaimer`（common） | 全局设施，页面一般不直接用 |

## 2. 常见页面的组装范式

**列表页**

```
PageContainer title="我的收藏"
  ├─ 工具条：Input（搜索）+ Segmented（排序）+ Button variant="outline"（筛选）
  ├─ 首次加载：RowsSkeleton（网格页用 GridSkeleton）
  ├─ 有空数据但正在换档：保留旧内容 + 压暗 + LoadBar，别清空重画（清空会在滚动容器里闪一下）
  ├─ 空：EmptyState variant="plain" action={<Button>…</Button>}
  └─ 错误：ErrorRetry
```

**详情页头部**：背景图 + `SectionHeader`（`size="page"`）+ 操作按钮组（`Button shape="pill"`）；
不要再手写 `absolute inset-0 blur-3xl saturate-150` 那一整块渐变。

默认主题与 Codex 主题的侧栏、个人中心、命令面板和收藏页统一使用“我的收藏”，导航与页面标题的英文词条为 `My favorites`。沿用 `/my/playlists` 路由及原有自建、导入、在线收藏能力；“新建歌单”“歌单名称”等内容类型名称不变。

**设置页**：`PageContainer` + `Card padding="none"` 包裹多个 `FormRow`；行内控件用 `Switch` / `Segmented` / `NumberField`。

**弹窗**：`Modal`（必要时 `ConfirmDialog`）；内容里的按钮一律 `Button`，不要自己拼 `rounded-md px-3 py-1.5`。

**浮层里的按钮**（更新提示、公告条）：`Button shape="pill"`。

## 3. 令牌与动效约束（`npm run check` 会拦）

- 字号只用令牌：`text-2xs`（11px）、`text-xs`、`text-sm`…；**禁止** `text-[13px]` 这类任意值。
- 动画时长用 `duration-fast` / `duration-base` / `duration-slow`；**禁止** `duration-300`。
- 缓动用 `ease-soft` / `ease-expo`；**禁止** `ease-in` / `ease-out` / `ease-in-out`。
- 阴影用 `shadow-surface` / `shadow-raised` / `shadow-overlay`；颜色用 `--color-*` 令牌，不要新写十六进制。
- 形状令牌在 `src/index.css` 的 `@theme inline`；`cn()` 在 `src/lib/utils.ts`。

## 4. 迁移状态

已改用共享层：

- 设置页全部行控件（`SettingRow` / `Switch` / `Segmented` / `DirPicker` / `NumberField` / `ExternalLinkButton`）。
- 对话框：`SourceUpdatePrompt`、`PluginGuide`、`PluginCenter`（目录和安装预览）、`PluginRoutes`（线路、数据与同步）、
  `SourceAccountsPage`（扫码 / Cookie / 短信 / 密码四个登录弹窗）、`ImportPlaylistDialog`、
  `SourcePlaylistSyncDialog`、`UpdateDialog`、`AiProvidersDialog`。
- 加载指示器：原本 17 处手写 `<Loader2 className="h-3.5 w-3.5 animate-spin" />` 已换 `Spinner`。
- 弹窗内与账号页里重复的次级 / 主按钮类名改用 `buttonClass({ variant })`，外观回到唯一来源。
- 整块加载态：26 处「`py-10/16 text-center text-sm text-muted-foreground` + 灰字」换成 `EmptyState`（空）与 `LoadingState`（正在加载）。
- 骨架屏收敛到 `ui/skeleton.tsx`（`RowsSkeleton` / `GridSkeleton` / `Skeleton`），`discovery/Skeletons.tsx` 只留薄包装；「本地音乐 / 最近播放 / 下载管理 / 我的歌单 / 本地文件夹 / 排行榜 / 有声榜 / 消息」八处原先把转圈当整页加载态，已改成与内容同形状的骨架。
- 详情页 Hero 五处（`AlbumPage` / `ArtistPage` / `DailyPage` / `DailyRecommendPage` / `PlaylistDetailPage`）改用 `DetailHero` 与 hero 零件，模糊封面那块不再逐字重复。
- `components/mine/ListenReportDetail.tsx` 换成 `Modal`（`headerLeft` 放「返回上一层」、`footerClassName="justify-between"` 做左统计右翻页），顺带删掉自写的 `createPortal` 与焦点陷阱。

| 听歌报告排序切换 | `Segmented`（原 `aria-pressed` 改为 `radiogroup` / `radio`，读屏念法更准） |
| 听歌趋势的两组档位 | 用共享 `Segmented`（此前是页面内私有实现）；换档不再清空内容，改为「旧内容压暗 + 顶部 `LoadBar`」，消除屏闪 |

2026-11-28 审查补齐：排序与音源选择、每日推荐口味、歌词搜索/字号/偏移、FM 工具、登录操作、AI 供应商与音乐助手、曲库维护、音源检查和重试按钮复用 `Button` / `buttonClass`；互斥及选中态使用 `choice` 和公共轨道令牌。保留既有禁用条件、按钮名称、菜单角色与点击行为；音源账号操作区允许换行以适应窄窗口。

歌曲行、封面卡、窗口系统按钮及播放器主播放键保留对应布局与语义，不机械替换成普通表单按钮。后续业务新增操作必须优先使用共享控件。本次只做源码及 Git 差异检查，没有执行测试、类型检查、构建或设备验收。

## 5. 加新组件的流程

1. 先确认本文件里没有等价物（等价就看能不能加一个 `variant`，而不是新建组件）。
2. 新建 `src/components/ui/xxx.tsx`：props 用显式接口、注释写清「为什么收口」、不引入业务依赖（store / ipc 一律不进 ui 层）。
3. 在 `src/components/ui/index.ts` 导出。
4. 在本文档第 1 节登记一行（用途 + 关键 props + 不该用的地方）。
5. 至少补一个测试（`tests/ui-*.test.tsx`），跑 `npm run check`。
