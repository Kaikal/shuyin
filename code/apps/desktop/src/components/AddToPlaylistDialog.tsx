/**
 * 「加入歌单」弹窗：曲库里的歌（单首或批量）挑一个落点放进去。
 *
 * 落点从上到下三类（用户 2026-12-01 的原话：「加入其他歌单应该是选择已有歌单，
 * 如果没有合适的再新建然后把歌曲加进去」）：
 *   1. 「我喜欢的音乐」（收藏的歌曲）——它不在 `pl.lists` 里，以前根本选不到；
 *   2. 已有的本地歌单，一行一个；
 *   3. 底部当场新建并加入。
 *
 * `moveFrom` 给了就是**迁移**语义：加入目标成功后把这几首从来源歌单里移除，
 * 且目标候选里不出现来源歌单自己（自己迁给自己没有意义）。
 */
import { useEffect, useMemo, useState } from 'react'
import type { LocalTrack } from '@shuyin/core'
import { Modal } from './Modal'
import { IconMusicNote, IconPlus } from './icons'
import { usePlaylists } from '../lib/localPlaylists'
import { addFavs, useFavs } from '../lib/favTracks'
import { usePlayer } from '../lib/PlayerProvider'
import { trackOfId } from '../lib/online'

interface Props {
  open: boolean
  trackIds: string[]
  /** 有完整曲目就带上：收藏行要拿歌名/封面建记录，只有 id 的话在线歌收不进去 */
  tracks?: LocalTrack[]
  /** 迁移来源：加入成功后从这张歌单移除这几首 */
  moveFrom?: { id: string; name: string }
  onClose(): void
  /** 加完之后回调一句结果，交给调用方做轻提示 */
  onDone?(text: string): void
}

export function AddToPlaylistDialog({ open, trackIds, tracks, moveFrom, onClose, onDone }: Props) {
  const pl = usePlaylists()
  const favs = useFavs()
  const p = usePlayer()
  const [name, setName] = useState('')
  const [msg, setMsg] = useState('')

  useEffect(() => {
    if (!open) { setName(''); setMsg('') }
  }, [open])

  /*
   * 把调用方给的 id 解析成完整曲目：优先用调用方带的 tracks，
   * 缺的从曲库补，再缺的（在线歌）从注册表补——三处都查不到才放弃。
   * 只有 id 也能收藏本地歌（展示以曲库为准），在线歌必须查得到才收得进。
   */
  const resolved = useMemo<LocalTrack[]>(() => {
    if (!open || !trackIds.length) return []
    if (tracks && tracks.length) return tracks
    const byId = new Map(p.library.map(t => [t.id, t]))
    return trackIds
      .map(id => byId.get(id) ?? trackOfId(id))
      .filter((t): t is LocalTrack => Boolean(t))
  }, [open, tracks, trackIds, p.library])

  const add = (id: string, listName: string) => {
    const n = pl.addTracks(id, trackIds)
    if (moveFrom && n > 0) {
      /* 迁移：目标收好了再从来源移除。removeTrack 一次一首，几百首也就几百次遍历 */
      for (const t of trackIds) pl.removeTrack(moveFrom.id, t)
    }
    const verb = moveFrom ? '迁入' : '加入'
    const text = n
      ? `已${verb} ${n} 首到「${listName}」${moveFrom ? `，已从「${moveFrom.name}」移除` : ''}`
      : `「${listName}」里已经有这些歌了`
    setMsg(text)
    onDone?.(text)
    if (n) window.setTimeout(onClose, 700)
  }

  const createAndAdd = () => {
    const n = name.trim()
    if (!n) return
    const created = pl.create(n, { trackIds })
    if (moveFrom) {
      for (const t of trackIds) pl.removeTrack(moveFrom.id, t)
    }
    const text = `已新建「${created.name}」并${moveFrom ? '迁入' : '放进'} ${trackIds.length} 首`
    setMsg(text)
    onDone?.(text)
    window.setTimeout(onClose, 700)
  }

  /* 「我喜欢的音乐」里已经有几首是这次要加的（提示用，重复收藏会静默跳过） */
  const favDup = useMemo(() => resolved.filter(t => favs.has(t.id)).length, [resolved, favs])

  const doFav = () => {
    void addFavs(resolved).then(n => {
      const text = n
        ? `已收藏 ${n} 首到「我喜欢的音乐」`
        : '这些歌都已经收藏过了'
      setMsg(text)
      onDone?.(text)
      if (n) window.setTimeout(onClose, 700)
    })
  }

  return (
    <Modal
      open={open}
      title={moveFrom ? '迁移到歌单' : '加入歌单'}
      hint={`${trackIds.length} 首${moveFrom ? ` · 来自「${moveFrom.name}」` : ''}`}
      onClose={onClose}
      width={420}
      footer={
        <>
          <span className="modal-note">{msg}</span>
          <button className="ghost-btn" onClick={onClose}>取消</button>
        </>
      }
    >
      <div className="atp-list">
        {resolved.length > 0 && (
          <button
            className="atp-row"
            title={favDup ? `${favDup} 首已在收藏里，会自动跳过` : '收藏到「我喜欢的音乐」'}
            onClick={doFav}
          >
            <IconMusicNote width={14} height={14} />
            <span className="atp-name">我喜欢的音乐</span>
            <span className="atp-count num">{favs.count} 首</span>
          </button>
        )}
        {pl.lists.filter(l => l.id !== moveFrom?.id).map(l => (
          <button key={l.id} className="atp-row" onClick={() => add(l.id, l.name)}>
            <IconMusicNote width={14} height={14} />
            <span className="atp-name">{l.name}</span>
            <span className="atp-count num">{l.trackIds.length} 首</span>
          </button>
        ))}
        {pl.lists.length === 0 && resolved.length === 0 && (
          <div className="atp-empty">还没有歌单，下面新建一个</div>
        )}
      </div>
      <div className="atp-new">
        <input
          className="text-input"
          placeholder={`新建歌单并${moveFrom ? '迁入' : '加入'}，例如「深夜通勤」`}
          value={name}
          onChange={e => setName(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') createAndAdd() }}
        />
        <button className="primary-btn" disabled={!name.trim()} onClick={createAndAdd}>
          <IconPlus width={12} height={12} /> 新建并{moveFrom ? '迁入' : '加入'}
        </button>
      </div>
    </Modal>
  )
}
