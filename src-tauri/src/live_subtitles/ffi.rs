//! 常驻 SenseVoice 实时识别：libloading 直载官方 sherpa-onnx C 共享库，
//! 结构体和导出函数以官方 v2.0.4 的 c-api.h 为准。安装时校验 SHA-256，
//! 安装目录即本模块的唯一加载来源（布局常量见下方 INSTALL_* 与 path helpers）。
//!
//! 线程模型：recognizer 建一次**常驻**（会话工作线程内懒加载），每窗一个
//! 新 offline stream（C API 要求 AcceptWaveformOffline 每流只调一次），解码
//! 后 Destroy stream；recognizer 在会话 cleanup 时显式销毁，Drop 兜底。
//! Windows 依赖搜索：load_with_flags(LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR |
//! DEFAULT_DIRS) —— onnxruntime.dll 等依赖与 c-api.dll 同目录解析，避免
//! “只找到 c-api.dll 却解析不了依赖”的半载入状态（lead 审阅点）。

#![allow(clippy::missing_safety_doc)]

use std::ffi::{CStr, CString};
use std::os::raw::{c_char, c_int, c_void};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use super::engine::CANCELLED;

/// 官方 NuGet 运行库和下方 C ABI 的共同版本。
pub const SHERPA_ONNX_VERSION: &str = "2.0.4";

/// 安装布局（root installer 落盘 ↔ 本模块加载的唯一约定），根为 data_root：
///   {INSTALL_ROOT}/{SENSE_VOICE_DIR}/{MODEL_FILE}
///   {INSTALL_ROOT}/{SENSE_VOICE_DIR}/{TOKENS_FILE}
///   {INSTALL_ROOT}/{RUNTIME_DIR}/{c_api_lib_name()} + onnxruntime 同目录
pub const INSTALL_ROOT: &str = "live-subtitles";
pub const SENSE_VOICE_DIR: &str = "sense-voice";
pub const MODEL_FILE: &str = "model.int8.onnx";
pub const TOKENS_FILE: &str = "tokens.txt";
pub const RUNTIME_DIR: &str = "runtime";

/// 运行库目录（DLL 依赖同目录解析：LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR）。
pub fn runtime_dir(data_root: &Path) -> PathBuf {
    data_root.join(INSTALL_ROOT).join(RUNTIME_DIR)
}

/// SenseVoice 模型与 tokens 路径。
pub fn sense_voice_paths(data_root: &Path) -> (PathBuf, PathBuf) {
    let dir = data_root.join(INSTALL_ROOT).join(SENSE_VOICE_DIR);
    (dir.join(MODEL_FILE), dir.join(TOKENS_FILE))
}

/// 安装完整性：模型 + tokens + C API 库都在位才算已安装（start 据此选择引擎）。
pub fn installed(data_root: &Path) -> bool {
    super::install::ready_on_disk(data_root)
}

/// 平台对应的 C API 库文件名（安装到 install 目录后按此加载）。
pub(crate) fn c_api_lib_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "sherpa-onnx-c-api.dll"
    } else if cfg!(target_os = "macos") {
        "libsherpa-onnx-c-api.dylib"
    } else {
        "libsherpa-onnx-c-api.so"
    }
}

