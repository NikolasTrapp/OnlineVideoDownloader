export function isIOS() {
  const ua = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod/.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function supportsFileShare() {
  return (
    typeof navigator.share === "function" &&
    typeof navigator.canShare === "function"
  );
}

export async function fetchShareFile(job, signal) {
  const resp = await fetch(job.downloadUrl, { signal });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const blob = await resp.blob();
  const filename = job.filename || (job.format === "mp3" ? "audio.mp3" : "video.mp4");
  const mime = job.format === "mp3" ? "audio/mpeg" : "video/mp4";
  const file = new File([blob], filename, { type: mime });
  if (!navigator.canShare({ files: [file] })) {
    throw new Error("UNSUPPORTED_SHARE");
  }
  return file;
}
