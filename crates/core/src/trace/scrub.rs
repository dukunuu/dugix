//! Secret scrubbing for device-local traces, without regular expressions.

/// Replaces configured secrets and recognizable credential formats.
pub struct Scrubber {
    secrets: Vec<String>,
}

impl Scrubber {
    /// Keep only non-empty secrets of at least eight characters, longest first.
    pub fn new(mut secrets: Vec<String>) -> Self {
        secrets.retain(|secret| secret.chars().count() >= 8);
        secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
        secrets.dedup();
        Self { secrets }
    }

    /// Scrub secrets while retaining surrounding text and bearer prefixes.
    pub fn scrub(&self, text: &str) -> String {
        let mut result = String::with_capacity(text.len());
        let mut offset = 0;
        let mut copied = 0;
        while offset < text.len() {
            let rest = &text[offset..];
            let exact = self
                .secrets
                .iter()
                .find(|secret| rest.starts_with(secret.as_str()))
                .map(|secret| (0, secret.len()));
            let at_boundary = offset == 0 || !key_char(text.as_bytes()[offset - 1]);
            // Match whole credentials before redacting secrets inside their framing.
            let matched = pattern(rest, at_boundary)
                .into_iter()
                .chain(exact)
                .max_by_key(|&(_, end)| end);
            if let Some((keep, end)) = matched {
                result.push_str(&text[copied..offset + keep]);
                result.push_str("[REDACTED]");
                offset += end;
                copied = offset;
            } else {
                // Advance on UTF-8 boundaries, including in ordinary prose.
                offset += rest.chars().next().map_or(1, char::len_utf8);
            }
        }
        result.push_str(&text[copied..]);
        result
    }

    /// Scrub secrets for an in-progress stream, withholding any trailing
    /// partial credential that could complete on a subsequent read.
    #[must_use]
    pub fn scrub_live(&self, text: &str) -> String {
        let mut scrubbed = self.scrub(text);
        let cutoff = self.trailing_partial_secret_start(&scrubbed);
        scrubbed.truncate(cutoff);
        scrubbed
    }

    fn trailing_partial_secret_start(&self, text: &str) -> usize {
        const MIN_SECRET_PREFIX_CHARS: usize = 4;
        let bytes = text.as_bytes();
        let mut cutoff = text.len();

        // Unclosed PEM private key or partial `-----BEGIN ` header.
        for (pos, _) in text.match_indices("-----BEGIN ") {
            if pos > 0 && key_char(bytes[pos - 1]) {
                continue;
            }
            let header = &text[pos + "-----BEGIN ".len()..];
            match header.find("-----") {
                None if !header.contains(['\r', '\n']) => {
                    cutoff = cutoff.min(pos);
                    break;
                }
                Some(end)
                    if header[..end].ends_with("PRIVATE KEY")
                        && !header[..end].contains(['\r', '\n']) =>
                {
                    cutoff = cutoff.min(pos);
                    break;
                }
                _ => {}
            }
        }
        for len in 6.."-----BEGIN ".len() {
            if text.len() >= len {
                let pos = text.len() - len;
                if text.is_char_boundary(pos)
                    && (pos == 0 || !key_char(bytes[pos - 1]))
                    && "-----BEGIN ".starts_with(&text[pos..])
                {
                    cutoff = cutoff.min(pos);
                }
            }
        }

        // Trailing API/AWS token that could finish on the next read.
        let mut token_start = text.len();
        while token_start > 0 && key_char(bytes[token_start - 1]) {
            token_start -= 1;
        }
        let tail = &text[token_start..];
        let token_prefixes = ["sk-", "ghp_", "gho_", "ghs_", "github_pat_"];
        if token_prefixes
            .iter()
            .any(|prefix| tail.starts_with(prefix) || (tail.len() >= 3 && prefix.starts_with(tail)))
            || tail == "AKI"
            || (tail.starts_with("AKIA")
                && tail.len() < 20
                && tail[4..]
                    .bytes()
                    .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit()))
        {
            cutoff = cutoff.min(token_start);
        }