// ============================================================
// sherpa-onnx v2.0.4 c-api.h。即使只用 SenseVoice，也必须保留其余模型的完整布局。
// Default 对应 C 示例的零初始化，未选用的模型指针均为 null。
#[repr(C)]
#[derive(Default)]
struct FeatureConfig {
    sample_rate: c_int,
    feature_dim: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineCtcFstDecoderConfig {
    graph: *const c_char,
    max_active: c_int,
}

#[repr(C)]
#[derive(Default)]
struct HomophoneReplacerConfig {
    dict_dir: *const c_char,
    lexicon: *const c_char,
    rule_fsts: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineTransducerModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineParaformerModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineNemoEncDecCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineWhisperModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    language: *const c_char,
    task: *const c_char,
    tail_paddings: c_int,
    enable_token_timestamps: c_int,
    enable_segment_timestamps: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineCanaryModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    src_lang: *const c_char,
    tgt_lang: *const c_char,
    use_pnc: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineCohereTranscribeModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    language: *const c_char,
    use_punct: c_int,
    use_itn: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineFireRedAsrModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineFireRedAsrCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineW2vBertCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineMoonshineModelConfig {
    preprocessor: *const c_char,
    encoder: *const c_char,
    uncached_decoder: *const c_char,
    cached_decoder: *const c_char,
    merged_decoder: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineTdnnModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineLMConfig {
    model: *const c_char,
    scale: f32,
}

#[repr(C)]
#[derive(Default)]
struct OfflineSenseVoiceModelConfig {
    model: *const c_char,
    language: *const c_char,
    use_itn: c_int,
}

#[repr(C)]
#[derive(Default)]
struct OfflineDolphinModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineZipformerCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineWenetCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineOmnilingualAsrCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineFunASRNanoModelConfig {
    encoder_adaptor: *const c_char,
    llm: *const c_char,
    embedding: *const c_char,
    tokenizer: *const c_char,
    system_prompt: *const c_char,
    user_prompt: *const c_char,
    max_new_tokens: c_int,
    temperature: f32,
    top_p: f32,
    seed: c_int,
    language: *const c_char,
    itn: c_int,
    hotwords: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineQwen3ASRModelConfig {
    conv_frontend: *const c_char,
    encoder: *const c_char,
    decoder: *const c_char,
    tokenizer: *const c_char,
    max_total_len: c_int,
    max_new_tokens: c_int,
    temperature: f32,
    top_p: f32,
    seed: c_int,
    hotwords: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineMedAsrCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct KaldiModelConfig {
    model_dir: *const c_char,
}

#[repr(C)]
#[derive(Default)]
struct OfflineModelConfig {
    transducer: OfflineTransducerModelConfig,
    paraformer: OfflineParaformerModelConfig,
    nemo_ctc: OfflineNemoEncDecCtcModelConfig,
    whisper: OfflineWhisperModelConfig,
    tdnn: OfflineTdnnModelConfig,
    tokens: *const c_char,
    num_threads: c_int,
    debug: c_int,
    provider: *const c_char,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    telespeech_ctc: *const c_char,
    sense_voice: OfflineSenseVoiceModelConfig,
    moonshine: OfflineMoonshineModelConfig,
    fire_red_asr: OfflineFireRedAsrModelConfig,
    dolphin: OfflineDolphinModelConfig,
    zipformer_ctc: OfflineZipformerCtcModelConfig,
    canary: OfflineCanaryModelConfig,
    wenet_ctc: OfflineWenetCtcModelConfig,
    omnilingual: OfflineOmnilingualAsrCtcModelConfig,
    medasr: OfflineMedAsrCtcModelConfig,
    funasr_nano: OfflineFunASRNanoModelConfig,
    fire_red_asr_ctc: OfflineFireRedAsrCtcModelConfig,
    qwen3_asr: OfflineQwen3ASRModelConfig,
    cohere_transcribe: OfflineCohereTranscribeModelConfig,
    w2v_bert_ctc: OfflineW2vBertCtcModelConfig,
    kaldi: KaldiModelConfig,
}

#[repr(C)]
#[derive(Default)]
struct OfflineRecognizerConfig {
    feat_config: FeatureConfig,
    model_config: OfflineModelConfig,
    lm_config: OfflineLMConfig,
    decoding_method: *const c_char,
    max_active_paths: c_int,
    hotwords_file: *const c_char,
    hotwords_score: f32,
    rule_fsts: *const c_char,
    rule_fars: *const c_char,
    blank_penalty: f32,
    hr: HomophoneReplacerConfig,
    ctc_fst_decoder_config: OfflineCtcFstDecoderConfig,
}

// 与官方头文件在 32 位和 64 位目标上的 sizeof / offsetof 保持一致。
const _: () = {
    use std::mem::{offset_of, size_of};

    let wide = size_of::<usize>() == 8;
    assert!(size_of::<OfflineRecognizerConfig>() == if wide { 640 } else { 352 });
    assert!(size_of::<OfflineModelConfig>() == if wide { 520 } else { 288 });
    assert!(offset_of!(OfflineRecognizerConfig, decoding_method) == if wide { 544 } else { 304 });
    assert!(offset_of!(OfflineModelConfig, sense_voice) == if wide { 152 } else { 84 });
    assert!(offset_of!(OfflineModelConfig, moonshine) == if wide { 176 } else { 96 });
    assert!(offset_of!(OfflineModelConfig, wenet_ctc) == if wide { 288 } else { 152 });
    assert!(offset_of!(OfflineModelConfig, kaldi) == if wide { 512 } else { 284 });
};

pub(crate) fn verify_runtime_version(lib: &libloading::Library) -> Result<(), String> {
    type GetVersion = unsafe extern "C" fn() -> *const c_char;
    // 先调用无参数的版本接口，确认 ABI 再向运行库传入配置结构体。
    let version = unsafe {
        let get_version = lib
            .get::<GetVersion>(b"SherpaOnnxGetVersionStr\0")
            .map_err(|_| "无法读取 sherpa-onnx 版本，请重新安装运行库")?;
        let ptr = get_version();
        if ptr.is_null() {
            return Err("sherpa-onnx 未返回运行库版本".into());
        }
        CStr::from_ptr(ptr)
    };
    if version.to_bytes() != SHERPA_ONNX_VERSION.as_bytes() {
        return Err(format!("运行库版本不兼容，请安装 sherpa-onnx {SHERPA_ONNX_VERSION}"));
    }
    Ok(())
}

// ============================================================
// 动态库绑定：函数指针一次解析、字段直存（fn pointer Copy，无生命周期债）
// ============================================================

type CreateOfflineRecognizerFn = unsafe extern "C" fn(*const OfflineRecognizerConfig) -> *mut c_void;
type DestroyOfflineRecognizerFn = unsafe extern "C" fn(*mut c_void);
type CreateOfflineStreamFn = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
type DestroyOfflineStreamFn = unsafe extern "C" fn(*mut c_void);
type AcceptWaveformOfflineFn = unsafe extern "C" fn(*mut c_void, c_int, *const f32, c_int);
type DecodeOfflineStreamFn = unsafe extern "C" fn(*mut c_void, *mut c_void);
type GetOfflineStreamResultAsJsonFn = unsafe extern "C" fn(*mut c_void) -> *const c_char;
type DestroyOfflineStreamResultJsonFn = unsafe extern "C" fn(*const c_char);

/// 已加载的 sherpa-onnx 运行库 + 常驻 recognizer。
///
/// 安全性：recognizer 与全部调用都经 SenseVoiceTranscriber 的 Mutex 串行化，
/// 虽含裸指针但无跨线程共享，unsafe impl Send 仅用于把它移进会话工作线程。
struct SenseVoiceFfi {
    _lib: libloading::Library,
    recognizer: *mut c_void,
    sample_rate: u32,
    create_stream: CreateOfflineStreamFn,
    destroy_stream: DestroyOfflineStreamFn,
    accept_waveform: AcceptWaveformOfflineFn,
    decode: DecodeOfflineStreamFn,
    get_result_json: GetOfflineStreamResultAsJsonFn,
    destroy_result_json: DestroyOfflineStreamResultJsonFn,
    destroy_recognizer: DestroyOfflineRecognizerFn,
}

unsafe impl Send for SenseVoiceFfi {}

impl SenseVoiceFfi {
    /// 加载运行库并创建常驻 recognizer（模型路径必须已安装且校验通过）。
    fn load(
        lib_path: &Path,
        model: &Path,
        tokens: &Path,
        language: &str,
        num_threads: i32,
    ) -> Result<Self, String> {
        if !lib_path.is_file() {
            return Err(format!(
                "SenseVoice 运行库缺失（{}）：请先安装实时识别模型（live_subtitles_model_install）",
                lib_path.display()
            ));
        }
        let lib = unsafe {
            #[cfg(target_os = "windows")]
            {
                use libloading::os::windows::{
                    Library as OsLibrary, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS, LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
                };
                // 关键：依赖（onnxruntime.dll 等）从 DLL 所在目录解析，而不是
                // 仅搜索进程目录 —— 避免半载入（lead 审阅点）。
                let os = OsLibrary::load_with_flags(
                    lib_path,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
                )
                .map_err(|e| format!("加载 SenseVoice 运行库失败（{}）：{e}", lib_path.display()))?;
                libloading::Library::from(os)
            }
            #[cfg(not(target_os = "windows"))]
            {
                libloading::Library::new(lib_path)
                    .map_err(|e| format!("加载 SenseVoice 运行库失败（{}）：{e}", lib_path.display()))?
            }
        };

        verify_runtime_version(&lib)?;

        unsafe fn sym<T>(lib: &libloading::Library, name: &[u8]) -> Result<T, String>
        where
            T: Copy,
        {
            unsafe { lib.get::<T>(name) }
                .map(|s| *s)
                .map_err(|e| format!("运行库符号缺失 {}：{e}", String::from_utf8_lossy(name)))
        }
        let create_recognizer: CreateOfflineRecognizerFn =
            unsafe { sym(&lib, b"SherpaOnnxCreateOfflineRecognizer\0")? };
        let destroy_recognizer: DestroyOfflineRecognizerFn =
            unsafe { sym(&lib, b"SherpaOnnxDestroyOfflineRecognizer\0")? };
        let create_stream: CreateOfflineStreamFn =
            unsafe { sym(&lib, b"SherpaOnnxCreateOfflineStream\0")? };
        let destroy_stream: DestroyOfflineStreamFn =
            unsafe { sym(&lib, b"SherpaOnnxDestroyOfflineStream\0")? };
        let accept_waveform: AcceptWaveformOfflineFn =
            unsafe { sym(&lib, b"SherpaOnnxAcceptWaveformOffline\0")? };
        let decode: DecodeOfflineStreamFn =
            unsafe { sym(&lib, b"SherpaOnnxDecodeOfflineStream\0")? };
        let get_result_json: GetOfflineStreamResultAsJsonFn =
            unsafe { sym(&lib, b"SherpaOnnxGetOfflineStreamResultAsJson\0")? };
        let destroy_result_json: DestroyOfflineStreamResultJsonFn =
            unsafe { sym(&lib, b"SherpaOnnxDestroyOfflineStreamResultJson\0")? };

        // 识别语言：SenseVoice 支持 auto/zh/en/ja/ko/yue；空串 = auto。
        let normalized = language.trim().to_ascii_lowercase();
        let language: &str = match normalized.as_str() {
            "" => "auto",
            "zh" | "en" | "ja" | "ko" | "yue" | "auto" => normalized.as_str(),
            // 兼容前端可能传 BCP-47 形态
            "zh-cn" | "zh-hans" => "zh",
            "zh-hk" | "zh-tw" | "zh-hant" | "zh-yue" => "yue",
            other => other,
        };
        let model_s = cstring(model)?;
        let tokens_s = cstring(tokens)?;
        let language_s = CString::new(language).map_err(|_| "语言参数含非法字节")?;
        let provider_s = CString::new("cpu").unwrap();
        let decoding_s = CString::new("greedy_search").unwrap();
        let empty_s = CString::new("").unwrap();

        let config = OfflineRecognizerConfig {
            feat_config: FeatureConfig {
                sample_rate: super::wav::TARGET_RATE as c_int,
                feature_dim: 80,
            },
            model_config: OfflineModelConfig {
                tokens: tokens_s.as_ptr(),
                num_threads,
                provider: provider_s.as_ptr(),
                sense_voice: OfflineSenseVoiceModelConfig {
                    model: model_s.as_ptr(),
                    language: language_s.as_ptr(),
                    use_itn: 1,
                },
                ..Default::default()
            },
            decoding_method: decoding_s.as_ptr(),
            hotwords_file: empty_s.as_ptr(),
            rule_fsts: empty_s.as_ptr(),
            rule_fars: empty_s.as_ptr(),
            ..Default::default()
        };

        let recognizer = unsafe { create_recognizer(&config) };
        if recognizer.is_null() {
            return Err("创建 SenseVoice 识别器失败：模型与 tokens 不匹配或运行库损坏，请重新安装".into());
        }

        Ok(Self {
            _lib: lib,
            recognizer,
            sample_rate: super::wav::TARGET_RATE,
            create_stream,
            destroy_stream,
            accept_waveform,
            decode,
            get_result_json,
            destroy_result_json,
            destroy_recognizer,
        })
    }

    /// 识别一窗样本（16k f32 单声道），返回结果 JSON 字符串。
    /// 每窗新建 stream（C API 要求每流 AcceptWaveform 一次），用后销毁。
    fn transcribe_json(&self, samples: &[f32]) -> Result<String, String> {
        if samples.is_empty() {
            return Ok(String::new());
        }
        unsafe {
            let stream = (self.create_stream)(self.recognizer);
            if stream.is_null() {
                return Err("创建识别流失败".into());
            }
            (self.accept_waveform)(
                stream,
                self.sample_rate as c_int,
                samples.as_ptr(),
                samples.len() as c_int,
            );
            (self.decode)(self.recognizer, stream);
            let json = (self.get_result_json)(stream);
            let text = if json.is_null() {
                String::new()
            } else {
                let s = CStr::from_ptr(json).to_string_lossy().into_owned();
                (self.destroy_result_json)(json);
                s
            };
            (self.destroy_stream)(stream);
            Ok(text)
        }
    }
}

impl Drop for SenseVoiceFfi {
    fn drop(&mut self) {
        unsafe { (self.destroy_recognizer)(self.recognizer) }
    }
}

fn cstring(path: &Path) -> Result<CString, String> {
    CString::new(path.to_string_lossy().into_owned())
        .map_err(|_| format!("路径含非法字节：{}", path.display()))
}

// ============================================================
// 会话内常驻识别器（懒加载，首窗时建 recognizer，会话结束 cleanup 销毁）
// ============================================================

pub struct SenseVoiceTranscriber {
    lib_path: PathBuf,
    model: PathBuf,
    tokens: PathBuf,
    num_threads: i32,
    state: Mutex<Option<SenseVoiceFfi>>,
}

impl SenseVoiceTranscriber {
    pub fn with_engine_path(lib_path: PathBuf, model: PathBuf, tokens: PathBuf) -> Self {
        Self { lib_path, model, tokens, num_threads: 4, state: Mutex::new(None) }
    }

    pub fn new(lib_dir: PathBuf, model: PathBuf, tokens: PathBuf) -> Self {
        Self {
            lib_path: lib_dir.join(c_api_lib_name()),
            model,
            tokens,
            num_threads: 4,
            state: Mutex::new(None),
        }
    }
}

impl super::session::WindowTranscriber for SenseVoiceTranscriber {
    /// 首批有效 PCM 到达时的预热：与首窗 transcribe 同一懒加载入口与同一把
    /// state 锁 —— 已加载（Some）零开销返回；未加载则付一次模型加载，让
    /// 数秒加载与首窗攒窗并行（会话工作线程同步调用，不另起线程）。
    /// 加载失败静默返回：预热只被会话调一次（会话级标志），不构成重试；
    /// 首窗 transcribe 按原路径重新尝试加载并原样报错，失败语义不变。
    fn prewarm(&self, language: &str) {
        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.is_none()
            && let Ok(ffi) = SenseVoiceFfi::load(
                &self.lib_path,
                &self.model,
                &self.tokens,
                language,
                self.num_threads,
            )
        {
            *guard = Some(ffi);
        }
    }

    fn transcribe(
        &self,
        wav: &[u8],
        language: &str,
        cancel: &AtomicBool,
    ) -> Result<Vec<super::session::LiveCue>, String> {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.to_string());
        }
        // 数字静音门控：纯零/±1 bit 窗不加载模型直接空窗（实测静音窗幻觉 cues=1）
        if super::wav::wav_is_digital_silence(wav) {
            return Ok(vec![]);
        }
        let (samples, _rate) = wav_to_f32_mono16k(wav)?;
        if samples.is_empty() {
            return Ok(vec![]);
        }
        let audio_ms = (samples.len() as u64) * 1000 / u64::from(super::wav::TARGET_RATE);

        let mut guard = self
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            // 首窗懒加载：模型加载（可能上百 MB）只发生一次，后续窗口常驻复用
            *guard = Some(SenseVoiceFfi::load(
                &self.lib_path,
                &self.model,
                &self.tokens,
                language,
                self.num_threads,
            )?);
        }
        let ffi = guard.as_ref().expect("just initialized");
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.to_string());
        }
        // 注意：decode 是一次性阻塞调用（6s 窗 CPU 约亚秒级），中途不可中断；
        // 取消在进入/退出两处检查，最长阻塞 = 单窗解码时长
        let json = ffi.transcribe_json(&samples)?;
        Ok(cues_from_result_json(&json, audio_ms))
    }

