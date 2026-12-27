//! 将 Symphonia 的音频包转换为 Rodio 的交错 f32 样本流。
//! 本地文件、HTTP Range、直播和离线分析共用相同的解码与定位逻辑。

use std::io::Seek;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use rodio::source::SeekError;
use rodio::{ChannelCount, SampleRate, Source};
use symphonia::core::codecs::audio::well_known::{CODEC_ID_AAC, CODEC_ID_MP3, CODEC_ID_OPUS};
use symphonia::core::codecs::audio::{AudioDecoder, AudioDecoderOptions};
use symphonia::core::codecs::registry::CodecRegistry;
use symphonia::core::errors::{Error, Result, SeekErrorKind};
use symphonia::core::formats::probe::{Hint, Probe};
use symphonia::core::formats::well_known::{
    FORMAT_ID_ADTS, FORMAT_ID_ISOMP4, FORMAT_ID_MKV, FORMAT_ID_OGG,
};
use symphonia::core::formats::{FormatId, FormatReader, SeekMode, SeekTo, Track, TrackType};
use symphonia::core::io::{MediaSource, MediaSourceStream};
use symphonia::core::units::{Duration as Ticks, Time, TimeBase, Timestamp};
use symphonia::default::{formats, get_probe, meta, register_enabled_codecs};
use symphonia_adapter_libopus::OpusDecoder;

static CODECS: LazyLock<CodecRegistry> = LazyLock::new(|| {
    let mut codecs = CodecRegistry::new();
    register_enabled_codecs(&mut codecs);
    codecs.register_audio_decoder::<OpusDecoder>();
    codecs
});

/// 跳过文件尾的 APE / ID3v1 探测，避免首播时先下载尾部，再重新请求文件头。
/// 保留文件头的 ID3v2 和全部容器，容器自身仍可按需定位（例如 MP4 的 moov）。
static STREAM_PROBE: LazyLock<Probe> = LazyLock::new(|| {
    let mut probe = Probe::new();
    probe.register_format::<formats::AdtsReader<'_>>();
    probe.register_format::<formats::CafReader<'_>>();
    probe.register_format::<formats::FlacReader<'_>>();
    probe.register_format::<formats::IsoMp4Reader<'_>>();
    probe.register_format::<formats::MpaReader<'_>>();
    probe.register_format::<formats::AiffReader<'_>>();
    probe.register_format::<formats::WavReader<'_>>();
    probe.register_format::<formats::OggReader<'_>>();
    probe.register_format::<formats::MkvReader<'_>>();
    probe.register_metadata::<meta::Id3v2Reader<'_>>();
    probe
});

// Ogg Opus 的颗粒位置以 48 kHz 计数并包含 pre-skip。其他容器自行处理编码延迟。
fn ogg_opus_delay(format: FormatId, track: &Track) -> Option<Ticks> {
    let audio = track.codec_params.as_ref()?.audio()?;
    (format == FORMAT_ID_OGG && audio.codec == CODEC_ID_OPUS)
        .then(|| Ticks::from(track.delay.unwrap_or_default()))
}

fn duration_from_ticks(base: TimeBase, ticks: Ticks) -> Option<Duration> {
    let time = base.calc_duration(ticks)?;
    let (seconds, nanos) = time.parts();
    let duration = Duration::new(seconds.try_into().ok()?, nanos);
    (!duration.is_zero()).then_some(duration)
}

pub(crate) fn track_duration(format: &dyn FormatReader, track: &Track) -> Option<Duration> {
    let audio = track.codec_params.as_ref()?.audio()?;
    let container = format.format_info().format;
    let delay = ogg_opus_delay(container, track).unwrap_or_default();
    if let Some((base, duration)) = track.time_base.zip(track.duration)
        && let Some(duration) = duration_from_ticks(base, duration.saturating_sub(delay))
    {
        return Some(duration);
    }
    // Matroska 通常只在 Segment 中给出时长，时间基与音轨可能不同。
    if container == FORMAT_ID_MKV {
        let info = format.media_info();
        if let Some((base, ticks)) = info.time_base.zip(info.duration) {
            return duration_from_ticks(base, ticks);
        }
    }
    let frames = track.num_frames?.checked_sub(delay.get()).filter(|&n| n > 0)?;
    let rate = audio.sample_rate.filter(|&n| n > 0)?;
    Duration::try_from_secs_f64(frames as f64 / f64::from(rate)).ok()
}

