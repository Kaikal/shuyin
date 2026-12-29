import { useLayoutEffect, useReducer, useRef, type TransitionEvent } from 'react'

/**
 * 调用方关窗时常把选中项一起清空。保留最后一次提交的内容，直到浮层自身
 * 淡出完毕，避免退场途中卡片变矮、跳位。重新打开会取消上一次的卸载。
 */
export function useExitPresence<T>(open: boolean, content: T) {
  const last = useRef<T | null>(null)
  const [, unmount] = useReducer((v: boolean) => !v, false)
  useLayoutEffect(() => {
    if (open) last.current = content
  })

  const finish = () => {
    if (last.current == null) return
    last.current = null
    unmount()
  }
  useLayoutEffect(() => {
    if (open || last.current == null) return
    // 隐藏窗口、禁用过渡或打开后立刻关闭时，可能没有 transitionend。
    const fallback = window.setTimeout(finish, 360)
    return () => window.clearTimeout(fallback)
  }, [open])

  const onTransitionEnd = (event: TransitionEvent<HTMLElement>) => {
    if (!open && event.target === event.currentTarget && event.propertyName === 'opacity') {
      finish()
    }
  }
  return { view: open ? content : last.current, onTransitionEnd }
}
