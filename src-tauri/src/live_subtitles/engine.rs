//! 实时字幕与播客共用 Whisper 设置、模型校验和 whisper-cli 参数约定。

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::db::Database;
use crate::podcast_subtitles::{recommended_whisper_model_path as model_path, OwnedChild};

use super::session::LiveCue;

/// 与 podcast_subtitles::offline::CONFIG_KEY 同一条设置：设置页只配置一份引擎/模型。
pub const CONFIG_KEY: &str = "native.podcastWhisper";
/// 单窗识别超时：实时会话必须兜底，不能让一次引擎卡死挂住 worker。
pub const RECOGNITION_TIMEOUT: Duration = Duration::from_secs(120);
/// 取消哨兵：wait 循环检测到会话停止时返回（session 工作线程据此终止）。
pub const CANCELLED: &str = "live-subtitles-cancelled";
const MAX_OUTPUT: u64 = 4 * 1024 * 1024;
const MAX_CUES: usize = 500;
const MAX_CUE_CHARS: usize = 2_000;

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    engine_path: String,
    model_path: String,
    cpu_only: bool,
}

pub struct WhisperRuntime {
    pub engine: PathBuf,
    pub model: PathBuf,
    pub cpu_only: bool,
}

fn config(db: &Database) -> Result<Config, String> {
    let raw = db.with(|c| crate::db::store::get_setting(c, CONFIG_KEY))?;
    raw.map(|value| {
        serde_json::from_str(&value)
            .map_err(|_| "本地识别设置无法读取，请重新选择引擎和模型".to_string())
    })
    .unwrap_or_else(|| Ok(Config::default()))
}

fn checked_file(raw: &str, name: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw);
    if !path.is_absolute() {
        return Err(format!("请先选择{name}"));
    }
    let path = path
        .canonicalize()
        .map_err(|_| format!("{name}不存在或无法访问，请重新选择"))?;
    if !path.is_file() {
        return Err(format!("{name}需要是一个文件"));
    }
    Ok(path)
}

fn engine_path(raw: &str) -> Result<PathBuf, String> {
    let path = checked_file(raw, "whisper.cpp 引擎")?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    if !name.eq_ignore_ascii_case(if cfg!(windows) {
        "whisper-cli.exe"
    } else {
        "whisper-cli"
    }) {
        return Err("请选择解压后的 whisper-cli 引擎，保留同目录的依赖文件".to_string());
    }
    Ok(path)
}

pub fn runtime(db: &Database) -> Result<WhisperRuntime, String> {
    let config = config(db)?;
    if config.engine_path.is_empty() || config.model_path.is_empty() {
        return Err("本地识别未配置：请先在播客设置页下载或选择 whisper 引擎与模型".to_string());
    }
    Ok(WhisperRuntime {
        engine: engine_path(&config.engine_path)?,
        model: model_path(&config.model_path)?,
        cpu_only: config.cpu_only,
    })
}

