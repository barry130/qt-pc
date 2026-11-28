//! 播放队列与模式推进逻辑（DESIGN §7.2 / §12.1）。
//!
//! 纯函数 + 数据结构，不依赖 IO；引擎线程独占持有（单线程无锁）。
//! 语义约定：
//! - 自然播完（auto）：ListLoop 循环回开头；OneLoop 重播当前；Random 随机换曲
//! - 手动 next / previous：均按列表顺序移动并循环（OneLoop 也不例外），
//!   仅 Random 随机挑一首不同的曲子
//! - 「下一首播放」写一次性 pin（`pinned_next`）：下一跳先播它，随机/单曲循环
//!   都不例外 —— 用户显式指定的顺序优先于模式掷骰
//!
//! 屏蔽规则的适用范围只有「自动推进」：`next_index_skipping` 供 next 用（引擎线程带
//! DislikeMatcher 调用），`previous_index` 不带跳过参数 —— 屏蔽语义是「别让它自动出现」，
//! 不是「禁止聆听」，而上一首只由用户的「上一首」按钮触发，用户主动点的那首不该被拦。

use crate::provider::types::{QueueAppendReply, Track};

use super::state::PlayMode;

/// Largest revision that survives a JSON number round trip through JavaScript.
const MAX_QUEUE_REVISION: u64 = 9_007_199_254_740_991;

#[derive(Debug, Clone, Default)]
pub struct Queue {
    /// Runtime-only structural identity. Cursor changes and persistence never reset it.
    revision: u64,
    pub tracks: Vec<Track>,
    /// 当前曲目下标；None 表示未在播放
    pub index: Option<usize>,
    /// 「下一首播放」插进来的那一首所在下标（一次性，不落库）。
    ///
    /// 随机 / 单曲循环下引擎原本按模式掷骰选下一首，会直接跳过用户刚插进来的
    /// 那首（2026-10-30 用户反馈：随机播放时「下一首播放」不生效）。这里记下它的
    /// 位置，由 [`Self::pinned_next_index`] 现算有效性：只有它仍紧跟在当前曲目
    /// 之后（`pin == index + 1`）才算数 —— 播放推进到它身上后 `index` 变成该
    /// 下标，条件自然失效，不需要额外的"消费"钩子，也就不会把后面几次 next 钉死。
    pinned_next: Option<usize>,
    /// 正在播的行被删后留下的逻辑空隙（0..=len，不落库）。
    /// `index` 展示其后继，下一跳从空隙开始，而不是把后继再跳过一次。
    /// 保留 len 这个尾部空隙，之后 append 的第一首也能自然接上。
    removed_current_gap: Option<usize>,
}

impl Queue {
    pub fn revision(&self) -> u64 {
        self.revision
    }

    fn advance_revision(&mut self) -> bool {
        self.rebase_revision(self.revision, true)
    }

    /// The live committer rebases prepared replacements onto the runtime queue, never zero.
    pub(super) fn rebase_revision(&mut self, current: u64, structural_change: bool) -> bool {
        let next = if structural_change {
            current.checked_add(1).filter(|&next| next <= MAX_QUEUE_REVISION)
        } else {
            Some(current)
        };
        let Some(next) = next else { return false; };
        self.revision = next;
        true
    }

    pub fn set(&mut self, tracks: Vec<Track>, index: usize) -> bool {
        if !self.advance_revision() { return false; }
        // 换整条队列（播放新列表 / 恢复会话）：上一轮插进来的「下一首」不再有效
        self.pinned_next = None;
        self.removed_current_gap = None;
        self.tracks = tracks;
        self.index = if self.tracks.is_empty() {
            None
        } else {
            Some(index.min(self.tracks.len() - 1))
        };
        true
    }

    pub fn current(&self) -> Option<&Track> {
        self.tracks.get(self.index?)
    }

    pub(super) fn selection_cursor(&self) -> (Option<usize>, Option<usize>, Option<usize>) {
        (self.index, self.pinned_next, self.removed_current_gap)
    }

    pub fn len(&self) -> usize {
        self.tracks.len()
    }

    pub fn is_empty(&self) -> bool {
        self.tracks.is_empty()
    }

    /// 计算下一首下标。`auto` = 自然播完触发；否则视为手动操作。
    /// 返回 None 表示无下一首（保持现状）。
    pub fn next_index(&self, mode: PlayMode, auto: bool) -> Option<usize> {
        let len = self.tracks.len();
        let cur = self.index?;
        if len == 0 {
            return None;
        }
        if len == 1 {
            // 单曲队列：OneLoop 自然播完重播；手动/其他模式重播（无别的可去）
            return Some(0);
        }
        // 「下一首播放」优先于任何模式：随机不掷骰、单曲循环也先播它一次。
        // 放在模式分支之前，next_index_skipping 的屏蔽判断才仍有机会否掉它
        if let Some(pin) = self.pinned_next_index() {
            return Some(pin);
        }
        if let Some(gap) = self.removed_current_gap {
            return Some(if matches!(mode, PlayMode::Random) {
                // 被删的曲目已不在候选集，不能再把展示中的后继排除。
                fastrand::usize(..len)
            } else {
                gap % len
            });
        }
        match mode {
            PlayMode::OneLoop if auto => Some(cur),
            PlayMode::Random => {
                // 随机挑一首与当前不同的
                let mut pick = cur;
                while pick == cur {
                    pick = fastrand::usize(..len);
                }
                Some(pick)
            }
            _ => {
                let next = cur + 1;
                if next < len {
                    Some(next)
                } else {
                    // 列表循环：末尾回到开头。手动 next 同样绕回（与移动端一致）
                    Some(0)
                }
            }
        }
    }

