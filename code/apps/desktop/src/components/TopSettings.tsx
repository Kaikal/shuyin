/**
 * 播放页顶栏的「调节」入口：一颗按钮收起全部设置项（音质 / 音效 / 频谱 / 位置 / 视图）。
 * 图标用齿轮（`IconCog`）：原来那颗 `IconSettings` 是「圆 + 8 根射线」，看着像
 * 亮色 / 暗色模式切换（2026-12-27 用户反馈），齿轮语义唯一。
 *
 * 为什么重做：原来是五颗玻璃芯片横排页头，每颗都带「图标 + 名字 + 当前值 + 箭头」，
 * 整排占掉大半条顶栏、存在感压过歌名（2026-12-27 用户反馈「看着太突兀」，
 * 先试过整体降噪，用户嫌区别不大，要求重新设计）。现在顶栏只剩几颗图标钮，
 * 点「调节」弹出面板，五项各占一行（名字靠左、当前值靠右）。
 *
 * 面板里的每一行直接复用 `ChipMenu`——下拉列表、边缘避让、Esc 关闭、点外面关闭
 * 全是现成的，这里只负责面板本身的开合：
 *   · 点按钮开 / 再点关；点面板外面关
 *   · Esc 在 capture 阶段吃掉（同 ChipMenu 的约定：菜单开着时 Esc 只关菜单，
 *     不许顺手把整个播放页也收了）
 *   · 关闭带 110ms 退场动画（`data-closing`），和 ChipMenu 的下拉一个节奏
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { IconCog } from './icons'

export function TopSettings({ title, tip, children }: { title?: string; tip?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  /* 退场留白：同 ChipMenu——直接 `open && …` 是瞬间消失，和进场动画不对称 */
  const [shown, setShown] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (open) { setShown(true); return }
    const t = window.setTimeout(() => setShown(false), 130)
    return () => window.clearTimeout(t)
  }, [open])

  useEffect(() => {
    if (!open) return
    const onDown = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // 播放页的 Esc 是「收起整页」：面板开着的时候只关面板
      e.stopPropagation()
      setOpen(false)
    }
    window.addEventListener('pointerdown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('pointerdown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open])

  return (
    <div className="imm-setwrap" ref={rootRef}>
      <button
        className={'icon-btn imm-icobtn' + (open ? ' on' : '')}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={title ?? '调节'}
        /* 悬停提示走 data-tip（自定义气泡，桌面壳层才显示，见 global.css）：
           原生 title 要悬停一秒才出来，手机上点一下还会挂在那儿 */
        data-tip={tip ?? title ?? '调节'}
        onClick={() => setOpen(o => !o)}
      >
        <IconCog width={16} height={16} />
      </button>
      {shown && (
        <div
          className="imm-setpanel"
          role="menu"
          aria-label={title ?? '调节'}
          data-closing={open ? undefined : 'true'}
        >
          {children}
        </div>
      )}
    </div>
  )
}