        // Trailing `Bearer <token>` prefix: keep `Bearer `, withhold the token bytes.
        let mut val_start = text.len();
        while val_start > 0 && bearer_char(bytes[val_start - 1]) {
            val_start -= 1;
        }
        if val_start >= 7 && bytes[val_start - 7..val_start].eq_ignore_ascii_case(b"Bearer ") {
            let bearer_start = val_start - 7;
            if bearer_start == 0 || !key_char(bytes[bearer_start - 1]) {
                cutoff = cutoff.min(val_start);
            }
        }

        // Trailing prefix of any configured secret.
        for secret in &self.secrets {
            let mut search_start = text.len().saturating_sub(secret.len().saturating_sub(1));
            while search_start < text.len() && !text.is_char_boundary(search_start) {
                search_start += 1;
            }
            for (pos, _) in text[search_start..].char_indices() {
                let start = search_start + pos;
                let suffix = &text[start..];
                if suffix.chars().count() < MIN_SECRET_PREFIX_CHARS {
                    break;
                }
                if secret.starts_with(suffix) {
                    cutoff = cutoff.min(start);
                    break;
                }
            }
        }

        cutoff
    }
}

fn key_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')
}

fn bearer_char(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
}

fn pattern(text: &str, at_boundary: bool) -> Option<(usize, usize)> {
    if !at_boundary {
        return None;
    }
    if let Some(end) = private_key_end(text) {
        return Some((0, end));
    }
    for prefix in ["sk-", "ghp_", "gho_", "ghs_", "github_pat_"] {
        if let Some(rest) = text.strip_prefix(prefix) {
            let length = rest.bytes().take_while(|&byte| key_char(byte)).count();
            if length >= 20 && rest[..length].bytes().any(|byte| byte.is_ascii_digit()) {
                return Some((0, prefix.len() + length));
            }
        }
    }
    if let Some(rest) = text.strip_prefix("AKIA") {
        let length = rest
            .bytes()
            .take_while(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit())
            .count();
        if length == 16 {
            return Some((0, 20));
        }
    }
    if text
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("Bearer "))
    {
        let length = text[7..]
            .bytes()
            .take_while(|&byte| bearer_char(byte))
            .count();
        if length >= 16 {
            return Some((7, 7 + length));
        }
    }
    None
}

fn private_key_end(text: &str) -> Option<usize> {
    let header = text.strip_prefix("-----BEGIN ")?;
    let label = &header[..header.find("-----")?];
    if !label.ends_with("PRIVATE KEY") || label.contains(['\r', '\n']) {
        return None;
    }
    let body_start = "-----BEGIN ".len() + label.len() + 5;
    let end_marker = format!("-----END {label}-----");
    let end = text[body_start..].find(&end_marker)?;
    Some(body_start + end + end_marker.len())
}

#[cfg(test)]
mod tests {
    use super::Scrubber;

    #[test]
    fn patterns_preserve_ordinary_words_and_slugs() {
        let scrubber = Scrubber::new(Vec::new());
        for text in [
            "risk-assessment-for-the-quarterly-plan",
            "task-management-system-overview",
            "task-management-system-overview-2026",
            "sk-project-management-system-overview",
            "ghp_abcdefghijklmnopqrstuv",
            "gho_abcdefghijklmnopqrstuv",
            "ghs_abcdefghijklmnopqrstuv",
            "github_pat_abcdefghijklmnopqrstuv",
        ] {
            assert_eq!(scrubber.scrub(text), text);
        }
    }

