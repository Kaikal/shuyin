//! iOS 后台切歌时 WebView 可能已暂停。预取、磁盘、网络都保留原文，
//! 只在绑定到当前播放时间轴时转换一次，避免在逐帧更新时查词典。
#[derive(Clone, Copy, Default, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LyricScript {
    #[default]
    Simplified,
    Traditional,
    Original,
}

#[cfg(any(target_os = "ios", test))]
impl LyricScript {
    pub fn apply(self, lines: &mut [String]) {
        use ferrous_opencc::{config::BuiltinConfig, OpenCC};
        use std::sync::OnceLock;
        use unicode_script::{Script, UnicodeScript};

        static SIMPLIFIED: OnceLock<Option<OpenCC>> = OnceLock::new();
        static TRADITIONAL: OnceLock<Option<OpenCC>> = OnceLock::new();
        let (dict, config) = match self {
            Self::Original => return,
            Self::Simplified => (&SIMPLIFIED, BuiltinConfig::Tw2s),
            Self::Traditional => (&TRADITIONAL, BuiltinConfig::S2tw),
        };
        // 与前端 lyricScript.ts 同步，含假名或谚文时保护整首。
        let mut han = false;
        for ch in lines.iter().flat_map(|s| s.chars()) {
            match ch.script() {
                Script::Hiragana | Script::Katakana | Script::Hangul => return,
                Script::Han => han = true,
                _ => {}
            }
        }
        if !han {
            return;
        }
        if let Some(converter) = dict.get_or_init(|| OpenCC::from_config(config).ok()) {
            for line in lines {
                *line = converter.convert(line);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::LyricScript;

    #[test]
    fn renders_both_directions_from_original_lines() {
        let original = ["測試".to_string(), "头发 123".to_string()];
        for (mode, expected) in [
            ("simplified", ["测试", "头发 123"]),
            ("traditional", ["測試", "頭髮 123"]),
            ("original", ["測試", "头发 123"]),
        ] {
            let mut lines = original.clone();
            serde_json::from_value::<LyricScript>(serde_json::json!(mode))
                .unwrap()
                .apply(&mut lines);
            assert_eq!(lines, expected);
        }
    }

    #[test]
    fn protects_all_lines_if_any_contains_kana_or_hangul() {
        for text in ["かな", "テスト", "테스트"] {
            let mut lines = ["繁體".to_string(), text.to_string()];
            LyricScript::default().apply(&mut lines);
            assert_eq!(lines, ["繁體", text]);
        }
    }
}
