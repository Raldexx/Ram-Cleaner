//! RAM history: a small rolling record of memory usage and cleans, saved as history.json.
//!
//! Think of it as a notebook with three levels of detail, so it never grows out of control:
//!   - the last hour is written down every 10 seconds (full detail),
//!   - the last day is squeezed to one note per minute (an average),
//!   - the last 7 days are squeezed to one note per 5 minutes.
//! Anything older than 7 days is torn out of the notebook.
//!
//! This file has no Tauri code on purpose: it is plain Rust, so the tests at the bottom
//! run anywhere with `cargo test`.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// How long history is kept.
const KEEP_SECS: u64 = 7 * 24 * 3600;
/// Samples younger than this keep full detail.
const RAW_SECS: u64 = 3600;
/// Samples younger than this are averaged per minute; older ones per 5 minutes.
const MINUTE_SECS: u64 = 24 * 3600;
/// Safety cap so a clean-happy user can't make the file huge.
const MAX_CLEANS: usize = 500;

/// One note in the notebook. Short field names keep history.json small.
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
pub struct Sample {
    /// Unix time in seconds
    pub t: u64,
    /// RAM in use, percent
    pub p: f32,
    /// RAM in use, GB
    pub u: f32,
}

/// One "Clean now" or auto clean.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct CleanEvent {
    pub t: u64,
    pub freed_mb: f32,
    pub cleaned: u32,
    pub auto: bool,
}

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
pub struct History {
    pub samples: Vec<Sample>,
    pub cleans: Vec<CleanEvent>,
}

/// What the UI receives: already thinned out so the chart never gets thousands of points.
#[derive(Serialize)]
pub struct HistoryView {
    pub now: u64,
    pub samples: Vec<Sample>,
    pub cleans: Vec<CleanEvent>,
}

pub fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn round_to(value: f64, decimals: i32) -> f32 {
    let k = 10f64.powi(decimals);
    ((value * k).round() / k) as f32
}

/// Running average of the samples that fall into the same time bucket.
struct Bucket {
    start: u64,
    size: u64,
    p: f64,
    u: f64,
    n: u32,
}

impl Bucket {
    fn new(start: u64, size: u64, s: &Sample) -> Self {
        Bucket {
            start,
            size,
            p: s.p as f64,
            u: s.u as f64,
            n: 1,
        }
    }

    fn finish(self) -> Sample {
        let n = self.n as f64;
        Sample {
            t: self.start,
            p: round_to(self.p / n, 1),
            u: round_to(self.u / n, 2),
        }
    }
}

/// Walks the samples in time order and merges neighbours that share a bucket.
/// `size_of` says how wide the bucket is for each sample (1 second = keep as is).
fn bucketize<'a>(
    samples: impl Iterator<Item = &'a Sample>,
    size_of: impl Fn(&Sample) -> u64,
) -> Vec<Sample> {
    let mut out: Vec<Sample> = Vec::new();
    let mut current: Option<Bucket> = None;

    for s in samples {
        let size = size_of(s).max(1);
        let start = s.t / size * size;

        let same_bucket = matches!(&current, Some(b) if b.start == start && b.size == size);
        if same_bucket {
            if let Some(b) = current.as_mut() {
                b.p += s.p as f64;
                b.u += s.u as f64;
                b.n += 1;
            }
        } else {
            if let Some(b) = current.take() {
                out.push(b.finish());
            }
            current = Some(Bucket::new(start, size, s));
        }
    }
    if let Some(b) = current.take() {
        out.push(b.finish());
    }
    out
}

impl History {
    pub fn push_sample(&mut self, s: Sample) {
        // If the PC clock was moved backwards, notes from the "future" would break the order.
        while self.samples.last().map_or(false, |last| last.t > s.t) {
            self.samples.pop();
        }
        self.samples.push(s);
    }

    pub fn push_clean(&mut self, c: CleanEvent) {
        self.cleans.push(c);
        if self.cleans.len() > MAX_CLEANS {
            let extra = self.cleans.len() - MAX_CLEANS;
            self.cleans.drain(..extra);
        }
    }

