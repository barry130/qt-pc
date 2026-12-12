//! 第一级曲风识别（0% CPU）：通过 `lofty` 直读音频文件内嵌的 `GENRE` / `TCON` 与 `BPM` / `TBPM` 标签。

use lofty::file::TaggedFileExt;
use lofty::probe::Probe;
use lofty::tag::ItemKey;
use serde::Serialize;
use std::path::Path;

#[derive(Debug, Clone, Serialize, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct EmbeddedStyleTag {
    pub genre: Option<String>,
    pub bpm: Option<u16>,
}

impl EmbeddedStyleTag {
    /// 编码为与移动端一致的 `"genre\tbpm"` 串，便于前端/规则统一解析。
    pub fn to_wire_string(&self) -> String {
        let g = self.genre.as_deref().unwrap_or("").trim();
        match (g.is_empty(), self.bpm) {
            (true, None) => String::new(),
            (false, None) => g.to_owned(),
            (true, Some(b)) => format!("\t{b}"),
            (false, Some(b)) => format!("{g}\t{b}"),
        }
    }
}

fn parse_bpm_str(raw: &str) -> Option<u16> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let num_str: String = trimmed
        .chars()
        .take_while(|c| c.is_ascii_digit() || *c == '.')
        .collect();
    let val = num_str.parse::<f64>().ok()?;
    if !val.is_finite() {
        return None;
    }
    let rounded = val.round() as i64;
    if (45..=220).contains(&rounded) {
        Some(rounded as u16)
    } else {
        None
    }
}

/// 从音频文件读取内嵌流派与 BPM 标签；文件不可读或无标签时返回空结构体而非错误。
pub fn read_embedded_style_tag(path: &Path) -> EmbeddedStyleTag {
    if !path.is_file() {
        return EmbeddedStyleTag::default();
    }
    let Ok(probe) = Probe::open(path) else {
        return EmbeddedStyleTag::default();
    };
    let Ok(tagged) = probe.read() else {
        return EmbeddedStyleTag::default();
    };

    let mut genre: Option<String> = None;
    let mut bpm: Option<u16> = None;

    for tag in tagged.tags() {
        if genre.is_none() {
            if let Some(g) = tag.get_string(ItemKey::Genre) {
                let trimmed = g.trim();
                if !trimmed.is_empty() {
                    genre = Some(trimmed.to_owned());
                }
            }
        }
        if bpm.is_none() {
            if let Some(raw) = tag
                .get_string(ItemKey::Bpm)
                .or_else(|| tag.get_string(ItemKey::IntegerBpm))
            {
                bpm = parse_bpm_str(raw);
            }
        }
        if genre.is_some() && bpm.is_some() {
            break;
        }
    }

    EmbeddedStyleTag { genre, bpm }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_bpm_bounds_and_wire_format() {
        assert_eq!(parse_bpm_str("124"), Some(124));
        assert_eq!(parse_bpm_str("128.4 BPM"), Some(128));
        assert_eq!(parse_bpm_str("20"), None);
        assert_eq!(parse_bpm_str("400"), None);
        assert_eq!(parse_bpm_str("unknown"), None);

        let tag = EmbeddedStyleTag {
            genre: Some("Rock".into()),
            bpm: Some(126),
        };
        assert_eq!(tag.to_wire_string(), "Rock\t126");
    }
}