// ADTS 没有时长字段，短 VBR 音频的码率估算偏差尤其大。小文件只统计包时长，
// 无需解码。网络、直播和较大的文件保留流式探测，避免为了时长读取整首歌。
pub(crate) fn short_adts_duration(
    format: &mut dyn FormatReader,
    local_bytes: impl FnOnce() -> Option<u64>,
) -> Result<Option<Duration>> {
    const MAX_BYTES: u64 = 256 * 1024;
    if format.format_info().format != FORMAT_ID_ADTS
        || !matches!(local_bytes(), Some(1..=MAX_BYTES))
    {
        return Ok(None);
    }
    let Some(track) = format.tracks().first() else { return Ok(None) };
    let Some(base) = track.time_base else { return Ok(None) };
    let track_id = track.id;
    let mut ticks = Ticks::ZERO;
    let complete = loop {
        match format.next_packet() {
            Ok(Some(packet)) => ticks = ticks.saturating_add(packet.dur),
            Ok(None) => break true,
            Err(_) => break false,
        }
    };
    format.seek(SeekMode::Accurate, SeekTo::Timestamp { ts: Timestamp::ZERO, track_id })?;
    Ok(if complete { duration_from_ticks(base, ticks) } else { None })
}

struct AudioTrack {
    id: u32,
    decoder: Box<dyn AudioDecoder>,
    time_base: Option<TimeBase>,
    duration: Option<Duration>,
    opus_delay: Option<Ticks>,
}

impl AudioTrack {
    fn select(format: &dyn FormatReader) -> Result<Self> {
        let preferred = format.default_track(TrackType::Audio);
        let tracks = preferred.into_iter().chain(
            format.tracks().iter().filter(|t| preferred.is_none_or(|p| p.id != t.id)),
        );
        for track in tracks {
            let Some(params) = track.codec_params.as_ref().and_then(|p| p.audio()) else {
                continue;
            };
            let container = format.format_info().format;
            let opus_delay = ogg_opus_delay(container, track);
            // 适配器只在第一次解码时应用 OpusHead.pre_skip。改按包时间戳裁剪，
            // 确保跳回开头、预跳过跨越多个包时，也只扣除一次。
            let opus_params = opus_delay.map(|_| {
                let mut params = params.clone();
                params.extra_data = None;
                params
            });
            let params = opus_params.as_ref().unwrap_or(params);
            match CODECS.make_audio_decoder(params, &AudioDecoderOptions::default()) {
                Ok(decoder) => {
                    return Ok(Self {
                        id: track.id,
                        decoder,
                        time_base: track.time_base,
                        duration: track_duration(format, track),
                        opus_delay,
                    });
                }
                Err(Error::Unsupported(_)) => continue,
                Err(error) => return Err(error),
            }
        }
        Err(Error::Unsupported("没有可解码的音轨"))
    }
}

pub struct Decoder {
    // into_inner() 会消耗旧容器。仅在耗尽后重新探测时暂时取走。
    format: Option<Box<dyn FormatReader>>,
    probe: &'static Probe,
    seekable: bool,
    track: AudioTrack,
    channels: ChannelCount,
    rate: SampleRate,
    samples: Vec<f32>,
    offset: usize,
    ended: bool,
}

impl Decoder {
    pub fn new(source: impl MediaSource + 'static) -> Result<Self> {
        let size = source.byte_len();
        Self::open(source, get_probe(), size)
    }