    fn cleanup(&self) {
        // 会话结束：显式销毁常驻 recognizer，释放模型内存
        *self
            .state
            .lock()
            .unwrap_or_else(|p| p.into_inner()) = None;
    }
}

/// 解析会话攒好的窗口 WAV（wav.rs 固定 16k 单声道 PCM16）为 f32 样本。
/// 宽容解析标准 RIFF 块结构，方便后续换非固定头来源。
pub(crate) fn wav_to_f32_mono16k(wav: &[u8]) -> Result<(Vec<f32>, u32), String> {
    if wav.len() < 44 || &wav[0..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err("窗口音频不是有效 WAV".into());
    }
    let mut pos = 12;
    let mut rate = 0u32;
    let mut channels = 0u16;
    let mut bits = 0u16;
    let mut data: Option<(usize, usize)> = None;
    while pos + 8 <= wav.len() {
        let id = &wav[pos..pos + 4];
        let size = u32::from_le_bytes([wav[pos + 4], wav[pos + 5], wav[pos + 6], wav[pos + 7]]) as usize;
        let body = pos + 8;
        match id {
            b"fmt " => {
                if size >= 16 && body + 16 <= wav.len() {
                    channels = u16::from_le_bytes([wav[body + 2], wav[body + 3]]);
                    rate = u32::from_le_bytes([
                        wav[body + 4],
                        wav[body + 5],
                        wav[body + 6],
                        wav[body + 7],
                    ]);
                    bits = u16::from_le_bytes([wav[body + 14], wav[body + 15]]);
                }
            }
            b"data" => {
                data = Some((body, (body + size).min(wav.len())));
            }
            _ => {}
        }
        pos = body + size + (size & 1);
    }
    let (start, end) = data.ok_or("窗口 WAV 缺少 data 块")?;
    if rate != super::wav::TARGET_RATE || channels != 1 || bits != 16 {
        return Err(format!(
            "窗口音频格式不符合 16k 单声道 PCM16（rate={rate}, ch={channels}, bits={bits}）"
        ));
    }
    let (pcm, _) = wav[start..end].as_chunks::<2>();
    let samples = pcm
        .iter()
        .map(|b| i16::from_le_bytes(*b) as f32 / 32768.0)
        .collect();
    Ok((samples, rate))
}

