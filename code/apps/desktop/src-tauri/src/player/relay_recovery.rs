//! 曲终连续取链失败后的等待。锁屏时也能接歌，所有尝试共用同一份重试预算。
use super::*;
use crate::srchost::ChainItem;

pub(super) fn local_file(item: &ChainItem) -> Option<String> {
    item.path.clone().filter(|p| Path::new(p).is_file()).or_else(|| {
        if item.id.is_empty() { return None; }
        APP.get().and_then(|app| crate::cache_lookup_any(app, &item.id))
    })
}

// 首轮已尝试 4 首，只检查紧随其后的 2 首。按队列顺序，不能绕回刚播完的歌。
// 候选失败不移动目标，下一轮也不会由此再向后跳。
const EXTRA_TRACKS: usize = 2;

fn following(sh: &Shared, target: usize) -> Vec<ChainItem> {
    let mut items = Vec::new();
    if target == usize::MAX || sh.relay_cursor.load(Ordering::SeqCst) != target {
        return items;
    }
    let Ok(chain) = sh.chain.lock() else { return items };
    let cur = sh.index.load(Ordering::SeqCst);
    if cur == target || !chain.items.iter().any(|i| i.index == target) {
        return items;
    }
    let mut pos = target;
    for _ in 0..EXTRA_TRACKS {
        let Some(item) = next_chain_item(&chain, pos) else { break };
        if item.index == cur || item.index == target { break; }
        pos = item.index;
        items.push(item);
    }
    items
}

fn still_waiting(sh: &Shared, gen: u64) -> bool {
    sh.load_gen.load(Ordering::SeqCst) == gen
        && sh.relay_waiting.load(Ordering::SeqCst)
        && !sh.playing.load(Ordering::SeqCst)
        && sh.index.load(Ordering::SeqCst) != usize::MAX
        && sh.pause_at.lock().is_ok_and(|p| p.is_none())
        && !sh.sleep_stopped.load(Ordering::SeqCst)
}

fn can_continue(sh: &Shared) -> bool {
    sh.want_play.load(Ordering::SeqCst)
        && sh.pending_target.load(Ordering::SeqCst) == usize::MAX
        && sh.pause_hold_until.load(Ordering::SeqCst) == 0
        && sh.interrupt_at.load(Ordering::SeqCst) == 0
}

// 只接受从失败目标开始补的表，不能借用同下标的旧队列或过期地址。
fn prefetched<'a>(
    sh: &Shared, base: usize, items: &'a [ChainItem], head: &PrefetchItem,
) -> Option<(&'a ChainItem, TrackSrc, f64)> {
    if sh.pf_base.load(Ordering::SeqCst) != base || !head.fresh() || head.id.is_empty() {
        return None;
    }
    let item = items.iter().find(|i| i.index == head.index && i.id == head.id)?;
    let src = match (&head.path, &head.url) {
        (Some(path), _) if Path::new(path).is_file() => TrackSrc::File(path.clone()),
        (None, Some(url)) if !url.is_empty() => TrackSrc::Url(url.clone()),
        _ => return None,
    };
    Some((item, src, head.duration))
}

fn play_candidate(
    sh: &Shared, tx: &Sender<Cmd>, ticket: RecoveryTicket, target: usize,
    item: &ChainItem, src: TrackSrc, duration: f64,
) -> bool {
    if !still_waiting(sh, ticket.load) || !can_continue(sh)
        || sh.recovery_ticket() != ticket
        || !following(sh, target).iter().any(|i| i.index == item.index && i.id == item.id)
        || sh.relay_target.compare_exchange(target, usize::MAX, Ordering::SeqCst, Ordering::SeqCst).is_err()
    {
        return false;
    }
    sh.relay_waiting.store(false, Ordering::SeqCst);
    sh.auto.store(-1, Ordering::SeqCst);
    sh.relayed.store(item.index as i64, Ordering::SeqCst);
    crate::smtc::mark_pending(ticket.index);
    card_for(item);
    log_line(&format!("relay 恢复接歌 base={target} idx={}", item.index));
    tx.send(Cmd::Play {
        src, index: item.index,
        duration_hint: if duration > 0.0 { duration } else { item.duration },
        start_at: 0.0, autoplay: true, epoch: 0,
        continuation: Some(ticket),
    }).is_ok()
}

fn take_ready(
    sh: &Shared, tx: &Sender<Cmd>, ticket: RecoveryTicket, target: usize,
    items: &[ChainItem], wait: Duration,
) -> bool {
    let Ok(q) = sh.prefetch.lock() else { return false };
    let Ok((mut q, _)) = sh.prefetch_changed.wait_timeout_while(q, wait, |q| {
        still_waiting(sh, ticket.load)
            && q.front().and_then(|h| prefetched(sh, target, items, h)).is_none()
    }) else { return false };
    let Some((item, src, dur)) = q.front().and_then(|h| prefetched(sh, target, items, h)) else {
        return false;
    };
    if !still_waiting(sh, ticket.load) || !can_continue(sh) || sh.recovery_ticket() != ticket
        || sh.relay_cursor.load(Ordering::SeqCst) != target
    {
        return false;
    }
    q.pop_front();
    sh.pf_base.store(item.index, Ordering::SeqCst);
    drop(q);
    play_candidate(sh, tx, ticket, target, item, src, dur)
}

