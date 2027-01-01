//! Videos made elsewhere are the only thing that needs FFmpeg.

use std::path::Path;
use std::process::Stdio;

use tokio::process::Command;

use crate::error::{Error, Result};
use crate::frames::{self, Sampler};
use crate::sources::NARRATION;

fn ffmpeg() -> Command {
    let program = std::env::var_os("FFMPEG_PATH").filter(|v| !v.is_empty()).unwrap_or_else(|| "ffmpeg".into());
    let mut command = Command::new(program);
    command.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // No console window.
    command
}

pub(crate) async fn is_installed() -> bool {
    ffmpeg().arg("-version").status().await.is_ok_and(|s| s.success())
}

/// Turns a video into the same directory a recording made by Falcon has: the screens that changed
/// and the narration. Returns the duration.
pub(crate) async fn unpack(video: &Path, directory: &Path, max_minutes: u64) -> Result<i64> {
    if !is_installed().await {
        return Err(Error::MissingTool("FFmpeg"));
    }
    let unreadable = || Error::UnreadableFile(video.file_name().unwrap_or_default().to_string_lossy().into_owned());
    let scratch = directory.join("scratch");
    let _ = std::fs::remove_dir_all(&scratch);
    std::fs::create_dir_all(&scratch)?;
    let limit = (max_minutes * 60 + 5).to_string();
    // One screen per second is what Falcon records on its own, too.
    ffmpeg()
        .args(["-v", "error", "-y", "-t", &limit, "-i"])
        .arg(video)
        .args(["-vf", "fps=1,scale='min(1280,iw)':-2,format=yuvj420p", "-q:v", "3"])
        .arg(scratch.join("%06d.jpg"))
        .status()
        .await?;
    let (from, to) = (scratch.clone(), directory.to_path_buf());
    let seconds = tokio::task::spawn_blocking(move || keep_changed(&from, &to)).await.map_err(|_| unreadable())??;
    std::fs::remove_dir_all(&scratch)?;
    if seconds == 0 {
        return Err(unreadable());
    }
    if seconds > max_minutes * 60 + 2 {
        return Err(Error::TooLong { minutes: max_minutes });
    }
    // A video without sound is fine: there is simply no narration.
    let narration = directory.join(NARRATION);
    let heard = ffmpeg()
        .args(["-v", "error", "-y", "-i"])
        .arg(video)
        .args(["-vn", "-ac", "1", "-ar", "16000"])
        .arg(&narration)
        .status()
        .await?;
    if !heard.success() {
        let _ = std::fs::remove_file(&narration);
    }
    Ok(i64::try_from(seconds).unwrap_or(0) * 1000)
}

fn keep_changed(from: &Path, to: &Path) -> Result<u64> {
    let mut names: Vec<_> = std::fs::read_dir(from)?.filter_map(|e| Some(e.ok()?.path())).collect();
    names.sort();
    let mut sampler = Sampler::default();
    for (second, path) in names.iter().enumerate() {
        let at_ms = i64::try_from(second).unwrap_or(0) * 1000;
        let screen = image::open(path).map_err(std::io::Error::other)?.into_rgb8();
        if sampler.is_new(at_ms, &screen) {
            frames::save(&screen, to, at_ms)?;
        }
    }
    Ok(names.len() as u64)
}
