use rodio::Source;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

use crate::cache::ActiveCacheFile;

use super::acoustic::TARGET_SAMPLE_RATE;
use super::discogs::ChunkedSincResampler;

const MAX_OFFLINE_DURATION_SEC: u64 = 600;
const MAX_OFFLINE_DOWNLOAD_BYTES: u64 = 200 * 1024 * 1024;
const DECODE_FRAME_BATCH: usize = 4_096;
const DOWNLOAD_CHUNK_BYTES: usize = 32 * 1024;

static OFFLINE_STYLE_HTTP: OnceLock<RwLock<(u64, reqwest::blocking::Client)>> = OnceLock::new();

fn offline_http_client() -> reqwest::blocking::Client {
    crate::net_config::shared_blocking_client(&OFFLINE_STYLE_HTTP, || {
        crate::net_config::configure_blocking(
            reqwest::blocking::Client::builder()
                .user_agent("Mozilla/5.0")
                .pool_max_idle_per_host(0)
                .connect_timeout(Duration::from_secs(8))
                .timeout(Duration::from_secs(90)),
        )
        .build()
        .expect("offline style http client init")
    })
}

pub struct TempAudioFile {
    path: PathBuf,
    _guard: ActiveCacheFile,
}

impl TempAudioFile {
    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempAudioFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn download_url_to_temp_cache(
    url: &str,
    referer: &str,
    cache_dir: &Path,
    cancel: &AtomicBool,
) -> Result<TempAudioFile, String> {
    let trimmed_url = url.trim();
    if trimmed_url.is_empty() {
        return Err("no-audio-source".to_owned());
    }
    if cancel.load(Ordering::SeqCst) {
        return Err("cancelled".to_owned());
    }

    fs::create_dir_all(cache_dir).map_err(|error| format!("创建曲风缓存目录失败：{error}"))?;
    let temp_path = cache_dir.join(format!("style-tmp-{:016x}.part", fastrand::u64(..)));
    let cache_guard = ActiveCacheFile::protect(&temp_path);
    let temp_file = TempAudioFile {
        path: temp_path.clone(),
        _guard: cache_guard,
    };

    let client = offline_http_client();
    let mut request = client.get(trimmed_url);
    let trimmed_referer = referer.trim();
    if !trimmed_referer.is_empty() {
        request = request.header(reqwest::header::REFERER, trimmed_referer);
    }

    let mut response = request
        .send()
        .map_err(|error| format!("下载音频失败：{error}"))?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("下载音频失败：HTTP {}", response.status().as_u16()));
    }
    let expected_bytes = response.content_length();
    if expected_bytes.is_some_and(|length| length > MAX_OFFLINE_DOWNLOAD_BYTES) {
        return Err("音频文件过大，超出离线曲风分析上限".to_owned());
    }

    let mut writer = File::create(&temp_path).map_err(|error| format!("创建临时音频失败：{error}"))?;
    let mut chunk_buf = vec![0u8; DOWNLOAD_CHUNK_BYTES];
    let mut total_bytes = 0u64;
    loop {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".to_owned());
        }
        let bytes_read = response
            .read(&mut chunk_buf)
            .map_err(|error| format!("读取音频流失败：{error}"))?;
        if bytes_read == 0 {
            break;
        }
        total_bytes = total_bytes.saturating_add(bytes_read as u64);
        if total_bytes > MAX_OFFLINE_DOWNLOAD_BYTES {
            return Err("音频文件过大，超出离线曲风分析上限".to_owned());
        }
        writer
            .write_all(&chunk_buf[..bytes_read])
            .map_err(|error| format!("写入临时音频失败：{error}"))?;
    }
    writer
        .flush()
        .map_err(|error| format!("刷新临时音频失败：{error}"))?;
    drop(writer);

    if total_bytes == 0 {
        return Err("下载到的音频内容为空".to_owned());
    }
    if expected_bytes.is_some_and(|length| length != total_bytes) {
        return Err("音频下载不完整".to_owned());
    }
    Ok(temp_file)
}

