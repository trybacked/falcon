//! Recording the screen and the microphone, without any other program installed.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use cpal::traits::{DeviceTrait as _, HostTrait as _, StreamTrait as _};
use image::RgbImage;
use xcap::Monitor;

use crate::error::{Error, Result};
use crate::frames::{self, Sampler};
use crate::sources::{NARRATION, Recording};

const BETWEEN_SCREENS: Duration = Duration::from_secs(1);
/// What speech recognition works with; anything more only makes the file larger.
const SPEECH_RATE: u32 = 16_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Screen {
    pub id: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

fn failed(error: impl std::fmt::Display) -> Error {
    Error::Capture(error.to_string())
}

/// The screens that can be recorded, the main one first.
pub fn screens() -> Result<Vec<Screen>> {
    let mut screens: Vec<_> = Monitor::all()
        .map_err(failed)?
        .into_iter()
        .filter_map(|m| {
            Some(Screen {
                id: m.id().ok()?,
                name: m.name().unwrap_or_default(),
                width: m.width().ok()?,
                height: m.height().ok()?,
                primary: m.is_primary().unwrap_or(false),
            })
        })
        .collect();
    screens.sort_by_key(|s| !s.primary);
    Ok(screens)
}

pub fn has_microphone() -> bool {
    // Some systems list a default device with nothing behind it.
    cpal::default_host().default_input_device().is_some_and(|d| d.default_input_config().is_ok())
}

/// What to record.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CaptureOptions {
    /// `None` records no screen; `Some(None)` records the main one.
    pub screen: Option<Option<u32>>,
    pub microphone: bool,
    pub max: Duration,
}

#[derive(Debug, Default)]
struct Shared {
    stop: AtomicBool,
    screens: AtomicUsize,
    /// Loudness of the last moment, from 0 to 1, as the bits of an `f32`.
    level: AtomicU32,
    problem: Mutex<Option<String>>,
}

impl Shared {
    fn stopped(&self) -> bool {
        self.stop.load(Ordering::Relaxed)
    }

