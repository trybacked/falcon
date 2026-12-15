/** Parsers for the device listings FFmpeg prints (on stderr) for each platform's capture API. */

export interface AvFoundationDevices {
  screens: { index: number; name: string }[];
  microphones: { index: number; name: string }[];
}

/** `ffmpeg -f avfoundation -list_devices true -i ""` */
export function parseAvFoundation(listing: string): AvFoundationDevices {
  const devices: AvFoundationDevices = { screens: [], microphones: [] };
  let section: "video" | "audio" | null = null;
  for (const line of listing.split(/\r?\n/)) {
    if (/AVFoundation video devices/i.test(line)) section = "video";
    else if (/AVFoundation audio devices/i.test(line)) section = "audio";
    const device = line.match(/\[(\d+)\]\s+(.+)$/);
    if (!device || !section) continue;
    const entry = { index: Number(device[1]), name: device[2]!.trim() };
    if (section === "audio") devices.microphones.push(entry);
    else if (/^Capture screen/i.test(entry.name)) devices.screens.push(entry);
  }
  return devices;
}

/** `ffmpeg -list_devices true -f dshow -i dummy` → audio input names. */
export function parseDirectShowAudio(listing: string): string[] {
  const names: string[] = [];
  let inAudioSection = false;
  for (const line of listing.split(/\r?\n/)) {
    const tagged = line.match(/"([^"]+)"\s+\(audio\)/);
    if (tagged) {
      names.push(tagged[1]!);
      continue;
    }
    // Older FFmpeg builds group devices under section headings instead of tagging each one.
    if (/DirectShow audio devices/i.test(line)) inAudioSection = true;
    else if (/DirectShow video devices/i.test(line)) inAudioSection = false;
    else if (inAudioSection && !/Alternative name/i.test(line)) {
      const named = line.match(/"([^"]+)"/);
      if (named) names.push(named[1]!);
    }
  }
  return names;
}

/** `xdpyinfo` → "1920x1080". */
export function parseX11Size(output: string): string | null {
  return output.match(/dimensions:\s+(\d+x\d+)\s+pixels/)?.[1] ?? null;
}