    /// 计算下一首下标，并**跳过 `skip` 判为不想要的曲目**（不喜欢列表）。
    ///
    /// 与 `next_index` 的差别只在「要不要绕开某些下标」，其它语义（auto / 模式 / 越界）
    /// 完全一致。单独成一个函数而不是在调用方 while 迭代，是因为 Random 模式每次
    /// `next_index` 都重新掷骰 —— 循环调用它跳过屏蔽项会在小队列上撞概率性死循环。
    ///
    /// - `PlayMode::OneLoop` + auto **不跳过**：它的语义就是「反复播这一首」，
    ///   绕开当前曲目等于取消 Loop。
    /// - 走完一圈只剩屏蔽项时返回 None（= 停下），不去碰屏蔽的那几首 ——
    ///   用户屏蔽它们就是为了不被自动播放到自己面前。
    pub fn next_index_skipping(
        &self,
        mode: PlayMode,
        auto: bool,
        skip: impl Fn(&Track) -> bool,
    ) -> Option<usize> {
        let len = self.tracks.len();
        let cur = self.index?;
        let base = self.next_index(mode, auto)?;
        if !skip(&self.tracks[base]) {
            return Some(base);
        }
        if self.removed_current_gap.is_none()
            && (len <= 1 || (matches!(mode, PlayMode::OneLoop) && auto))
        {
            return Some(base);
        }
        match mode {
            PlayMode::Random => {
                // 在「非当前 + 未屏蔽」的集合里重掷一次；全是屏蔽项就放弃（None）
                let candidates: Vec<usize> = (0..len)
                    .filter(|&i| {
                        (self.removed_current_gap.is_some() || i != cur)
                            && !skip(&self.tracks[i])
                    })
                    .collect();
                if candidates.is_empty() {
                    None
                } else {
                    Some(candidates[fastrand::usize(..candidates.len())])
                }
            }
            _ => {
                // 顺序推进：从 base 继续往后扫，跳过被屏蔽的下标，最多走一圈。
                // 走回 cur 就直接播它 —— 用户明确点了「下一首」，此时剩下能播的只有
                // 当前这首，让按了没反应才是最糟的体验。
                let mut i = base;
                for _ in 0..len {
                    i += 1;
                    if i >= len {
                        i = 0;
                    }
                    if i == cur && self.removed_current_gap.is_none() {
                        return Some(i);
                    }
                    if !skip(&self.tracks[i]) {
                        return Some(i);
                    }
                }
                None
            }
        }
    }

    /// 上一首下标（手动操作语义）：循环回末尾；Random 随机挑不同的
    pub fn previous_index(&self, mode: PlayMode) -> Option<usize> {
        let len = self.tracks.len();
        let cur = self.index?;
        if len == 0 {
            return None;
        }
        if len == 1 {
            return Some(0);
        }
        if let Some(gap) = self.removed_current_gap {
            return Some(if matches!(mode, PlayMode::Random) {
                fastrand::usize(..len)
            } else {
                (gap + len - 1) % len
            });
        }
        match mode {
            PlayMode::Random => {
                let mut pick = cur;
                while pick == cur {
                    pick = fastrand::usize(..len);
                }
                Some(pick)
            }
            _ => Some(if cur == 0 { len - 1 } else { cur - 1 }),
        }
    }

    // ---------- 队列编辑（DESIGN §11.5 队列 2.0） ----------

    /// 在当前曲目之后插入一首（「下一首播放」）。
    /// 队列为空或尚未定位时退化为追加到队尾（此时没有「下一跳」可指定，不写 pin）。
    pub fn insert_next(&mut self, track: Track) -> bool {
        if !self.advance_revision() { return false; }
        if let Some(gap) = self.removed_current_gap {
            self.tracks.insert(gap, track);
            self.pinned_next = Some(gap);
            self.clamp_index();
            return true;
        }
        match self.index {
            Some(i) if i < self.tracks.len() => {
                self.tracks.insert(i + 1, track);
                // 反复插入时最后一次者胜出：它插在当前位置之后，最先播
                self.pinned_next = Some(i + 1);
            }
            _ => self.tracks.push(track),
        }
        true
    }

    /// 播放推进到某一下标（引擎的唯一「现在播这首」入口）。
    ///
    /// 顺带消费「下一首播放」：无论落到 pin 上（已完成）还是被手动/随机带去
    /// 别处（指示过期），这条一次性指示都该作废 —— 不清的话，用户播完那首再点
    /// 「上一首」回到别的位置，旧的 pin 可能因为又凑成 `index + 1` 而复活。
    pub fn commit_index(&mut self, i: usize) {
        self.index = Some(i);
        self.pinned_next = None;
        self.removed_current_gap = None;
    }

