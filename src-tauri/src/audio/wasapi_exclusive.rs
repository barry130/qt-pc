//! 音频输出模式与 Windows WASAPI 独占事件驱动渲染流。
//!
//! - `Shared`（默认）：系统共享混音器模式，与其他应用和平共处；采样率不一致时由内置
//!   64-tap 多相 Kaiser-Bessel Sinc 重采样器统一转换。
//! - `Adaptive`：尽量将系统输出流采样率匹配当前曲目（允许平滑回退共享默认），减少重采样。
//! - `Exclusive`（Windows WASAPI 独占）：绕过 Windows 音频混音器直驱声卡 DAC，支持
//!   原生 24-bit/32-bit/16-bit PCM 与 IEEE Float 输出，配合 TPDF 三角抖动量化；打开
//!   失败时自动回退共享模式，确保不断声。

#[cfg(windows)]
use std::sync::mpsc;

#[cfg(windows)]
use rodio::{ChannelCount, SampleRate, Source};

/// 音频输出模式设置。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum OutputMode {
    #[default]
    Shared,
    Adaptive,
    Exclusive,
}

impl OutputMode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "shared" => Some(Self::Shared),
            "adaptive" => Some(Self::Adaptive),
            "exclusive" => Some(Self::Exclusive),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Shared => "shared",
            Self::Adaptive => "adaptive",
            Self::Exclusive => "exclusive",
        }
    }
}

/// WASAPI 独占端点协商出的硬件采样格式。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExclusiveSampleFormat {
    F32,
    I32,
    /// 32-bit 容器承载高 24 位有效采样（左移 8 位，主流 USB DAC 最常用）。
    I24In32,
    /// 紧凑 3 字节小端 24-bit PCM。
    I24Packed,
    I16,
}

impl ExclusiveSampleFormat {
    #[inline]
    pub const fn bytes_per_sample(self) -> usize {
        match self {
            Self::F32 | Self::I32 | Self::I24In32 => 4,
            Self::I24Packed => 3,
            Self::I16 => 2,
        }
    }

    #[inline]
    pub const fn label(self) -> &'static str {
        match self {
            Self::F32 => "32-bit Float",
            Self::I32 => "32-bit PCM",
            Self::I24In32 => "24-bit (in 32-bit) PCM",
            Self::I24Packed => "24-bit Packed PCM",
            Self::I16 => "16-bit PCM",
        }
    }
}

/// 快速无锁 Xorshift64* 三角概率密度分布（TPDF）抖动发生器。
#[derive(Debug, Clone)]
pub struct TpdfDither {
    state: u64,
}

impl Default for TpdfDither {
    fn default() -> Self {
        Self::new(0x9E37_79B9_7F4A_7C15)
    }
}

impl TpdfDither {
    pub const fn new(seed: u64) -> Self {
        let safe_seed = if seed == 0 {
            0x9E37_79B9_7F4A_7C15
        } else {
            seed
        };
        Self { state: safe_seed }
    }

    #[inline]
    fn next_u64(&mut self) -> u64 {
        let mut value = self.state;
        value ^= value >> 12;
        value ^= value << 25;
        value ^= value >> 27;
        self.state = value;
        value.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }

    #[inline]
    fn next_uniform_centered(&mut self) -> f64 {
        const INV_2_53: f64 = 1.0 / ((1u64 << 53) as f64);
        let bits = self.next_u64() >> 11;
        (bits as f64) * INV_2_53 - 0.5
    }

    /// 返回范围 `[-1.0, 1.0]` 的 1-LSB 三角分布抖动值。
    #[inline]
    pub fn next_tpdf(&mut self) -> f64 {
        self.next_uniform_centered() + self.next_uniform_centered()
    }
}