    fn fail(&self, problem: impl std::fmt::Display) {
        *self.problem.lock().unwrap_or_else(PoisonError::into_inner) = Some(problem.to_string());
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// A recording in progress. Dropping it stops everything and deletes what was recorded.
#[derive(Debug)]
pub struct Recorder {
    shared: Arc<Shared>,
    workers: Vec<JoinHandle<()>>,
    directory: PathBuf,
    started: Instant,
    kept: bool,
}

impl Recorder {
    /// Starts recording into a new directory under `parent`.
    pub fn start(parent: &Path, options: CaptureOptions) -> Result<Self> {
        let directory = parent.join(crate::store::new_id());
        std::fs::create_dir_all(&directory)?;
        let mut recorder =
            Self { shared: Arc::default(), workers: Vec::new(), directory, started: Instant::now(), kept: false };
        // Screen and microphone handles must stay on the thread that opened them.
        let (ready, opened) = channel();
        if let Some(screen) = options.screen {
            let (shared, directory, ready, started) =
                (recorder.shared.clone(), recorder.directory.clone(), ready.clone(), recorder.started);
            recorder.workers.push(std::thread::spawn(move || {
                record_screen(&shared, &directory, screen, started, options.max, &ready);
            }));
        }
        if options.microphone {
            let (shared, path, ready, started) =
                (recorder.shared.clone(), recorder.directory.join(NARRATION), ready.clone(), recorder.started);
            recorder.workers.push(std::thread::spawn(move || {
                record_microphone(&shared, &path, started, options.max, &ready);
            }));
        }
        drop(ready);
        for _ in 0..recorder.workers.len() {
            opened.recv().map_err(failed)??;
        }
        Ok(recorder)
    }

    pub fn elapsed(&self) -> Duration {
        self.started.elapsed()
    }

    /// Loudness of the microphone right now, from 0 to 1.
    pub fn level(&self) -> f32 {
        f32::from_bits(self.shared.level.load(Ordering::Relaxed))
    }

    /// False once the time limit was reached or a device disappeared.
    pub fn is_running(&self) -> bool {
        !self.shared.stopped() && !self.workers.iter().any(JoinHandle::is_finished)
    }

    /// Stops and returns what was recorded.
    pub fn stop(mut self) -> Result<Recording> {
        let duration = self.elapsed();
        self.finish();
        if let Some(problem) = self.shared.problem.lock().unwrap_or_else(PoisonError::into_inner).take() {
            return Err(Error::Capture(problem));
        }
        self.kept = true;
        Ok(Recording {
            directory: self.directory.clone(),
            duration_ms: i64::try_from(duration.as_millis()).unwrap_or(i64::MAX),
            screens: self.shared.screens.load(Ordering::Relaxed),
        })
    }

    fn finish(&mut self) {
        self.shared.stop.store(true, Ordering::Relaxed);
        for worker in self.workers.drain(..) {
            if worker.join().is_err() {
                self.shared.fail("a recording thread stopped");
            }
        }
    }
}

impl Drop for Recorder {
    fn drop(&mut self) {
        self.finish();
        if !self.kept {
            let _ = std::fs::remove_dir_all(&self.directory);
        }
    }
}

type Opened = Sender<Result<()>>;

fn find(screen: Option<u32>) -> Result<Monitor> {
    let mut monitors = Monitor::all().map_err(failed)?;
    let wanted = monitors
        .iter()
        .position(|m| match screen {
            Some(id) => m.id().is_ok_and(|i| i == id),
            None => m.is_primary().unwrap_or(false),
        })
        .unwrap_or(0);
    if monitors.is_empty() { Err(failed("no screen")) } else { Ok(monitors.swap_remove(wanted)) }
}

fn grab(monitor: &Monitor) -> Result<RgbImage> {
    let screen = monitor.capture_image().map_err(failed)?;
    let (width, height) = screen.dimensions();
    let rgb = screen.into_raw().as_chunks::<4>().0.iter().flat_map(|p| [p[0], p[1], p[2]]).collect();
    RgbImage::from_raw(width, height, rgb).ok_or_else(|| failed("unexpected screen format"))
}

fn record_screen(
    shared: &Shared,
    directory: &Path,
    screen: Option<u32>,
    started: Instant,
    max: Duration,
    ready: &Opened,
) {
    let first = find(screen).and_then(|m| grab(&m).map(|image| (m, image)));
    let (monitor, mut image) = match first {
        Ok(opened) => opened,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    let _ = ready.send(Ok(()));
    let mut sampler = Sampler::default();
    let mut missed = 0;
    loop {
        let at = started.elapsed();
        let at_ms = i64::try_from(at.as_millis()).unwrap_or(i64::MAX);
        if sampler.is_new(at_ms, &image) {
            if let Err(e) = frames::save(&image, directory, at_ms) {
                return shared.fail(e);
            }
            shared.screens.fetch_add(1, Ordering::Relaxed);
        }
        let next = at + BETWEEN_SCREENS;
        loop {
            while started.elapsed() < next && !shared.stopped() {
                std::thread::sleep(Duration::from_millis(50));
            }
            if shared.stopped() || started.elapsed() >= max {
                return;
            }
            // A screen can be unavailable for a moment, for example while the computer is locked.
            match grab(&monitor) {
                Ok(taken) => {
                    image = taken;
                    missed = 0;
                    break;
                }
                Err(e) if missed >= 30 => return shared.fail(e),
                Err(_) => {
                    missed += 1;
                    std::thread::sleep(BETWEEN_SCREENS);
                }
            }
        }
    }
}

/// Turns what the microphone gives into mono at [`SPEECH_RATE`], averaging what falls in each sample.
#[derive(Debug)]
struct Resampler {
    channels: usize,
    rate: u32,
    clock: u32,
    sum: f32,
    count: u32,
}

impl Resampler {
    fn new(channels: u16, rate: u32) -> Self {
        Self { channels: usize::from(channels.max(1)), rate, clock: 0, sum: 0.0, count: 0 }
    }

    fn push(&mut self, samples: &[f32], out: &mut Vec<i16>) {
        for frame in samples.chunks_exact(self.channels) {
            self.sum += frame.iter().sum::<f32>() / self.channels as f32;
            self.count += 1;
            self.clock += SPEECH_RATE;
            if self.clock >= self.rate {
                let sample = (self.sum / self.count as f32).clamp(-1.0, 1.0);
                // Slower microphones repeat the sample until the clock catches up.
                while self.clock >= self.rate {
                    out.push((sample * f32::from(i16::MAX)) as i16);
                    self.clock -= self.rate;
                }
                (self.sum, self.count) = (0.0, 0);
            }
        }
    }
}

fn open_microphone(sound: Sender<Vec<f32>>, shared: Arc<Mutex<Option<String>>>) -> Result<(cpal::Stream, Resampler)> {
    let device = cpal::default_host().default_input_device().ok_or_else(|| failed("no microphone"))?;
    let supported = device.default_input_config().map_err(failed)?;
    let resampler = Resampler::new(supported.channels(), supported.sample_rate().0);
    let config = supported.config();
    let on_error =
        move |e: cpal::StreamError| *shared.lock().unwrap_or_else(PoisonError::into_inner) = Some(e.to_string());

    fn stream<T: cpal::SizedSample>(
        device: &cpal::Device,
        config: &cpal::StreamConfig,
        sound: Sender<Vec<f32>>,
        on_error: impl FnMut(cpal::StreamError) + Send + 'static,
    ) -> Result<cpal::Stream>
    where
        f32: cpal::FromSample<T>,
    {
        let send = move |data: &[T], _: &cpal::InputCallbackInfo| {
            let _ = sound.send(data.iter().map(|s| cpal::Sample::to_sample::<f32>(*s)).collect());
        };
        device.build_input_stream(config, send, on_error, None).map_err(failed)
    }
    let stream = match supported.sample_format() {
        cpal::SampleFormat::I16 => stream::<i16>(&device, &config, sound, on_error)?,
        cpal::SampleFormat::U16 => stream::<u16>(&device, &config, sound, on_error)?,
        cpal::SampleFormat::I32 => stream::<i32>(&device, &config, sound, on_error)?,
        cpal::SampleFormat::F32 => stream::<f32>(&device, &config, sound, on_error)?,
        other => return Err(failed(format!("microphone format {other}"))),
    };
    stream.play().map_err(failed)?;
    Ok((stream, resampler))
}

fn record_microphone(shared: &Shared, path: &Path, started: Instant, max: Duration, ready: &Opened) {
    let (sender, sound) = channel();
    let lost = Arc::new(Mutex::new(None));
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: SPEECH_RATE,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let opened = open_microphone(sender, lost.clone())
        .and_then(|(stream, resampler)| Ok((stream, resampler, hound::WavWriter::create(path, spec).map_err(failed)?)));
    let (stream, mut resampler, mut file) = match opened {
        Ok(opened) => opened,
        Err(e) => {
            let _ = ready.send(Err(e));
            return;
        }
    };
    let _ = ready.send(Ok(()));
    let mut write = |sound: &Receiver<Vec<f32>>, wait: Duration| -> Result<(), String> {
        let Ok(samples) = sound.recv_timeout(wait) else {
            return Ok(());
        };
        let mut speech = Vec::with_capacity(samples.len());
        resampler.push(&samples, &mut speech);
        let power = samples.iter().map(|s| s * s).sum::<f32>() / samples.len().max(1) as f32;
        shared.level.store((power.sqrt() * 4.0).min(1.0).to_bits(), Ordering::Relaxed);
        speech.into_iter().try_for_each(|s| file.write_sample(s)).map_err(|e| e.to_string())
    };
    let mut outcome = Ok(());
    while outcome.is_ok() && !shared.stopped() && started.elapsed() < max {
        outcome = write(&sound, Duration::from_millis(100));
        if let Some(problem) = lost.lock().unwrap_or_else(PoisonError::into_inner).take() {
            outcome = Err(problem);
        }
    }
    drop(stream);
    let outcome = outcome.and_then(|()| file.finalize().map_err(|e| e.to_string()));
    if let Err(problem) = outcome {
        shared.fail(problem);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sound_becomes_mono_at_speech_rate() {
        let mut out = Vec::new();
        let mut stereo = Resampler::new(2, 48_000);
        // One second, with opposite channels: they cancel out.
        stereo.push(&[0.5, -0.5].repeat(48_000), &mut out);
        assert_eq!(out.len(), 16_000);
        assert!(out.iter().all(|s| *s == 0));

        out.clear();
        Resampler::new(1, 44_100).push(&vec![0.5; 44_100], &mut out);
        assert_eq!(out.len(), 16_000);
        assert!(out.iter().all(|s| (*s - 16_383).abs() <= 1));

        out.clear();
        Resampler::new(1, 8_000).push(&vec![1.0; 8_000], &mut out);
        assert_eq!(out.len(), 16_000, "slow microphones are stretched, not sped up");
    }
}