    #[test]
    fn patterns_require_token_boundaries() {
        let scrubber = Scrubber::new(Vec::new());
        for (token, redacted) in [
            ("sk-proj-Abc123def456ghi789jkl012", "[REDACTED]"),
            ("ghp_0123456789abcdefghij", "[REDACTED]"),
            ("gho_0123456789abcdefghij", "[REDACTED]"),
            ("ghs_0123456789abcdefghij", "[REDACTED]"),
            ("github_pat_0123456789abcdefghij", "[REDACTED]"),
            ("AKIA0123456789ABCDEF", "[REDACTED]"),
            ("Bearer 0123456789abcdef", "Bearer [REDACTED]"),
            (
                "-----BEGIN PRIVATE KEY-----\nprivate-body\n-----END PRIVATE KEY-----",
                "[REDACTED]",
            ),
        ] {
            for prefix in ["", "=", "(", "é"] {
                assert_eq!(
                    scrubber.scrub(&format!("{prefix}{token}")),
                    format!("{prefix}{redacted}")
                );
            }
            for prefix in ["x", "0", "_", "-"] {
                let text = format!("{prefix}{token}");
                assert_eq!(scrubber.scrub(&text), text);
            }
        }
        assert_eq!(
            scrubber.scrub("token=sk-proj-Abc123def456ghi789jkl012"),
            "token=[REDACTED]"
        );
        assert_eq!(
            scrubber.scrub("(sk-or-v1-0123456789abcdef0123)"),
            "([REDACTED])"
        );
    }

    #[test]
    fn exact_secrets_match_inside_words_without_digits() {
        let secret = "sk-configured-secret-without-digits";
        let scrubber = Scrubber::new(vec![secret.into()]);
        assert_eq!(scrubber.scrub(&format!("xx{secret}yy")), "xx[REDACTED]yy");
    }

    #[test]
    fn scrub_live_withholds_partial_secrets_until_completed_or_delimited() {
        let scrubber = Scrubber::new(vec![
            "hosttoken-0123456789abcdef".into(),
            "café-secret-1234".into(),
        ]);
        // Partial configured secret is withheld; once completed it becomes [REDACTED].
        assert_eq!(scrubber.scrub_live("token=hosttoken-0123"), "token=");
        assert_eq!(
            scrubber.scrub_live("token=hosttoken-0123456789abcdef\n"),
            "token=[REDACTED]\n"
        );
        // Multibyte UTF-8 secret prefix stays on a valid boundary.
        assert_eq!(scrubber.scrub_live("v=café-sec"), "v=");
        assert_eq!(
            scrubber.scrub_live("v=café-secret-1234\n"),
            "v=[REDACTED]\n"
        );
        // Pattern prefixes are withheld mid-token and released once delimited if benign.
        assert_eq!(scrubber.scrub_live("k=sk-proj-Abc123"), "k=");
        assert_eq!(
            scrubber.scrub_live("sk-project-management\n"),
            "sk-project-management\n"
        );
        assert_eq!(
            scrubber.scrub_live("k=sk-proj-Abc123def456ghi789jkl012\n"),
            "k=[REDACTED]\n"
        );
        assert_eq!(scrubber.scrub_live("ghp_012345"), "");
        assert_eq!(scrubber.scrub_live("AKIA012345"), "");
        assert_eq!(
            scrubber.scrub_live("auth: Bearer 01234567"),
            "auth: Bearer "
        );
        assert_eq!(
            scrubber.scrub_live("auth: Bearer 0123456789abcdef\n"),
            "auth: Bearer [REDACTED]\n"
        );
        // Unclosed PEM private keys are withheld until the END marker completes.
        assert_eq!(
            scrubber.scrub_live("before\n-----BEGIN PRIVATE KEY-----\nSECRET_BODY\n"),
            "before\n"
        );
        assert_eq!(
            scrubber.scrub_live(
                "before\n-----BEGIN PRIVATE KEY-----\nSECRET_BODY\n-----END PRIVATE KEY-----\n"
            ),
            "before\n[REDACTED]\n"
        );
        // Ordinary streamed output is untouched.
        assert_eq!(scrubber.scrub_live("hello world\n"), "hello world\n");
        // The candidate Bearer prefix can start inside a multibyte character.
        assert_eq!(scrubber.scrub_live("😀é中 ABC"), "😀é中 ABC");
    }
}
