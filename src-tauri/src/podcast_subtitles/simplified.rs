//! 繁体→简体单字转换，只用于语音识别输出；导入字幕与发布方原文保持原样。
//! 字表取自 OpenCC TSCharacters（Apache-2.0）的首候选，与原字相同的保守条目已剔除，
//! 因此「著」「藉」等按 OpenCC 语义保留原字，避免「著作/慰藉」被误改。
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

struct Dictionary {
    chars: HashMap<char, char>,
    phrases: HashMap<String, String>,
    phrase_heads: HashSet<char>,
    max_phrase: usize,
}

fn dictionary() -> &'static Dictionary {
    static DICTIONARY: OnceLock<Dictionary> = OnceLock::new();
    DICTIONARY.get_or_init(|| {
        let mut chars = HashMap::new();
        for line in include_str!("simplified_chars.txt").lines() {
            if line.starts_with('#') {
                continue;
            }
            let mut parts = line.split('\t');
            let (Some(key), Some(replacement)) = (parts.next(), parts.next()) else {
                continue;
            };
            let (Some(key), Some(replacement)) = (key.chars().next(), replacement.chars().next())
            else {
                continue;
            };
            // replacement 取自首字符，本身就是单字；仅需与原字不同。
            if key != replacement {
                chars.insert(key, replacement);
            }
        }
        // 词组优先：OpenCC TSPhrases 保存单字转换无法处理的例外（如「藉口→借口」）。
        let mut phrases = HashMap::new();
        let mut phrase_heads = HashSet::new();
        let mut max_phrase = 0;
        for line in include_str!("simplified_phrases.txt").lines() {
            if line.starts_with('#') {
                continue;
            }
            let mut parts = line.split('\t');
            let (Some(key), Some(replacement)) = (parts.next(), parts.next()) else {
                continue;
            };
            if key != replacement {
                max_phrase = max_phrase.max(key.chars().count());
                phrase_heads.insert(key.chars().next().expect("词组键非空"));
                phrases.insert(key.to_owned(), replacement.to_owned());
            }
        }
        Dictionary { chars, phrases, phrase_heads, max_phrase }
    })
}

/// 识别正文先按最长词组匹配、再按单字转为简体；无对应项时保持原字，
/// 英文、数字与标点不受影响。
pub(crate) fn to_simplified(text: &str) -> String {
    let dictionary = dictionary();
    if !text.chars().any(|ch| dictionary.chars.contains_key(&ch) || dictionary.phrase_heads.contains(&ch)) {
        return text.to_owned();
    }
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut index = 0;
    while index < chars.len() {
        let mut matched = 0usize;
        let mut replacement: Option<&String> = None;
        let upper = dictionary.max_phrase.min(chars.len() - index);
        for length in (1..=upper).rev() {
            let candidate: String = chars[index..index + length].iter().collect();
            if let Some(value) = dictionary.phrases.get(&candidate) {
                matched = length;
                replacement = Some(value);
                break;
            }
        }
        if let Some(value) = replacement {
            out.push_str(value);
            index += matched;
            continue;
        }
        let ch = chars[index];
        out.push(dictionary.chars.get(&ch).copied().unwrap_or(ch));
        index += 1;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traditional_asr_text_converts_to_simplified() {
        assert_eq!(to_simplified("這裡的語音識別"), "这里的语音识别");
        assert_eq!(to_simplified("繁體中文與 English 123"), "繁体中文与 English 123");
        assert_eq!(to_simplified(""), "");
    }

    #[test]
    fn already_simplified_and_conservative_chars_stay_unchanged() {
        assert_eq!(to_simplified("已经是简体字"), "已经是简体字");
        // OpenCC 首候选语义：著、藉 不做单字转换（著作/慰藉 保持原字）。
        assert_eq!(to_simplified("著名作家與慰藉"), "著名作家与慰藉");
        assert_eq!(to_simplified("著名作家與藉口"), "著名作家与借口");
    }

    #[test]
    fn phrase_exceptions_beat_single_char_defaults() {
        // 单字层保留「藉」；词组层把「藉口」转为「借口」。
        assert_eq!(to_simplified("這是藉口"), "这是借口");
        assert_eq!(to_simplified("慰藉"), "慰藉");
    }

    #[test]
    fn table_entries_are_single_char_pairs() {
        let dictionary = dictionary();
        assert!(dictionary.chars.len() > 2500);
        assert_eq!(dictionary.chars.get(&'愛'), Some(&'爱'));
        assert!(dictionary.chars.values().all(|value| !value.is_control() && !value.is_whitespace()));
        assert!(dictionary.chars.iter().all(|(source, target)| source != target));
        for line in include_str!("simplified_chars.txt").lines().filter(|s| !s.is_empty() && !s.starts_with('#')) {
            let (source, target) = line.split_once('\t').expect("one tab-separated conversion per row");
            assert_eq!((source.chars().count(), target.chars().count()), (1, 1), "{line}");
        }
        assert!(!dictionary.phrases.is_empty());
        assert!(dictionary.phrases.iter().all(|(key, value)| key != value));
        assert!(dictionary.max_phrase > 1);
    }
}
