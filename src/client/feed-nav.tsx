/**
 * 左栏「订阅导航」（任务 3）：虚拟视图三行 + 订阅源列表 + 每源未读角标。
 *
 * 纯展示 —— 动作全部由入口的 store 通过 props 传进来（与 feeds-view.tsx 同一形状）。
 *
 * 虚拟视图三行是**顶栏那组 filter 的左栏镜像**，刻意复用同一个 `Filter` 值走 `onSelectFilter`：
 * 它是「全局过滤」这唯一一份状态的两个入口，不是两套过滤。走两条路迟早出现
 * 「顶栏显示未读、左栏显示全部」这种只能靠读源码分辨的差异。
 *
 * 行的暴露方式：每行打 `data-rss-nav-row="<kind>:<id>"`，未读角标打 `data-rss-nav-badge`
 * （隐藏计数时**整个属性消失**，而不是留一个空串 —— 「空白」和「没有」在界面上无从分辨，
 * 而规格不变量 8 要的是彻底不渲染）。
 *
 * **两个高亮标记，刻意分开**（2026-10-10 任务 6 返工，对应规格 §2.4 的「移动」与「打开」）：
 *   - `data-rss-nav-cursor`   = 键盘光标停在哪一行（shift+n/p 移动的就是它，纯的，不影响右栏）；
 *   - `data-rss-nav-selected` = 哪一行**此刻生效**（点击它不会改变右栏）。
 * 第一版只有 selected 一个标记，于是「光标」与「生效」在界面上也塌缩成一行；分开之后，读者按
 * shift+n 能看到高亮自己走、右栏纹丝不动 —— 这正是规格 §2.4 两行行为在视觉上的差别。
 * 「当前生效的是哪个视图」这条信息仍然由 selected 独立承载，没有丢。
 *
 * R16 02：订阅源树改用原型 C（树形导航）。文件夹行是**外层容器**，整行高亮 / 光标都挂在它上面；
 * 行键 `data-rss-nav-row` 仍留在名字按钮上（键盘行序、`navCursorKey`、shift+n/p 的落点不变）。
 * 两个动作各有一个入口：点名字（或名字按钮上的 Enter）= 进入文件夹，点箭头（或箭头上的 Space）
 * = 折叠 / 展开。外层容器若也挂行键，一个文件夹会在 DOM 里出现两个同键行，测试与查询都会分叉。
 */
import { Fragment, type ReactNode } from 'react'
import { navCursorKey, navRowsOf, VIRTUAL_VIEWS, type Filter, type NavCursor } from './store.js'
import type { FeedView, FolderView, TagView } from '../shared.js'

/**
 * 左栏宽度（px）。
 *
 * 由 index.tsx 的横向 flex 布局与本组件的固定宽度**共用同一个常量**：若两处各写一个数，
 * 折叠时「右栏要撑满」与「左栏占多少」就会各说各话，表现为一条 1px 的缝或右栏溢出。
 */
export const LEFT_NAV_WIDTH = 240

