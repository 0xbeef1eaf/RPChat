//! Text before speech: tidied the way Chatterbox's own `punc_norm` does, and cut into pieces the
//! model speaks well (Turbo drifts on long inputs). Paralinguistic tags (`[laugh]`) stay whole.

/// Longest piece spoken in one go.
pub const MAX_CHUNK_CHARS: usize = 280;

/// Whitespace collapsed, a capital first letter, unusual punctuation replaced, and a sentence end.
pub fn normalize(text: &str) -> String {
    let mut t: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    for (from, to) in [("...", ", "), ("…", ", "), (":", ","), (" - ", ", "), (";", ", "), ("—", "-"), ("–", "-"), (" ,", ","), ("“", "\""), ("”", "\""), ("‘", "'"), ("’", "'")] {
        t = t.replace(from, to);
    }
    let t = t.split_whitespace().collect::<Vec<_>>().join(" ");
    let t = t.trim_end_matches(',').trim().to_string();
    if t.is_empty() {
        return t;
    }
    let mut chars = t.chars();
    let first = chars.next().unwrap();
    let mut t = first.to_uppercase().collect::<String>() + chars.as_str();
    if !t.ends_with(['.', '!', '?', '-', ',']) {
        t.push('.');
    }
    t
}

/// Pieces of at most `limit` characters, cut at sentence ends, then commas, then spaces; never inside a `[tag]`.
pub fn split_for_speech(text: &str, limit: usize) -> Vec<String> {
    let text = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if text.is_empty() {
        return vec![];
    }
    let mut out = vec![];
    let mut current = String::new();
    for sentence in sentences(&text) {
        for piece in cut(&sentence, limit) {
            if current.is_empty() {
                current = piece;
            } else if current.chars().count() + 1 + piece.chars().count() <= limit {
                current.push(' ');
                current.push_str(&piece);
            } else {
                out.push(std::mem::take(&mut current));
                current = piece;
            }
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

fn sentences(text: &str) -> Vec<String> {
    let mut out = vec![];
    let mut cur = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        cur.push(c);
        if matches!(c, '.' | '!' | '?' | '…') && chars.peek() == Some(&' ') {
            chars.next();
            out.push(std::mem::take(&mut cur));
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn cut(sentence: &str, limit: usize) -> Vec<String> {
    let chars: Vec<char> = sentence.chars().collect();
    if chars.len() <= limit {
        return vec![sentence.to_string()];
    }
    let mut out = vec![];
    let mut rest = chars;
    while rest.len() > limit {
        let window = &rest[..=limit];
        let rfind = |pat: &[char]| (0..window.len().saturating_sub(pat.len() - 1)).rev().find(|&i| window[i..].starts_with(pat));
        let mut at = [rfind(&[',', ' ']), rfind(&[';', ' '])].into_iter().flatten().max();
        if at.is_none_or(|a| a < limit / 3) {
            at = window.iter().rposition(|&c| c == ' ');
        }
        let mut at = at.unwrap_or(limit);
        // Never inside a [tag].
        let open = window[..at].iter().rposition(|&c| c == '[');
        let close = window[..at].iter().rposition(|&c| c == ']');
        if let Some(o) = open {
            if close.is_none_or(|c| o > c) && o > 0 {
                at = o - 1;
            }
        }
        if at == 0 {
            at = limit;
        }
        out.push(rest[..=at].iter().collect::<String>().trim().to_string());
        rest = rest[at + 1..].iter().collect::<String>().trim().chars().collect();
    }
    if !rest.is_empty() {
        out.push(rest.into_iter().collect());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_text_stays_whole() {
        assert_eq!(split_for_speech("Hello there.  How are you?", 280), vec!["Hello there. How are you?"]);
    }

    #[test]
    fn long_text_is_cut_at_sentences_and_keeps_tags() {
        let text = "This is a sentence that goes on for a while. ".repeat(10) + "And then [clear throat] it ends.";
        let pieces = split_for_speech(&text, 120);
        assert!(pieces.iter().all(|p| p.chars().count() <= 120), "{pieces:?}");
        assert_eq!(pieces.join(" "), text.split_whitespace().collect::<Vec<_>>().join(" "));
        assert!(pieces.iter().any(|p| p.contains("[clear throat]")));
    }

    #[test]
    fn a_sentence_without_ends_is_cut_at_spaces() {
        let text = "word ".repeat(200);
        let pieces = split_for_speech(&text, 50);
        assert!(pieces.iter().all(|p| p.chars().count() <= 50));
        assert_eq!(pieces.join(" ").split_whitespace().count(), 200);
    }

    #[test]
    fn a_tag_is_never_split() {
        let text = format!("{} [clear throat] after", "a".repeat(40));
        for p in split_for_speech(&text, 48) {
            assert_eq!(p.matches('[').count(), p.matches(']').count(), "{p}");
        }
    }

    #[test]
    fn normalize_tidies() {
        assert_eq!(normalize("  oh hello   there "), "Oh hello there.");
        assert_eq!(normalize("wait… what?"), "Wait, what?");
        assert_eq!(normalize("ha [laugh]"), "Ha [laugh].");
    }
}