    /// Tears out old pages and squeezes older notes (see the top of this file).
    /// Safe to run again and again: running it twice changes nothing the second time.
    pub fn compact(&mut self, now: u64) {
        let oldest = now.saturating_sub(KEEP_SECS);
        self.samples.retain(|s| s.t >= oldest);
        self.cleans.retain(|c| c.t >= oldest);

        self.samples = bucketize(self.samples.iter(), |s| {
            let age = now.saturating_sub(s.t);
            if age <= RAW_SECS {
                1
            } else if age <= MINUTE_SECS {
                60
            } else {
                300
            }
        });
    }

    /// The last `range_secs` seconds, thinned to roughly `max_points` points.
    pub fn view(&self, now: u64, range_secs: u64, max_points: usize) -> HistoryView {
        let from = now.saturating_sub(range_secs);
        let points = max_points.clamp(10, 2000) as u64;
        let bucket = (range_secs / points).max(1);

        let samples = bucketize(self.samples.iter().filter(|s| s.t >= from), |_| bucket);
        let cleans = self
            .cleans
            .iter()
            .filter(|c| c.t >= from)
            .cloned()
            .collect();
        HistoryView {
            now,
            samples,
            cleans,
        }
    }
}

/// The history shared by the whole app (registered with Tauri's `manage()`).
pub struct HistoryState {
    inner: Mutex<History>,
    path: PathBuf,
}

impl HistoryState {
    pub fn load(path: PathBuf) -> Self {
        let mut history = std::fs::read_to_string(&path)
            .ok()
            .and_then(|text| serde_json::from_str::<History>(&text).ok())
            .unwrap_or_default();
        history.compact(now_secs());
        HistoryState {
            inner: Mutex::new(history),
            path,
        }
    }

    pub fn push_sample(&self, s: Sample) {
        self.inner.lock().unwrap().push_sample(s);
    }

    pub fn record_clean(&self, freed_mb: f64, cleaned: u32, auto: bool) {
        self.inner.lock().unwrap().push_clean(CleanEvent {
            t: now_secs(),
            freed_mb: round_to(freed_mb, 1),
            cleaned,
            auto,
        });
    }

    pub fn view(&self, range_secs: u64, max_points: usize) -> HistoryView {
        self.inner
            .lock()
            .unwrap()
            .view(now_secs(), range_secs, max_points)
    }

    pub fn clear(&self) {
        *self.inner.lock().unwrap() = History::default();
        self.save();
    }

    /// Writes history.json. It goes to a temporary file first and is then renamed over the
    /// real one, so a crash in the middle of saving can never leave a half-written file.
    pub fn save(&self) {
        let snapshot = {
            let mut h = self.inner.lock().unwrap();
            h.compact(now_secs());
            h.clone()
        };
        if let Some(dir) = self.path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string(&snapshot) {
            let tmp = self.path.with_extension("json.tmp");
            if std::fs::write(&tmp, text).is_ok() {
                let _ = std::fs::rename(&tmp, &self.path);
            }
        }
    }
}