/// 将单个 `f32` 采样按目标硬件格式执行 TPDF 抖动量化并写入小端字节切片。
///
/// 对精确数字静音（`sample == 0.0` 或非有限值）跳过抖动直接写全 0，保证暂停/静音时绝对 `-∞ dBFS`。
#[inline]
pub fn quantize_sample(
    sample: f32,
    format: ExclusiveSampleFormat,
    dither: &mut TpdfDither,
    out: &mut [u8],
) {
    if !sample.is_finite() || sample == 0.0 {
        out.fill(0);
        return;
    }

    let clamped = f64::from(sample.clamp(-1.0, 1.0));
    match format {
        ExclusiveSampleFormat::F32 => {
            out.copy_from_slice(&(clamped as f32).to_le_bytes());
        }
        ExclusiveSampleFormat::I32 => {
            let scaled = (clamped * 2_147_483_647.0 + dither.next_tpdf())
                .round()
                .clamp(-2_147_483_648.0, 2_147_483_647.0) as i32;
            out.copy_from_slice(&scaled.to_le_bytes());
        }
        ExclusiveSampleFormat::I24In32 => {
            let scaled24 = (clamped * 8_388_607.0 + dither.next_tpdf())
                .round()
                .clamp(-8_388_608.0, 8_388_607.0) as i32;
            let container = scaled24.wrapping_shl(8);
            out.copy_from_slice(&container.to_le_bytes());
        }
        ExclusiveSampleFormat::I24Packed => {
            let scaled24 = (clamped * 8_388_607.0 + dither.next_tpdf())
                .round()
                .clamp(-8_388_608.0, 8_388_607.0) as i32;
            let bytes = scaled24.to_le_bytes();
            out[0] = bytes[0];
            out[1] = bytes[1];
            out[2] = bytes[2];
        }
        ExclusiveSampleFormat::I16 => {
            let scaled16 = (clamped * 32_767.0 + dither.next_tpdf())
                .round()
                .clamp(-32_768.0, 32_767.0) as i16;
            out.copy_from_slice(&scaled16.to_le_bytes());
        }
    }
}