    pub(super) fn online(source: impl MediaSource + 'static) -> Result<Self> {
        Self::open(source, &STREAM_PROBE, None)
    }

    fn open(
        source: impl MediaSource + 'static,
        probe: &'static Probe,
        local_bytes: Option<u64>,
    ) -> Result<Self> {
        let seekable = source.is_seekable();
        let stream = MediaSourceStream::new(Box::new(source), Default::default());
        let mut format = probe.probe(&Hint::new(), stream, Default::default(), Default::default())?;
        let mut track = AudioTrack::select(&*format)?;
        if seekable && let Some(duration) = short_adts_duration(&mut *format, || local_bytes)? {
            track.duration = Some(duration);
        }
        let mut decoder = Self {
            format: Some(format),
            probe,
            seekable,
            track,
            channels: ChannelCount::MIN,
            rate: SampleRate::MIN,
            samples: Vec::new(),
            offset: 0,
            ended: false,
        };
        // AAC 等格式要解出首包才能确定实际声道布局。空文件在加载阶段即报错。
        decoder.fill()?.ok_or(Error::DecodeError("没有有效音频帧"))?;
        Ok(decoder)
    }

    // Symphonia 0.6.1 在读完 MP4 / Matroska 后释放当前 atom 或 Segment。
    // 这时仅 seek 不能恢复容器状态。复用原始文件或 Range 流，重建索引再定位。
    fn reopen_after_end(&mut self) -> Result<()> {
        let format = self.format.take().ok_or(Error::SeekError(SeekErrorKind::Unseekable))?;
        let mut stream = format.into_inner();
        stream.rewind()?;
        let format = self.probe.probe(&Hint::new(), stream, Default::default(), Default::default())?;
        self.track = AudioTrack::select(&*format)?;
        self.format = Some(format);
        Ok(())
    }

    /// 只保留当前包的 PCM，复用缓冲区。返回去掉编码器前置延迟后的首帧时间戳。
    fn fill(&mut self) -> Result<Option<Timestamp>> {
        self.samples.clear();
        self.offset = 0;
        let Some(format) = self.format.as_deref_mut() else { return Ok(None) };
        loop {
            let mut packet = match format.next_packet() {
                Ok(Some(packet)) => packet,
                Ok(None) => return Ok(None),
                Err(Error::ResetRequired) => {
                    // 串接的 Ogg 流允许换轨、变采样率或声道数。
                    self.track = AudioTrack::select(format)?;
                    continue;
                }
                Err(error) => return Err(error),
            };
            format.metadata().skip_to_latest();
            if packet.track_id != self.track.id {
                continue;
            }
            if let Some(delay) = self.track.opus_delay {
                let start = packet.pts.saturating_add(packet.trim_start);
                let first = Timestamp::ZERO.saturating_add(delay);
                let trim = first.duration_from(start).unwrap_or_default().min(packet.dur);
                packet.trim_start = packet.trim_start.saturating_add(trim);
                packet.dur = packet.dur.saturating_sub(trim);
            }
            let decoded = match self.track.decoder.decode(&packet) {
                Ok(buffer) if buffer.frames() > 0 => buffer,
                Ok(_) | Err(Error::DecodeError(_) | Error::IoError(_)) => continue,
                Err(error) => return Err(error),
            };
            let spec = decoded.spec();
            self.channels = u16::try_from(spec.channels().count()).ok()
                .and_then(ChannelCount::new).ok_or(Error::DecodeError("声道数异常"))?;
            self.rate = SampleRate::new(spec.rate()).ok_or(Error::DecodeError("采样率异常"))?;
            decoded.copy_to_vec_interleaved(&mut self.samples);
            // AAC-LC 总是解出完整的 1024 帧，但 MP4 的最后一个包可以更短。
            // 仅当一个时间刻度等于一帧时裁剪，避免对低精度时间基逐包舍入。
            if format.format_info().format == FORMAT_ID_ISOMP4
                && self.track.decoder.codec_params().codec == CODEC_ID_AAC
                && self.track.time_base == Some(TimeBase::from_recip(self.rate))
                && let Ok(frames) = usize::try_from(packet.dur.get())
                && frames > 0
            {
                self.samples.truncate(frames.saturating_mul(usize::from(self.channels.get())));
            }
            return Ok(Some(packet.pts.saturating_add(packet.trim_start)));
        }
    }

