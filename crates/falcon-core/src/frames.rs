//! Choosing which screenshots are worth keeping.

use std::path::Path;

use image::{RgbImage, imageops::FilterType};

use crate::error::Result;

/// Screenshots sent to the model for one recording.
pub(crate) const MAX_ANALYZED: usize = 24;
const WIDTH: u32 = 1280;
/// Grid used to compare two screens. Fine enough to notice a word being typed.
const GRID: (u32, u32) = (64, 36);
/// How much a cell must change, out of 255, to count.
const CELL_CHANGE: u8 = 12;
/// Changed cells that make a new screen. A moving pointer changes one or two.
const CHANGED_CELLS: usize = 6;
const MIN_GAP_MS: i64 = 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Frame {
    pub name: String,
    pub at_ms: i64,
}

/// Remembers the last screen kept and says whether the next one shows something new.
#[derive(Debug, Default)]
pub(crate) struct Sampler {
    last: Option<(i64, Vec<u8>)>,
}

impl Sampler {
    pub fn is_new(&mut self, at_ms: i64, screen: &RgbImage) -> bool {
        let small = image::imageops::resize(screen, GRID.0, GRID.1, FilterType::Triangle);
        let cells = image::imageops::grayscale(&small).into_raw();
        let new = match &self.last {
            None => true,
            Some((at, _)) if at_ms - at < MIN_GAP_MS => false,
            Some((_, last)) => {
                last.iter().zip(&cells).filter(|(a, b)| a.abs_diff(**b) >= CELL_CHANGE).count() >= CHANGED_CELLS
            }
        };
        if new {
            self.last = Some((at_ms, cells));
        }
        new
    }
}

/// The name carries the time, so a directory of screenshots needs no index.
pub(crate) fn file_name(at_ms: i64) -> String {
    format!("frame-{at_ms:08}.jpg")
}

fn time_of(name: &str) -> Option<i64> {
    name.strip_prefix("frame-")?.strip_suffix(".jpg")?.parse().ok()
}

/// Writes a screenshot, scaled down to what a model can use.
pub(crate) fn save(screen: &RgbImage, directory: &Path, at_ms: i64) -> Result<()> {
    let fitted;
    let screen = if screen.width() > WIDTH {
        let height = (u64::from(screen.height()) * u64::from(WIDTH) / u64::from(screen.width())) as u32;
        fitted = image::imageops::resize(screen, WIDTH, height.max(1), FilterType::Triangle);
        &fitted
    } else {
        screen
    };
    let mut file = std::io::BufWriter::new(std::fs::File::create(directory.join(file_name(at_ms)))?);
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut file, 78)
        .encode_image(screen)
        .map_err(|e| std::io::Error::other(e).into())
}

pub(crate) fn list(directory: &Path) -> Result<Vec<Frame>> {
    let mut frames = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if let Some(at_ms) = time_of(&name) {
            frames.push(Frame { name, at_ms });
        }
    }
    frames.sort_by_key(|f| f.at_ms);
    Ok(frames)
}

/// Spreads the choice over the whole recording, always keeping the first and the last.
pub(crate) fn choose(frames: Vec<Frame>, max: usize) -> Vec<Frame> {
    if frames.len() <= max || max < 2 {
        return frames;
    }
    let last = frames.len() - 1;
    (0..max).map(|n| frames[n * last / (max - 1)].clone()).collect()
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use image::Rgb;

    fn screen() -> RgbImage {
        RgbImage::from_pixel(1920, 1080, Rgb([245, 245, 247]))
    }

    fn paint(image: &mut RgbImage, x: u32, y: u32, w: u32, h: u32) {
        for (px, py) in (x..x + w).flat_map(|px| (y..y + h).map(move |py| (px, py))) {
            image.put_pixel(px, py, Rgb([20, 20, 20]));
        }
    }

    #[test]
    fn only_screens_that_changed_are_kept() {
        let mut sampler = Sampler::default();
        let plain = screen();
        assert!(sampler.is_new(0, &plain));
        assert!(!sampler.is_new(5_000, &plain), "nothing changed");

        let mut pointer = screen();
        paint(&mut pointer, 400, 400, 14, 20);
        assert!(!sampler.is_new(6_000, &pointer), "a pointer is not a new screen");

        let mut typed = screen();
        paint(&mut typed, 400, 400, 320, 24);
        assert!(sampler.is_new(7_000, &typed), "a typed sentence is");
        assert!(!sampler.is_new(7_400, &plain), "too soon after the last one");
        assert!(sampler.is_new(9_000, &plain));
    }

    #[test]
    fn saved_screens_are_scaled_and_listed_in_order() {
        let dir = tempfile::tempdir().unwrap();
        save(&screen(), dir.path(), 12_000).unwrap();
        save(&screen(), dir.path(), 3_000).unwrap();
        std::fs::write(dir.path().join("narration.wav"), b"x").unwrap();
        let frames = list(dir.path()).unwrap();
        assert_eq!(frames.iter().map(|f| f.at_ms).collect::<Vec<_>>(), [3_000, 12_000]);
        let saved = image::open(dir.path().join(&frames[0].name)).unwrap();
        assert_eq!((saved.width(), saved.height()), (1280, 720));
    }

    #[test]
    fn a_long_recording_is_thinned_evenly() {
        let frames: Vec<_> = (0..100).map(|n| Frame { name: file_name(n * 1000), at_ms: n * 1000 }).collect();
        let chosen = choose(frames, 10);
        assert_eq!(chosen.len(), 10);
        assert_eq!((chosen[0].at_ms, chosen[9].at_ms), (0, 99_000));
    }
}
