/**
 * 设置页 · 音源区块。
 *
 * **导入式**，不是「指一个目录」。
 * 洛雪的音源脚本本来就是「一段 JS 文本」，用户的实际动作是「我拿到了一个脚本」——
 * 可能是一个 .js 文件、一个 GitHub raw 链接、或者直接从聊天窗口复制的一段代码。
 * 让他自己去资源管理器里找目录、把文件丢进去，等于把「实现细节」当成操作步骤。
 *
 * 所以这里三个入口，全都落到同一个地方（`%APPDATA%\cn.shuyin.player\sources`）：
 *   1. 选文件（可多选）
 *   2. 粘贴链接（raw / gist 直链）
 *   3. 粘贴代码
 *
 * v0.4.5 起音源改成**清单式存储**（`sources.json`，code 内嵌）：
 * 只认清单，不扫目录——用户往文件夹里丢 .js、改里面的 .js 一律不生效，
 * 想加 / 改 / 删音源只能走上面三个入口和列表里的删除。从根上杜绝手改数据
 * （脚本是能主动外联的代码，被悄悄换掉比界面错乱严重得多）。
 *
 * 权限：脚本会主动外联（取链、统计、版本检查），所以**绝不内置、绝不自动下载**。
 * 用户导入的东西，用户自己负责；界面上把「它会连哪些域名」摊开给他看。
 */
import { useCallback, useEffect, useState } from 'react'
import { ALL_PLATFORMS, type LoadedSource } from '@shuyin/lx-provider'
import { bridge } from '../lib/bridge'
import { getPreferredQuality, qualityLabel, QUALITY_CHOICES, setPreferredQuality, sourceManager } from '../lib/online'
import { usePlayer } from '../lib/PlayerProvider'
import { KEYS, settings } from '../lib/settings'
import * as sourceHealth from '../lib/sourceHealth'
import { IconFolder, IconImport, IconPulse, IconRefresh, IconTrash } from './icons'
import { Modal } from './Modal'
import { ChipMenu } from './ChipMenu'
import { HelpTip } from './HelpTip'
import { confirm } from '../lib/confirm'

/**
 * 「优先音质」里**无论脚本怎么写都要列出来**的档位。
 *
 * 只放常用有损三档：脚本漏写声明时用户至少还能选到超清。无损以上不进这里——
 * 那些真要平台支持才行，列出来大概率点了取不到。
 */
const FALLBACK_QUALITY = ['128k', '192k', '320k']

/**
 * 这个链接像不像「仓库目录」而不是「单个脚本直链」。
 *
 * 只认 GitHub / Gitee 的主站与 API；raw.githubusercontent.com、`/raw/`、
 * 以 .js 结尾的地址都按单脚本处理——它们本来就该走原来那条一步导入。
 * 解析失败（用户还在敲）一律当单脚本，交给后端报错。
 */
function looksLikeRepo(raw: string): boolean {
  try {
    const u = new URL(raw)
    const host = u.hostname.toLowerCase()
    if (host === 'raw.githubusercontent.com') return false
    if (!['github.com', 'www.github.com', 'gitee.com', 'www.gitee.com', 'api.github.com'].includes(host)) return false
    if (/\.js$/i.test(u.pathname)) return false
    if (u.pathname.includes('/raw/')) return false
    return true
  } catch {
    return false
  }
}