export function FeedNav({ feeds, folders, tags, perFeedUnread, filter, navSelection, navCursor, foldedFolders, showUnread, onSelectFilter, onSelectFeed, onSelectFolder, onSelectTag, onToggleFolder }: {
  feeds: FeedView[]
  /** 文件夹目录（含空目录）；只从 feeds 派生会让空文件夹在左栏消失。 */
  folders: FolderView[]
  /** 标签目录（含空标签）；标签行排在源行之后，参与同一套光标行序。 */
  tags: TagView[]
  perFeedUnread: Record<string, number>
  filter: Filter
  navSelection: { kind: 'virtual' } | { kind: 'feed'; feedId: string } | { kind: 'folder'; folder: string } | { kind: 'tag'; tagId: string }
  /** 键盘光标（左栏高亮所在行）。与 navSelection 是两件事，见 store.ts 的 NavCursor。 */
  navCursor: NavCursor
  foldedFolders: ReadonlySet<string>
  showUnread: boolean
  onSelectFilter: (filter: Filter) => void
  onSelectFeed: (feedId: string) => void
  onSelectFolder: (folder: string) => void
  onSelectTag: (tagId: string) => void
  onToggleFolder: (folder: string) => void
}): ReactNode {
  // 生效态有两条**正交**轴：源（navSelection）与过滤（filter）各自独立生效，两者相乘（见 store.ts 的
  // NavSelection 注释）。所以「选了源」并不意味着「过滤失效」—— 两者要各自显示自己的生效状态。
  const selectedFeedId = navSelection.kind === 'feed' ? navSelection.feedId : undefined
  const selectedFolder = navSelection.kind === 'folder' ? navSelection.folder : undefined
  const selectedTagId = navSelection.kind === 'tag' ? navSelection.tagId : undefined
  // 光标态与生效态各算各的：光标可以停在源那一行而生效的仍是虚拟视图（还没按 shift+o）
  const cursorFeedId = navCursor.kind === 'feed' ? navCursor.feedId : undefined
  const cursorFolder = navCursor.kind === 'folder' ? navCursor.folder : undefined
  const cursorFilter = navCursor.kind === 'filter' ? navCursor.filter : undefined
  const byId = new Map(feeds.map((feed) => [feed.id, feed]))
  const unreadByFolder = new Map<string, number>()
  for (const feed of feeds) {
    if (!feed.folder) continue
    unreadByFolder.set(feed.folder, (unreadByFolder.get(feed.folder) ?? 0) + (perFeedUnread[feed.id] ?? 0))
  }
  /**
   * 账目是否「知道」（R1 评审 P1）：空 map 是调用方在「账目还没换到当前档位」时的明确信号。
   * 空 map ≠ 每个源都 0 —— 渲染一排 0 与渲染旧窗口的数一样是撒谎，所以整块角标都不渲染。
   * 非空时维持既有契约：键域 = feeds 表（0 未读的源有键，显示 0），空文件夹仍显示 0。
   */
  const unreadKnown = Object.keys(perFeedUnread).length > 0

  // 行序仍由 navRowsOf 唯一决定；这里只按「文件夹段」分组渲染，不改顺序、不改行键。
  const bodyRows = navRowsOf(feeds, foldedFolders, folders.map((folder) => folder.name), tags).slice(VIRTUAL_VIEWS.length)
  const folderChildren = new Map<string, string[]>()
  for (const row of bodyRows) {
    if (row.kind !== 'feed') continue
    const feed = byId.get(row.feedId)
    if (feed?.folder === undefined || feed.folder === '') continue
    const members = folderChildren.get(feed.folder)
    if (members === undefined) folderChildren.set(feed.folder, [row.feedId])
    else members.push(row.feedId)
  }
  const sourceRows = bodyRows.filter((row) => row.kind !== 'tag')
  const tagRows = bodyRows.filter((row) => row.kind === 'tag')

  /** 源行（文件夹子源与未归档源共用）：叶子行多一个 5px 圆点。 */
  const renderFeedRow = (feedId: string, leaf: boolean): ReactNode => {
    const feed = byId.get(feedId)
    if (!feed) return null
    // 键域 = feeds 表：0 未读的源也有键（宿主契约，src/shared.ts:58-65），故无条件读取
    const unread = perFeedUnread[feed.id]
    return (
      <div key={feed.id} role="button" tabIndex={0}
        {...{ 'data-rss-nav-row': 'feed:' + feed.id }}
        // 隐藏计数时不渲染角标：与顶栏、侧栏徽标三者同消（规格不变量 8）。
        // 账目未对齐（空 map）时同理 —— 缺键是「不知道」，不能退化成 undefined/0 的角标。
        {...(showUnread && unreadKnown ? { 'data-rss-nav-badge': String(unread) } : {})}
        {...(selectedFeedId === feed.id ? { 'data-rss-nav-selected': '' } : {})}
        {...(cursorFeedId === feed.id ? { 'data-rss-nav-cursor': '' } : {})}
        onClick={() => onSelectFeed(feed.id)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectFeed(feed.id) }
        }}
        style={leaf ? LEAF_ROW_STYLE : ROW_STYLE}>
        {leaf && <span aria-hidden="true" {...{ 'data-rss-nav-leaf-dot': '' }} style={LEAF_DOT_STYLE} />}
        <span title={feed.title ?? feed.id} style={LABEL_STYLE}>{feed.title ?? feed.id}</span>
        {showUnread && unreadKnown && (
          <span style={BADGE_STYLE}>
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </div>
    )
  }

  /** 标签行：保持 R16 前的原样（`#` 前缀、灰色、右对齐计数），C 只改订阅源树。 */
  const renderTagRow = (row: NavCursor): ReactNode => {
    if (row.kind !== 'tag') return null
    const tag = tags.find((entry) => entry.id === row.tagId)
    if (tag === undefined) return null
    return (
      <div key={navCursorKey(row)} role="button" tabIndex={0}
        {...{ 'data-rss-nav-row': navCursorKey(row) }}
        {...(showUnread ? { 'data-rss-nav-badge': String(tag.itemCount ?? 0) } : {})}
        {...(selectedTagId === tag.id ? { 'data-rss-nav-selected': '' } : {})}
        {...(navCursor.kind === 'tag' && navCursor.tagId === tag.id ? { 'data-rss-nav-cursor': '' } : {})}
        onClick={() => onSelectTag(tag.id)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectTag(tag.id) }
        }}
        style={ROW_STYLE}>
        <span title={tag.name} style={LABEL_STYLE}># {tag.name}</span>
        {showUnread && <span style={BADGE_STYLE}>{(tag.itemCount ?? 0) > 99 ? '99+' : (tag.itemCount ?? 0)}</span>}
      </div>
    )
  }

  return (
    <nav aria-label="订阅导航" {...{ 'data-rss-nav': '' }} style={{
      // 窄窗口也要给右栏留出阅读空间。
      width: `min(${LEFT_NAV_WIDTH}px, 34%)`, flex: '0 0 auto', minWidth: 0,
      display: 'flex', flexDirection: 'column',
      boxSizing: 'border-box', padding: '10px 8px', gap: 2,
      background: 'var(--rss-side)', borderInlineEnd: '1px solid var(--rss-line)',
      overflowY: 'auto', fontSize: 13,
    }}>
      {VIRTUAL_VIEWS.map((view) => {
        // 过滤行：**生效的那一行始终点亮**，三个标签一律同等对待。
        //
        // 曾经在这里加过一个例外：选了源之后 filter='all' 不点亮，理由是「它不构成额外限制」、
        // 且担心「全部」与源行同时亮被读成「正在看全部」。用户实测反馈把这个取舍打回了 ——
        // 三个标签里两个会亮、一个不亮，读起来就是 bug，而不是「有意省了一次高亮」。
        // **一致性优先于省一次高亮**：与源行同时亮本身是对的，源与过滤是两条正交轴，
        // 各自表达自己生效了没有（见 store.ts 的 NavSelection 注释）。
        const selected = filter === view.key
        const cursor = cursorFilter === view.key
        return (
        <div key={view.key} role="button" tabIndex={0}
          {...{ 'data-rss-nav-row': 'filter:' + view.key }}
          {...(selected ? { 'data-rss-nav-selected': '' } : {})}
          {...(cursor ? { 'data-rss-nav-cursor': '' } : {})}
          onClick={() => onSelectFilter(view.key)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectFilter(view.key) }
          }}
          style={ROW_STYLE}>
          <span style={LABEL_STYLE}>{view.label}</span>
        </div>
        )
      })}

      <div style={DIVIDER_STYLE} />

      {sourceRows.map((row) => {
        if (row.kind === 'folder') {
          const total = unreadByFolder.get(row.folder) ?? 0
          const expanded = !foldedFolders.has(row.folder)
          const folderSelected = selectedFolder === row.folder
          const children = expanded ? folderChildren.get(row.folder) ?? [] : []
          return (
            // 文件夹的两个动作各有一个可聚焦控件（C 版刻意分开）：
            //   · 名字按钮 = 进入文件夹（data-rss-folder-open、行键都在它身上）；
            //   · 箭头按钮 = 折叠/展开（data-rss-folder-toggle、aria-expanded）。
            // 整行高亮 / 光标挂在**外层容器**上，因为 C 的选中底色覆盖图标、名字、计数与箭头；
            // 行键留在名字按钮上，键盘行序与 navCursorKey 的落点因此完全不变。
            <Fragment key={navCursorKey(row)}>
              <div {...{ 'data-rss-folder-row': row.folder }} className="dsh-rss-folder-row"
                {...(folderSelected ? { 'data-rss-nav-selected': '' } : {})}
                {...(cursorFolder === row.folder ? { 'data-rss-nav-cursor': '' } : {})}
                style={folderSelected ? { ...FOLDER_ROW_STYLE, background: '#eef2ff' } : FOLDER_ROW_STYLE}>
                {/* 图标跟着折叠态走（R16 08）：打开 = 开口文件夹，收起 = 合上的文件夹。 */}
                <span aria-hidden="true" {...{ 'data-rss-folder-icon': expanded ? 'open' : 'closed' }} style={FOLDER_ICON_STYLE}>{expanded ? FOLDER_OPEN_ICON : FOLDER_ICON}</span>
                <button type="button"
                  data-rss-nav-row={navCursorKey(row)}
                  data-rss-folder-open={row.folder}
                  title={row.folder}
                  {...(showUnread && unreadKnown ? { 'data-rss-nav-badge': String(total) } : {})}
                  onClick={() => onSelectFolder(row.folder)}
                  onKeyDown={(event) => {
                    // 名字按钮的 Enter = 进入文件夹。必须自己 preventDefault：否则浏览器还会合成
                    // 一次 click，两次 selectNav 会把「进入」当场抵消成「取消」。
                    if (event.key === 'Enter') { event.preventDefault(); onSelectFolder(row.folder) }
                  }}
                  style={folderSelected ? { ...FOLDER_NAME_STYLE, color: 'var(--rss-fg)' } : FOLDER_NAME_STYLE}>
                  {row.folder}
                </button>
                {showUnread && unreadKnown && (
                  <span {...{ 'data-rss-folder-count': '' }} style={FOLDER_COUNT_STYLE}>{total > 99 ? '99+' : total}</span>
                )}
                <button type="button"
                  data-rss-folder-toggle={row.folder}
                  aria-expanded={expanded}
                  aria-label={(expanded ? '折叠文件夹 ' : '展开文件夹 ') + row.folder}
                  title={(expanded ? '折叠文件夹 ' : '展开文件夹 ') + row.folder}
                  onClick={(event) => { event.stopPropagation(); onToggleFolder(row.folder) }}
                  onKeyDown={(event) => {
                    // 空格在列表页被全局翻页键接管；这里必须自己拦下并完成折叠 / 展开。
                    if (event.key === ' ') { event.preventDefault(); event.stopPropagation(); onToggleFolder(row.folder) }
                  }}
                  style={FOLDER_TOGGLE_STYLE}>
                  {chevronIcon(expanded)}
                </button>
              </div>
              {children.length > 0 && (
                <div {...{ 'data-rss-folder-children': row.folder }} style={FOLDER_CHILDREN_STYLE}>
                  {children.map((feedId) => renderFeedRow(feedId, true))}
                </div>
              )}
            </Fragment>
          )
        }
        if (row.kind !== 'feed') return null
        const feed = byId.get(row.feedId)
        if (!feed) return null
        // 有文件夹的源已经由上面的文件夹段渲染；这里只留未归档源，避免同一行出现两次。
        if (feed.folder !== undefined && feed.folder !== '') return null
        return renderFeedRow(feed.id, false)
      })}

      {/* 源区与标签区的区界：只在标签目录非空时存在（D1；无标签时不是空 div）。 */}
      {tagRows.length > 0 && <div role="separator" {...{ 'data-rss-tag-divider': '' }} style={DIVIDER_STYLE} />}
      {tagRows.map((row) => renderTagRow(row))}
    </nav>
  )
}