/// 批量将 `f32` 交错样本量化写入目标字节缓冲。
pub fn quantize_samples_into(
    samples: &[f32],
    format: ExclusiveSampleFormat,
    dither: &mut TpdfDither,
    out: &mut [u8],
) {
    let stride = format.bytes_per_sample();
    debug_assert_eq!(out.len(), samples.len() * stride);
    for (sample, chunk) in samples.iter().copied().zip(out.chunks_exact_mut(stride)) {
        quantize_sample(sample, format, dither, chunk);
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use crate::audio::engine::AudioCmd;
    use std::ffi::OsString;
    use std::mem;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;
    use std::slice;
    use std::thread::JoinHandle;
    use windows::Win32::Devices::Properties;
    use windows::Win32::Foundation::{self, HANDLE, PROPERTYKEY};
    use windows::Win32::Media::{Audio, KernelStreaming, Multimedia};
    use windows::Win32::System::Com::{self, StructuredStorage, STGM_READ};
    use windows::Win32::System::Threading;
    use windows::Win32::System::Variant::VT_LPWSTR;
    use windows::Win32::UI::Shell::PropertiesSystem::IPropertyStore;

    /// `HANDLE` 未实现 `Send`，显式封装供主线程触发停止事件。
    struct SendHandle(HANDLE);
    unsafe impl Send for SendHandle {}

    struct EventGuard(HANDLE);
    impl Drop for EventGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = Foundation::CloseHandle(self.0);
            }
        }
    }

    struct ComGuard {
        should_uninit: bool,
    }

    impl ComGuard {
        fn init_mta() -> Self {
            let hr = unsafe { Com::CoInitializeEx(None, Com::COINIT_MULTITHREADED) };
            let should_uninit = hr == Foundation::S_OK || hr == Foundation::S_FALSE;
            Self { should_uninit }
        }
    }

    impl Drop for ComGuard {
        fn drop(&mut self) {
            if self.should_uninit {
                unsafe {
                    Com::CoUninitialize();
                }
            }
        }
    }

    struct WaveFormatExPtr(*mut Audio::WAVEFORMATEX);
    impl Drop for WaveFormatExPtr {
        fn drop(&mut self) {
            unsafe {
                Com::CoTaskMemFree(Some(self.0 as *mut _));
            }
        }
    }

    struct ReadyInfo {
        channels: ChannelCount,
        sample_rate: SampleRate,
        format: ExclusiveSampleFormat,
        stop_event: SendHandle,
    }

    struct ExclusiveSetup {
        audio_client: Audio::IAudioClient,
        render_client: Audio::IAudioRenderClient,
        audio_event: EventGuard,
        stop_event: HANDLE,
        buffer_frames: u32,
        channels: u16,
        sample_rate: u32,
        format: ExclusiveSampleFormat,
    }

    /// Windows WASAPI 独占事件驱动输出流。
    pub struct WasapiExclusiveStream {
        channels: ChannelCount,
        sample_rate: SampleRate,
        format: ExclusiveSampleFormat,
        stop_event: SendHandle,
        source_tx: Option<mpsc::SyncSender<Box<dyn Source + Send>>>,
        worker: Option<JoinHandle<()>>,
    }

    impl WasapiExclusiveStream {
        pub fn open(
            device_name: Option<&str>,
            target_rate: u32,
            error_tx: mpsc::Sender<AudioCmd>,
        ) -> Result<Self, String> {
            let requested_device = device_name.map(str::to_string);
            let (ready_tx, ready_rx) = mpsc::sync_channel::<Result<ReadyInfo, String>>(1);
            let (source_tx, source_rx) = mpsc::sync_channel::<Box<dyn Source + Send>>(1);

            let worker = std::thread::Builder::new()
                .name("qt-wasapi-excl".into())
                .spawn(move || {
                    run_exclusive_thread(
                        requested_device.as_deref(),
                        target_rate,
                        error_tx,
                        ready_tx,
                        source_rx,
                    );
                })
                .map_err(|err| format!("创建 WASAPI 独占渲染线程失败: {err}"))?;

            let ready = match ready_rx.recv() {
                Ok(Ok(info)) => info,
                Ok(Err(err)) => {
                    let _ = worker.join();
                    return Err(err);
                }
                Err(_) => {
                    let _ = worker.join();
                    return Err("WASAPI 独占渲染线程异常提前退出".into());
                }
            };

            Ok(Self {
                channels: ready.channels,
                sample_rate: ready.sample_rate,
                format: ready.format,
                stop_event: ready.stop_event,
                source_tx: Some(source_tx),
                worker: Some(worker),
            })
        }

        pub fn channels(&self) -> ChannelCount {
            self.channels
        }

        pub fn sample_rate(&self) -> SampleRate {
            self.sample_rate
        }

        pub fn sample_format(&self) -> ExclusiveSampleFormat {
            self.format
        }

        /// 将上游实时音频源移交给独占渲染线程并启动硬件时钟。
        pub fn attach_source(&mut self, source: Box<dyn Source + Send>) -> Result<(), String> {
            let Some(tx) = self.source_tx.take() else {
                return Err("WASAPI 独占流已绑定音频源".into());
            };
            tx.send(source)
                .map_err(|_| "WASAPI 独占渲染线程已退出，无法绑定音频源".into())
        }
    }

    impl Drop for WasapiExclusiveStream {
        fn drop(&mut self) {
            self.source_tx.take();
            unsafe {
                let _ = Threading::SetEvent(self.stop_event.0);
            }
            if let Some(worker) = self.worker.take() {
                let _ = worker.join();
            }
            unsafe {
                let _ = Foundation::CloseHandle(self.stop_event.0);
            }
        }
    }

    unsafe fn read_property_string(
        store: &IPropertyStore,
        key: *const PROPERTYKEY,
    ) -> Option<String> {
        let mut value = unsafe { store.GetValue(key) }.ok()?;
        let inner = unsafe { &value.Anonymous.Anonymous };
        if inner.vt != VT_LPWSTR {
            let _ = unsafe { StructuredStorage::PropVariantClear(&mut value) };
            return None;
        }
        // VT_LPWSTR 对应 COM 所有的宽字符串，复制完成后再清理 PROPVARIANT。
        let ptr_utf16 = unsafe { *(&inner.Anonymous as *const _ as *const *const u16) };
        if ptr_utf16.is_null() {
            let _ = unsafe { StructuredStorage::PropVariantClear(&mut value) };
            return None;
        }
        const MAX_LEN: usize = 32_768;
        let mut len = 0usize;
        while len < MAX_LEN && unsafe { *ptr_utf16.add(len) } != 0 {
            len += 1;
        }
        let result = if len < MAX_LEN {
            let wide = unsafe { slice::from_raw_parts(ptr_utf16, len) };
            let os_string = OsString::from_wide(wide);
            Some(os_string.to_string_lossy().into_owned())
        } else {
            None
        };
        let _ = unsafe { StructuredStorage::PropVariantClear(&mut value) };
        result
    }

    unsafe fn select_endpoint(device_name: Option<&str>) -> Result<Audio::IMMDevice, String> {
        let enumerator: Audio::IMMDeviceEnumerator =
            unsafe { Com::CoCreateInstance(&Audio::MMDeviceEnumerator, None, Com::CLSCTX_ALL) }
                .map_err(|err| format!("创建 WASAPI 设备枚举器失败: {err}"))?;

        let Some(target_name) = device_name.filter(|name| !name.is_empty()) else {
            return unsafe { enumerator.GetDefaultAudioEndpoint(Audio::eRender, Audio::eConsole) }
                .map_err(|err| format!("获取默认音频输出端点失败: {err}"));
        };

        let collection = unsafe {
            enumerator.EnumAudioEndpoints(Audio::eRender, Audio::DEVICE_STATE_ACTIVE)
        }
            .map_err(|err| format!("枚举 WASAPI 输出端点失败: {err}"))?;
        let count = unsafe { collection.GetCount() }
            .map_err(|err| format!("读取 WASAPI 输出端点数量失败: {err}"))?;

        for idx in 0..count {
            let Ok(device) = (unsafe { collection.Item(idx) }) else {
                continue;
            };
            let Ok(store) = (unsafe { device.OpenPropertyStore(STGM_READ) }) else {
                continue;
            };
            let device_desc = unsafe {
                read_property_string(
                    &store,
                    &Properties::DEVPKEY_Device_DeviceDesc as *const _ as *const _,
                )
            };
            let friendly_name = unsafe {
                read_property_string(
                    &store,
                    &Properties::DEVPKEY_Device_FriendlyName as *const _ as *const _,
                )
            };
            if device_desc.as_deref() == Some(target_name)
                || friendly_name.as_deref() == Some(target_name)
            {
                return Ok(device);
            }
        }
        Err(format!("找不到匹配的 WASAPI 输出设备：{target_name}"))
    }

    fn build_wave_format(
        channels: u16,
        sample_rate: u32,
        format: ExclusiveSampleFormat,
        channel_mask: u32,
        use_legacy_pcm_tag: bool,
    ) -> Audio::WAVEFORMATEXTENSIBLE {
        let bytes_per_sample = format.bytes_per_sample() as u16;
        let bits_per_sample = bytes_per_sample * 8;
        let valid_bits = match format {
            ExclusiveSampleFormat::I24In32 => 24,
            _ => bits_per_sample,
        };
        let block_align = channels * bytes_per_sample;
        let avg_bytes_per_sec = u32::from(channels) * sample_rate * u32::from(bytes_per_sample);

        if use_legacy_pcm_tag && format == ExclusiveSampleFormat::I16 {
            return Audio::WAVEFORMATEXTENSIBLE {
                Format: Audio::WAVEFORMATEX {
                    wFormatTag: Audio::WAVE_FORMAT_PCM as u16,
                    nChannels: channels,
                    nSamplesPerSec: sample_rate,
                    nAvgBytesPerSec: avg_bytes_per_sec,
                    nBlockAlign: block_align,
                    wBitsPerSample: 16,
                    cbSize: 0,
                },
                Samples: Audio::WAVEFORMATEXTENSIBLE_0 {
                    wValidBitsPerSample: 16,
                },
                dwChannelMask: 0,
                SubFormat: KernelStreaming::KSDATAFORMAT_SUBTYPE_PCM,
            };
        }

        let cb_size = (mem::size_of::<Audio::WAVEFORMATEXTENSIBLE>()
            - mem::size_of::<Audio::WAVEFORMATEX>()) as u16;
        let sub_format = match format {
            ExclusiveSampleFormat::F32 => Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
            ExclusiveSampleFormat::I32
            | ExclusiveSampleFormat::I24In32
            | ExclusiveSampleFormat::I24Packed
            | ExclusiveSampleFormat::I16 => KernelStreaming::KSDATAFORMAT_SUBTYPE_PCM,
        };

        Audio::WAVEFORMATEXTENSIBLE {
            Format: Audio::WAVEFORMATEX {
                wFormatTag: KernelStreaming::WAVE_FORMAT_EXTENSIBLE as u16,
                nChannels: channels,
                nSamplesPerSec: sample_rate,
                nAvgBytesPerSec: avg_bytes_per_sec,
                nBlockAlign: block_align,
                wBitsPerSample: bits_per_sample,
                cbSize: cb_size,
            },
            Samples: Audio::WAVEFORMATEXTENSIBLE_0 {
                wValidBitsPerSample: valid_bits,
            },
            dwChannelMask: channel_mask,
            SubFormat: sub_format,
        }
    }

    unsafe fn negotiate_format(
        audio_client: &Audio::IAudioClient,
        target_rate: u32,
    ) -> Result<(Audio::WAVEFORMATEXTENSIBLE, u16, u32, ExclusiveSampleFormat), String> {
        let mut mix_rate = 48_000u32;
        let mut mix_channels = 2u16;
        if let Ok(raw_mix) = unsafe { audio_client.GetMixFormat() } {
            let mix_guard = WaveFormatExPtr(raw_mix);
            if !mix_guard.0.is_null() {
                // GetMixFormat 的内存由 mix_guard 持有，取值后随 guard 释放。
                let mix = unsafe { *mix_guard.0 };
                mix_rate = mix.nSamplesPerSec.max(8_000);
                mix_channels = mix.nChannels.clamp(1, 8);
            }
        }

        let mut rate_candidates = Vec::with_capacity(4);
        for candidate in [target_rate, mix_rate, 48_000, 44_100] {
            if candidate >= 8_000 && !rate_candidates.contains(&candidate) {
                rate_candidates.push(candidate);
            }
        }

        let mut channel_candidates = Vec::with_capacity(2);
        channel_candidates.push(2u16);
        if !channel_candidates.contains(&mix_channels) {
            channel_candidates.push(mix_channels);
        }

        const FORMAT_PRIORITY: [ExclusiveSampleFormat; 5] = [
            ExclusiveSampleFormat::I24In32,
            ExclusiveSampleFormat::I32,
            ExclusiveSampleFormat::F32,
            ExclusiveSampleFormat::I24Packed,
            ExclusiveSampleFormat::I16,
        ];

        for &sample_rate in &rate_candidates {
            for &channels in &channel_candidates {
                let masks: &[u32] = if channels == 2 {
                    &[0x3, KernelStreaming::KSAUDIO_SPEAKER_DIRECTOUT]
                } else {
                    &[KernelStreaming::KSAUDIO_SPEAKER_DIRECTOUT]
                };
                for &format in &FORMAT_PRIORITY {
                    for &mask in masks {
                        let candidate =
                            build_wave_format(channels, sample_rate, format, mask, false);
                        let supported = unsafe {
                            audio_client.IsFormatSupported(
                                Audio::AUDCLNT_SHAREMODE_EXCLUSIVE,
                                &candidate.Format,
                                None,
                            )
                        };
                        if supported == Foundation::S_OK {
                            return Ok((candidate, channels, sample_rate, format));
                        }
                    }
                    if format == ExclusiveSampleFormat::I16 {
                        let legacy = build_wave_format(channels, sample_rate, format, 0, true);
                        let supported = unsafe {
                            audio_client.IsFormatSupported(
                                Audio::AUDCLNT_SHAREMODE_EXCLUSIVE,
                                &legacy.Format,
                                None,
                            )
                        };
                        if supported == Foundation::S_OK {
                            return Ok((legacy, channels, sample_rate, format));
                        }
                    }
                }
            }
        }

        Err(format!(
            "音频设备不支持 WASAPI 独占模式（目标采样率 {target_rate}Hz）"
        ))
    }

    unsafe fn initialize_exclusive_client(
        device: &Audio::IMMDevice,
        mut audio_client: Audio::IAudioClient,
        wfx: &Audio::WAVEFORMATEXTENSIBLE,
        sample_rate: u32,
    ) -> Result<(Audio::IAudioClient, u32), String> {
        let mut default_period = 0i64;
        let mut min_period = 0i64;
        unsafe { audio_client.GetDevicePeriod(Some(&mut default_period), Some(&mut min_period)) }
            .map_err(|err| format!("获取设备硬件周期失败: {err}"))?;
        let mut period = default_period.max(min_period).max(100_000);

        // 独占事件流要求缓冲区时长与周期一致。对齐重试复用相同的格式。
        let initialize = |client: &Audio::IAudioClient, period| unsafe {
            client.Initialize(
                Audio::AUDCLNT_SHAREMODE_EXCLUSIVE,
                Audio::AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                period,
                period,
                &wfx.Format,
                None,
            )
        };
        let first_attempt = initialize(&audio_client, period);

        match first_attempt {
            Ok(()) => {}
            Err(err) if err.code() == Audio::AUDCLNT_E_BUFFER_SIZE_NOT_ALIGNED => {
                let aligned_frames = unsafe { audio_client.GetBufferSize() }
                    .map_err(|size_err| format!("读取对齐缓冲区大小失败: {size_err}"))?;
                drop(audio_client);
                audio_client = unsafe {
                    device.Activate::<Audio::IAudioClient>(Com::CLSCTX_ALL, None)
                }
                    .map_err(|act_err| format!("重新激活 WASAPI 音频客户端失败: {act_err}"))?;
                period = ((10_000_000.0 * f64::from(aligned_frames) / f64::from(sample_rate)) + 0.5)
                    as i64;
                initialize(&audio_client, period)
                    .map_err(|init_err| format!("对齐后初始化 WASAPI 独占流失败: {init_err}"))?;
            }
            Err(err) => {
                return Err(format!("初始化 WASAPI 独占流失败: {err}"));
            }
        }

        let buffer_frames = unsafe { audio_client.GetBufferSize() }
            .map_err(|err| format!("获取 WASAPI 独占缓冲区帧数失败: {err}"))?;
        if buffer_frames == 0 {
            return Err("WASAPI 独占缓冲区帧数为 0".into());
        }
        Ok((audio_client, buffer_frames))
    }

    fn run_exclusive_thread(
        device_name: Option<&str>,
        target_rate: u32,
        error_tx: mpsc::Sender<AudioCmd>,
        ready_tx: mpsc::SyncSender<Result<ReadyInfo, String>>,
        source_rx: mpsc::Receiver<Box<dyn Source + Send>>,
    ) {
        let _com = ComGuard::init_mta();
        unsafe {
            let _ = Threading::SetThreadPriority(
                Threading::GetCurrentThread(),
                Threading::THREAD_PRIORITY_TIME_CRITICAL,
            );
        }

        let setup = unsafe {
            || -> Result<ExclusiveSetup, String> {
                let device = select_endpoint(device_name)?;
                let audio_client: Audio::IAudioClient = device
                    .Activate(Com::CLSCTX_ALL, None)
                    .map_err(|err| format!("激活 WASAPI 音频客户端失败: {err}"))?;
                let (wfx, channels, sample_rate, format) =
                    negotiate_format(&audio_client, target_rate)?;
                let (audio_client, buffer_frames) =
                    initialize_exclusive_client(&device, audio_client, &wfx, sample_rate)?;

                let audio_event_raw =
                    Threading::CreateEventA(None, false, false, windows::core::PCSTR(ptr::null()))
                        .map_err(|err| format!("创建 WASAPI 渲染事件句柄失败: {err}"))?;
                let audio_event = EventGuard(audio_event_raw);

                audio_client
                    .SetEventHandle(audio_event.0)
                    .map_err(|err| format!("绑定 WASAPI 事件句柄失败: {err}"))?;

                let render_client = audio_client
                    .GetService::<Audio::IAudioRenderClient>()
                    .map_err(|err| format!("获取 IAudioRenderClient 失败: {err}"))?;

                let stop_event =
                    Threading::CreateEventA(None, true, false, windows::core::PCSTR(ptr::null()))
                        .map_err(|err| format!("创建 WASAPI 停止事件句柄失败: {err}"))?;

                Ok(ExclusiveSetup {
                    audio_client,
                    render_client,
                    audio_event,
                    stop_event,
                    buffer_frames,
                    channels,
                    sample_rate,
                    format,
                })
            }()
        };

        let ExclusiveSetup {
            audio_client,
            render_client,
            audio_event,
            stop_event,
            buffer_frames,
            channels,
            sample_rate,
            format,
        } = match setup {
            Ok(parts) => parts,
            Err(err) => {
                let _ = ready_tx.send(Err(err));
                return;
            }
        };

        let Some(channel_count) = ChannelCount::new(channels) else {
            unsafe {
                let _ = Foundation::CloseHandle(stop_event);
            }
            let _ = ready_tx.send(Err("WASAPI 声道数无效".into()));
            return;
        };
        let Some(rate_nz) = SampleRate::new(sample_rate) else {
            unsafe {
                let _ = Foundation::CloseHandle(stop_event);
            }
            let _ = ready_tx.send(Err("WASAPI 采样率无效".into()));
            return;
        };

        if ready_tx
            .send(Ok(ReadyInfo {
                channels: channel_count,
                sample_rate: rate_nz,
                format,
                stop_event: SendHandle(stop_event),
            }))
            .is_err()
        {
            unsafe {
                let _ = Foundation::CloseHandle(stop_event);
            }
            return;
        }

        // 此后 `stop_event` 的释放归属 `WasapiExclusiveStream::drop`（并在 join 之后关闭）。
        let Ok(mut source) = source_rx.recv() else {
            return;
        };

        let sample_count_cap = (buffer_frames as usize) * usize::from(channels);
        let mut scratch = vec![0.0f32; sample_count_cap];
        let mut dither = TpdfDither::default();
        let bytes_per_frame = usize::from(channels) * format.bytes_per_sample();

        let fill_period = |source: &mut Box<dyn Source + Send>,
                           scratch: &mut Vec<f32>,
                           dither: &mut TpdfDither|
         -> Result<(), String> {
            let mut frames = buffer_frames;
            let raw_ptr = match unsafe { render_client.GetBuffer(frames) } {
                Ok(ptr) => ptr,
                Err(err) if err.code() == Audio::AUDCLNT_E_BUFFER_TOO_LARGE => {
                    let padding = unsafe { audio_client.GetCurrentPadding() }
                        .map_err(|pad_err| format!("读取硬件填充量失败: {pad_err}"))?;
                    frames = buffer_frames.saturating_sub(padding);
                    if frames == 0 {
                        return Ok(());
                    }
                    unsafe { render_client.GetBuffer(frames) }
                        .map_err(|buf_err| format!("获取独占渲染缓冲失败: {buf_err}"))?
                }
                Err(err) => return Err(format!("获取独占渲染缓冲失败: {err}")),
            };

            let sample_len = (frames as usize) * usize::from(channels);
            if scratch.len() < sample_len {
                scratch.resize(sample_len, 0.0);
            }
            for slot in &mut scratch[..sample_len] {
                *slot = source.next().unwrap_or(0.0);
            }
            let out_bytes =
                unsafe { slice::from_raw_parts_mut(raw_ptr, (frames as usize) * bytes_per_frame) };
            quantize_samples_into(&scratch[..sample_len], format, dither, out_bytes);
            unsafe { render_client.ReleaseBuffer(frames, 0) }
                .map_err(|err| format!("提交独占渲染缓冲失败: {err}"))?;
            Ok(())
        };

        if let Err(err) = fill_period(&mut source, &mut scratch, &mut dither) {
            let _ = error_tx.send(AudioCmd::StreamError {
                message: err,
                fatal: false,
            });
            return;
        }

        if let Err(err) = unsafe { audio_client.Start() } {
            let _ = error_tx.send(AudioCmd::StreamError {
                message: format!("启动 WASAPI 独占流失败: {err}"),
                fatal: false,
            });
            return;
        }

        let wait_handles = [stop_event, audio_event.0];
        let wait_audio = Foundation::WAIT_EVENT(Foundation::WAIT_OBJECT_0.0 + 1);
        loop {
            let wait = unsafe { Threading::WaitForMultipleObjects(&wait_handles, false, 2000) };
            if wait == Foundation::WAIT_OBJECT_0 {
                break;
            }
            if wait == wait_audio {
                if let Err(err) = fill_period(&mut source, &mut scratch, &mut dither) {
                    let _ = error_tx.send(AudioCmd::StreamError {
                        message: err,
                        fatal: false,
                    });
                    break;
                }
                continue;
            }
            if wait == Foundation::WAIT_TIMEOUT {
                if let Err(err) = unsafe { audio_client.GetCurrentPadding() } {
                    let _ = error_tx.send(AudioCmd::StreamError {
                        message: format!("WASAPI 独占设备已失效: {err}"),
                        fatal: false,
                    });
                    break;
                }
                continue;
            }
            let last_err = unsafe { Foundation::GetLastError() };
            let _ = error_tx.send(AudioCmd::StreamError {
                message: format!("WASAPI 独占事件等待失败: {last_err:?}"),
                fatal: false,
            });
            break;
        }

        unsafe {
            let _ = audio_client.Stop();
        }
    }
}

