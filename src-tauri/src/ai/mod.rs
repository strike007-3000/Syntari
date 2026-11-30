pub mod engine;

use engine::TranscriptChunk;
use std::sync::Mutex;

pub const LOOKBACK_MS: u64 = 45_000;
pub const LOOKAHEAD_MS: u64 = 10_000;

pub type Transcript = Mutex<Vec<TranscriptChunk>>;

/// The user's word list (names, jargon): one comma-joined line, set from Settings and read when a prompt is built.
static TERMS: Mutex<String> = Mutex::new(String::new());

pub fn set_terms(raw: &str) {
    let list: Vec<&str> = raw.split([',', '\n']).map(str::trim).filter(|t| !t.is_empty()).collect();
    *TERMS.lock().unwrap() = list.join(", ").chars().take(1500).collect(); // shortcut: a hard cap, so a huge list can't crowd out the transcript
}

/// A line to append to a system prompt; empty when there is no word list.
pub fn terms_hint() -> String {
    let t = TERMS.lock().unwrap();
    if t.is_empty() { String::new() } else { format!("\nKnown names and terms (spell them exactly like this when the text refers to them; never take facts from this list): {t}") }
}

/// Converts millisecond-based session timestamp to seconds for Foundry Engine.
pub fn ms_to_secs(ms: u64) -> f64 {
    ms as f64 / 1000.0
}

/// Calculates the temporal window bounds [t_min, t_max] for a given timestamp in ms.
pub fn calculate_window_bounds(ts_ms: u64) -> (f64, f64) {
    let t_min = (ms_to_secs(ts_ms.saturating_sub(LOOKBACK_MS))).max(0.0);
    let t_max = ms_to_secs(ts_ms + LOOKAHEAD_MS);
    (t_min, t_max)
}

/// Slices the temporal lookback window [ts - 45s, ts + 10s].
pub fn get_window_chunks(tr: &Transcript, ts_ms: u64) -> Vec<TranscriptChunk> {
    let t_curr = ms_to_secs(ts_ms);
    let (t_min, t_max) = calculate_window_bounds(ts_ms);

    let history = tr.lock().unwrap();
    let chunks: Vec<TranscriptChunk> = history
        .iter()
        .filter(|c| c.end >= t_min && c.start <= t_max)
        .cloned()
        .collect();

    eprintln!(
        "[Syntari AI Window] Note ts={:.1}s -> window [{:.1}s, {:.1}s] ({} chunks matched)",
        t_curr, t_min, t_max, chunks.len()
    );
    chunks
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn word_list_is_cleaned_and_hinted() {
        set_terms(" Syntari,\n Foundry Local ,, ");
        assert!(terms_hint().ends_with(": Syntari, Foundry Local"));
        set_terms("  ");
        assert_eq!(terms_hint(), "");
    }

    #[test]
    fn test_context_window_normal() {
        // T = 60.0s -> 60_000ms
        let (t_min, t_max) = calculate_window_bounds(60_000);
        assert_eq!(t_min, 15.0);
        assert_eq!(t_max, 70.0);
    }

    #[test]
    fn test_context_window_boundary_clamped() {
        // T = 10.0s -> 10_000ms, clamped to 0.0
        let (t_min, t_max) = calculate_window_bounds(10_000);
        assert_eq!(t_min, 0.0);
        assert_eq!(t_max, 20.0);
    }
}