// WebView 挂起时用首个等待间隔检查后续曲目，不提前切卡或更新断点。
fn wait_for_successor(
    sh: &Shared, tx: &Sender<Cmd>, target: usize, gen: u64, try_online: bool, gap: Duration,
) -> bool {
    let until = Instant::now() + gap;
    let items = following(sh, target);
    let ticket = sh.recovery_ticket();
    if items.is_empty() || !can_continue(sh) || ticket.load != gen {
        std::thread::sleep(gap);
        return false;
    }
    for item in &items {
        if !still_waiting(sh, gen) || !can_continue(sh) || sh.recovery_ticket() != ticket { return false; }
        if take_ready(sh, tx, ticket, target, &items, Duration::ZERO) { return true; }
        if let Some(path) = local_file(item) {
            return play_candidate(sh, tx, ticket, target, item, TrackSrc::File(path), item.duration);
        }
        // 在线额外取链仅首轮、设备近期有响应时进行，每首一次。其后只等补表或原曲恢复。
        if !try_online || !crate::srchost::net_alive_recent(30_000)
            || until.saturating_duration_since(Instant::now()) < Duration::from_secs(10)
        {
            continue;
        }
        let (Some(host), Some(raw)) = (sh.host.get(), raw_for(item)) else { continue };
        let (scripts, cookies) = {
            let Ok(chain) = sh.chain.lock() else { break };
            (chain.scripts.clone(), chain.cookies.clone())
        };
        let q = crate::srchost::cap_quality(&item.quality, LIVE_CAP);
        let Ok(url) = host.resolve(&scripts, &item.platform, &q, &raw, &cookies, 9_000) else { continue };
        if !still_waiting(sh, gen) || !can_continue(sh) || sh.recovery_ticket() != ticket { return false; }
        let Ok(dur) = probe_full_track(&url, item) else { continue };
        return play_candidate(sh, tx, ticket, target, item, TrackSrc::Url(url), dur);
    }
    take_ready(sh, tx, ticket, target, &items, until.saturating_duration_since(Instant::now()))
}

pub(super) fn after_failure(sh: Arc<Shared>, tx: Sender<Cmd>, step: RelayStep, net_storm: bool) {
    if sh.load_gen.load(Ordering::SeqCst) != step.gen { return; }
    if net_storm || step.announce || step.dir != Dir::Next {
        sh.relay_cursor.store(usize::MAX, Ordering::SeqCst);
    } else if step.tries == RELAY_SKIP_MAX && sh.relay_rounds.load(Ordering::SeqCst) == 0 {
        let target = sh.relay_target.load(Ordering::SeqCst);
        sh.relay_cursor.store(target, Ordering::SeqCst);
    }
    relay_retry_later(sh, tx, step.gen);
}

pub(super) fn relay_retry_later(sh: Arc<Shared>, tx: Sender<Cmd>, gen: u64) {
    let prev = sh.retry_generation.load(Ordering::SeqCst);
    if prev == gen || sh.load_gen.load(Ordering::SeqCst) != gen
        || sh.retry_generation.compare_exchange(prev, gen, Ordering::SeqCst, Ordering::SeqCst).is_err()
    {
        return;
    }
    let round = sh.relay_rounds.fetch_add(1, Ordering::SeqCst) + 1;
    if round > RELAY_NET_RETRY_MAX {
        sh.relay_waiting.store(false, Ordering::SeqCst);
        log_line("relay 自愈重试已满，等待前台或用户操作");
        return;
    }
    sh.relay_waiting.store(true, Ordering::SeqCst);
    let target = sh.relay_target.load(Ordering::SeqCst);
    std::thread::spawn(move || {
        for attempt in 0..RELAY_NET_RETRY_MAX {
            let gap = Duration::from_secs(RELAY_NET_RETRY_SECS);
            let try_online = round == 1 && attempt == 0;
            if wait_for_successor(&sh, &tx, target, gen, try_online, gap) { return; }
            if !still_waiting(&sh, gen) { break; }
            // 系统中断只让出音频，用户明确暂停、停止或换歌才取消这一代。
            if !can_continue(&sh) { continue; }
            #[cfg(target_os = "ios")]
            sh.hold_until.store(now_ms() + HOLD_MS, Ordering::SeqCst);
            let now = now_ms();
            let last = sh.health_clear_at.load(Ordering::SeqCst);
            if last == 0 || now.saturating_sub(last) >= HEALTH_CLEAR_GAP_MS {
                sh.health_clear_at.store(now, Ordering::SeqCst);
                crate::srchost::clear_health_cooldown();
            }
            // 后两首也没有可用音频，仍按原计划重试固定目标，不递进吃掉队列。
            if relay_dir(&sh, &tx, RELAY_SKIP_MAX, Dir::Next, false, true) {
                return;
            }
        }
        if sh.load_gen.load(Ordering::SeqCst) == gen {
            sh.relay_waiting.store(false, Ordering::SeqCst);
        }
    });
}