    fn seek(&mut self, time: Time, base: TimeBase) -> Result<()> {
        let channel = self.offset % usize::from(self.channels.get());
        let reopen = self.ended && self.seekable && self.format.as_ref().is_some_and(|f| {
            matches!(f.format_info().format, FORMAT_ID_ISOMP4 | FORMAT_ID_MKV)
        });
        if reopen {
            self.reopen_after_end()?;
        }
        let format = self.format.as_deref_mut().ok_or(Error::SeekError(SeekErrorKind::Unseekable))?;
        // 拖动后先恢复前帧的重叠数据和 MP3 比特储存池，避免目标开头短暂静音。
        // Ogg Opus 按 RFC 7845 §4.6 预解码 80ms，时间轴还需计入 pre-skip。
        let preroll = if self.track.opus_delay.is_some() {
            3_840
        } else if self.seekable && base == TimeBase::from_recip(self.rate) {
            match self.track.decoder.codec_params().codec {
                CODEC_ID_AAC => 2 * 1_024,
                CODEC_ID_MP3 => 4 * 1_152,
                _ => 0,
            }
        } else {
            0
        };
        let required = base.calc_timestamp(time)
            .and_then(|ts| ts.checked_add(self.track.opus_delay.unwrap_or_default()))
            .ok_or(Error::SeekError(SeekErrorKind::OutOfRange))?;
        let ts = required.saturating_sub(Ticks::new(preroll)).max(Timestamp::ZERO);
        format.seek(SeekMode::Accurate, SeekTo::Timestamp { ts, track_id: self.track.id })?;
        if !reopen {
            let params = self.track.decoder.codec_params();
            // Symphonia 0.6.1 的 AAC reset 只清空重叠帧，保留了感知噪声替代
            // (PNS) 的随机序列。仅从头重播时重建解码器，与首次播放逐样本一致。
            if time == Time::ZERO && params.codec == CODEC_ID_AAC {
                self.track.decoder = CODECS.make_audio_decoder(params, &AudioDecoderOptions::default())?;
            } else {
                self.track.decoder.reset();
            }
        }
        self.ended = false;
        // 容器可能退回关键帧。按实际包时间戳跳到目标帧，避免将坏包或
        // 已被 gapless 裁掉的帧重复计入偏移，并保持原来的左右声道顺序。
        while let Some(start) = self.fill()? {
            let ticks = required.duration_from(start).unwrap_or_default().get();
            let frames = u128::from(ticks) * u128::from(base.numer.get())
                * u128::from(self.rate.get()) / u128::from(base.denom.get());
            let channels = usize::from(self.channels.get());
            if frames < (self.samples.len() / channels) as u128 {
                self.offset = frames as usize * channels + channel % channels;
                return Ok(());
            }
        }
        self.ended = true;
        Err(Error::SeekError(SeekErrorKind::OutOfRange))
    }
}

impl Iterator for Decoder {
    type Item = f32;

    #[inline]
    fn next(&mut self) -> Option<Self::Item> {
        if self.offset == self.samples.len() {
            if self.ended {
                return None;
            }
            match self.fill() {
                Ok(Some(_)) => {}
                result => {
                    if let Err(error) = result {
                        log::warn!("音频流解码中断: {error}");
                    }
                    self.ended = true;
                    return None;
                }
            }
        }
        let sample = self.samples[self.offset];
        self.offset += 1;
        Some(sample)
    }
}

impl Source for Decoder {
    fn current_span_len(&self) -> Option<usize> {
        Some(self.samples.len())
    }

