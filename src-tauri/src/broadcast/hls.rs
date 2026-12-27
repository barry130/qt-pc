use std::{io::Read, time::Duration};

use m3u8_rs::{AlternativeMediaType, KeyMethod, Playlist};
use mpeg2ts::es::StreamType;
use mpeg2ts::ts::{ReadTsPacket, TsPacket, TsPacketReader, TsPayload};
use reqwest::{Client, Response, Url};

const MANIFEST_LIMIT: usize = 512 * 1024;
const SEGMENT_LIMIT: usize = 12 * 1024 * 1024;

fn resolve(base: &Url, uri: &str) -> Result<Url, String> {
    base.join(uri)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .ok_or_else(|| "HLS 线路包含无效的网络地址".into())
}

async fn fetch(client: &Client, url: Url) -> Result<Response, String> {
    client
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .and_then(Response::error_for_status)
        .map_err(|err| format!("HLS 线路连接失败：{}", err.without_url()))
}

async fn read_limited(
    mut response: Response,
    mut bytes: Vec<u8>,
    limit: usize,
) -> Result<Vec<u8>, String> {
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|err| format!("HLS 读取失败：{}", err.without_url()))?
    {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err("HLS 清单或分片超过大小限制".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn audio_payload(bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    if bytes.starts_with(b"ID3")
        || (bytes.len() >= 2 && bytes[0] == 0xff && bytes[1] & 0xe0 == 0xe0)
    {
        return Ok(bytes);
    }
    let (packets, _) = bytes.as_chunks::<{ TsPacket::SIZE }>();
    let table_packet = |pid: u16| {
        packets
            .iter()
            .find(|packet| {
                packet[0] == TsPacket::SYNC_BYTE
                    && packet[1] & 0x40 != 0
                    && (u16::from_be_bytes([packet[1], packet[2]]) & 0x1fff) == pid
            })
            .map(|packet| packet.as_slice())
    };
    let pat = table_packet(0).ok_or("HLS 分片缺少节目表")?;
    let map_pid = match TsPacketReader::new(pat)
        .read_ts_packet()
        .ok()
        .flatten()
        .and_then(|packet| packet.payload)
    {
        Some(TsPayload::Pat(table)) => table
            .table
            .first()
            .map(|program| program.program_map_pid.as_u16()),
        _ => None,
    }
    .ok_or("HLS 节目表格式无效")?;
    let pmt = table_packet(map_pid).ok_or("HLS 分片缺少音轨表")?;
    let mut reader = TsPacketReader::new(pat.chain(pmt).chain(bytes.as_slice()));
    let mut pid = None;
    let mut audio = Vec::new();
    while let Some(packet) = reader
        .read_ts_packet()
        .map_err(|_| "无法解析 HLS 音频分片")?
    {
        match packet.payload {
            Some(TsPayload::Pmt(table)) => {
                pid = table
                    .es_info
                    .iter()
                    .find(|track| {
                        matches!(
                            track.stream_type,
                            StreamType::AdtsAac
                                | StreamType::Mpeg1Audio
                                | StreamType::Mpeg2HalvedSampleRateAudio
                        )
                    })
                    .map(|track| track.elementary_pid);
            }
            Some(TsPayload::PesStart(pes)) if Some(packet.header.pid) == pid => {
                audio.extend_from_slice(&pes.data)
            }
            Some(TsPayload::PesContinuation(data) | TsPayload::Raw(data))
                if Some(packet.header.pid) == pid =>
            {
                audio.extend_from_slice(&data)
            }
            _ => {}
        }
    }
    if audio.is_empty() {
        Err("HLS 分片没有可解码的 AAC 或 MPEG 音轨".into())
    } else {
        Ok(audio)
    }
}

pub(super) async fn stream(
    client: &Client,
    mut response: Response,
    mut prefix: Vec<u8>,
    mut append: impl FnMut(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    let mut next_sequence = None;
    let mut master_depth = 0;
    loop {
        let base = response.url().clone();
        let bytes = read_limited(response, std::mem::take(&mut prefix), MANIFEST_LIMIT).await?;
        let playlist = m3u8_rs::parse_playlist_res(&bytes).map_err(|_| "HLS 直播清单格式无效")?;
        match playlist {
            Playlist::MasterPlaylist(master) => {
                master_depth += 1;
                if master_depth > 3 {
                    return Err("HLS 主清单嵌套过深".into());
                }
                let uri = master
                    .alternatives
                    .iter()
                    .filter(|track| {
                        track.media_type == AlternativeMediaType::Audio && track.uri.is_some()
                    })
                    .max_by_key(|track| (track.default, track.autoselect))
                    .and_then(|track| track.uri.as_deref())
                    .or_else(|| {
                        master
                            .variants
                            .iter()
                            .filter(|variant| !variant.is_i_frame)
                            .min_by_key(|variant| variant.bandwidth)
                            .map(|variant| variant.uri.as_str())
                    })
                    .ok_or("HLS 主清单没有音频线路")?;
                response = fetch(client, resolve(&base, uri)?).await?;
            }
            Playlist::MediaPlaylist(media) => {
                let start = *next_sequence.get_or_insert_with(|| {
                    media.media_sequence.saturating_add(if media.end_list {
                        0
                    } else {
                        media.segments.len().saturating_sub(3) as u64
                    })
                });
                let mut encrypted = false;
                let mut needs_init = false;
                for (index, segment) in media.segments.iter().enumerate() {
                    if let Some(key) = &segment.key {
                        encrypted = key.method != KeyMethod::None;
                    }
                    needs_init |= segment.map.is_some();
                    let sequence = media.media_sequence.saturating_add(index as u64);
                    if sequence < start {
                        continue;
                    }
                    if encrypted || needs_init || segment.byte_range.is_some() {
                        return Err("该 HLS 线路使用暂不支持的加密或分片格式".into());
                    }
                    let segment_response = fetch(client, resolve(&base, &segment.uri)?).await?;
                    let data = read_limited(segment_response, Vec::new(), SEGMENT_LIMIT).await?;
                    append(&audio_payload(data)?)?;
                    next_sequence = Some(sequence.saturating_add(1));
                }
                if media.end_list {
                    return Err("直播流已结束".into());
                }
                tokio::time::sleep(Duration::from_millis(
                    media.target_duration.clamp(1, 10) * 500,
                ))
                .await;
                response = fetch(client, base).await?;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Cursor, Write};

    #[test]
    fn joins_audio_across_transport_packets() {
        // 单节目 AAC 的 PAT、PMT（含 CRC），音轨 PID 为 0x100。
        let mut pat = [0xff; TsPacket::SIZE];
        pat[..21].copy_from_slice(&[
            0x47, 0x40, 0, 0x10, 0, 0, 0xb0, 0x0d, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0,
            0x2a, 0xb1, 0x04, 0xb2,
        ]);
        let mut pmt = [0xff; TsPacket::SIZE];
        pmt[..26].copy_from_slice(&[
            0x47, 0x50, 0, 0x10, 0, 2, 0xb0, 0x12, 0, 1, 0xc1, 0, 0, 0xe1, 0, 0xf0, 0,
            0x0f, 0xe1, 0, 0xf0, 0, 0xb6, 0x9b, 0xc0, 0xd9,
        ]);
        // 同一 PES 的首包和续包分别携带 175、184 字节的不同数据。
        let mut start = [0x55; TsPacket::SIZE];
        start[..13].copy_from_slice(&[0x47, 0x41, 0, 0x10, 0, 0, 1, 0xc0, 1, 0x6a, 0x80, 0, 0]);
        let mut continuation = [0xaa; TsPacket::SIZE];
        continuation[..4].copy_from_slice(&[0x47, 1, 0, 0x11]);
        let segment = [pat, pmt, start, continuation].concat();
        assert_eq!(audio_payload(segment).unwrap(), [&start[13..], &continuation[4..]].concat());
    }

    #[tokio::test]
    async fn follows_audio_rendition_and_reads_each_live_segment_only_once() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = Url::parse(&format!("http://{}/start", listener.local_addr().unwrap())).unwrap();
        let server = std::thread::spawn(move || {
            let mut paths = Vec::new();
            for socket in listener.incoming().take(6) {
                let mut socket = socket.unwrap();
                let mut request = String::new();
                BufReader::new(&socket).read_line(&mut request).unwrap();
                let path = request.split_whitespace().nth(1).unwrap().to_owned();
                let body: &[u8] = match path.as_str() {
                    "/start" => b"#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"a\",NAME=\"Radio\",DEFAULT=YES,URI=\"station/live\"\n#EXT-X-STREAM-INF:BANDWIDTH=8000,AUDIO=\"a\"\nvideo.m3u8\n",
                    "/station/live" if paths.len() == 1 => b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:20\n#EXTINF:2,\na\n#EXTINF:2,\nb\n",
                    "/station/live" => b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:21\n#EXTINF:2,\nb\n#EXTINF:2,\nc\n#EXT-X-ENDLIST\n",
                    "/station/a" => b"\xff\xf1a",
                    "/station/b" => b"\xff\xf1b",
                    "/station/c" => b"\xff\xf1c",
                    other => panic!("unexpected request: {other}"),
                };
                paths.push(path);
                write!(
                    socket,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                )
                .unwrap();
                socket.write_all(body).unwrap();
            }
            paths
        });
        let client = Client::builder().no_proxy().build().unwrap();
        let mut received = Vec::new();
        let response = fetch(&client, url).await.unwrap();
        let result = stream(&client, response, Vec::new(), |bytes| {
            received.push(bytes[2]);
            Ok(())
        })
        .await;
        assert_eq!(result.unwrap_err(), "直播流已结束");
        assert_eq!(received, b"abc");
        assert_eq!(
            server.join().unwrap(),
            [
                "/start",
                "/station/live",
                "/station/a",
                "/station/b",
                "/station/live",
                "/station/c"
            ]
        );
    }

    #[tokio::test]
    #[ignore = "requires live radio.cn and CCTV streams"]
    async fn live_cloud_and_cctv_decode_to_pcm() {
        let cloud = super::super::fetch_stations_cached(0, 0, true)
            .await
            .unwrap();
        let cctv = super::super::cctv_presets();
        let client = Client::builder().user_agent("Mozilla/5.0").build().unwrap();
        for station in [
            cloud
                .iter()
                .find(|station| station.name == "中国之声")
                .unwrap(),
            &cctv[0],
        ] {
            let response = fetch(&client, station.lines[0].url.parse().unwrap())
                .await
                .unwrap();
            let mut samples = 0;
            let result = stream(&client, response, Vec::new(), |bytes| {
                let decoder = crate::audio::decoder::Decoder::new(Cursor::new(bytes.to_vec()))
                    .map_err(|err| err.to_string())?;
                samples += decoder
                    .take(44_100)
                    .filter(|sample| sample.is_finite() && sample.abs() > 0.00001)
                    .count();
                Err("probe complete".into())
            })
            .await;
            assert_eq!(result.unwrap_err(), "probe complete", "{}", station.name);
            assert!(samples > 0, "{}: decoded only silence", station.name);
        }
    }
}