const ROW_STYLE = {
  display: 'flex', alignItems: 'center', gap: 8,
  padding: '7px 10px', borderRadius: 6, cursor: 'pointer',
} as const

const LABEL_STYLE = {
  flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
} as const

const BADGE_STYLE = {
  flex: '0 0 auto', fontSize: 12, color: 'var(--rss-muted)', fontVariantNumeric: 'tabular-nums',
} as const

/** 原有分割线与新增的标签区界共用：两处各写一份样式迟早出现一条粗一条细。 */
const DIVIDER_STYLE = {
  flex: '0 0 1px', background: 'var(--rss-line)', margin: '6px 8px',
} as const

const FOLDER_ROW_STYLE = {
  display: 'flex', alignItems: 'center', gap: 7,
  padding: '6px 8px', borderRadius: 8,
} as const

const FOLDER_ICON_STYLE = {
  width: 16, height: 16, flex: '0 0 auto', display: 'flex', color: 'var(--rss-muted)',
} as const

const FOLDER_NAME_STYLE = {
  flex: 1, minWidth: 0, textAlign: 'start', border: 0, background: 'transparent',
  padding: 0, cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
  fontSize: 13, fontWeight: 600, color: '#374151',
} as const

const FOLDER_COUNT_STYLE = {
  flex: '0 0 auto', fontSize: 12, fontWeight: 400, color: 'var(--rss-faint)',
  fontVariantNumeric: 'tabular-nums',
} as const