/// Builds one note from the current memory reading (percent and GB are rounded to keep the file small).
pub fn sample_now(percent_used: f64, used_gb: f64) -> Sample {
    Sample {
        t: now_secs(),
        p: round_to(percent_used, 1),
        u: round_to(used_gb, 2),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(t: u64, p: f32) -> Sample {
        Sample { t, p, u: p / 10.0 }
    }

    #[test]
    fn last_hour_keeps_full_detail() {
        let now = 1_000_000;
        let mut h = History::default();
        for i in 0..360 {
            h.push_sample(s(now - 3600 + i * 10, 50.0));
        }
        h.compact(now);
        assert_eq!(h.samples.len(), 360);
    }

    #[test]
    fn older_than_an_hour_becomes_one_note_per_minute() {
        let now = 1_000_000;
        let mut h = History::default();
        // 2 hours ago .. 1h30 ago, every 10 seconds, alternating 40 and 60 -> average 50
        let start = (now - 7200) / 60 * 60;
        for i in 0..180 {
            h.push_sample(s(start + i * 10, if i % 2 == 0 { 40.0 } else { 60.0 }));
        }
        h.compact(now);
        assert_eq!(h.samples.len(), 30); // 180 samples = 30 minutes
        assert!(h.samples.iter().all(|x| (x.p - 50.0).abs() < 0.01));
    }

    #[test]
    fn older_than_a_day_becomes_one_note_per_five_minutes() {
        let now = 2_000_000;
        let mut h = History::default();
        let start = (now - 3 * 86400) / 300 * 300;
        for i in 0..60 {
            h.push_sample(s(start + i * 60, 70.0)); // 1 hour of 1-minute notes
        }
        h.compact(now);
        assert_eq!(h.samples.len(), 12);
    }

    #[test]
    fn compacting_twice_changes_nothing() {
        let now = 3_000_000;
        let mut h = History::default();
        for i in 0..20_000u64 {
            h.push_sample(s(now - 20_000 + i, 30.0 + (i % 50) as f32));
        }
        h.compact(now);
        let once = h.samples.clone();
        h.compact(now);
        assert_eq!(once, h.samples);
    }

    #[test]
    fn week_of_data_stays_small() {
        let now = 5_000_000;
        let mut h = History::default();
        let mut t = now - KEEP_SECS;
        while t <= now {
            h.push_sample(s(t, 55.0));
            t += 10;
        }
        h.compact(now);
        // 360 (last hour) + ~1440 (last day) + ~2016 (week) with a little slack
        assert!(h.samples.len() < 4000, "got {}", h.samples.len());
    }

    #[test]
    fn data_older_than_seven_days_is_dropped() {
        let now = 9_000_000;
        let mut h = History::default();
        h.push_sample(s(now - KEEP_SECS - 100, 90.0));
        h.push_sample(s(now - 10, 40.0));
        h.push_clean(CleanEvent {
            t: now - KEEP_SECS - 5,
            freed_mb: 1.0,
            cleaned: 1,
            auto: false,
        });
        h.compact(now);
        assert_eq!(h.samples.len(), 1);
        assert!(h.cleans.is_empty());
    }

    #[test]
    fn clock_moved_backwards_keeps_order() {
        let mut h = History::default();
        h.push_sample(s(1000, 10.0));
        h.push_sample(s(2000, 20.0));
        h.push_sample(s(1500, 30.0)); // clock jumped back
        let times: Vec<u64> = h.samples.iter().map(|x| x.t).collect();
        assert_eq!(times, vec![1000, 1500]);
    }

    #[test]
    fn view_thins_the_data_and_filters_the_range() {
        let now = 4_000_000;
        let mut h = History::default();
        for i in 0..3600u64 {
            h.push_sample(s(now - 3600 + i, 50.0));
        }
        h.push_clean(CleanEvent {
            t: now - 100,
            freed_mb: 200.0,
            cleaned: 5,
            auto: true,
        });
        h.push_clean(CleanEvent {
            t: now - 90_000,
            freed_mb: 50.0,
            cleaned: 2,
            auto: false,
        });

        let v = h.view(now, 3600, 300);
        assert!(v.samples.len() <= 301, "got {}", v.samples.len());
        assert!(v.samples.len() >= 290);
        assert_eq!(v.cleans.len(), 1); // the old clean is outside the last hour
        assert_eq!(v.now, now);
    }

    #[test]
    fn caps_the_number_of_cleans() {
        let mut h = History::default();
        for i in 0..(MAX_CLEANS as u64 + 50) {
            h.push_clean(CleanEvent {
                t: i,
                freed_mb: 1.0,
                cleaned: 1,
                auto: false,
            });
        }
        assert_eq!(h.cleans.len(), MAX_CLEANS);
        assert_eq!(h.cleans[0].t, 50); // the oldest ones were dropped
    }

    #[test]
    fn save_and_load_round_trip() {
        let dir = std::env::temp_dir().join(format!("ramclean-test-{}", now_secs()));
        let path = dir.join("history.json");
        let state = HistoryState::load(path.clone());
        let now = now_secs();
        state.push_sample(Sample {
            t: now - 5,
            p: 61.5,
            u: 9.8,
        });
        state.record_clean(321.0, 7, true);
        state.save();

        let again = HistoryState::load(path);
        let v = again.view(3600, 300);
        assert_eq!(v.samples.len(), 1);
        assert_eq!(v.cleans.len(), 1);
        assert!(v.cleans[0].auto);
        let _ = std::fs::remove_dir_all(dir);
    }
}