    fn channels(&self) -> ChannelCount {
        self.channels
    }

    fn sample_rate(&self) -> SampleRate {
        self.rate
    }

    fn total_duration(&self) -> Option<Duration> {
        self.track.duration
    }

    fn try_seek(&mut self, pos: Duration) -> std::result::Result<(), SeekError> {
        let Some(base) = self.track.time_base else {
            return Err(SeekError::NotSupported { underlying_source: "无时间基的音轨" });
        };
        // ADTS 只有基于码率的时长估计，VBR 文件的实际尾部可能仍有音频。
        if self.track.duration.is_some_and(|end| pos >= end)
            && self.format.as_ref().is_some_and(|f| f.format_info().format != FORMAT_ID_ADTS)
        {
            self.samples.clear();
            self.offset = 0;
            self.ended = true;
            return Ok(());
        }
        let time = Time::try_from_nanos_u128(pos.as_nanos())
            .ok_or_else(|| SeekError::Other(Arc::new(Error::SeekError(SeekErrorKind::OutOfRange))))?;
        self.seek(time, base).map_err(|error| SeekError::Other(Arc::new(error)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{self, Cursor, Read, SeekFrom};

    #[test]
    fn short_vbr_adts_counts_frames_and_rewinds_without_decoding() {
        // 48 kHz AAC-LC，交替使用 8、9 字节的 ADTS 帧，载荷只用于定位。
        let mut data = Vec::<u8>::new();
        for _ in 0..12 {
            data.extend([0xff, 0xf1, 0x4c, 0x40, 0x01, 0x1f, 0xfc, 0]);
            data.extend([0xff, 0xf1, 0x4c, 0x40, 0x01, 0x3f, 0xfc, 0, 0]);
        }
        let size = data.len() as u64;
        let stream = MediaSourceStream::new(Box::new(Cursor::new(data)), Default::default());
        let mut format = get_probe().probe(&Hint::new(), stream, Default::default(), Default::default()).unwrap();
        assert_eq!(short_adts_duration(&mut *format, || None).unwrap(), None);
        assert_eq!(short_adts_duration(&mut *format, || Some(size)).unwrap(), Some(Duration::from_millis(512)));
        assert_eq!(format.next_packet().unwrap().unwrap().pts, Timestamp::ZERO);
    }

    #[test]
    fn m4a_supports_seek_and_replay_after_eof() {
        let file = include_bytes!("../../tests/fixtures/playback-speed-mono-32k.m4a");
        let mut decoder = Decoder::new(Cursor::new(file)).unwrap();
        let duration = decoder.total_duration().unwrap();
        let linear: Vec<_> = decoder.by_ref().collect();
        assert_eq!(linear.len(), (duration.as_secs_f64() * 32_000.0).round() as usize);
        decoder.try_seek(Duration::from_secs(4)).unwrap();
        let middle: Vec<_> = decoder.by_ref().take(3200).collect();
        assert_eq!(middle.len(), 3200);
        let error = middle.iter().zip(&linear[4 * 32_000..])
            .map(|(actual, expected)| (actual - expected).abs())
            .sum::<f32>() / middle.len() as f32;
        assert!(error < 0.001, "AAC 定位后波形误差 {error}");
        // 途中和再次到达末尾后回到开头，均应恢复第一次解码的完整波形。
        for _ in 0..2 {
            decoder.try_seek(Duration::ZERO).unwrap();
            assert!(decoder.by_ref().eq(linear.iter().copied()));
        }
    }

    // 3 秒单声道合成样本，三段正弦波各 1 秒（250 / 800 / 500 Hz）。
    // FFmpeg concat 后用 libopus 20 kbps CBR 编码，解码应有 144000 个有效样本。
    #[test]
    fn opus_honors_encoder_delay_on_initial_playback_and_seek() {
        let mut decoder = Decoder::new(Cursor::new(include_bytes!("../../tests/fixtures/tones.opus"))).unwrap();
        assert_eq!(decoder.sample_rate().get(), 48_000);
        assert_eq!(decoder.channels().get(), 1);
        assert_eq!(decoder.total_duration(), Some(Duration::from_secs(3)));
        let linear: Vec<_> = decoder.by_ref().collect();
        assert_eq!(linear.len(), 144_000);
        for (ms, hz) in [(2_400, 500), (1_200, 800), (300, 250), (0, 250)] {
            decoder.try_seek(Duration::from_millis(ms)).unwrap();
            let window: Vec<_> = decoder.by_ref().take(9_600).collect();
            assert_eq!(window.len(), 9_600);
            let cycles = window.windows(2).filter(|s| s[0] < 0.0 && s[1] >= 0.0).count();
            assert!(cycles.abs_diff(hz / 5) <= 2, "{ms}ms: {cycles} cycles");
            let start = ms as usize * 48;
            let error = window.iter().zip(&linear[start..])
                .map(|(sample, expected)| (sample - expected).abs())
                .sum::<f32>() / window.len() as f32;
            assert!(error < 0.015, "{ms}ms: mean absolute error {error}");
        }
        decoder.try_seek(Duration::from_millis(2_990)).unwrap();
        assert_eq!(decoder.count(), 480);
    }

    // 模拟一个支持 Range 但仅已缓存前 64 KiB 的在线源，探针不能先请求文件尾。
    struct CachedPrefix {
        data: Cursor<Vec<u8>>,
        total: u64,
    }

    impl Read for CachedPrefix {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            self.data.read(buf)
        }
    }

    impl Seek for CachedPrefix {
        fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
            let offset = match pos {
                SeekFrom::End(delta) => self.total.checked_add_signed(delta).unwrap(),
                other => self.data.seek(other)?,
            };
            assert!(offset < self.data.get_ref().len() as u64, "预读了未下载的位置 {offset}");
            self.data.set_position(offset);
            Ok(offset)
        }
    }

    impl MediaSource for CachedPrefix {
        fn is_seekable(&self) -> bool { true }
        fn byte_len(&self) -> Option<u64> { Some(self.total) }
    }

    #[test]
    fn online_start_uses_cached_prefix_and_preserves_stereo_after_seek() {
        // PCM16，左右样本互为相反数，跨帧错位和左右声道互换均可检测。
        let data_size = 48_000_u32 * 4 * 60;
        let mut wav = b"RIFF".to_vec();
        wav.extend((data_size + 36).to_le_bytes());
        wav.extend(b"WAVEfmt ");
        wav.extend(16_u32.to_le_bytes());
        wav.extend(1_u16.to_le_bytes());
        wav.extend(2_u16.to_le_bytes());
        wav.extend(48_000_u32.to_le_bytes());
        wav.extend(192_000_u32.to_le_bytes());
        wav.extend(4_u16.to_le_bytes());
        wav.extend(16_u16.to_le_bytes());
        wav.extend(b"data");
        wav.extend(data_size.to_le_bytes());
        for frame in 1_i16..=16_373 {
            wav.extend(frame.to_le_bytes());
            wav.extend((-frame).to_le_bytes());
        }
        let source = CachedPrefix {
            data: Cursor::new(wav),
            total: u64::from(data_size) + 44,
        };
        let mut decoder = Decoder::online(source).unwrap();
        assert_eq!(decoder.channels().get(), 2);
        assert_eq!(decoder.next(), Some(1.0 / 32_768.0));
        decoder.try_seek(Duration::from_millis(200)).unwrap();
        assert_eq!(decoder.next(), Some(-9_601.0 / 32_768.0));
        assert_eq!(decoder.next(), Some(9_602.0 / 32_768.0));
        decoder.try_seek(Duration::ZERO).unwrap();
        assert_eq!(decoder.next(), Some(-1.0 / 32_768.0));
    }
}