const FOLDER_TOGGLE_STYLE = {
  width: 24, height: 24, flex: '0 0 auto', display: 'grid', placeItems: 'center',
  border: 0, background: 'transparent', padding: 0, borderRadius: 5,
  // 颜色必须留给样式表：内联 color 的优先级高于 :hover，会让箭头 hover 不变色。
  // 基色在 index.tsx 的样式表里声明。
  cursor: 'pointer',
} as const

/** 子源缩进：外层容器承担虚线导引，叶子行只负责圆点与文字。 */
const FOLDER_CHILDREN_STYLE = {
  marginInlineStart: 18, borderInlineStart: '1px dashed var(--rss-line)', paddingInlineStart: 8,
  display: 'flex', flexDirection: 'column', gap: 1,
} as const

const LEAF_ROW_STYLE = {
  ...ROW_STYLE, paddingInlineStart: 8,
} as const

const LEAF_DOT_STYLE = {
  width: 5, height: 5, flex: '0 0 auto', borderRadius: '50%', background: 'var(--rss-faint)',
} as const

const FOLDER_ICON = (
  <svg viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.4} aria-hidden="true">
    <path d="M1.8 4.2c0-.7.6-1.2 1.2-1.2h3l1.2 1.4h5.8c.7 0 1.2.6 1.2 1.2v6.2c0 .7-.6 1.2-1.2 1.2H3c-.7 0-1.2-.6-1.2-1.2V4.2Z" />
    <path d="M1.8 6.2h12.4" />
  </svg>
)

/** 打开态：后板 + 向前倾的开口前板，与合上的图标同一套笔画参数。 */
const FOLDER_OPEN_ICON = (
  <svg viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" strokeWidth={1.4} aria-hidden="true">
    <path d="M1.8 11.4V4.2c0-.7.6-1.2 1.2-1.2h3l1.2 1.4h5.8c.7 0 1.2.6 1.2 1.2v1.1" />
    <path d="M2.4 11.9 3.8 7.6c.2-.5.6-.8 1.1-.8h9.1c.7 0 1.2.7 1 1.3l-1.2 3.4c-.2.5-.6.8-1.1.8H3.5c-.7 0-1.2-.7-1.1-1.4Z" />
  </svg>
)

/**
 * 折叠箭头：展开 = 朝下（˅），收起 = 朝右（›）。
 * 用同一个路径旋转 -90°，而不是换一份图标 —— 两种状态共用一份几何，动画也能直接过渡。
 */
const chevronIcon = (expanded: boolean) => (
  <svg viewBox="0 0 12 12" width={14} height={14} fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    style={{ transform: expanded ? undefined : 'rotate(-90deg)', transition: 'transform 120ms ease' }}>
    <path d="M2.5 4.5 6 8l3.5-3.5" />
  </svg>
)