    /// 「下一首播放」待消费的下标。仍紧跟当前曲目之后才算数：
    /// 被播到（`index` 落到该位置）、被移除、或当前曲目换到别处，
    /// 条件都不再成立，自动失效。
    pub fn pinned_next_index(&self) -> Option<usize> {
        let (pin, cur) = (self.pinned_next?, self.index?);
        let next = self.removed_current_gap.unwrap_or(cur + 1);
        (pin == next && pin < self.tracks.len()).then_some(pin)
    }

    /// 追加到队尾（「加入播放队列」）。不改变当前播放位置。
    pub fn append(&mut self, tracks: Vec<Track>) -> bool {
        if tracks.is_empty() || !self.advance_revision() { return false; }
        self.tracks.extend(tracks);
        self.clamp_index();
        true
    }

    /// Revoke only this structural owner while the caller holds the authoritative queue lock.
    /// The checked bump leaves tracks, selection and next-play policy untouched; a committed
    /// append or replacement already owns another revision and must never be undone.
    pub fn release_if_current(&mut self, expected_revision: u64) -> QueueAppendReply {
        let applied = expected_revision == self.revision && self.advance_revision();
        QueueAppendReply { applied, queue_revision: self.revision }
    }

    /// Compare and append while the caller holds this same authoritative queue/actor lock.
    /// A stale owner or exhausted counter leaves every queue field unchanged.
    pub fn append_if_current(&mut self, tracks: Vec<Track>, expected_revision: u64) -> QueueAppendReply {
        let applied = expected_revision == self.revision
            && (tracks.is_empty() || self.append(tracks));
        QueueAppendReply { applied, queue_revision: self.revision }
    }

    /// 单曲播放用（DESIGN §11.2 `play_track`）：**不替换队列** —— 队列里已有同一首
    /// （同 `id` + 同 `platform`）就返回它原来的下标，否则追加到队尾并返回新下标。
    /// 只负责「找到或放下」，不碰 `self.index`：调用方拿到下标后再置当前曲目。
    ///
    /// 去重口径与移动端 `qt-uniappx` 的 `playSingle` 一致（按 id + platform 判重）：
    /// 重复点同一首不该在队列里堆出第二条一模一样的记录。
    /// Returns None only when a new entry cannot receive another JSON-safe revision.
    pub fn append_or_find(&mut self, track: Track) -> Option<usize> {
        if let Some(i) = self
            .tracks
            .iter()
            .position(|t| t.id == track.id && t.platform == track.platform)
        {
            return Some(i);
        }
        if !self.advance_revision() { return None; }
        self.tracks.push(track);
        self.clamp_index();
        Some(self.tracks.len() - 1)
    }

    /// 移除指定下标，并修正当前下标：移除当前曲目之前的项整体前移一位，
    /// 被移除的正好是当前曲目时，下标落到原位置的下一首（播放中的音频不动，
    /// 界面按「接下来播这首」理解）。返回被移除的曲目。
    pub fn remove_at(&mut self, i: usize) -> Option<Track> {
        if i >= self.tracks.len() || !self.advance_revision() {
            return None;
        }
        let removed = self.tracks.remove(i);
        if let Some(gap) = self.removed_current_gap {
            self.removed_current_gap = Some(if i < gap { gap - 1 } else { gap });
        } else {
            self.index = match self.index {
                Some(cur) if cur > i => Some(cur - 1),
                Some(cur) if cur == i => {
                    self.removed_current_gap = Some(cur);
                    Some(cur)
                }
                other => other,
            };
        }
        // pin 跟着同一条平移规则走；被移除的正好是 pin 时直接作废
        self.pinned_next = match self.pinned_next {
            Some(pin) if pin == i => None,
            Some(pin) if pin > i => Some(pin - 1),
            other => other,
        };
        self.clamp_index();
        Some(removed)
    }

    /// 批量移除（队列批量管理）：从大到小逐个移除，下标全部按**移除前**的
    /// 位置给出。返回实际移除的数量。
    pub fn remove_indices(&mut self, indices: &[usize]) -> usize {
        let mut idxs: Vec<usize> = indices
            .iter()
            .copied()
            .filter(|&i| i < self.tracks.len())
            .collect();
        idxs.sort_unstable();
        idxs.dedup();
        // Reject the entire batch at exhaustion instead of applying only a prefix.
        if !self.revision.checked_add(idxs.len() as u64)
            .is_some_and(|next| next <= MAX_QUEUE_REVISION)
        { return 0; }
        let mut removed = 0;
        for &i in idxs.iter().rev() {
            if self.remove_at(i).is_some() {
                removed += 1;
            }
        }
        removed
    }

    /// Keep the playing occurrence, an explicit next song, then the first other occurrence.
    /// Source and CUE boundaries are identity; equal titles are not duplicates.
    pub fn deduplicate(&mut self) -> usize {
        let key = |track: &Track| (
            track.platform.clone(), track.id.clone(), track.start_ms, track.end_ms,
        );
        let mut seen = std::collections::HashSet::new();
        if let Some(track) = self.current() {
            seen.insert(key(track));
        }
        let keep_next = self.pinned_next_index()
            .filter(|&i| seen.insert(key(&self.tracks[i])));
        let duplicates: Vec<_> = self.tracks.iter().enumerate()
            .filter_map(|(i, track)| {
                if Some(i) == self.index || Some(i) == keep_next || seen.insert(key(track)) { None } else { Some(i) }
            })
            .collect();
        self.remove_indices(&duplicates)
    }

