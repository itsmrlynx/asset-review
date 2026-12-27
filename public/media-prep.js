// Prepares files in the browser before upload: shrinks photos and videos, and takes stills from videos.

import { shrinkVideo } from "/video.js";

const MB = 1024 * 1024;
const MAX_VIDEO_INPUT = 500 * MB; // Before compressing. The server accepts 50 MB.
const MAX_PHOTO = 10 * MB;
const MAX_WIDTH = 1920;
const STILLS = 6;

async function canvasToPhoto(source, width, height, maxWidth) {
  const scale = Math.min(1, maxWidth / width);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d").drawImage(source, 0, 0, canvas.width, canvas.height);
  const encode = (type, quality) => new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  let blob = await encode("image/webp", 0.86);
  // Safari cannot write WebP and hands back a PNG instead, so use JPEG there.
  if (blob?.type !== "image/webp") blob = await encode("image/jpeg", 0.88);
  if (!blob) throw new Error("This browser could not convert the photo.");
  return blob;
}

async function preparePhoto(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name}: this browser cannot open the photo. Use JPG, PNG or WebP.`);
  }
  try {
    const ready = file.type === "image/webp" && bitmap.width <= MAX_WIDTH && file.size <= MAX_PHOTO;
    const blob = ready ? file : await canvasToPhoto(bitmap, bitmap.width, bitmap.height, MAX_WIDTH);
    if (blob.size > MAX_PHOTO) throw new Error(`${file.name}: still over 10 MB after shrinking.`);
    return blob;
  } finally {
    bitmap.close();
  }
}

function once(target, event, action) {
  return new Promise((resolve, reject) => {
    const finish = (callback) => () => {
      clearTimeout(timer);
      target.removeEventListener(event, onEvent);
      target.removeEventListener("error", onError);
      callback();
    };
    const onEvent = finish(resolve);
    const onError = finish(() => reject(new Error("The video could not be read.")));
    const timer = setTimeout(onError, 15_000);
    target.addEventListener(event, onEvent);
    target.addEventListener("error", onError);
    action();
  });
}

/** Takes evenly spread frames, for AI agents that cannot watch video. */
async function captureStills(file) {
  const video = document.createElement("video");
  const url = URL.createObjectURL(file);
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  try {
    await once(video, "loadeddata", () => {
      video.src = url;
      video.load();
    });
    const stills = [];
    for (let i = 0; i < STILLS; i++) {
      const time = Math.round(((i + 0.5) / STILLS) * video.duration * 100) / 100;
      await once(video, "seeked", () => {
        video.currentTime = time;
      });
      stills.push({ time, blob: await canvasToPhoto(video, video.videoWidth, video.videoHeight, 1280) });
    }
    return stills;
  } finally {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  }
}

/** Returns { kind, blob, stills } or throws an Error with a message for the user. */
export async function prepare(file, onProgress) {
  if (file.type.startsWith("image/")) return { kind: "photo", blob: await preparePhoto(file), stills: [] };
  if (!["video/mp4", "video/quicktime"].includes(file.type)) {
    throw new Error(`${file.name}: use an MP4 or MOV video, or a WebP, JPG or PNG photo.`);
  }
  if (file.size > MAX_VIDEO_INPUT) throw new Error(`${file.name}: videos can be at most 500 MB before compressing.`);
  let blob;
  try {
    blob = await shrinkVideo(file, onProgress);
  } catch (error) {
    throw new Error(`${file.name}: ${error.message}.`);
  }
  try {
    return { kind: "video", blob, stills: await captureStills(blob) };
  } catch {
    throw new Error(`${file.name}: this browser cannot play the video. Convert it to MP4 with H.264.`);
  }
}