pub fn decode_file_to_16k_mono(
    path: &Path,
    start_ms: Option<u64>,
    end_ms: Option<u64>,
    cancel: &AtomicBool,
) -> Result<Vec<f32>, String> {
    if cancel.load(Ordering::SeqCst) {
        return Err("cancelled".to_owned());
    }
    let mut decoder = crate::audio::engine::decode_local_file(path)?;
    let channels = usize::from(decoder.channels().get()).max(1);
    let sample_rate = decoder.sample_rate().get();
    if sample_rate == 0 {
        return Err("音频采样率无效".to_owned());
    }

    let start_offset_ms = start_ms.unwrap_or(0);
    if start_offset_ms > 0 {
        let seek_target = Duration::from_millis(start_offset_ms);
        if decoder.try_seek(seek_target).is_err() {
            let skip_frames = ((start_offset_ms as u128).saturating_mul(sample_rate as u128)
                / 1_000) as usize;
            let skip_samples = skip_frames.saturating_mul(channels);
            for skipped in 0..skip_samples {
                if skipped % 16_384 == 0 && cancel.load(Ordering::SeqCst) {
                    return Err("cancelled".to_owned());
                }
                if decoder.next().is_none() {
                    return Err("音频有效时长不足".to_owned());
                }
            }
        }
    }

    let cap_frames = MAX_OFFLINE_DURATION_SEC.saturating_mul(sample_rate as u64) as usize;
    let max_frames = match end_ms {
        Some(end_offset_ms) if end_offset_ms > start_offset_ms => {
            let window_ms = end_offset_ms - start_offset_ms;
            let window_frames = ((window_ms as u128).saturating_mul(sample_rate as u128)
                / 1_000) as usize;
            window_frames.min(cap_frames)
        }
        _ => cap_frames,
    };

    let mut resampler = ChunkedSincResampler::new(sample_rate);
    let mut mono_batch = Vec::with_capacity(DECODE_FRAME_BATCH);
    let mut output_16k = Vec::with_capacity((TARGET_SAMPLE_RATE as usize).saturating_mul(60));
    let mut frames_read = 0usize;
    let inv_channels = 1.0_f32 / channels as f32;

    while frames_read < max_frames {
        if cancel.load(Ordering::SeqCst) {
            return Err("cancelled".to_owned());
        }
        mono_batch.clear();
        let batch_target = DECODE_FRAME_BATCH.min(max_frames - frames_read);
        let mut reached_eof = false;
        for _ in 0..batch_target {
            let Some(first_sample) = decoder.next() else {
                reached_eof = true;
                break;
            };
            let mut sum = if first_sample.is_finite() {
                first_sample
            } else {
                0.0
            };
            let mut channel_count = 1usize;
            for _ in 1..channels {
                let Some(next_sample) = decoder.next() else {
                    reached_eof = true;
                    break;
                };
                if next_sample.is_finite() {
                    sum += next_sample;
                }
                channel_count += 1;
            }
            if channel_count == channels {
                mono_batch.push(sum * inv_channels);
                frames_read += 1;
            } else if channel_count > 0 {
                mono_batch.push(sum / channel_count as f32);
                frames_read += 1;
            }
            if reached_eof {
                break;
            }
        }
        if !mono_batch.is_empty() {
            resampler.push(&mono_batch, &mut output_16k);
        }
        if reached_eof {
            break;
        }
    }

    resampler.finish(&mut output_16k);
    if output_16k.is_empty() {
        return Err("音频解码结果为空".to_owned());
    }
    Ok(output_16k)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::f32::consts::PI;

    fn write_test_wav(path: &Path, sample_rate: u32, channels: u16, duration_sec: usize) {
        let total_frames = sample_rate as usize * duration_sec;
        let data_bytes = (total_frames * usize::from(channels) * 2) as u32;
        let mut bytes = Vec::with_capacity(44 + data_bytes as usize);
        bytes.extend_from_slice(b"RIFF");
        bytes.extend_from_slice(&(36 + data_bytes).to_le_bytes());
        bytes.extend_from_slice(b"WAVE");
        bytes.extend_from_slice(b"fmt ");
        bytes.extend_from_slice(&16u32.to_le_bytes());
        bytes.extend_from_slice(&1u16.to_le_bytes());
        bytes.extend_from_slice(&channels.to_le_bytes());
        bytes.extend_from_slice(&sample_rate.to_le_bytes());
        let byte_rate = sample_rate * u32::from(channels) * 2;
        let block_align = channels * 2;
        bytes.extend_from_slice(&byte_rate.to_le_bytes());
        bytes.extend_from_slice(&block_align.to_le_bytes());
        bytes.extend_from_slice(&16u16.to_le_bytes());
        bytes.extend_from_slice(b"data");
        bytes.extend_from_slice(&data_bytes.to_le_bytes());
        for frame in 0..total_frames {
            let sample = (0.4 * (2.0 * PI * 440.0 * frame as f32 / sample_rate as f32).sin()
                * i16::MAX as f32) as i16;
            for _ in 0..channels {
                bytes.extend_from_slice(&sample.to_le_bytes());
            }
        }
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn decode_file_to_16k_mono_reads_stereo_wav_and_respects_cue_window() {
        let temp_dir = std::env::temp_dir().join(format!("qt-style-offline-{:016x}", fastrand::u64(..)));
        fs::create_dir_all(&temp_dir).unwrap();
        let wav_path = temp_dir.join("tone.wav");
        write_test_wav(&wav_path, 48_000, 2, 6);

        let cancel = AtomicBool::new(false);
        let full = decode_file_to_16k_mono(&wav_path, None, None, &cancel).unwrap();
        assert_eq!(full.len(), 6 * TARGET_SAMPLE_RATE as usize);

        let sliced = decode_file_to_16k_mono(&wav_path, Some(1_000), Some(4_000), &cancel).unwrap();
        assert_eq!(sliced.len(), 3 * TARGET_SAMPLE_RATE as usize);

        let _ = fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn offline_download_rejects_partial_audio_and_cleans_up() {
        let directory = tempfile::tempdir().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/audio", listener.local_addr().unwrap());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut request = [0u8; 4096];
            assert!(stream.read(&mut request).unwrap() > 0);
            stream.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/100\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndata").unwrap();
        });
        let result = download_url_to_temp_cache(&url, "", directory.path(), &AtomicBool::new(false));
        assert!(matches!(result, Err(message) if message.contains("206")));
        server.join().unwrap();
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 0);
    }

    #[test]
    fn temp_audio_file_cleans_up_on_drop() {
        let temp_dir = std::env::temp_dir().join(format!("qt-style-tmp-{:016x}", fastrand::u64(..)));
        fs::create_dir_all(&temp_dir).unwrap();
        let file_path = temp_dir.join("cleanup.part");
        fs::write(&file_path, b"audio-bytes").unwrap();
        {
            let guard = TempAudioFile {
                path: file_path.clone(),
                _guard: ActiveCacheFile::protect(&file_path),
            };
            assert!(guard.path().exists());
        }
        assert!(!file_path.exists());
        let _ = fs::remove_dir_all(&temp_dir);
    }
}
