//! 使用生产解码器逐样本验证 FLAC 定位。fixture 为 12s / 22050Hz 单声道。
use quietmusic_lib::audio::decoder::Decoder;
use rodio::Source;
use std::io::Cursor;
use std::time::Duration;
use symphonia::core::io::ReadOnlySource;

const FIXTURE: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/tone.flac");

#[test]
fn flac_seek_matches_linear_decode_in_both_directions() {
    let open = || Decoder::new(std::fs::File::open(FIXTURE).unwrap()).unwrap();
    let mut dec = open();
    let reference: Vec<_> = open().collect();
    let rate = dec.sample_rate().get() as usize;
    assert_eq!(dec.channels().get(), 1);
    assert_eq!(dec.total_duration(), Some(Duration::from_secs(12)));
    assert_eq!(reference.len(), rate * 12);
    for ms in [8_000, 1_000, 7_420, 0] {
        dec.try_seek(Duration::from_millis(ms)).unwrap();
        let start = ms as usize * rate / 1000;
        let actual: Vec<_> = dec.by_ref().take(4410).collect();
        assert_eq!(actual, &reference[start..start + 4410], "seek to {ms}ms");
    }

    dec.try_seek(Duration::from_secs(60)).unwrap();
    assert_eq!(dec.next(), None);
    dec.try_seek(Duration::ZERO).unwrap();
    assert_eq!(dec.next(), reference.first().copied());
}

#[test]
fn flac_stream_without_random_access_rejects_rewind() {
    let stream = ReadOnlySource::new(Cursor::new(include_bytes!("fixtures/tone.flac")));
    let mut dec = Decoder::new(stream).unwrap();
    assert_eq!(dec.by_ref().take(44100).count(), 44100);
    assert!(dec.try_seek(Duration::ZERO).is_err());
}
