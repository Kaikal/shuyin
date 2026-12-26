/**
 * 在线曲目的右键菜单（搜索页 / 歌单详情页共用）。
 *
 * 主窗口在 `main.tsx` 里把系统右键菜单（刷新 / 另存为 / 检查元素）全局关掉了，
 * 所以**页面上没有自定义菜单的地方，右键就等于「什么都没发生」**。
 * 之前只有本地曲库做了菜单，搜出来的歌和在线歌单里右键都没反应——
 * 用户看到的就是「右键菜单不见了」。这里补上在线曲目的那一份。
 *
 * 下载：以前只能先播这首、再展开播放页、再点下载图标选音质——
 * 一首不想听的歌为了下载得先播一遍。右键直接下载，按当前首选音质取，
 * 取完落在「下载」文件夹，进度去下载页看。
 */
import { usePlayer } from '../lib/PlayerProvider'
import { useDownloads } from '../lib/DownloadsProvider'
import { favRecOf, useFavs } from '../lib/favTracks'
import { rememberCover } from '../lib/mediaCache'
import { platformName, toLocalTrack } from '../lib/online'
import { queueToast } from '../lib/queueToast'
import { toast } from '../lib/toast'
import { isDesktop, bridge } from '../lib/bridge'
import { renderShareCard, shareLines } from '../lib/shareCard'
import type { SearchSong } from '@shuyin/lx-provider'
import { ContextMenu, type MenuItem } from './ContextMenu'
import { IconDownload, IconHeart, IconHeartFilled, IconNext, IconPlay, IconPlus, IconShare } from './icons'

interface Props {
  x: number
  y: number
  song: SearchSong
  onClose(): void
}

export function OnlineSongMenu({ x, y, song, onClose }: Props) {
  const p = usePlayer()
  const dl = useDownloads()
  const favs = useFavs()
  const track = toLocalTrack(song)
  const label = [song.name, song.singer.join(' / ')].filter(Boolean).join(' - ')
  const faved = favs.has(track.id)

  const task = dl.taskOf(track.id)
  const done = task?.status === 'done'
  const busy = !!task && (task.status === 'queued' || task.status === 'resolving' || task.status === 'downloading')

  const copy = () => {
    const text = label
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(text).catch(() => {})
      return
    }
    // 兜底：老 WebView 没有剪贴板 API
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    try { document.execCommand('copy') } catch { /* 复制失败就静默 */ }
    document.body.removeChild(ta)
  }

  /*
   * 分享（2026-12-26 用户反馈：搜索列表 / 歌单列表也要有分享）。
   *
   * 桌面没有系统分享面板，两步走：卡片存下载目录 + 文字复制到剪贴板，
   * 点一下一定有结果。移动端走原生系统面板，失败退回复制文字。
   * 一次点击只有一条 toast：存图失败就只提示复制成功，不叠两条。
   */
  const doShare = async () => {
    try {
      void bridge.trace(`share start "${song.name}"`)
      const lines = shareLines(track, song)
      if (isDesktop) {
        await navigator.clipboard.writeText(lines)
        toast('分享信息已复制', { ok: true })
        try {
          const dataUrl = await renderShareCard({
            title: track.title,
            artist: track.artist,
            album: track.album,
            cover: track.cover,
            img: song.img,
            song,
          })
          const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
          const saved = await bridge.saveImage(b64, `shuyin-${track.title}.png`)
          void bridge.trace(`share card saved ${saved}`)
          toast(`卡片已保存：${saved}`, { ok: true })
        } catch (e) {
          void bridge.trace(`share card failed ${e instanceof Error ? e.message : e}`)
        }
      } else {
        const ok = await bridge.shareText({ text: lines, title: song.name, chooser: '分享歌曲' }).catch(() => false)
        if (!ok) await navigator.clipboard.writeText(lines)
      }
    } catch (e) {
      void bridge.trace(`share failed ${e instanceof Error ? e.message : e}`)
      toast(e instanceof Error ? e.message : '分享失败', { bad: true })
    }
  }

  const items: MenuItem[] = [
    { id: 'play', label: '立即播放', icon: <IconPlay width={13} height={13} />, onSelect: () => p.playOne(track) },
    { id: 'next', label: '下一首播放', icon: <IconNext width={13} height={13} />, onSelect: () => { queueToast([track], p.queueState.queue, 'next'); p.addToQueue(track, 'next') } },
    { id: 'queue', label: '加入播放列表', icon: <IconPlus width={13} height={13} />, onSelect: () => { queueToast([track], p.queueState.queue, 'end'); p.addToQueue(track, 'end') } },
    /*
     * 收藏（「我喜欢的音乐」）。
     *
     * 以前在线曲目只有播放页那颗心能收藏，**搜索结果 / 歌单详情里的长按菜单没有**——
     * 用户想收藏一首搜索结果，只能先点开播一遍。这里补上，和本地曲库的右键菜单对齐。
     * 存的是**完整记录**（`favRecOf`），断网也能把这张表画出来。
     */
    {
      id: 'fav',
      label: faved ? '取消喜欢' : '添加到喜欢',
      icon: faved ? <IconHeartFilled width={13} height={13} /> : <IconHeart width={13} height={13} />,
      onSelect: () => {
        void favs.toggle(favRecOf(track)).then(on => {
          /* 收藏了就把封面存一份：断网时「我喜欢的音乐」里也得有图 */
          if (on) rememberCover(song.img, 0)
          toast(on ? `已添加到喜欢：${song.name}` : `已从喜欢中移除：${song.name}`, { ok: on })
        })
      },
    },
    { id: 'div', divider: true, label: '', onSelect: () => {} },
    {
      id: 'dl',
      label: done ? '已下载' : busy ? '正在下载…' : '下载这首歌',
      icon: <IconDownload width={13} height={13} />,
      disabled: done || busy,
      onSelect: () => dl.download(track),
    },
    {
      id: 'share',
      label: '分享',
      icon: <IconShare width={13} height={13} />,
      onSelect: () => { void doShare() },
    },
    { id: 'copy', label: '复制「歌名 - 歌手」', onSelect: copy },
    {
      id: 'src',
      label: `来源：${platformName(song.source)}`,
      disabled: true,
      onSelect: () => {},
    },
  ]

  return <ContextMenu x={x} y={y} items={items} onClose={onClose} />
}
