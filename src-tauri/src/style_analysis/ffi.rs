//! `sherpa-onnx` v2.0.4 AudioTagging C API 动态绑定（CED-Tiny AudioSet 527 类）。
//!
//! 复用与 `live_subtitles/ffi.rs` 相同的平台安全动态库加载方式（Windows 使用
//! `LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS` 确保同目录 `onnxruntime.dll` 正确解析），
//! 并解析 `class_labels_indices.csv` 为每条预测补充 AudioSet 官方 `mid` 作为 `id`。

#![allow(clippy::missing_safety_doc)]

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::fs;
use std::os::raw::{c_char, c_int, c_void};
use std::path::Path;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioTagLabel {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub name: String,
    pub prob: f64,
}

#[repr(C)]
struct OfflineZipformerAudioTaggingModelConfig {
    model: *const c_char,
}

#[repr(C)]
struct AudioTaggingModelConfig {
    zipformer: OfflineZipformerAudioTaggingModelConfig,
    ced: *const c_char,
    num_threads: c_int,
    debug: c_int,
    provider: *const c_char,
}

#[repr(C)]
struct AudioTaggingConfig {
    model: AudioTaggingModelConfig,
    labels: *const c_char,
    top_k: c_int,
}

#[repr(C)]
struct AudioEvent {
    name: *const c_char,
    index: c_int,
    prob: f32,
}

type CreateAudioTaggingFn = unsafe extern "C" fn(*const AudioTaggingConfig) -> *mut c_void;
type DestroyAudioTaggingFn = unsafe extern "C" fn(*mut c_void);
type CreateStreamFn = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
type DestroyStreamFn = unsafe extern "C" fn(*mut c_void);
type AcceptWaveformFn = unsafe extern "C" fn(*mut c_void, c_int, *const f32, c_int);
type ComputeFn = unsafe extern "C" fn(*mut c_void, *mut c_void, c_int) -> *const *const AudioEvent;
type FreeResultsFn = unsafe extern "C" fn(*const *const AudioEvent);

pub struct AudioTaggingEngine {
    _lib: libloading::Library,
    tagger: *mut c_void,
    create_stream: CreateStreamFn,
    destroy_stream: DestroyStreamFn,
    accept_waveform: AcceptWaveformFn,
    compute: ComputeFn,
    free_results: FreeResultsFn,
    destroy_tagger: DestroyAudioTaggingFn,
    mids_by_index: HashMap<i32, String>,
}

unsafe impl Send for AudioTaggingEngine {}

impl Drop for AudioTaggingEngine {
    fn drop(&mut self) {
        if !self.tagger.is_null() {
            unsafe { (self.destroy_tagger)(self.tagger) };
            self.tagger = std::ptr::null_mut();
        }
    }
}

impl AudioTaggingEngine {
    pub fn load(
        lib_path: &Path,
        model_path: &Path,
        labels_path: &Path,
        num_threads: i32,
    ) -> Result<Self, String> {
        if !lib_path.is_file() {
            return Err(format!("sherpa-onnx 运行库不存在：{}", lib_path.display()));
        }
        if !model_path.is_file() || !labels_path.is_file() {
            return Err("CED-Tiny 曲风模型文件不完整".into());
        }

        let lib = unsafe {
            #[cfg(target_os = "windows")]
            {
                use libloading::os::windows::{
                    Library as OsLibrary, LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR,
                };
                let os = OsLibrary::load_with_flags(
                    lib_path,
                    LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_DEFAULT_DIRS,
                )
                .map_err(|e| format!("加载 sherpa-onnx 运行库失败：{e}"))?;
                libloading::Library::from(os)
            }
            #[cfg(not(target_os = "windows"))]
            {
                libloading::Library::new(lib_path)
                    .map_err(|e| format!("加载 sherpa-onnx 运行库失败：{e}"))?
            }
        };

        crate::audio::live_subtitles::ffi::verify_runtime_version(&lib)?;

        let (
            create_tagger,
            destroy_tagger,
            create_stream,
            destroy_stream,
            accept_waveform,
            compute,
            free_results,
        ) = unsafe {
            let create_tagger: CreateAudioTaggingFn =
                *lib.get(b"SherpaOnnxCreateAudioTagging\0")
                    .map_err(|e| format!("缺少 SherpaOnnxCreateAudioTagging：{e}"))?;
            let destroy_tagger: DestroyAudioTaggingFn = *lib
                .get(b"SherpaOnnxDestroyAudioTagging\0")
                .map_err(|e| format!("缺少 SherpaOnnxDestroyAudioTagging：{e}"))?;
            let create_stream: CreateStreamFn = *lib
                .get(b"SherpaOnnxAudioTaggingCreateOfflineStream\0")
                .map_err(|e| format!("缺少 SherpaOnnxAudioTaggingCreateOfflineStream：{e}"))?;
            let destroy_stream: DestroyStreamFn = *lib
                .get(b"SherpaOnnxDestroyOfflineStream\0")
                .map_err(|e| format!("缺少 SherpaOnnxDestroyOfflineStream：{e}"))?;
            let accept_waveform: AcceptWaveformFn = *lib
                .get(b"SherpaOnnxAcceptWaveformOffline\0")
                .map_err(|e| format!("缺少 SherpaOnnxAcceptWaveformOffline：{e}"))?;
            let compute: ComputeFn = *lib
                .get(b"SherpaOnnxAudioTaggingCompute\0")
                .map_err(|e| format!("缺少 SherpaOnnxAudioTaggingCompute：{e}"))?;
            let free_results: FreeResultsFn = *lib
                .get(b"SherpaOnnxAudioTaggingFreeResults\0")
                .map_err(|e| format!("缺少 SherpaOnnxAudioTaggingFreeResults：{e}"))?;
            (
                create_tagger,
                destroy_tagger,
                create_stream,
                destroy_stream,
                accept_waveform,
                compute,
                free_results,
            )
        };

        let ced_c = path_to_cstring(model_path)?;
        let labels_c = path_to_cstring(labels_path)?;
        let provider_c = CString::new("cpu").map_err(|_| "provider 字符串无效")?;

        let config = AudioTaggingConfig {
            model: AudioTaggingModelConfig {
                zipformer: OfflineZipformerAudioTaggingModelConfig {
                    model: std::ptr::null(),
                },
                ced: ced_c.as_ptr(),
                num_threads: num_threads.clamp(1, 4),
                debug: 0,
                provider: provider_c.as_ptr(),
            },
            labels: labels_c.as_ptr(),
            top_k: 12,
        };

        let tagger = unsafe { create_tagger(&config) };
        if tagger.is_null() {
            return Err("SherpaOnnxCreateAudioTagging 初始化失败".into());
        }

        let mids_by_index = fs::read_to_string(labels_path)
            .map(|text| parse_audioset_mids(&text))
            .unwrap_or_default();

        Ok(Self {
            _lib: lib,
            tagger,
            create_stream,
            destroy_stream,
            accept_waveform,
            compute,
            free_results,
            destroy_tagger,
            mids_by_index,
        })
    }

