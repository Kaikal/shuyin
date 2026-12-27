/**
 * 分享面板（列表右键菜单 / 队列右键菜单共用）。
 *
 * 背景（2026-12-27 用户反馈 Windows 端「点了分享没有任何提示，也没有弹窗，
 * 只在剪贴板复制了一个链接」）：
 *   以前桌面端的「分享」菜单项是**一步直接复制**——不弹面板、也不给选项，
 *   用户不知道发生了什么，也没法拿到卡片图或直接打开分享页。
 *   现在和播放页那颗「分享」对齐：先弹面板让用户选「发什么」，每个动作
 *   都有明确的 toast 结果。
 *
 * 桌面三行：
 *   · 保存图片卡片并复制分享信息 → 卡片存下载目录 + 文字链接进剪贴板
 *   · 复制分享信息               → 只复制文字链接
 *   · 打开分享页                 → 系统浏览器打开落地页（`shuyin://` 唤起应用）
 * 移动端两行：系统分享面板发图片 / 发文字（失败退回复制文字）。
 *
 * 面板宿主挂在 App 根部（`<ShareSheetHost/>`）：右键菜单选中「分享」后
 * 菜单本身会立刻卸载，如果面板状态挂在菜单组件里，面板会跟着一起消失。
 */
import { useEffect, useState } from 'react'
import type { SearchSong } from '@shuyin/lx-provider'
import { ActionSheet } from './ActionSheet'
import { bridge } from '../lib/bridge'
import { renderShareCard, shareLines, shareLink } from '../lib/shareCard'
import { toast } from '../lib/toast'

export interface ShareTarget {
  title: string
  artist: string
  album?: string
  /** 当前曲目的封面字段（本地路径或图床链） */
  cover?: string | null
  /** 在线曲目的原始图床链（`SearchSong.img`） */
  img?: string
  song?: SearchSong | null
}

interface HostState {
  open: boolean
  target: ShareTarget | null
}

let hostState: HostState = { open: false, target: null }
const hostSubs = new Set<(s: HostState) => void>()

function emitHost() {
  for (const fn of hostSubs) fn(hostState)
}

/** 打开分享面板（任意组件可调）。 */
export function openShare(target: ShareTarget) {
  hostState = { open: true, target }
  emitHost()
}

/** 关闭分享面板（保留 target 让退场动画期间内容不闪空）。 */
export function closeShare() {
  hostState = { ...hostState, open: false }
  emitHost()
}

/** 全局唯一的分享面板宿主，挂在 App 根部。 */
export function ShareSheetHost() {
  const [st, setSt] = useState<HostState>(hostState)
  useEffect(() => {
    hostSubs.add(setSt)
    setSt(hostState)
    return () => { hostSubs.delete(setSt) }
  }, [])
  return <ShareSheet open={st.open} target={st.target} onClose={closeShare} />
}

/** 写剪贴板：优先 Clipboard API，不行就退回 textarea + execCommand。 */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 继续走老办法 */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    return ok
  } catch {
    return false
  }
}

export function ShareSheet({
  open,
  target,
  onClose,
}: {
  open: boolean
  target: ShareTarget | null
  onClose(): void
}) {
  const [sharingCard, setSharingCard] = useState(false)
  const desktop = bridge.isDesktop

  const copyText = async (text: string) => {
    const ok = await writeClipboard(text)
    toast(ok ? '分享信息已复制' : '复制失败', ok ? { ok: true } : { bad: true })
  }

  const doShareText = async () => {
    if (!target) return
    const text = shareLines(target, target.song)
    if (desktop) {
      await copyText(text)
      return
    }
    const ok = await bridge
      .shareText({ text, title: target.title, chooser: '分享歌曲' })
      .catch(() => false)
    if (!ok) await copyText(text)
  }

  const doShareCard = async () => {
    if (!target || sharingCard) return
    setSharingCard(true)
    try {
      const dataUrl = await renderShareCard({
        title: target.title,
        artist: target.artist,
        album: target.album,
        cover: target.cover,
        img: target.img,
        song: target.song,
      })
      const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
      const text = shareLines(target, target.song)
      if (desktop) {
        /* 桌面：卡片落盘下载目录，同时把配套文字复制到剪贴板。
           存图失败（目录不可写等）就退回只复制文字，点击永远有结果。 */
        try {
          const saved = await bridge.saveImage(b64, `shuyin-${target.title}.png`)
          const copied = await writeClipboard(text)
          toast(copied ? '图片已保存，分享信息已复制' : `图片已保存：${saved}`, { ok: true })
        } catch {
          await copyText(text)
        }
        return
      }
      const ok = await bridge.shareImage({ b64, text }).catch(() => false)
      if (!ok) await copyText(text)
    } catch (e) {
      toast(e instanceof Error ? e.message : '卡片生成失败', { bad: true })
    } finally {
      setSharingCard(false)
    }
  }

  const openShareLink = async () => {
    if (!target) return
    try {
      const url = shareLink(target, target.song)
      await bridge.invoke('open_url', { url })
    } catch {
      toast('分享页打开失败', { bad: true })
    }
  }

  const rows = !target
    ? []
    : [
        {
          id: 'card',
          label: sharingCard
            ? '正在生成卡片…'
            : desktop
              ? '保存图片卡片并复制分享信息'
              : '分享图片卡片（封面 + 歌名 + 官网码）',
          disabled: sharingCard,
          onClick: () => void doShareCard(),
        },
        {
          id: 'text',
          label: desktop ? '复制分享信息' : '分享文字',
          onClick: () => void doShareText(),
        },
        ...(desktop
          ? [
              {
                id: 'open-link',
                label: '打开分享页',
                onClick: () => void openShareLink(),
              },
            ]
          : []),
      ]

  return (
    <ActionSheet
      open={open && !!target}
      title="分享"
      sub={target ? [target.title, target.artist || '未知歌手'].filter(Boolean).join(' · ') : ''}
      rows={rows}
      onClose={onClose}
    />
  )
}
