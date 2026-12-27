// Makes videos smaller in the browser before upload, and turns other formats into MP4 with H.264.

const MB = 1024 * 1024;
const MAX_SIDE = 1920;
const TARGET_BITRATE = 4_000_000; // Sharp enough at 1080p to judge an asset.
const MAX_RESULT = 50 * MB;

/** Returns the smallest usable version of a video file, which can be the original. */
export async function shrinkVideo(file, onProgress = () => {}) {
  const lib = await import("/vendor/mediabunny-1.66.8.min.js");
  const input = new lib.Input({ source: new lib.BlobSource(file), formats: lib.ALL_FORMATS });
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error("no video track");
    const [codec, width, height, duration] = await Promise.all([
      track.getCodec(), track.getDisplayWidth(), track.getDisplayHeight(), input.computeDuration(),
    ]);
    const usable = file.type === "video/mp4" && codec === "avc" && file.size <= MAX_RESULT;
    const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
    const bitrate = (file.size * 8) / duration;
    if (usable && scale === 1 && bitrate <= TARGET_BITRATE * 1.25) return file;

    const converted = await convert(lib, input, { scale, width, height, bitrate, onProgress }).catch((error) => {
      console.warn("Video conversion failed", error);
      return null;
    });
    if (converted && converted.size <= MAX_RESULT && !(usable && converted.size > file.size * 0.9)) return converted;
    if (usable) return file;
    throw new Error(converted ? "still over 50 MB after compressing" : "this browser cannot convert it to MP4 (H.264)");
  } finally {
    input.dispose();
  }
}

async function convert(lib, input, { scale, width, height, bitrate, onProgress }) {
  const target = new lib.BufferTarget();
  const output = new lib.Output({ format: new lib.Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const even = (side) => Math.round((side * scale) / 2) * 2; // H.264 needs even sizes.
  const conversion = await lib.Conversion.init({
    input,
    output,
    tracks: "primary",
    showWarnings: false,
    video: {
      codec: "avc", width: even(width), height: even(height), fit: "fill",
      bitrate: Math.round(Math.min(TARGET_BITRATE, bitrate)), forceTranscode: true,
    },
  });
  if (!conversion.isValid || !conversion.utilizedTracks.some((track) => track.type === "video")) return null;
  conversion.onProgress = onProgress;
  await conversion.execute();
  return new Blob([target.buffer], { type: "video/mp4" });
}
