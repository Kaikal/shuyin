import { isGestureTaken } from './gestureLock'

/**
 * WebKit 滚动容器「可滚动区域失同步」的补救。
 *
 * 症状（用户 2026-11-30 报歌单、2026-12-03 报搜索页/我的/广场，同一类）：
 * 手指往下拉不动（看前面的歌）、往上推正常，位置不固定；有时两个方向都死，
 * 反向拨一下才活过来。
 *
 * 机制：iOS / macOS 的 WebKit 给滚动容器缓存了「可滚动区域」的尺寸。列表
 * 内容被整体换掉（换搜索结果、歌单插入几百行、全选把封面列隐藏）之后，
 * 缓存没跟着更新——容器以为已经到头了，于是往某个方向的手势被判成「拉不动」。
 * 等下一次布局被外力触发（旋转、反向拨动），缓存才刷新。
 *
 * 补救：**把 overflow 关掉再打开**，强制 WebKit 重新算一次可滚动区域，然后把
 * 滚动位置原样写回去（用户看不到跳动）。只读一次 `offsetHeight` 不够——
 * 那只是强制同步布局，不会重建滚动层。
 *
 * 开销：一次同步布局，只在数据变化的时刻调用（那时本来就要重渲染整张表）。
 */
export function resyncScroll(el: HTMLElement | null | undefined) {
  if (!el) return
  const y = el.scrollTop
  const prev = el.style.overflowY
  el.style.overflowY = 'hidden'
  // 读一次布局属性，逼 WebKit 在这一帧内完成「关掉」这半边
  void el.offsetHeight
  el.style.overflowY = prev
  if (el.scrollTop !== y) el.scrollTop = y
}

/* ------------------------------------------------------------------ *
 * 手势兜底：滑了没反应就自己滑
 *
 * **已停用（2026-12-04），不要重新装上。**
 *
 * 实测日志（batch8）里它在**正常滚动**时也大量命中：iOS 的 `scrollTop` 是下一帧
 * 才提交的，`touchmove` 里同步读到的还是旧值，于是每一段上滑都被判成「浏览器没给
 * 我们滚」，接着 `resyncScroll`（关开 overflowY = 重建滚动层）+ 写 scrollTop，
 * 和浏览器自己的滚动互相打架。用户的原话是「歌单列表滑动又回来卡顿了」——
 * 卡顿就是这层补丁造成的。
 *
 * 「只能单向滑」的真病根是 `.page` 上那条 `-webkit-overflow-scrolling: touch`
 * （老式 UIScrollView 不可嵌套），已经在 styles/mobile.css 里撤掉，
 * `resyncScroll` 只在数据整体换掉、本来就要重排时用一次，够用。
 * ------------------------------------------------------------------ */

/**
 * 这一层为什么必须有：上面那个 `resyncScroll` 只在**数据变化**的那一刻修一次，
 * 而用户报的是「滑着滑着就滑不动了」（2026-12-03：我的 / 广场 / 同步歌单 / 搜索
 * 全都这样）。可滚动区域什么时候失同步、朝哪个方向失同步，前端看不见也猜不准，
 * 与其继续找 WebKit 的条件，不如**以结果为准**：
 *
 *   · 手指纵向走了一段（>24px）、横向分量更小；
 *   · 手势结束时容器的 `scrollTop` **一点没动**；
 *   · 而且按这个方向算，目标位置其实还在 [0, max] 里（不是真的到边界了）；
 *
 * 三条同时成立 = 浏览器这次没给我们滚。先把可滚动区域修一遍，再按手指的位移
 * 自己滚过去——用户至少能拿到他要的那一屏，而不是手指一推、界面纹丝不动。
 *
 * 原生正常工作时 `scrollTop` 一定变了，这条永远不触发，所以不存在「滚动被接管、
 * 惯性没了」的副作用（惯性只在原生动的那条路上）。
 *
 * 命中时打一行 `scr stuck ...`：下一次日志能直接看出是「容器以为到底了」
 * （max 很小）还是「容器是活的但合成层没动」（max 很大、top 正常）。
 */
let repairInstalled = false