    /// 拖动排序：把 `from` 位置的曲目移到 `to`。当前曲目跟着走，
    /// 其余受影响的元素整体平移。返回是否真的发生了移动。
    pub fn move_item(&mut self, from: usize, to: usize) -> bool {
        let len = self.tracks.len();
        if from >= len || to >= len || from == to || !self.advance_revision() {
            return false;
        }
        let item = self.tracks.remove(from);
        self.tracks.insert(to, item);
        if let Some(gap) = self.removed_current_gap {
            // 空隙跟着前面的行移动，不冒充某一条仍在队列中的曲目。
            let gap = if from < gap { gap - 1 } else { gap };
            self.removed_current_gap = Some(if to < gap { gap + 1 } else { gap });
        } else {
            self.index = match self.index {
                Some(cur) if cur == from => Some(to),
                Some(cur) if from < cur && to >= cur => Some(cur - 1),
                Some(cur) if from > cur && to <= cur => Some(cur + 1),
                other => other,
            };
        }
        // 「下一首播放」必须跟着这首歌本身走，不能留在原位置指向别人
        self.pinned_next = match self.pinned_next {
            Some(pin) if pin == from => Some(to),
            Some(pin) if from < pin && pin <= to => Some(pin - 1),
            Some(pin) if to <= pin && pin < from => Some(pin + 1),
            other => other,
        };
        self.clamp_index();
        true
    }

    /// 清空当前曲目之后的所有曲目（保留当前及之前）。返回移除的数量。
    pub fn clear_after_current(&mut self) -> usize {
        let Some(cur) = self.index else {
            return 0;
        };
        let keep = self.removed_current_gap.unwrap_or(cur + 1);
        let removed = self.tracks.len().saturating_sub(keep);
        if removed == 0 || !self.advance_revision() { return 0; }
        self.tracks.truncate(keep);
        if self.pinned_next.is_some_and(|pin| pin >= keep) {
            self.pinned_next = None;
        }
        self.clamp_index();
        removed
    }