/// 组装 whisper-cli 命令行（与 offline::command 同一口径：-oj -np -mc 0 -l lang -t threads，
/// CPU-only 构建/设置则 -ng；工作目录切到引擎目录以便 DLL 解析）。测试直接断言参数。
pub fn build_command(
    runtime: &WhisperRuntime,
    input: &Path,
    json_output: &Path,
    language: &str,
    threads: u8,
) -> Command {
    let mut command = Command::new(&runtime.engine);
    command
        .args(["-m"])
        .arg(&runtime.model)
        .arg("-f")
        .arg(input)
        .arg("-of")
        .arg(json_output.with_extension(""))
        .args([
            "-oj",
            "-np",
            "-l",
            if language.is_empty() {
                "auto"
            } else {
                language
            },
        ])
        // 长音频的错误上下文会让小模型持续重复同一句话（同 offline 的教训）
        .args(["-mc", "0"])
        .arg("-t")
        .arg(threads.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if runtime.cpu_only {
        command.arg("-ng");
    }
    // DLL / 动态库从所选引擎目录解析；不修改当前应用的工作目录。
    if let Some(parent) = runtime.engine.parent() {
        command.current_dir(parent);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    command
}

fn wait(child: &mut OwnedChild, cancel: &AtomicBool, timeout: Duration) -> Result<(), String> {
    let started = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.to_string());
        }
        match child
            .0
            .try_wait()
            .map_err(|_| "无法读取本地识别进程状态".to_string())?
        {
            Some(status) if status.success() => return Ok(()),
            Some(status) => {
                return Err(format!(
                    "本地识别引擎退出（{}）。请检查模型是否完整、引擎旁 DLL 是否齐全。",
                    status
                        .code()
                        .map(|v| v.to_string())
                        .unwrap_or_else(|| "异常".to_string())
                ));
            }
            None => {}
        }
        if started.elapsed() > timeout {
            return Err("本地识别超时，已停止进程；请使用较小模型或调整线程数后重试".to_string());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// 单窗识别：写 WAV → spawn whisper-cli → 等待（取消/超时感知）→ 解析 result.json。
/// dir 为本会话专属目录（input.wav / result.json），结束后由调用方清理。
pub fn transcribe_window(
    runtime: &WhisperRuntime,
    wav: &[u8],
    dir: &Path,
    language: &str,
    threads: u8,
    cancel: &AtomicBool,
) -> Result<Vec<LiveCue>, String> {
    std::fs::create_dir_all(dir).map_err(|_| "无法创建实时字幕临时目录".to_string())?;
    let input = dir.join("input.wav");
    let output = dir.join("result.json");
    std::fs::write(&input, wav).map_err(|_| "无法写入实时识别音频".to_string())?;
    let _ = std::fs::remove_file(&output);
    let mut child = OwnedChild(
        build_command(runtime, &input, &output, language, threads)
            .spawn()
            .map_err(|_| "无法启动本地识别引擎，请检查 whisper-cli 与依赖文件是否齐全")?,
    );
    wait(&mut child, cancel, RECOGNITION_TIMEOUT)?;
    let mut bytes = Vec::new();
    std::fs::File::open(&output)
        .map_err(|_| "本地识别没有产出结果文件".to_string())?
        .take(MAX_OUTPUT)
        .read_to_end(&mut bytes)
        .map_err(|_| "无法读取本地识别结果".to_string())?;
    let window_ms = wav.len() as i64 / 32 - 44 / 32; // 16k mono PCM16：字节/32 = 毫秒
    parse_cues(&bytes, window_ms)
}

#[derive(Deserialize)]
struct OutputOffset {
    from: i64,
    to: i64,
}

#[derive(Deserialize)]
struct OutputSegment {
    offsets: OutputOffset,
    text: String,
}

#[derive(Deserialize)]
struct Output {
    transcription: Vec<OutputSegment>,
}

/// 解析 whisper-cli 的 JSON 输出为字幕 cue。实时口径比 offline 宽容：
/// 空窗（无声）返回空集而不是错误；时间越界钳到窗内；倒置丢弃；零时长给 1ms 展示。
pub fn parse_cues(bytes: &[u8], window_ms: i64) -> Result<Vec<LiveCue>, String> {
    let output: Output =
        serde_json::from_slice(bytes).map_err(|_| "本地识别结果无法解析".to_string())?;
    if output.transcription.len() > 2_000 {
        return Err("本地识别结果异常（分段过多），已丢弃".to_string());
    }
    let window_ms = window_ms.max(0);
    let mut cues = Vec::new();
    for segment in output.transcription {
        let text = segment.text.trim().to_string();
        if text.is_empty() || text.chars().count() > MAX_CUE_CHARS || cues.len() >= MAX_CUES {
            continue;
        }
        let mut from = segment.offsets.from.max(0);
        let mut to = segment.offsets.to;
        if to < from {
            continue;
        }
        from = from.min(window_ms);
        to = to.min(window_ms);
        if to == from {
            to = (from + 1).min(window_ms);
        }
        cues.push(LiveCue {
            start_ms: from,
            end_ms: to,
            text,
        });
    }
    Ok(cues)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_root() -> std::path::PathBuf {
        let root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("_tmp")
            .join(format!("live-subtitles-unit-{:016x}", fastrand::u64(..)));
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn parse_extracts_cues_with_offsets_and_clamps() {
        let json = r#"{"transcription":[{"offsets":{"from":100,"to":1500},"text":" 你好 "},{"offsets":{"from":1200,"to":999999},"text":"世界"},{"offsets":{"from":50,"to":40},"text":"倒置"},{"offsets":{"from":300,"to":300},"text":"闪现"},{"offsets":{"from":400,"to":600},"text":""}]}"#;
        let cues = parse_cues(json.as_bytes(), 2_000).unwrap();
        assert_eq!(cues.len(), 3);
        assert_eq!(
            (cues[0].start_ms, cues[0].end_ms, cues[0].text.as_str()),
            (100, 1_500, "你好")
        );
        assert_eq!(
            (cues[1].start_ms, cues[1].end_ms),
            (1_200, 2_000),
            "越界终点钳到窗内"
        );
        assert_eq!(
            (cues[2].start_ms, cues[2].end_ms),
            (300, 301),
            "零时长给 1ms 展示"
        );
    }

    #[test]
    fn parse_treats_silence_as_empty_not_error() {
        let cues = parse_cues(br#"{"transcription":[]}"#, 2_000).unwrap();
        assert!(cues.is_empty(), "无声窗应返回空集");
    }

    #[test]
    fn parse_rejects_broken_output() {
        assert!(parse_cues(b"not json", 2_000).is_err());
        assert!(
            parse_cues(b"{}", 2_000).is_err(),
            "缺 transcription 字段按错误处理"
        );
    }

    #[test]
    fn cancellation_and_timeout_release_the_live_whisper_process() {
        use std::io::{BufRead, BufReader};

        for cancelled in [true, false] {
            let mut command = Command::new(std::env::current_exe().unwrap());
            command
                .args([
                    "--exact",
                    "podcast_subtitles::offline::tests::offline_process_fixture",
                    "--ignored",
                    "--nocapture",
                ])
                .env("QT_WHISPER_CHILD_FIXTURE", "1")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x0800_0000);
            }
            let mut child = OwnedChild(command.spawn().unwrap());
            let stdout = child.0.stdout.take().unwrap();
            let (sender, receiver) = std::sync::mpsc::channel();
            let reader = std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    if line.unwrap().contains("ASR_CHILD_READY") {
                        let _ = sender.send("ready");
                    }
                }
                let _ = sender.send("exited");
            });
            assert_eq!(
                receiver.recv_timeout(Duration::from_secs(10)).unwrap(),
                "ready"
            );
            let cancel = AtomicBool::new(cancelled);
            let error = wait(&mut child, &cancel, Duration::from_millis(1)).unwrap_err();
            assert!(error.contains(if cancelled { CANCELLED } else { "超时" }));
            drop(child);
            assert_eq!(
                receiver.recv_timeout(Duration::from_secs(2)).unwrap(),
                "exited"
            );
            reader.join().unwrap();
        }
    }

    #[test]
    fn command_args_match_podcast_contract() {
        let runtime = WhisperRuntime {
            engine: std::path::PathBuf::from(if cfg!(windows) {
                "C:/eng/whisper-cli.exe"
            } else {
                "/eng/whisper-cli"
            }),
            model: std::path::PathBuf::from("C:/models/ggml-base.bin"),
            cpu_only: true,
        };
        let output = Path::new("C:/字幕 工作/result.json");
        let command = build_command(
            &runtime,
            Path::new("C:/w/input.wav"),
            output,
            "",
            4,
        );
        let args: Vec<String> = command
            .get_args()
            .map(|a| a.to_string_lossy().to_string())
            .collect();
        for expected in ["-oj", "-np", "-mc", "0", "-t", "4", "-ng"] {
            assert!(
                args.iter().any(|a| a == expected),
                "缺少参数 {expected}: {args:?}"
            );
        }
        // 空语言 = auto
        let lang_pos = args.iter().position(|a| a == "-l").unwrap();
        assert_eq!(args[lang_pos + 1], "auto");
        let output_pos = args.iter().position(|arg| arg == "-of").unwrap();
        assert_eq!(
            PathBuf::from(format!("{}.json", args[output_pos + 1])),
            output,
            "whisper-cli appends .json to the output prefix"
        );
        assert_eq!(
            command.get_current_dir(),
            runtime.engine.parent(),
            "工作目录必须是引擎目录"
        );
    }

    #[test]
    #[ignore = "requires explicit whisper.cpp engine, base model and public JFK speech fixture"]
    fn live_real_engine_reads_generated_json() {
        use super::super::wav;
        use rodio::Source;

        let runtime = WhisperRuntime {
            engine: engine_path(&std::env::var("QT_WHISPER_ENGINE").unwrap()).unwrap(),
            model: model_path(&std::env::var("QT_WHISPER_MODEL").unwrap()).unwrap(),
            cpu_only: true,
        };
        let input = std::env::var_os("QT_WHISPER_TEST_WAV").unwrap();
        let decoder = crate::audio::decoder::Decoder::new(std::fs::File::open(input).unwrap()).unwrap();
        assert_eq!(decoder.channels().get(), 1);
        assert_eq!(decoder.sample_rate().get(), wav::TARGET_RATE);
        let pcm: Vec<i16> = decoder.take(96_000).map(wav::f32_to_pcm16).collect();
        assert_eq!(pcm.len(), 96_000);
        let audio = wav::pcm16_wav(&pcm);
        let directory = crate::public_test_fixture::root().join("广播字幕 输出");
        let cancel = AtomicBool::new(false);

        for language in ["", "en"] {
            let cues = transcribe_window(&runtime, &audio, &directory, language, 4, &cancel)
                .expect("live recognition must read the JSON produced by whisper-cli");
            let text = cues
                .iter()
                .map(|cue| cue.text.as_str())
                .collect::<Vec<_>>()
                .join(" ")
                .to_lowercase();
            assert!(
                text.contains("fellow"),
                "public speech was not recognized: {text}"
            );
            assert!(cues.iter().all(|cue| {
                cue.start_ms >= 0 && cue.end_ms > cue.start_ms && cue.end_ms <= 6_000
            }));
            assert!(directory.join("result.json").is_file());
            assert!(!directory.join("result.json.json").exists());
            println!("language={language:?}, cues={cues:?}");
        }
    }

    #[test]
    fn runtime_validation_rejects_wrong_engine_and_model() {
        use crate::podcast_subtitles::{
            write_recommended_whisper_fixture, RECOMMENDED_MODEL_BYTES,
        };
        use std::io::{Seek, SeekFrom, Write};

        let root = test_root();
        let wrong_engine = root.join("engine.txt");
        std::fs::write(&wrong_engine, b"x").unwrap();
        assert!(engine_path(wrong_engine.to_str().unwrap()).is_err());

        let model = root.join("ggml-base.bin");
        write_recommended_whisper_fixture(&model);
        let raw = model.to_str().unwrap();
        assert_eq!(model_path(raw).unwrap(), model.canonicalize().unwrap());

        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .open(&model)
            .unwrap();
        file.set_len(RECOMMENDED_MODEL_BYTES - 1).unwrap();
        assert!(model_path(raw).is_err(), "必须拒绝截断的模型");
        file.set_len(RECOMMENDED_MODEL_BYTES).unwrap();
        file.write_all(b"GGUF").unwrap();
        assert!(model_path(raw).is_err(), "必须拒绝 GGUF 头");
        file.rewind().unwrap();
        file.write_all(b"lmgg").unwrap();
        file.seek(SeekFrom::Start(5 * 4)).unwrap();
        file.write_all(&4_u32.to_le_bytes()).unwrap(); // tiny has 4 audio layers, base has 6.
        assert!(model_path(raw).is_err(), "名称和大小正确也须检查 base 架构");
        drop(file);

        std::fs::remove_file(model).unwrap();
        std::fs::remove_file(wrong_engine).unwrap();
        std::fs::remove_dir(root).unwrap();
    }
}