export function installScrollRepair(trace: (line: string) => void) {
  /* 只装一次：App 重挂、热更新都不会把同一批监听器叠两遍 */
  if (repairInstalled) return
  repairInstalled = true
  const verticalScroller = (node: Element | null): HTMLElement | null => {
    let p: Element | null = node
    while (p && p !== document.body && p !== document.documentElement) {
      if (p instanceof HTMLElement) {
        const oy = getComputedStyle(p).overflowY
        if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight + 2) return p
      }
      p = p.parentElement
    }
    return null
  }

  let el: HTMLElement | null = null
  let y0 = 0
  let sx = 0
  let sy = 0
  let ly = 0
  let lx = 0
  /** 这次手势被别的抓手（长按排序、横滑切页、播放页翻页）接走了 */
  let taken = false
  /** 已经判定「浏览器没给我们滚」，这一段改由我们跟手写 scrollTop */
  let manual = false

  const onStart = (e: TouchEvent) => {
    el = null
    taken = false
    manual = false
    if (e.touches.length !== 1) return
    const t = e.touches[0]
    if (!t) return
    /*
     * 手指已经被别的抓手拿走（长按拖卡片排序）：这一下不是滚动，
     * 强行补滚会让「卡片在拖、列表也在溜」。
     */
    if (isGestureTaken()) {
      taken = true
      return
    }
    const target = e.target as Element | null
    /* 播放页 / 弹层里各有一套自己的手势与滚动，别插手 */
    if (target?.closest?.('.imm, .ctx-menu, [role="dialog"], input, textarea, [contenteditable="true"]')) {
      taken = true
      return
    }
    el = verticalScroller(target)
    if (!el) return
    y0 = el.scrollTop
    sx = lx = t.clientX
    sy = ly = t.clientY
  }

  /** 把手指位移换算成滚动位置写下去（越界自动夹住） */
  const follow = (node: HTMLElement, dy: number) => {
    const max = node.scrollHeight - node.clientHeight
    const want = Math.max(0, Math.min(max, y0 - dy))
    if (want !== node.scrollTop) node.scrollTop = want
    return want
  }

  const onMove = (e: TouchEvent) => {
    if (taken || !el) return
    const t = e.touches[0]
    if (!t) return
    lx = t.clientX
    ly = t.clientY
    const dy = ly - sy
    const dx = lx - sx
    if (manual) {
      /* 已经接管：这一段完全跟手，浏览器那边滚不滚都不影响（我们写的是绝对值） */
      follow(el, dy)
      return
    }
    /*
     * 判定门槛比收尾时更大（32px）：滚动位置是**上一帧**提交的，手指刚走
     * 十几像素时 `scrollTop` 可能还没跟上，太早判会误伤正常滚动。
     */
    if (Math.abs(dy) < 32 || Math.abs(dy) < Math.abs(dx)) return
    /* 原生在滚 → 这条容器是好的，整段手势都不管 */
    if (Math.abs(el.scrollTop - y0) >= 2) return
    const max = el.scrollHeight - el.clientHeight
    if (Math.max(0, Math.min(max, y0 - dy)) === y0) return   // 真到头了
    manual = true
    trace(
      `scr stuck top=${Math.round(y0)} max=${max} dy=${Math.round(dy)} `
      + `ch=${el.clientHeight} cls=${el.className || '-'}`,
    )
    /* 先修可滚动区域（可能 max 本来就该更大），再跟手写一次 */
    resyncScroll(el)
    follow(el, dy)
  }

  const onEnd = () => {
    const node = el
    el = null
    if (taken || !node) return
    /* 长按排序是 340ms 之后才立锁的：收尾时再确认一次这根手指没被拿走 */
    if (isGestureTaken()) return
    if (manual) {
      /* 跟手那段已经在 onMove 里滚到位了，收尾只需再修一次（缓存可能仍是旧的） */
      resyncScroll(node)
      return
    }
    const dy = ly - sy
    const dx = lx - sx
    /* 竖向分量要够大、且明显大于横向（横向那半边归 pageSwipe） */
    if (Math.abs(dy) < 24 || Math.abs(dy) < Math.abs(dx)) return
    /* 原生滚了：说明这条容器是好的，什么都不用做（惯性也在它那边） */
    if (Math.abs(node.scrollTop - y0) >= 2) return
    const max = node.scrollHeight - node.clientHeight
    /* 目标就在原地 = 真的到头了，尊重边界 */
    if (Math.max(0, Math.min(max, y0 - dy)) === y0) return
    trace(
      `scr stuck(短) top=${Math.round(y0)} max=${max} dy=${Math.round(dy)} `
      + `ch=${node.clientHeight} cls=${node.className || '-'}`,
    )
    resyncScroll(node)
    /*
     * 短促的一下（<32px）没进跟手模式，收尾补一次：修完再量，max 可能变大了。
     */
    follow(node, dy)
  }

  window.addEventListener('touchstart', onStart, { capture: true, passive: true })
  window.addEventListener('touchmove', onMove, { capture: true, passive: true })
  window.addEventListener('touchend', onEnd, { capture: true, passive: true })
  window.addEventListener('touchcancel', onEnd, { capture: true, passive: true })
}