#[cfg(windows)]
pub use platform::WasapiExclusiveStream;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_mode_roundtrip_parsing() {
        assert_eq!(OutputMode::parse("shared"), Some(OutputMode::Shared));
        assert_eq!(OutputMode::parse("ADAPTIVE"), Some(OutputMode::Adaptive));
        assert_eq!(
            OutputMode::parse(" exclusive "),
            Some(OutputMode::Exclusive)
        );
        assert_eq!(OutputMode::parse("unknown"), None);
        assert_eq!(OutputMode::Shared.as_str(), "shared");
        assert_eq!(OutputMode::Adaptive.as_str(), "adaptive");
        assert_eq!(OutputMode::Exclusive.as_str(), "exclusive");
    }

    #[test]
    fn exact_silence_bypasses_dither_across_all_formats() {
        let mut dither = TpdfDither::default();
        for format in [
            ExclusiveSampleFormat::F32,
            ExclusiveSampleFormat::I32,
            ExclusiveSampleFormat::I24In32,
            ExclusiveSampleFormat::I24Packed,
            ExclusiveSampleFormat::I16,
        ] {
            let mut buf = vec![0xFFu8; format.bytes_per_sample() * 4];
            quantize_samples_into(
                &[0.0, -0.0, f32::NAN, f32::INFINITY],
                format,
                &mut dither,
                &mut buf,
            );
            assert!(
                buf.iter().all(|&byte| byte == 0),
                "format {format:?} emitted non-zero silence bytes"
            );
        }
    }

    #[test]
    fn i24_in_32_places_valid_bits_in_upper_three_bytes() {
        let mut dither = TpdfDither::default();
        let mut out = [0xAAu8; 4];
        quantize_sample(0.5, ExclusiveSampleFormat::I24In32, &mut dither, &mut out);
        assert_eq!(out[0], 0, "I24In32 lowest padding byte must be zero");
        let value = i32::from_le_bytes(out) >> 8;
        let expected = (0.5 * 8_388_607.0) as i32;
        assert!((value - expected).abs() <= 2);
    }

    #[test]
    fn i24_packed_and_i16_tpdf_quantization_stay_within_one_lsb() {
        let mut dither = TpdfDither::default();
        let mut packed = [0u8; 3];
        quantize_sample(
            -0.25,
            ExclusiveSampleFormat::I24Packed,
            &mut dither,
            &mut packed,
        );
        let sign_ext = if packed[2] & 0x80 != 0 { 0xFF } else { 0x00 };
        let value24 = i32::from_le_bytes([packed[0], packed[1], packed[2], sign_ext]);
        let expected24 = (-0.25 * 8_388_607.0) as i32;
        assert!((value24 - expected24).abs() <= 2);

        let mut pcm16 = [0u8; 2];
        quantize_sample(0.75, ExclusiveSampleFormat::I16, &mut dither, &mut pcm16);
        let value16 = i16::from_le_bytes(pcm16);
        let expected16 = (0.75 * 32_767.0) as i16;
        assert!((i32::from(value16) - i32::from(expected16)).abs() <= 2);
    }
}