    /// 下标越界时收敛到合法范围；空队列置 None。
    fn clamp_index(&mut self) {
        if self.tracks.is_empty() {
            self.index = None;
            self.removed_current_gap = None;
            self.pinned_next = None;
            return;
        }
        if let Some(gap) = self.removed_current_gap {
            let gap = gap.min(self.tracks.len());
            self.removed_current_gap = Some(gap);
            self.index = Some(gap % self.tracks.len());
            return;
        }
        if let Some(cur) = self.index {
            if cur >= self.tracks.len() {
                self.index = Some(self.tracks.len() - 1);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn queue_of(n: usize) -> Queue {
        let tracks: Vec<Track> = (0..n)
            .map(|i| Track {
                id: i.to_string(),
                platform: crate::provider::types::SourceId::new("wyy"),
                title: format!("t{i}"),
                singer: String::new(),
                album: String::new(),
                pic_url: String::new(),
                duration: 0.0,
                recording: Default::default(), music_id: None,
                start_ms: None,
                end_ms: None,
            })
            .collect();
        Queue {
            tracks,
            index: Some(0),
            ..Default::default()
        }
    }

    #[test]
    fn list_loop_auto_wraps() {
        let mut q = queue_of(3);
        q.index = Some(2);
        assert_eq!(q.next_index(PlayMode::ListLoop, true), Some(0));
        // 非末尾：正常前进一首
        q.index = Some(0);
        assert_eq!(q.next_index(PlayMode::ListLoop, true), Some(1));
    }

    #[test]
    fn deduplicate_keeps_playing_occurrence_source_and_cue_boundaries() {
        let mut q = queue_of(3);
        let current = q.tracks[1].clone();
        let mut other_source = current.clone();
        other_source.platform = crate::provider::types::SourceId::new("qq");
        let mut cue = current.clone();
        cue.start_ms = Some(1000);
        cue.end_ms = Some(2000);
        q.tracks = vec![current.clone(), q.tracks[0].clone(), current.clone(),
                        current.clone(), other_source, cue, q.tracks[2].clone()];
        q.index = Some(2);
        let revision = q.revision();
        assert_eq!(q.deduplicate(), 2);
        assert_eq!(q.index, Some(1));
        assert_eq!(q.current().unwrap().id, current.id);
        assert_eq!(q.tracks.len(), 5);
        assert_eq!(q.tracks[2].platform.as_str(), "qq");
        assert_eq!(q.tracks[3].start_ms, Some(1000));
        assert!(q.revision() > revision);
        let revision = q.revision();
        assert_eq!(q.deduplicate(), 0);
        assert_eq!(q.revision(), revision);
    }

    #[test]
    fn deduplicate_preserves_explicit_next_even_when_its_duplicate_was_earlier() {
        let mut q = queue_of(3);
        q.index = Some(1);
        let next = q.tracks[0].clone();
        q.insert_next(next.clone());
        assert_eq!(q.deduplicate(), 1);
        assert_eq!(q.index, Some(0));
        assert_eq!(q.pinned_next_index(), Some(1));
        assert_eq!(q.tracks[1].id, next.id);
        assert_eq!(q.next_index(PlayMode::Random, true), Some(1));
    }

    #[test]
    fn one_loop_auto_replays_manual_advances() {
        let mut q = queue_of(3);
        q.index = Some(1);
        assert_eq!(q.next_index(PlayMode::OneLoop, true), Some(1));
        assert_eq!(q.next_index(PlayMode::OneLoop, false), Some(2));
    }

    #[test]
    fn manual_next_wraps_at_end() {
        let mut q = queue_of(3);
        q.index = Some(2);
        assert_eq!(q.next_index(PlayMode::ListLoop, false), Some(0));
    }

    #[test]
    fn manual_previous_wraps_to_end() {
        let mut q = queue_of(3);
        q.index = Some(0);
        assert_eq!(q.previous_index(PlayMode::ListLoop), Some(2));
        q.index = Some(1);
        assert_eq!(q.previous_index(PlayMode::ListLoop), Some(0));
    }

    #[test]
    fn random_picks_different_track() {
        let mut q = queue_of(5);
        q.index = Some(2);
        for _ in 0..20 {
            let n = q.next_index(PlayMode::Random, true).unwrap();
            assert_ne!(n, 2);
            let p = q.previous_index(PlayMode::Random).unwrap();
            assert_ne!(p, 2);
        }
    }

    #[test]
    fn single_track_queue_always_replays() {
        let q = queue_of(1);
        assert_eq!(q.next_index(PlayMode::ListLoop, true), Some(0));
        assert_eq!(q.previous_index(PlayMode::ListLoop), Some(0));
    }

    #[test]
    fn empty_queue_and_unset_index_return_none() {
        let q = Queue::default();
        assert_eq!(q.next_index(PlayMode::ListLoop, true), None);
        assert_eq!(q.previous_index(PlayMode::ListLoop), None);
        let mut q = queue_of(3);
        q.index = None;
        assert_eq!(q.next_index(PlayMode::ListLoop, true), None);
    }

    #[test]
    fn set_clamps_index() {
        let mut q = queue_of(3);
        q.set(q.tracks.clone(), 99);
        assert_eq!(q.index, Some(2));
    }

    // ---------- 跳过屏蔽曲目 ----------

    /// 按 title 是否被判为「不想要的」屏蔽（测试用的 matcher 替身）。
    fn skip_titled(banned: &'static [&'static str]) -> impl Fn(&Track) -> bool {
        move |t: &Track| banned.contains(&t.title.as_str())
    }

    #[test]
    fn skipping_next_scans_past_disliked_tracks() {
        let q = queue_of(5);
        let skip = skip_titled(&["t1", "t2"]);
        // 从 0 出发：跳过 1、2，落在 3
        assert_eq!(q.next_index_skipping(PlayMode::ListLoop, true, &skip), Some(3));
    }

    #[test]
    fn skipping_next_wraps_around_in_list_loop() {
        let mut q = queue_of(4);
        q.index = Some(3);
        let skip = skip_titled(&["t0"]);
        // 末尾 → 回绕到 0 但 0 被屏蔽 → 继续到 1
        assert_eq!(q.next_index_skipping(PlayMode::ListLoop, true, &skip), Some(1));
    }

    #[test]
    fn skipping_next_wraps_past_a_disliked_tail() {
        let mut q = queue_of(3);
        q.index = Some(1);
        let skip = skip_titled(&["t2"]);
        // 末尾那首被屏蔽 → 绕回开头继续找（列表循环不该因为屏蔽就停下）
        assert_eq!(q.next_index_skipping(PlayMode::ListLoop, true, &skip), Some(0));
    }

    #[test]
    fn skipping_next_keeps_one_loop_on_the_same_track() {
        let mut q = queue_of(3);
        q.index = Some(1);
        let skip = skip_titled(&["t1"]);
        // OneLoop 自然播完的语义就是「反复播这首」，绕开等于取消循环
        assert_eq!(q.next_index_skipping(PlayMode::OneLoop, true, &skip), Some(1));
    }

    #[test]
    fn skipping_next_in_random_never_picks_a_disliked_one() {
        let q = queue_of(6);
        let skip = skip_titled(&["t1", "t2", "t3", "t4", "t5"]);
        // 只剩当前这首能播：非 OneLoop 的 Random 不许绕回（他会 Infinite Loop）
        for _ in 0..30 {
            assert!(q.next_index_skipping(PlayMode::Random, true, &skip).is_none());
        }
        let skip = skip_titled(&["t1", "t2"]);
        for _ in 0..30 {
            let pick = q.next_index_skipping(PlayMode::Random, true, &skip).unwrap();
            assert!(pick != 0 && !banned_in(&q.tracks[pick].title, &["t1", "t2"]));
        }
    }

    #[test]
    fn skipping_next_returns_current_when_nothing_else_is_playable() {
        let mut q = queue_of(3);
        q.index = Some(0);
        let skip = skip_titled(&["t1", "t2"]);
        // 手动「下一首」：扫一圈只剩当前这首，也得让它按了有反应
        assert_eq!(q.next_index_skipping(PlayMode::ListLoop, false, &skip), Some(0));
    }

    #[test]
    fn skipping_next_without_any_rule_equals_plain_next() {
        let mut q = queue_of(4);
        q.index = Some(1);
        let never = |_: &Track| false;
        assert_eq!(
            q.next_index_skipping(PlayMode::ListLoop, true, never),
            q.next_index(PlayMode::ListLoop, true)
        );
    }

    fn banned_in(title: &str, list: &[&str]) -> bool {
        list.contains(&title)
    }

    // ---------- 队列编辑 ----------

    fn track_of(id: &str) -> Track {
        Track {
            id: id.to_string(),
            platform: crate::provider::types::SourceId::new("wyy"),
            title: id.to_string(),
            singer: String::new(),
            album: String::new(),
            pic_url: String::new(),
            duration: 0.0,
            recording: Default::default(), music_id: None,
            start_ms: None,
            end_ms: None,
        }
    }

    fn ids(q: &Queue) -> Vec<String> {
        q.tracks.iter().map(|t| t.id.clone()).collect()
    }

    #[test]
    fn insert_next_goes_right_after_current() {
        let mut q = queue_of(3);
        q.index = Some(1);
        q.insert_next(track_of("x"));
        assert_eq!(ids(&q), vec!["0", "1", "x", "2"]);
        assert_eq!(q.index, Some(1), "当前曲目下标不变");

        // 队列为空 / 未定位 → 退化为追加
        let mut empty = Queue::default();
        empty.insert_next(track_of("a"));
        assert_eq!(ids(&empty), vec!["a"]);
    }

    #[test]
    fn append_keeps_playback_position() {
        let mut q = queue_of(2);
        q.index = Some(0);
        q.append(vec![track_of("a"), track_of("b")]);
        assert_eq!(ids(&q), vec!["0", "1", "a", "b"]);
        assert_eq!(q.index, Some(0));
    }

    #[test]
    fn remove_before_current_shifts_index() {
        let mut q = queue_of(4);
        q.index = Some(2);
        let removed = q.remove_at(0).expect("移除成功");
        assert_eq!(removed.id, "0");
        assert_eq!(ids(&q), vec!["1", "2", "3"]);
        assert_eq!(q.index, Some(1), "当前曲目前移一位");
    }

    #[test]
    fn removing_playing_first_advances_to_its_original_successor_once() {
        let mut q = queue_of(3);
        q.remove_at(0);
        let next = q.next_index(PlayMode::ListLoop, true).expect("还有下一首");
        assert_eq!(q.tracks[next].id, "1", "删除正在播的 0 后不能跳过 1");
        q.commit_index(next);
        let following = q.next_index(PlayMode::ListLoop, true).expect("继续推进");
        assert_eq!(q.tracks[following].id, "2", "后继只消费一次");
    }

    #[test]
    fn removing_playing_tail_wraps_to_the_first_successor() {
        let mut q = queue_of(3);
        q.index = Some(2);
        q.remove_at(2);
        assert_eq!(ids(&q), vec!["0", "1"]);
        assert_eq!(q.index, Some(0), "已删末尾的后继是列表开头，不是上一首");
        assert_eq!(q.next_index(PlayMode::ListLoop, true), Some(0));
        assert_eq!(q.previous_index(PlayMode::ListLoop), Some(1));
    }

    #[test]
    fn appending_after_removing_playing_tail_fills_the_pending_gap() {
        let mut q = queue_of(3);
        q.commit_index(2);
        q.remove_at(2);
        q.append(vec![queue_of(4).tracks[3].clone()]);
        let next = q.next_index(PlayMode::ListLoop, true).unwrap();
        assert_eq!(q.tracks[next].id, "3");
        q.commit_index(next);
        assert_eq!(q.next_index(PlayMode::ListLoop, true), Some(0));
    }

    #[test]
    fn play_next_pin_survives_removal_and_can_be_replaced_at_the_gap() {
        let mut q = queue_of(3);
        q.insert_next(queue_of(5).tracks[3].clone());
        q.remove_at(0);
        let next = q.next_index(PlayMode::Random, true).unwrap();
        assert_eq!(q.tracks[next].id, "3");
        q.insert_next(queue_of(5).tracks[4].clone());
        let next = q.next_index(PlayMode::OneLoop, true).unwrap();
        assert_eq!(q.tracks[next].id, "4");
        q.commit_index(next);
        assert_eq!(q.pinned_next_index(), None);
    }

    #[test]
    fn a_removed_current_does_not_exempt_its_successor_from_dislikes() {
        let mut q = queue_of(3);
        q.remove_at(0);
        let next = q
            .next_index_skipping(PlayMode::OneLoop, true, |track| track.id == "1")
            .unwrap();
        assert_eq!(q.tracks[next].id, "2");
        assert_eq!(q.next_index_skipping(PlayMode::ListLoop, true, |_| true), None);
        assert_eq!(q.next_index_skipping(PlayMode::Random, true, |_| true), None);
        q.remove_at(1);
        assert_eq!(q.next_index_skipping(PlayMode::OneLoop, true, |_| true), None);
    }

    #[test]
    fn editing_after_removal_keeps_the_gap_not_a_fake_playing_track() {
        let mut q = queue_of(4);
        q.commit_index(1);
        q.remove_at(1);
        q.move_item(2, 1);
        let next = q.next_index(PlayMode::ListLoop, true).unwrap();
        assert_eq!(q.tracks[next].id, "3");
        assert_eq!(q.clear_after_current(), 2);
        assert_eq!(ids(&q), vec!["0"]);
        q.set(queue_of(3).tracks, 0);
        assert_eq!(q.next_index(PlayMode::ListLoop, true), Some(1));
    }

    #[test]
    fn remove_everything_clears_index() {
        let mut q = queue_of(2);
        q.index = Some(1);
        q.remove_at(0);
        q.remove_at(0);
        assert!(q.is_empty());
        assert_eq!(q.index, None);
        assert!(q.remove_at(0).is_none(), "越界移除返回 None");
    }

    #[test]
    fn remove_indices_removes_all_at_once() {
        let mut q = queue_of(5);
        q.index = Some(1);
        // 乱序 + 含越界 + 含重复，都应收敛
        let removed = q.remove_indices(&[4, 0, 9, 2, 2]);
        assert_eq!(removed, 3);
        assert_eq!(ids(&q), vec!["1", "3"]);
        assert_eq!(q.index, Some(0), "当前曲目前移到新位置");
    }

    #[test]
    fn remove_indices_can_remove_current() {
        let mut q = queue_of(4);
        q.index = Some(2);
        q.remove_indices(&[2]);
        // 移除当前曲目：下标落到原位置的下一首（移除后同一槽位）
        assert_eq!(ids(&q), vec!["0", "1", "3"]);
        assert_eq!(q.index, Some(2));
    }

    #[test]
    fn move_item_carries_current_and_shifts_others() {
        let mut q = queue_of(4); // 0 1 2 3
        q.index = Some(2);
        // 把 0 拖到最后：2 变成 1
        assert!(q.move_item(0, 3));
        assert_eq!(ids(&q), vec!["1", "2", "3", "0"]);
        assert_eq!(q.index, Some(1));

        // 拖动当前曲目本身：下标跟着走
        let mut q2 = queue_of(3);
        q2.index = Some(0);
        assert!(q2.move_item(0, 2));
        assert_eq!(ids(&q2), vec!["1", "2", "0"]);
        assert_eq!(q2.index, Some(2));

        // 非法移动
        let mut q3 = queue_of(2);
        assert!(!q3.move_item(0, 0));
        assert!(!q3.move_item(5, 0));
    }

    #[test]
    fn clear_after_current_keeps_prefix() {
        let mut q = queue_of(5);
        q.index = Some(1);
        assert_eq!(q.clear_after_current(), 3);
        assert_eq!(ids(&q), vec!["0", "1"]);
        assert_eq!(q.index, Some(1));
        // 已在末尾 → 不移除
        assert_eq!(q.clear_after_current(), 0);
    }

    // ---------- 单曲播放（play_track） ----------

    #[test]
    fn append_or_find_appends_new_track_and_keeps_queue() {
        let mut q = queue_of(3); // 0 1 2
        let i = q.append_or_find(track_of("9"));
        // 不替换队列：原有的三首还在，新歌追加到队尾
        assert_eq!(i, Some(3));
        assert_eq!(ids(&q), vec!["0", "1", "2", "9"]);
        // 只找位置，不动当前曲目（置 index 是调用方的事）
        assert_eq!(q.index, Some(0));
    }

    #[test]
    fn append_or_find_reuses_existing_position() {
        let mut q = queue_of(3);
        assert_eq!(q.append_or_find(track_of("1")), Some(1));
        // 已有 → 不重复入队
        assert_eq!(ids(&q), vec!["0", "1", "2"]);
    }

    #[test]
    fn append_or_find_dedupes_by_id_and_platform() {
        // 同 id 不同平台是两首歌：不能互相顶掉
        let mut q = Queue {
            tracks: vec![track_of("7")],
            index: Some(0),
            ..Default::default()
        };
        let mut other = track_of("7");
        other.platform = crate::provider::types::SourceId::new("kw");
        assert_eq!(q.append_or_find(other), Some(1));
        assert_eq!(ids(&q), vec!["7", "7"]);
        assert_eq!(q.len(), 2);
    }

    // ---------- 「下一首播放」的一次性 pin（随机 / 单曲循环优先） ----------

    #[test]
    fn play_next_wins_over_random_mode() {
        let mut q = queue_of(3);
        q.insert_next(track_of("x"));
        for mode in [PlayMode::ListLoop, PlayMode::OneLoop, PlayMode::Random] {
            assert_eq!(
                q.next_index(mode, true),
                Some(1),
                "插进来的那首必须下一跳播（自动推进，{mode:?}）"
            );
            assert_eq!(
                q.next_index(mode, false),
                Some(1),
                "手动 next 同样先播它（{mode:?}）"
            );
        }
        assert_eq!(ids(&q), vec!["0", "x", "1", "2"]);
    }

    #[test]
    fn play_next_pin_is_one_shot() {
        let mut q = queue_of(3);
        q.insert_next(track_of("x"));
        // 模拟已经播到它：此后不再钉死，随机继续按随机走
        q.commit_index(1);
        assert!(
            q.pinned_next_index().is_none(),
            "播过即失效，不能把后面的 next 都钉在这首上"
        );
        // 再点「上一首」回到 0 也不该复活（否则下一跳又被拽回这首）
        q.commit_index(0);
        assert!(q.pinned_next_index().is_none(), "消费过的 pin 不能复活");
    }

    #[test]
    fn play_next_pin_follows_adjacency() {
        // 只挪动别的行：pin 仍紧跟当前曲目，继续生效
        let mut q = queue_of(4);
        q.insert_next(track_of("x"));
        assert_eq!(q.pinned_next_index(), Some(1));
        assert!(q.move_item(2, 3), "把后面一首拖到队尾");
        assert_eq!(q.pinned_next_index(), Some(1), "pin 没被这次拖动影响");
        assert_eq!(q.next_index(PlayMode::Random, true), Some(1));

        // 把 pin 那首自己拖走：它不再是「下一首」，pin 失效（不留一个指向别人的下标）
        let mut q = queue_of(3);
        q.insert_next(track_of("x"));
        assert!(q.move_item(1, 2), "把「下一首」那首拖到后面");
        assert!(
            q.pinned_next_index().is_none(),
            "用户亲手把它挪走了，就不再强制下一跳播它"
        );
    }

    #[test]
    fn play_next_pin_dropped_when_track_removed() {
        let mut q = queue_of(3);
        q.insert_next(track_of("x"));
        assert!(q.remove_at(1).is_some());
        assert!(
            q.pinned_next_index().is_none(),
            "被移除的那首不能留下一个指向别人的 pin"
        );
    }

    #[test]
    fn play_next_pin_dropped_when_current_moves_elsewhere() {
        let mut q = queue_of(4);
        q.insert_next(track_of("x"));
        // 用户直接点了另一首：原来的「下一首」不再紧跟当前曲目
        q.index = Some(2);
        assert!(q.pinned_next_index().is_none());
    }

    #[test]
    fn play_next_pin_survives_append_and_clear_after_drops_it() {
        let mut q = queue_of(3);
        q.insert_next(track_of("x"));
        q.append(vec![track_of("y")]);
        assert_eq!(
            q.next_index(PlayMode::Random, true),
            Some(1),
            "队尾追加不影响「下一首」"
        );
        assert_eq!(q.clear_after_current(), 4, "清空后续会连 pin 一起清掉");
        assert!(q.pinned_next_index().is_none());
    }

    #[test]
    fn play_next_does_not_override_dislike_skip() {
        let mut q = queue_of(3);
        q.insert_next(track_of("x"));
        // 插进来的恰好是屏蔽项：屏蔽优先，随机重掷到别人
        let pick = q
            .next_index_skipping(PlayMode::Random, true, |t| t.id == "x")
            .unwrap();
        assert_ne!(pick, 1);
    }

    #[test]
    fn play_next_on_empty_queue_just_appends_without_pin() {
        let mut q = Queue::default();
        q.insert_next(track_of("a"));
        assert_eq!(ids(&q), vec!["a"]);
        assert!(
            q.pinned_next_index().is_none(),
            "没有当前曲目时谈不上「下一首」"
        );
    }

    #[test]
    fn append_or_find_on_empty_queue_starts_at_zero() {
        let mut q = Queue {
            tracks: Vec::new(),
            index: None,
            ..Default::default()
        };
        assert_eq!(q.append_or_find(track_of("a")), Some(0));
        assert_eq!(ids(&q), vec!["a"]);
    }

    #[test]
    fn matching_queue_release_fails_closed_at_js_revision_limit() {
        let mut q = queue_of(3);
        q.insert_next(track_of("pinned"));
        // Boundary fixture only; all operations and observations use the public Queue seam.
        q.revision = 9_007_199_254_740_990;
        let tracks = serde_json::to_value(&q.tracks).unwrap();
        let released = q.release_if_current(9_007_199_254_740_990);
        assert!(released.applied);
        assert_eq!(released.queue_revision, 9_007_199_254_740_991);
        for expected in [9_007_199_254_740_991, 9_007_199_254_740_992, u64::MAX] {
            let rejected = q.release_if_current(expected);
            assert!(!rejected.applied);
            assert_eq!(rejected.queue_revision, 9_007_199_254_740_991);
        }
        assert!(!q.append_if_current(vec![track_of("late")], 9_007_199_254_740_990).applied);
        assert_eq!(q.revision(), 9_007_199_254_740_991);
        assert_eq!(serde_json::to_value(&q.tracks).unwrap(), tracks);
        assert_eq!(q.index, Some(0));
        assert_eq!(q.pinned_next_index(), Some(1));
        assert_eq!(q.next_index(PlayMode::Random, true), Some(1));
    }
}