export function SourcesSection() {
  /** 应用数据目录（音源清单就在它的 sources 子目录里，固定，不让用户改） */
  const [dataDir, setDataDir] = useState('')
  const [sources, setSources] = useState<LoadedSource[]>([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ text: string; bad?: boolean } | null>(null)
  const [disabled, setDisabled] = useState<string[]>([])
  /** 导入弹窗：'url' 粘贴链接 / 'code' 粘贴代码 */
  const [importMode, setImportMode] = useState<'url' | 'code' | null>(null)
  const [importUrl, setImportUrl] = useState('')
  const [importCode, setImportCode] = useState('')
  const [importing, setImporting] = useState(false)
  /** 仓库目录预检结果：非空时弹窗切到「确认导入」这一步 */
  const [repoItems, setRepoItems] = useState<Array<{ name: string; url: string }> | null>(null)
  const [repoLabel, setRepoLabel] = useState('')
  /** 仓库预览里的勾选项，用文件名作为目录内稳定的条目标识 */
  const [repoSelected, setRepoSelected] = useState<string[]>([])
  /**
   * 体检结论快照（`Record<源 id, HealthRecord>`）。
   *
   * 不能直接读 `sourceHealth.recordOf`——那个对象是原地改的，React 看不见变化。
   * 订阅里重建一份快照，`verdictOf` 在渲染时再算：它依赖 `okAt` 的 30 分钟窗口，
   * 快照时间点算出来的结果会过期。
   */
  const [health, setHealth] = useState<Record<string, sourceHealth.HealthRecord>>({})
  /** 体检进度：null = 没在跑 */
  const [probing, setProbing] = useState<{ done: number; total: number } | null>(null)

  /* 数据目录 / 禁用列表：从存档或应用目录来（音质已挪到「播放」页，见 QualitySection） */
  useEffect(() => {
    ;(async () => {
      let dd = ''
      try { dd = (await bridge.sourcesDefaultDir()) ?? '' } catch { dd = '' }
      setDataDir(dd)
      const off = await settings.get<string[]>(KEYS.sourcesOff)
      if (off) { setDisabled(off); sourceManager.setDisabled(off) }
    })()
  }, [])

  /** 订阅音源状态 */
  useEffect(() => sourceManager.subscribe(s => {
    setSources(s.sources)
    setLoading(s.loading)
  }), [])

  /** 订阅体检结论（体检模块自己会在后台改记录，比如取链失败后补一次探测） */
  useEffect(() => {
    void sourceHealth.load()
    return sourceHealth.subscribe(() => {
      const next: Record<string, sourceHealth.HealthRecord> = {}
      for (const s of sourceManager.list()) {
        const r = sourceHealth.recordOf(s.id)
        if (r) next[s.id] = { ...r }
      }
      setHealth(next)
    })
  }, [])

  const runCheck = useCallback(async (ids: string[] = []) => {
    setMsg(null)
    setProbing({ done: 0, total: 0 })
    try {
      await sourceHealth.check(ids, (done, total) => setProbing({ done, total }))
      const scope = ids.length ? ids : sourceManager.list().map(s => s.id)
      const vs = scope.map(id => sourceHealth.verdictOf(sourceHealth.recordOf(id)))
      const down = vs.filter(v => v === 'down').length
      const weak = vs.filter(v => v === 'weak').length
      setMsg(down
        ? { text: `体检完成：${down} 个音源域名已失效${weak ? `，${weak} 个可疑` : ''}`, bad: true }
        : weak
          ? { text: `体检完成：${weak} 个音源可疑（域名部分不可达）` }
          : { text: '体检完成：域名都能访问' })
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
    } finally {
      setProbing(null)
    }
  }, [])

  const reloadAll = useCallback(async (target?: string) => {
    if (!dataDir) return
    try {
      if (target) {
        setBusy(target)
        const s = await sourceManager.reload(target)
        setMsg(s?.status === 'ready'
          ? { text: `「${s.name}」已重新加载` }
          : { text: `加载失败：${s?.error ?? '未知原因'}`, bad: true })
      } else {
        await sourceManager.loadAll([dataDir])
        const errs = sourceManager.list().filter(s => s.status === 'error')
        setMsg(errs.length
          ? { text: `有 ${errs.length} 个音源加载失败（见下方状态）`, bad: true }
          : { text: `已加载 ${sourceManager.list().length} 个音源` })
      }
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
    } finally {
      setBusy(null)
    }
  }, [dataDir])

  /** 导入完之后统一收尾：重新装载 + 给一句结果 */
  const afterImport = useCallback(async (names: string[] | string, label: string) => {
    if (dataDir) await sourceManager.loadAll([dataDir])
    const n = Array.isArray(names) ? names.length : 1
    const errs = sourceManager.list().filter(s => s.status === 'error')
    setMsg({
      text: n ? `${label}已导入 ${n} 个音源${errs.length ? `，其中 ${errs.length} 个加载失败` : ''}` : '没有导入任何文件',
      bad: errs.length > 0,
    })
  }, [dataDir])

  const importFiles = useCallback(async () => {
    setMsg(null)
    try {
      const names = await bridge.importSourceFiles()
      if (!names.length) return
      await afterImport(names, '')
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
    }
  }, [afterImport])

  /** 关弹窗时把「预览到一半」的状态一起清掉，下次打开不会残留上一批 */
  const closeImport = useCallback(() => {
    setImportMode(null)
    setImportUrl('')
    setImportCode('')
    setRepoItems(null)
    setRepoLabel('')
    setRepoSelected([])
  }, [])

  const doImport = useCallback(async () => {
    if (importing) return
    const url = importUrl.trim()

    if (importMode === 'url') {
      /*
       * 两步走：
       *   1. 仓库目录链接先列出来给用户看一眼（最多 30 个 .js），确认后才下载；
       *   2. 单脚本直链保持原来的一步导入，不多一次网络往返。
       * 脚本能主动外联，批量导入不打招呼就落盘不合适——预览是这条链路的刹车。
       */
      if (!repoItems) {
        /*
         * GitHub / Gitee 文件页（`/blob/`）不再挡回去：后端会把它换写成
         * raw 直链再下载，浏览器地址栏复制过来就能直接用（含中文百分号编码路径）。
         */
        if (looksLikeRepo(url)) {
          setImporting(true)
          try {
            const r = await bridge.sourceRepoList(url)
            if (!r.items.length) {
              setMsg({ text: '这个目录里没有 .js 音源脚本', bad: true })
              return
            }
            setRepoItems(r.items)
            setRepoLabel(`${r.host === 'github' ? 'GitHub' : 'Gitee'} · ${r.repo}`)
            setRepoSelected(r.items.map(it => it.name))
          } catch (e) {
            setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
          } finally {
            setImporting(false)
          }
          return
        }
      }

      setImporting(true)
      try {
        if (repoItems) {
          const r = await bridge.sourceRepoImport(url, repoSelected)
          closeImport()
          await afterImport(r.names, '')
          if (r.errors.length) {
            setMsg({
              text: `已导入 ${r.names.length} 个，${r.errors.length} 个失败：${r.errors.slice(0, 3).join('；')}`,
              bad: true,
            })
          }
        } else {
          /* 名字交给脚本自己（URL 末段 / 脚本头 @name），不再让用户填 */
          const p = await bridge.importSourceUrl(url)
          closeImport()
          await afterImport(p.split(/[\\/#]/).pop() ?? '音源', '')
        }
      } catch (e) {
        setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
      } finally {
        setImporting(false)
      }
      return
    }

    if (importMode === 'code') {
      setImporting(true)
      try {
        /* 名字取脚本头部的 @name（洛雪音源的通用约定），取不到才用兜底名 */
        const nm = /@name\s+([^\n*]+)/.exec(importCode)?.[1]?.trim()
        const p = await bridge.importSourceText(nm || '导入的音源', importCode)
        closeImport()
        await afterImport(p.split(/[\\/#]/).pop() ?? '音源', '')
      } catch (e) {
        setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
      } finally {
        setImporting(false)
      }
    }
  }, [importMode, importUrl, importCode, importing, repoItems, repoSelected, afterImport, closeImport])

  const remove = useCallback(async (s: LoadedSource) => {
    const ok = await confirm({
      title: `删除音源「${s.name}」？`,
      message: '它会从音源清单里移除，之后要用得重新导入。',
      confirmText: '删除',
      danger: true,
    })
    if (!ok) return
    try {
      await bridge.deleteSourceScript(s.filePath)
      await sourceManager.loadAll([dataDir])
      setMsg({ text: `已删除「${s.name}」` })
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), bad: true })
    }
  }, [dataDir])

  const toggle = useCallback((id: string) => {
    setDisabled(prev => {
      const next = prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]
      sourceManager.setDisabled(next)
      void settings.set(KEYS.sourcesOff, next)
      return next
    })
  }, [])

  /*
   * 批量开关。
   *
   * 音源出问题时，用户能干的第一件事就是「关掉可疑的那个」。四五个音源逐个点
   * 太笨，加一对「全部停用 / 全部启用」：排查完一键恢复，比记住原来哪几个是开的省事。
   * 只是把 id 列表整体写一遍，`sourceManager.setDisabled` 本来就是这个语义。
   */
  const knownIds = sources.map(s => s.id)
  const offIds = disabled.filter(id => knownIds.includes(id))
  const allOff = knownIds.length > 0 && offIds.length === knownIds.length
  const setAll = useCallback((on: boolean) => {
    const next = on ? [] : sources.map(s => s.id)
    setDisabled(next)
    sourceManager.setDisabled(next)
    void settings.set(KEYS.sourcesOff, next)
  }, [sources])

  /** 概览那三个数：可用 = 装好了且没被停用；故障单列，别混进「可用」里充数 */
  const stat = {
    ready: sources.filter(s => s.status === 'ready' && !offIds.includes(s.id)).length,
    off: offIds.length,
    bad: sources.filter(s => s.status === 'error').length,
    loading: sources.filter(s => s.status === 'loading').length,
  }
  /** 体检判失效的个数（只影响概览那句话，不影响上面三个数字的口径） */
  const downCount = sources.filter(s => sourceHealth.verdictOf(health[s.id]) === 'down').length

  return (
    <section className="set-group" data-pane="source" data-sec="sources">
      <h3>在线音源</h3>

      {/*
       * 概览：先给结论，再给操作。
       *
       * 原来这一页一进来就是「导入音源 + 四个按钮 + 一条路径 + 音质」，全是操作项，
       * 用户读完不知道自己现在到底能不能放歌。三个数字排在最上面，
       * 「有没有音源、坏没坏」一眼就有答案。
       */}
      <div className="src-stat" data-empty={sources.length === 0 ? 'true' : undefined}>
        <div className="src-stat-cells">
          <div className="src-stat-cell" data-kind="ready">
            <b className="num">{stat.ready}</b>
            <span>可用</span>
          </div>
          <div className="src-stat-cell" data-kind="off">
            <b className="num">{stat.off}</b>
            <span>{stat.loading > 0 ? `加载中 ${stat.loading}` : '已停用'}</span>
          </div>
          <div className="src-stat-cell" data-kind="bad" data-active={stat.bad > 0 ? 'true' : undefined}>
            <b className="num">{stat.bad}</b>
            <span>加载失败</span>
          </div>
        </div>
        {sources.length === 0 ? (
          <p className="src-stat-note">
            {loading ? '正在加载音源…' : '播放和下载在线歌曲需导入音源。搜索、歌单和歌词可直接使用。'}
          </p>
        ) : stat.ready === 0 ? (
          <p className="src-stat-note">{stat.loading ? '正在加载音源…' : '暂无可用音源，请检查加载状态或启用音源。'}</p>
        ) : downCount > 0 && (
          <p className="src-stat-note">{downCount} 个音源的域名已失效，已排到最后。可手动停用或删除。</p>
        )}
      </div>

      {/* 这一行右侧只放三个导入入口（手机上一行刚好放得下，见 mobile.css 的 .set-row-stack） */}
      <div className="set-row set-row-stack">
        <span className="set-label">
          音源脚本
          <HelpTip
            width={340}
            text={'请通过文件、链接或粘贴代码导入脚本。直接修改目录中的文件不会生效。\n重新导入同名脚本可更新音源。删除只会将音源从清单移除。'}
          />
        </span>
        <div className="src-dir-actions">
          <button className="primary-btn" onClick={() => void importFiles()}>
            <IconImport width={13} height={13} /> 选择文件
          </button>
          <button className="ghost-btn" onClick={() => { setImportUrl(''); setImportMode('url') }}>
            链接导入
          </button>
          <button className="ghost-btn" onClick={() => { setImportCode(''); setImportMode('code') }}>
            粘贴代码
          </button>
        </div>
      </div>

      {/*
       * 维护行：重新加载 + 批量开关。
       * 重新加载原本挤在导入按钮里，390 宽下会掉到第二行右对齐，看着像漏了一颗；
       * 它和「全部停用」一样是维护动作，放一行更顺。
       */}
      <div className="set-row">
        <span className="set-label">维护</span>
        <span className="set-ctl src-maint">
          <button className="ghost-btn" disabled={!sources.length || !!probing} onClick={() => void runCheck()}>
            <IconPulse width={13} height={13} /> {probing ? `体检中 ${probing.done}/${probing.total || '…'}` : '音源体检'}
          </button>
          <button className="ghost-btn" disabled={!dataDir || loading} onClick={() => void reloadAll()}>
            <IconRefresh width={13} height={13} /> 重新加载
          </button>
          {sources.length > 1 && (
            <button className="link-btn" onClick={() => setAll(allOff)}>
              {allOff ? '全部启用' : '全部停用'}
            </button>
          )}
        </span>
      </div>

      {msg && <div className={'src-msg' + (msg.bad ? ' bad' : '')}>{msg.text}</div>}

      <div className="src-list">
        {sources.map(s => {
          const off = disabled.includes(s.id)
          const rec = health[s.id]
          const hv = sourceHealth.verdictOf(rec)
          const hvLabel = hv === 'ok' ? '正常' : hv === 'weak' ? '可疑' : hv === 'down' ? '失效' : ''
          const busyCheck = sourceHealth.isChecking(s.id)
          return (
            <div
              key={s.id}
              className={'src-item' + (s.status === 'error' ? ' bad' : '') + (off ? ' off' : '')
                + (hv === 'down' ? ' unhealthy' : '')}
            >
              <div className="src-main">
                <div className="src-name">
                  {s.name}
                  {s.version && <span className="src-ver">v{s.version}</span>}
                  <span className={'src-state ' + s.status}>
                    {s.status === 'ready' ? '可用' : s.status === 'loading' ? '加载中' : '故障'}
                  </span>
                  {hvLabel && (
                    <span className={'src-health ' + hv} title={sourceHealth.reasonOf(rec)}>
                      {busyCheck ? '体检中' : hvLabel}
                    </span>
                  )}
                </div>
                <div className="src-sub">
                  {s.status === 'error'
                    ? s.error
                    : s.supports.length
                      ? s.supports.map(x => x.source).join(' · ')
                      : '未声明支持的平台'}
                </div>
                {/*
                 * 结论的依据。只在「有话说」时出现：正常的不写，省得每行都挂一句废话。
                 * 判「失效」时这段是用户唯一能看懂「凭什么灰了」的地方，必须给全。
                 */}
                {(hv === 'weak' || hv === 'down') && (
                  <div className={'src-health-note ' + hv}>{sourceHealth.reasonOf(rec)}</div>
                )}
                {s.outbound.length > 0 && (
                  <div className="src-out" title={s.outbound.join('\n')}>
                    会外联：{s.outbound.slice(0, 4).join('、')}{s.outbound.length > 4 ? ' 等' : ''}
                  </div>
                )}
              </div>
              <div className="src-acts">
                <button className="ghost-btn" disabled={busy === s.id} onClick={() => void reloadAll(s.id)}>
                  {busy === s.id ? '重试中…' : '重试'}
                </button>
                <button className="ghost-btn" disabled={busyCheck || !!probing} onClick={() => void runCheck([s.id])}>
                  {busyCheck ? '体检中' : '体检'}
                </button>
                <button className="ghost-btn" onClick={() => toggle(s.id)}>
                  {off ? '启用' : '停用'}
                </button>
                <button className="icon-btn src-del" aria-label={`删除 ${s.name}`} title="删除这个音源"
                  onClick={() => void remove(s)}>
                  <IconTrash width={13} height={13} />
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {/* ---- 导入弹窗 ---- */}
      <Modal
        open={importMode !== null}
        title={repoItems ? '确认要导入的音源' : importMode === 'url' ? '从链接导入音源' : '粘贴音源代码'}
        hint={repoItems
          ? `${repoLabel} · 共 ${repoItems.length} 个脚本，同名会覆盖旧版本`
          : importMode === 'url'
            ? '支持脚本直链，也支持 GitHub / Gitee 仓库目录链接（只导入目录里的 .js）'
            : '把洛雪音源脚本（js）的全部内容粘进来'}
        onClose={closeImport}
        footer={
          <>
            <button className="ghost-btn" onClick={closeImport}>取消</button>
            <button
              className="primary-btn"
              disabled={importing
                || (importMode === 'url'
                  ? (!importUrl.trim() || (!!repoItems && repoSelected.length === 0))
                  : !importCode.trim())}
              onClick={() => void doImport()}
            >
              {importing
                ? (repoItems ? '导入中…' : '处理中…')
                : repoItems ? `导入这 ${repoSelected.length} 个` : '导入'}
            </button>
          </>
        }
      >
        <div className="src-import">
          {repoItems ? (
            <>
              <div className="src-repo-toolbar">
                <label className="src-repo-select-all">
                  <input
                    type="checkbox"
                    checked={repoSelected.length === repoItems.length}
                    onChange={e => setRepoSelected(e.target.checked ? repoItems.map(it => it.name) : [])}
                  />
                  <span>全选</span>
                </label>
                <span className="src-repo-count">已选 {repoSelected.length} / {repoItems.length}</span>
              </div>
              <ul className="src-repo-list">
                {repoItems.map(it => {
                  const checked = repoSelected.includes(it.name)
                  return (
                    <li key={it.url}>
                      <label className="src-repo-item">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setRepoSelected(prev => checked
                            ? prev.filter(name => name !== it.name)
                            : [...prev, it.name])}
                        />
                        <span>{it.name}</span>
                      </label>
                    </li>
                  )
                })}
              </ul>
              <p className="src-repo-note">只导入当前目录下的 .js 文件，不含子目录。可以取消勾选不需要的音源。</p>
            </>
          ) : (
            <>
              {importMode === 'url' ? (
                <label className="src-field">
                  <span>脚本地址</span>
                  <input
                    className="text-input" value={importUrl} spellCheck={false}
                    placeholder="https://github.com/owner/repo/blob/main/source.js 或 raw 直链"
                    onChange={e => setImportUrl(e.target.value)}
                  />
                </label>
              ) : (
                <label className="src-field">
                  <span>脚本文本</span>
                  <textarea
                    className="text-input src-code" value={importCode} spellCheck={false}
                    placeholder={'/* lx-music source */\nconst { EVENT_NAMES, request, on, send } = globalThis.lx\n…'}
                    onChange={e => setImportCode(e.target.value)}
                  />
                </label>
              )}
            </>
          )}
        </div>
      </Modal>
    </section>
  )
}

/*
 * 下面两块是从「音源」页拆出来的。
 *
 * 音源页原来把「装脚本」和「放歌用什么码率」「文件存在哪」混在一起，
 * 后半截全是路径和技术细节，看着又乱又满，而真正要操作的「导入」被挤在中间。
 * 现在各归各位：音质属于「播放」，目录属于「存储」，音源页只管脚本本身。
 */

/** 设置 · 播放 · 优先音质 */
export function QualitySection() {
  const [quality, setQuality] = useState('320k')
  const [qualitys, setQualitys] = useState<string[]>(FALLBACK_QUALITY)
  const p = usePlayer()

  useEffect(() => {
    void getPreferredQuality().then(setQuality).catch(() => {})
    /* 档位由「当前装载的音源声明了什么」决定：没装音源时只留三档通用值，
       装完 flac 音源刷新一下就能选 flac 了 */
    const collect = () => {
      const set = new Set<string>()
      for (const p of ALL_PLATFORMS) for (const q of sourceManager.qualitysFor(p)) set.add(q)
      /*
       * **常用档位不能因为脚本没写就消失。**
       *
       * 音源脚本的 `qualitys` 是作者手写的，很多只写了 `['128k']`。以前这里
       * 是「脚本声明了什么就只列什么」：脚本漏写 → 设置页只剩一个「标准」，
       * 用户点它 → 偏好落盘成 128k → 之后每首歌都按 128k 取链，
       * 播放条的音质菜单也跟着只剩标准（2026-12-03「音质都只显示标准」）。
       *
       * 常用有损档（标准 / 高清 / 超清）始终列出来：真取不到时降级链会落到
       * 能取的那一档并提示一句，这比「连选都不能选」好。无损以上仍然只由
       * 脚本声明决定——那些档位取不到的概率高得多，不适合先给出来。
       */
      for (const q of FALLBACK_QUALITY) set.add(q)
      if (set.size) setQualitys(QUALITY_CHOICES.filter(q => set.has(q)))
    }
    collect()
    return sourceManager.subscribe(collect)
  }, [])

  return (
    <section className="set-group" data-pane="play" data-sec="quality">
      <h3>音质</h3>
      <div className="set-row">
          <span className="set-label">优先音质</span>
        <ChipMenu
          label="音质"
          value={qualitys.includes(quality) ? qualityLabel(quality) : quality}
          activeId={quality}
          alignEnd
          width={220}
          title="优先音质：取不到就自动降档 / 换平台，不用手动切"
          options={qualitys.map(q => ({ id: q, name: qualityLabel(q), note: q }))}
          onPick={q => {
            setQuality(q)
            /* 偏好先落盘：没在播在线歌时 changeQuality 是 no-op，不能把选择弄丢 */
            void setPreferredQuality(q)
            /*
             * 正在播在线歌时**当场切过去**（changeQuality 内部会保持进度重取，
             * 播放条上立刻能看到「取链中」）。以前这里只写偏好不动播放，
             * 用户点完毫无反馈，不知道有没有点中（2026-11-21）。
             * 没在播在线歌 / 点的就是当前档时 changeQuality 自己会 no-op。
             */
            p.changeQuality(q)
          }}
        />
      </div>
    </section>
  )
}

/** 设置 · 存储 · 音源文件目录 */
export function SourcesDirSection() {
  const [dir, setDir] = useState('')
  useEffect(() => {
    void bridge.sourcesDefaultDir().then(d => setDir(d ?? '')).catch(() => {})
  }, [])

  /*
   * 手机上不显示这一块。
   *
   * 音源清单在应用私有目录里：安卓复制出来的路径在文件管理器里进不去，iOS 更是
   * 根本看不到这个目录。留着只是一行「打不开的路径」（用户 2026-11-24：
   * 「除了下载歌曲目录，其他目录不显示了」）。导入入口在音源页，不受影响。
   *
   * 判据用 `isDesktop`：`isTauri` 在 iOS 上同样为 true（iOS 也是 Tauri 壳），
   * 用它当「桌面」判据这块会漏到 iPhone 上。
   */
  if (!bridge.isDesktop) return null

  return (
    <section className="set-group" data-pane="storage" data-sec="sources-dir">
      <h3>音源文件</h3>
      <div className="set-row">
          <span className="set-label">音源数据目录</span>
        <span className="set-ctl">
          <button className="ghost-btn" disabled={!dir} onClick={() => void bridge.revealInFolder(dir)}>
            {bridge.isAndroid ? '复制路径' : '打开'}
          </button>
        </span>
      </div>
      <div className="src-dir" title={dir}>
        <IconFolder width={13} height={13} />
        <span className="src-dir-text">{dir || '—'}</span>
      </div>
    </section>
  )
}