    /// 对 16kHz 单声道 `f32` PCM 推理 Top-K（最多 12）AudioSet 标签。
    pub fn tag_pcm_16k(&self, samples: &[f32], top_k: i32) -> Result<Vec<AudioTagLabel>, String> {
        if samples.is_empty() {
            return Ok(Vec::new());
        }
        let k = top_k.clamp(1, 12);
        let stream = unsafe { (self.create_stream)(self.tagger) };
        if stream.is_null() {
            return Err("AudioTagging 离线流创建失败".into());
        }
        unsafe {
            (self.accept_waveform)(stream, 16_000, samples.as_ptr(), samples.len() as c_int);
        }
        let results = unsafe { (self.compute)(self.tagger, stream, k) };
        unsafe { (self.destroy_stream)(stream) };
        if results.is_null() {
            return Ok(Vec::new());
        }

        let mut out = Vec::new();
        unsafe {
            let mut ptr = results;
            let mut guard = 0usize;
            while !(*ptr).is_null() && guard < 12 {
                let ev = &**ptr;
                let name = if ev.name.is_null() {
                    String::new()
                } else {
                    CStr::from_ptr(ev.name).to_string_lossy().into_owned()
                };
                if !name.is_empty() && ev.prob.is_finite() {
                    let id = self.mids_by_index.get(&ev.index).cloned();
                    out.push(AudioTagLabel {
                        id,
                        name,
                        prob: (ev.prob as f64).clamp(0.0, 1.0),
                    });
                }
                ptr = ptr.add(1);
                guard += 1;
            }
            (self.free_results)(results);
        }
        Ok(out)
    }
}

fn path_to_cstring(path: &Path) -> Result<CString, String> {
    let s = path.to_str().ok_or("模型路径无法编码为 UTF-8")?;
    CString::new(s).map_err(|_| "模型路径含非法 NUL 字节".into())
}

/// 解析 AudioSet `class_labels_indices.csv` 的 `index,mid,display_name` 映射。
pub fn parse_audioset_mids(csv: &str) -> HashMap<i32, String> {
    let mut map = HashMap::new();
    for (line_idx, raw_line) in csv.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() {
            continue;
        }
        if line_idx == 0 && line.starts_with("index,") {
            continue;
        }
        let mut parts = line.splitn(3, ',');
        let Some(idx_str) = parts.next() else {
            continue;
        };
        let Some(mid_str) = parts.next() else {
            continue;
        };
        if let Ok(index) = idx_str.trim().parse::<i32>() {
            let mid = mid_str.trim().trim_matches('"');
            if !mid.is_empty() {
                map.insert(index, mid.to_owned());
            }
        }
    }
    map
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_audioset_csv_with_quoted_names() {
        let csv = "index,mid,display_name\n0,/m/09x0r,Speech\n137,/m/04rlf,\"Music, loud\"\n216,/m/064t9,Pop music\n";
        let map = parse_audioset_mids(csv);
        assert_eq!(map.get(&0).map(String::as_str), Some("/m/09x0r"));
        assert_eq!(map.get(&137).map(String::as_str), Some("/m/04rlf"));
        assert_eq!(map.get(&216).map(String::as_str), Some("/m/064t9"));
    }
}