/// 结果 JSON → 会话 cue：整窗一条（SenseVoice 时间戳为逐 token 秒）。
/// 无时间戳时以窗口时长兜底，保证 cue 有非零宽度。
pub(crate) fn cues_from_result_json(json: &str, audio_ms: u64) -> Vec<super::session::LiveCue> {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(json) else {
        return vec![];
    };
    let text = v
        .get("text")
        .and_then(|t| t.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if text.is_empty() {
        return vec![];
    }
    let ts: Vec<f64> = v
        .get("timestamps")
        .and_then(|t| t.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_f64()).collect())
        .unwrap_or_default();
    let (start_ms, end_ms) = if ts.len() >= 2 {
        let s = (ts[0] * 1000.0).round().clamp(0.0, audio_ms as f64) as i64;
        let e = (ts[ts.len() - 1] * 1000.0).round().clamp(0.0, audio_ms as f64) as i64;
        (s, e.max(s + 1))
    } else {
        (0i64, audio_ms.max(1) as i64)
    };
    vec![super::session::LiveCue { start_ms, end_ms, text }]
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::session::WindowTranscriber;

    /// 窗口 WAV → f32 往返（wav.rs 固定头 16k 单声道 PCM16）
    #[test]
    fn wav_roundtrip_extracts_samples_and_rate() {
        let pcm: Vec<i16> = [-32768i16, 0, 16384, 32767, -5].to_vec();
        let wav = super::super::wav::pcm16_wav(&pcm);
        let (samples, rate) = wav_to_f32_mono16k(&wav).unwrap();
        assert_eq!(rate, 16_000);
        assert_eq!(samples.len(), 5);
        assert!((samples[0] + 1.0).abs() < 1e-6);
        assert!(samples[1].abs() < 1e-6);
        assert!((samples[2] - 0.5).abs() < 1e-3);
        assert!((samples[3] - 1.0).abs() < 1e-3);
    }

    #[test]
    fn bad_wav_is_rejected_with_clear_error() {
        assert!(wav_to_f32_mono16k(b"not a wav").is_err());
        let mut truncated = super::super::wav::pcm16_wav(&[0i16; 4]);
        truncated.truncate(10);
        assert!(wav_to_f32_mono16k(&truncated).is_err());
    }

    /// 结果 JSON → 单条 cue；时间戳秒→毫秒，空文本 → 空窗
    #[test]
    fn cues_from_json_covers_window_or_timestamps() {
        let cues = cues_from_result_json(
            r#"{"text":" 你好世界 ","timestamps":[0.12,0.45,0.78,1.02]}"#,
            3000,
        );
        assert_eq!(cues.len(), 1);
        assert_eq!(cues[0].text, "你好世界");
        assert_eq!(cues[0].start_ms, 120);
        assert_eq!(cues[0].end_ms, 1020);

        // 无时间戳：整窗兜底
        let cues = cues_from_result_json(r#"{"text":"hi"}"#, 2500);
        assert_eq!(cues[0].start_ms, 0);
        assert_eq!(cues[0].end_ms, 2500);

        // 空文本 → 无 cue（识别窗口静音）
        assert!(cues_from_result_json(r#"{"text":""}"#, 3000).is_empty());
        assert!(cues_from_result_json("not json", 3000).is_empty());
    }

    /// 运行库缺失 → 明确报错指向安装命令（不 panic、不半载入）
    #[test]
    fn missing_runtime_is_a_clear_install_error() {
        let dir = std::env::temp_dir().join(format!("liveffi-missing-{}", std::process::id()));
        let Err(err) = SenseVoiceFfi::load(
            &dir,
            Path::new("model.onnx"),
            Path::new("tokens.txt"),
            "zh",
            4,
        ) else {
            panic!("运行库目录缺失时必须返回 Err");
        };
        assert!(err.contains("运行库缺失"), "报错应指向安装：{err}");
        assert!(err.contains("live_subtitles_model_install"));
    }

    #[test]
    fn selected_engine_file_reaches_the_actual_transcriber_loading_boundary() {
        let selected = crate::public_test_fixture::root().join("user-selected-runtime").join(c_api_lib_name());
        let transcriber = SenseVoiceTranscriber::with_engine_path(selected.clone(), PathBuf::from("unused.onnx"), PathBuf::from("unused.txt"));
        let wav = super::super::wav::pcm16_wav(&[100i16; 160]);
        let error = transcriber.transcribe(&wav, "zh", &AtomicBool::new(false)).unwrap_err();
        assert!(error.contains(&selected.display().to_string()), "{error}");
        assert!(error.contains("运行库缺失"));
    }

    /// RED（实机已证实：6s 全零静音窗让 SenseVoice 产生幻觉 cues=1）：
    /// 纯数字静音（全零 PCM16）必须不加载模型就返回空 cue。当前实现
    /// 会懒加载不存在的运行库（Err 而非 Ok(vec![])），此测试红；
    /// 加最低能量门控（|样本|≤1 的数字静音，不挡小音量语音）后绿。
    #[test]
    fn digital_silence_window_returns_empty_cues_without_model() {
        let dir = std::env::temp_dir().join(format!("live-ffi-silence-red-{}", std::process::id()));
        let transcriber = SenseVoiceTranscriber::new(
            dir.join("runtime"),
            dir.join(MODEL_FILE),
            dir.join(TOKENS_FILE),
        );
        // 6 秒纯零 PCM16（与生产默认窗长一致）
        let wav = super::super::wav::pcm16_wav(&vec![0i16; 16_000 * 6]);
        let cancel = AtomicBool::new(false);
        let cues = transcriber
            .transcribe(&wav, "zh", &cancel)
            .expect("纯数字静音必须直接返回空 cue，不得加载模型");
        assert!(cues.is_empty(), "静音窗 cue 应为空，实际：{cues:?}");
    }

    // ============================================================
    // 官方资产集成测试（#[ignore]：需 root installer 先把实机资产落盘到
    // QT_LIVE_ASR_TEST_ROOT（当前 fixture：F:/qtMusic/qt-pc/_tmp/native-tests/
    // qt-native-live-sensevoice-persistent，由 root installer 落盘），
    // 用 cargo test -- --ignored 运行。fixture 根布局与生产 data_root 完全
    // 一致（本模块 installed/sense_voice_paths/runtime_dir 直接可用），
    // 另加 test_wavs/zh.wav（官方 HF revision 2365bae：178,988 B，git blob
    // 24a2bfc5c039f9d97db2cf1f2461699b582e0a90）。
    // ============================================================

    /// fixture 根：--ignored 显式选中即强制存在（缺 env / 目录不存在 =
    /// 测试环境配置错，assert 失败；#[ignore] 已保证普通 suite 不跑这里）。
    fn live_fixture_root() -> std::path::PathBuf {
        let Some(raw) = std::env::var_os("QT_LIVE_ASR_TEST_ROOT") else {
            panic!(
                "未设置 QT_LIVE_ASR_TEST_ROOT（root installer 落盘的 fixture 根，如 F:/qtMusic/qt-pc/_tmp/native-tests/qt-native-live-sensevoice-persistent）"
            );
        };
        let root = std::path::PathBuf::from(raw);
        assert!(root.is_dir(), "QT_LIVE_ASR_TEST_ROOT 不是目录：{}", root.display());
        root
    }

    /// hf-mirror 优先（本机 HF 直连失败已观测），官方源兜底。
    const ZH_WAV_MIRROR_URL: &str = "https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/test_wavs/zh.wav";
    const ZH_WAV_URL: &str = "https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/test_wavs/zh.wav";
    const ZH_WAV_BYTES: u64 = 178_988;
    /// git blob sha1（sha1("blob <len>\0" + 内容)）——与 HF 树 API 的 oid 互验。
    const ZH_WAV_GIT_BLOB: &str = "24a2bfc5c039f9d97db2cf1f2461699b582e0a90";

    /// git blob 摘要（repo 已依赖 sha1 crate，与 range_reader/podcast 同风格）。
    fn git_blob_sha1(bytes: &[u8]) -> String {
        use sha1::{Digest, Sha1};
        let mut hasher = Sha1::new();
        hasher.update(format!("blob {}\0", bytes.len()).as_bytes());
        hasher.update(bytes);
        let digest = hasher.finalize();
        digest.iter().map(|b| format!("{b:02x}")).collect()
    }

    /// 官方 zh.wav 落盘 + 双校验（大小 + git blob sha1）。仅在本 #[ignore]
    /// 测试内下载（生产代码零下载路径）：缺文件时经 HTTPS 拉 HF revision
    /// 2365bae 的 test_wavs/zh.wav 写入 fixture；--ignored 显式选中后任何
    /// 校验失败直接 assert（缺资产 = 假 GREEN 风险，绝不静默跳过）。
    fn official_zh_wav(root: &Path) -> Vec<u8> {
        let dir = root.join("test_wavs");
        let path = dir.join("zh.wav");
        if !path.is_file() {
            std::fs::create_dir_all(&dir).expect("test_wavs 目录创建失败");
            // blocking 配置统一走 net_config（代理跟随设置）；镜像优先、官方源兜底
            let client = crate::net_config::configure_blocking(
                reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(180)),
            )
            .build()
            .expect("HTTP client 构建失败");
            let mut last_err = String::new();
            let mut downloaded: Option<Vec<u8>> = None;
            for url in [ZH_WAV_MIRROR_URL, ZH_WAV_URL] {
                match client.get(url).send() {
                    Ok(response) if response.status().is_success() => match response.bytes() {
                        Ok(bytes) => {
                            downloaded = Some(bytes.to_vec());
                            break;
                        }
                        Err(e) => last_err = format!("{url} 响应读取失败：{e}"),
                    },
                    Ok(response) => last_err = format!("{url} HTTP {}", response.status()),
                    Err(e) => last_err = format!("{url} 连接失败：{e}"),
                }
            }
            let bytes = downloaded
                .unwrap_or_else(|| panic!("官方 zh.wav 下载失败（hf-mirror 优先 / HF 兜底）：{last_err}"));
            std::fs::write(&path, &bytes).expect("zh.wav 落盘失败");
        }
        let wav = std::fs::read(&path).expect("zh.wav 读取失败");
        assert_eq!(wav.len() as u64, ZH_WAV_BYTES, "官方 zh.wav 大小校验失败（预期 178,988 B）");
        assert_eq!(
            git_blob_sha1(&wav),
            ZH_WAV_GIT_BLOB,
            "官方 zh.wav git blob sha1 校验失败（与 HF 树 API oid 互验）"
        );
        wav
    }

    /// 常驻 recognizer 实机加载；--ignored 显式选中时 fixture 缺资产必须
    /// assert 失败（不允许 return skip 造成假 GREEN）。
    fn load_live_ffi(root: &Path, language: &str) -> SenseVoiceFfi {
        assert!(
            super::installed(root),
            "fixture 未装齐（{}）：需要 sense-voice/model.int8.onnx + tokens.txt 与 runtime DLL",
            root.display()
        );
        let (model, tokens) = super::sense_voice_paths(root);
        let started = std::time::Instant::now();
        match SenseVoiceFfi::load(&super::runtime_dir(root).join(c_api_lib_name()), &model, &tokens, language, 4) {
            Ok(ffi) => {
                let load_ms = started.elapsed().as_millis();
                let model_mb = model.metadata().map(|m| m.len() >> 20).unwrap_or(0);
                eprintln!("[live-asr] recognizer 常驻加载 {load_ms}ms（模型 {model_mb}MB）");
                ffi
            }
            Err(e) => panic!("实机加载失败：{e}"),
        }
    }

    /// 官方 zh.wav 两窗常驻计时：只验证结构与真实延迟（RTF），
    /// 不做内容准确率伪断言（no fake accuracy）。
    #[test]
    #[ignore = "需实机 fixture：QT_LIVE_ASR_TEST_ROOT 指向 root installer 落盘的测试资产目录"]
    fn official_zh_wav_two_window_honest_latency() {
        let root = live_fixture_root();
        let wav = official_zh_wav(&root);
        let (samples, rate) = wav_to_f32_mono16k(&wav).expect("官方 zh.wav 应为 16k 单声道 PCM16");
        assert_eq!(rate, 16_000);
        let ffi = load_live_ffi(&root, "zh");
        // 两窗：样本对半分（常驻 recognizer 复用，第二窗不付模型加载成本）
        let mid = samples.len() / 2;
        for (i, half) in [&samples[..mid], &samples[mid..]].iter().enumerate() {
            let started = std::time::Instant::now();
            let json = ffi.transcribe_json(half).expect("实机推理失败");
            let elapsed = started.elapsed().as_millis();
            // 结构断言：合法 JSON 含 text 字段；内容正确性不做伪断言
            let v: serde_json::Value = serde_json::from_str(&json)
                .unwrap_or_else(|e| panic!("结果不是合法 JSON（窗{i}）：{e}\nraw={json}"));
            assert!(v.get("text").is_some(), "结果 JSON 必须含 text 字段（窗{i}）");
            let text_len = v["text"].as_str().map(|s| s.trim().len()).unwrap_or(0);
            let duration_ms = half.len() as u64 * 1000 / 16_000;
            eprintln!(
                "[live-asr] 窗{i}: 音频{duration_ms}ms → 推理{elapsed}ms（RTF {:.2}），文本长度{text_len}",
                elapsed as f64 / duration_ms as f64
            );
        }
    }

    /// 静音两窗常驻计时：真实模型 + 6 秒合成静音（与生产 WINDOW_MS_DEFAULT 一致），
    /// 验证空窗路径与推理延迟下界，输出真实计时。
    #[test]
    #[ignore = "需实机 fixture：QT_LIVE_ASR_TEST_ROOT 指向 root installer 落盘的测试资产目录"]
    fn silent_two_window_latency_with_real_model() {
        let root = live_fixture_root();
        let ffi = load_live_ffi(&root, "zh");
        for i in 0..2 {
            let silence = vec![0.0f32; 16_000 * 6];
            let started = std::time::Instant::now();
            let json = ffi.transcribe_json(&silence).expect("静音推理失败");
            let elapsed = started.elapsed().as_millis();
            let cues = cues_from_result_json(&json, 6_000);
            eprintln!("[live-asr] 静音窗{i}: 6000ms → 推理{elapsed}ms, cues={}", cues.len());
        }
    }

    /// 预热失败必须静默（不 panic、不留下半载状态），且首窗 transcribe 的
    /// 既有报错语义原样保持（运行库缺失 → 安装引导文案）。预热不产生重试风暴。
    #[test]
    fn prewarm_missing_runtime_is_silent_and_transcribe_error_preserved() {
        let dir = std::env::temp_dir().join(format!("live-ffi-prewarm-red-{}", std::process::id()));
        let transcriber = SenseVoiceTranscriber::new(
            dir.join("runtime"),
            dir.join(MODEL_FILE),
            dir.join(TOKENS_FILE),
        );
        // 缺运行库：预热两次都必须静默返回（静默失败，不 panic）
        transcriber.prewarm("zh");
        transcriber.prewarm("zh");
        // 首窗 transcribe 仍按原路径报错：运行库缺失 → 安装引导
        let wav = super::super::wav::pcm16_wav(&vec![100i16; 16_000 * 6]);
        let cancel = AtomicBool::new(false);
        let err = transcriber
            .transcribe(&wav, "zh", &cancel)
            .expect_err("缺运行库时首窗必须报错而不是静默空窗");
        assert!(err.contains("运行库缺失"), "报错应指向运行库缺失：{err}");
        assert!(err.contains("live_subtitles_model_install"), "报错应含安装引导：{err}");
    }

    /// 实机预热诚实计时：prewarm 付一次模型加载；第二次 prewarm 近似零开销
    /// （常驻不重复加载）；预热后的首窗 transcribe 以推理为主（远小于加载）。
    /// 不做内容准确率伪断言，只断言非空 cues 与计时结构。
    #[test]
    #[ignore = "需实机 fixture：QT_LIVE_ASR_TEST_ROOT 指向 root installer 落盘的测试资产目录"]
    fn prewarm_loads_once_then_first_window_is_inference_only() {
        let root = live_fixture_root();
        let (model, tokens) = super::sense_voice_paths(&root);
        let transcriber = SenseVoiceTranscriber::new(super::runtime_dir(&root), model, tokens);
        let started = std::time::Instant::now();
        transcriber.prewarm("zh");
        let load_ms = started.elapsed().as_millis();
        let started = std::time::Instant::now();
        transcriber.prewarm("zh");
        let second_ms = started.elapsed().as_millis();
        assert!(
            second_ms < 200,
            "第二次 prewarm 应近似零开销（已常驻不重复加载），实际 {second_ms}ms"
        );
        let wav = official_zh_wav(&root);
        let cancel = AtomicBool::new(false);
        let started = std::time::Instant::now();
        let cues = transcriber.transcribe(&wav, "zh", &cancel).expect("实机推理失败");
        let infer_ms = started.elapsed().as_millis();
        eprintln!(
            "[live-asr] prewarm 加载 {load_ms}ms；第二次 prewarm {second_ms}ms；预热后首窗 transcribe {infer_ms}ms，cues={}",
            cues.len()
        );
        assert!(!cues.is_empty(), "官方 zh.wav 应产出非空 cues");
        assert!(
            (infer_ms as u64) * 4 < load_ms as u64,
            "预热后首窗应以推理为主而非再次加载：infer {infer_ms}ms vs load {load_ms}ms"
        );
        transcriber.cleanup();
    }
}
