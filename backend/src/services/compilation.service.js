import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import Course from "../models/Course.js";
import Video from "../models/Video.js";
import CourseCompilation from "../models/CourseCompilation.js";
import { resolveSourcePath, storeFile } from "./storage.service.js";
import { generateDubbedVideo } from "./dubbing.service.js";

const TEMP_DIR = os.tmpdir();

const cleanup = (files) => {
  for (const file of files || []) {
    try {
      if (file && fs.existsSync(file)) fs.unlinkSync(file);
    } catch {}
  }
};

const runFfmpeg = (args, cwd = TEMP_DIR) =>
  new Promise((resolve, reject) => {
    const proc = spawn(ffmpegStatic, args, {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-1200)}`));
    });
  });

const ffprobeDuration = async (filePath) => {
  // ffmpeg-static has no ffprobe; parse duration from ffmpeg -i stderr.
  return new Promise((resolve) => {
    const proc = spawn(ffmpegStatic, ["-hide_banner", "-i", filePath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("close", () => {
      const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!m) return resolve(0);
      resolve(Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]));
    });
    proc.on("error", () => resolve(0));
  });
};

const ffprobeHasAudio = async (filePath) => {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegStatic, ["-hide_banner", "-i", filePath], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    proc.stderr.on("data", (c) => (stderr += c.toString()));
    proc.on("close", () => resolve(/Stream #.+Audio:/i.test(stderr)));
    proc.on("error", () => resolve(false));
  });
};

const formatChapterTime = (totalSeconds) => {
  const total = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0)
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
};

const toVtt = (segments) => {
  const fmt = (v) => {
    const t = Math.max(0, Number(v) || 0);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const s = Math.floor(t % 60);
    const ms = Math.floor((t - Math.floor(t)) * 1000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
  };
  let out = "WEBVTT\n\n";
  (segments || []).forEach((seg, i) => {
    if (!seg?.text) return;
    out += `${i + 1}\n${fmt(seg.start)} --> ${fmt(Math.max(seg.end, (seg.start || 0) + 0.2))}\n${String(seg.text).trim()}\n\n`;
  });
  return out;
};

const resolveLessonSource = async (video) => {
  const local = resolveSourcePath(video);
  if (local && fs.existsSync(local)) return { input: local, cleanup: null };
  if (video?.publicUrl) return { input: video.publicUrl, cleanup: null };
  throw new Error(
    `Lesson "${video?.title || video?._id}" has no source video file`,
  );
};

export const validateConsecutiveSelection = (course, lessonVideoIds) => {
  const ids = (Array.isArray(lessonVideoIds) ? lessonVideoIds : [])
    .map((id) => String(id || ""))
    .filter(Boolean);
  if (ids.length < 2) {
    const err = new Error("Select at least 2 lessons to merge");
    err.statusCode = 400;
    throw err;
  }
  const ordered = [...(course.videos || [])].sort(
    (a, b) => (a.order ?? 0) - (b.order ?? 0),
  );
  const courseIds = ordered.map((e) => String(e.video?._id || e.video || ""));
  const indexes = ids.map((id) => courseIds.indexOf(id));
  if (indexes.some((i) => i < 0)) {
    const err = new Error(
      "One or more selected lessons do not belong to this course",
    );
    err.statusCode = 400;
    throw err;
  }
  for (let i = 1; i < indexes.length; i += 1) {
    if (indexes[i] !== indexes[i - 1] + 1) {
      const err = new Error(
        "Selected lessons must be consecutive in course order",
      );
      err.statusCode = 400;
      throw err;
    }
  }
  return ids;
};

const getLessonDuration = async (video, sourcePath) => {
  const d = Number(video?.durationSeconds || 0);
  if (d > 0) return d;
  const probed = await ffprobeDuration(sourcePath);
  return probed || 0;
};

const buildMergedTimeline = async (videos) => {
  const items = [];
  let offset = 0;
  for (const video of videos) {
    const src = await resolveLessonSource(video);
    const duration = await getLessonDuration(video, src.input);
    const segments = Array.isArray(video.transcriptSegments)
      ? video.transcriptSegments
      : [];
    items.push({ video, src, duration, offset, segments });
    offset += duration;
  }
  return { items, totalDuration: offset };
};

const mergeSourceVideos = async (items, outputPath) => {
  // Normalize to common format for reliable concat.
  const inputs = [];
  const filterParts = [];
  const concatInputs = [];
  let inputIndex = 0;

  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const videoInputIdx = inputIndex;
    inputs.push("-i", item.src.input);
    inputIndex += 1;

    const v = `[${videoInputIdx}:v:0]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=30[v${idx}]`;
    filterParts.push(v);

    const hasAudio = await ffprobeHasAudio(item.src.input);
    let audioFilter;
    if (hasAudio) {
      audioFilter = `[${videoInputIdx}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,aresample=async=1:first_pts=0[a${idx}]`;
    } else {
      const dur = Math.max(0.1, Number(item.duration) || 0.1);
      const silentIdx = inputIndex;
      inputs.push(
        "-f",
        "lavfi",
        "-t",
        String(dur),
        "-i",
        "anullsrc=r=48000:cl=stereo",
      );
      inputIndex += 1;
      audioFilter = `[${silentIdx}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,aresample=async=1:first_pts=0[a${idx}]`;
    }
    filterParts.push(audioFilter);
    concatInputs.push(`[v${idx}][a${idx}]`);
  }

  filterParts.push(
    `${concatInputs.join("")}concat=n=${items.length}:v=1:a=1[outv][outa]`,
  );
  const args = [
    "-y",
    ...inputs,
    "-filter_complex",
    filterParts.join(";"),
    "-map",
    "[outv]",
    "-map",
    "[outa]",
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "23",
    "-c:a",
    "aac",
    "-b:a",
    "160k",
    "-movflags",
    "+faststart",
    outputPath,
  ];
  await runFfmpeg(args, TEMP_DIR);
  return outputPath;
};

const buildMergedSegmentsAndChapters = (items) => {
  const chapters = [];
  const segments = [];
  for (const item of items) {
    const videoTitle = String(item.video?.title || "Lesson").trim();
    chapters.push({
      time: formatChapterTime(item.offset),
      seconds: Math.floor(item.offset),
      title: videoTitle,
      videoId: item.video?._id || null,
    });
    for (const seg of item.segments || []) {
      const text = String(seg?.text || "").trim();
      if (!text) continue;
      const start = Math.max(0, (Number(seg.start) || 0) + item.offset);
      const end = Math.max(start + 0.1, (Number(seg.end) || 0) + item.offset);
      segments.push({
        start,
        end,
        text,
        spokenText: String(seg.spokenText || seg.text || "").trim(),
        sourceText: String(seg.sourceText || seg.text || "").trim(),
        originalLanguage:
          seg.originalLanguage ||
          item.video?.originalLanguage ||
          item.video?.transcriptLanguage ||
          "en",
      });
    }
  }
  return { chapters, segments };
};

export const createCourseCompilation = async ({
  courseId,
  ownerId,
  lessonVideoIds,
  language,
  voice,
  title,
}) => {
  const course = await Course.findOne({ _id: courseId, owner: ownerId });
  if (!course) {
    const err = new Error("Course not found");
    err.statusCode = 404;
    throw err;
  }
  const ids = validateConsecutiveSelection(course, lessonVideoIds);
  const videos = await Video.find({ _id: { $in: ids }, user: ownerId }).lean();
  const byId = new Map(videos.map((v) => [String(v._id), v]));
  const ordered = ids.map((id) => byId.get(String(id))).filter(Boolean);
  if (ordered.length !== ids.length) {
    const err = new Error("One or more selected videos could not be loaded");
    err.statusCode = 400;
    throw err;
  }

  // Validate transcripts exist; dubbing needs timed segments.
  for (const v of ordered) {
    const segs = Array.isArray(v.transcriptSegments)
      ? v.transcriptSegments.filter((s) => String(s?.text || "").trim())
      : [];
    if (!segs.length) {
      const err = new Error(
        `Lesson "${v.title}" has no transcript segments. Upload/import transcript (.srt/.vtt) or process the video first.`,
      );
      err.statusCode = 400;
      throw err;
    }
  }

  const compilation = await CourseCompilation.create({
    course: course._id,
    owner: ownerId,
    title: String(title || `Compilation - ${course.title}`).trim(),
    language: String(language || course.language || "en")
      .trim()
      .toLowerCase()
      .split("-")[0],
    voice: voice ? String(voice).trim() : null,
    items: ordered.map((v, i) => ({
      video: v._id,
      order: i,
      title: v.title || "",
      durationSeconds: Number(v.durationSeconds || 0),
    })),
    status: "merging",
    progress: 2,
    startedAt: new Date(),
    error: null,
    completedAt: null,
  });

  return compilation;
};

export const listCourseCompilations = async ({ courseId, ownerId }) => {
  return CourseCompilation.find({ course: courseId, owner: ownerId })
    .sort({ createdAt: -1 })
    .lean();
};

export const getCourseCompilation = async ({
  courseId,
  compilationId,
  ownerId,
}) => {
  return CourseCompilation.findOne({
    _id: compilationId,
    course: courseId,
    owner: ownerId,
  }).lean();
};

const assertNotCancelled = async (comp) => {
  const fresh = await CourseCompilation.findById(comp._id)
    .select("cancelRequestedAt status")
    .lean();
  if (fresh?.cancelRequestedAt || fresh?.status === "cancelled") {
    const err = new Error("Compilation cancelled");
    err.code = "COMPILATION_CANCELLED";
    throw err;
  }
};

export const runCourseCompilation = async ({ compilationId }) => {
  const comp = await CourseCompilation.findById(compilationId);
  if (!comp) return;
  const tempFiles = [];
  try {
    await assertNotCancelled(comp);
    comp.status = "merging";
    comp.progress = 5;
    comp.error = null;
    comp.startedAt = comp.startedAt || new Date();
    await comp.save();

    const videos = await Video.find({
      _id: { $in: comp.items.map((i) => i.video) },
    }).lean();
    const byId = new Map(videos.map((v) => [String(v._id), v]));
    const ordered = comp.items
      .slice()
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((i) => byId.get(String(i.video)))
      .filter(Boolean);
    if (ordered.length !== comp.items.length)
      throw new Error("Could not load all selected lessons for compilation");

    const { items, totalDuration } = await buildMergedTimeline(ordered);
    const { chapters, segments } = buildMergedSegmentsAndChapters(items);
    comp.chapters = chapters;
    comp.durationSeconds = Math.round(totalDuration);
    comp.progress = 15;
    await comp.save();

    await assertNotCancelled(comp);
    // 1) Merge source videos
    const mergedSourceFile = path.join(
      TEMP_DIR,
      `comp-source-${comp._id}-${Date.now()}.mp4`,
    );
    tempFiles.push(mergedSourceFile);
    await mergeSourceVideos(items, mergedSourceFile);
    comp.progress = 35;
    await comp.save();

    const mergedSourceStore = await storeFile({
      filePath: mergedSourceFile,
      subdir: "compilations",
      originalName: path.basename(mergedSourceFile),
      mimeType: "video/mp4",
      preferLocal: true,
    });
    comp.mergedSourceUrl = mergedSourceStore.url;
    comp.mergedSourceStoragePath = mergedSourceStore.storagePath;
    comp.mergedSourceStorageProvider = mergedSourceStore.provider;
    comp.progress = 40;
    await comp.save();

    await assertNotCancelled(comp);
    // 2) Dub merged video as one output
    comp.status = "dubbing";
    comp.progress = 45;
    await comp.save();

    const originalLanguage = String(
      ordered[0]?.originalLanguage || ordered[0]?.transcriptLanguage || "en",
    );
    const virtualVideo = {
      _id: comp._id,
      title: comp.title,
      durationSeconds: totalDuration,
      originalLanguage,
      transcriptLanguage: originalLanguage,
      transcriptSegments: segments,
      translations: [],
      storagePath: comp.mergedSourceStoragePath,
      storageProvider: comp.mergedSourceStorageProvider,
      publicUrl: comp.mergedSourceUrl,
    };

    const dubResult = await generateDubbedVideo({
      video: virtualVideo,
      language: comp.language,
      voice: comp.voice || null,
      onProgress: async (p) => {
        try {
          const fresh = await CourseCompilation.findById(comp._id);
          if (!fresh) return;
          // generateDubbedVideo reports 10..100-ish; map into 45..95
          const mapped =
            45 +
            Math.round((Math.max(0, Math.min(100, Number(p) || 0)) / 100) * 50);
          fresh.progress = Math.max(fresh.progress || 0, mapped);
          fresh.status = "dubbing";
          await fresh.save();
        } catch {}
      },
      sourcePathOverride: mergedSourceFile,
      outputSubdir: "compilations",
      outputNamePrefix: `comp-${comp._id}`,
    });

    const subtitlesFile = path.join(
      TEMP_DIR,
      `comp-subs-${comp._id}-${Date.now()}.vtt`,
    );
    tempFiles.push(subtitlesFile);
    fs.writeFileSync(subtitlesFile, toVtt(dubResult.segments || []), "utf8");
    const subsStore = await storeFile({
      filePath: subtitlesFile,
      subdir: "compilations",
      originalName: path.basename(subtitlesFile),
      mimeType: "text/vtt",
      preferLocal: true,
    });

    const freshDone = await CourseCompilation.findById(comp._id);
    if (!freshDone) return;
    freshDone.status = "completed";
    freshDone.progress = 100;
    freshDone.error = null;
    freshDone.completedAt = new Date();
    freshDone.outputUrl = dubResult.url;
    freshDone.outputStoragePath = dubResult.storagePath;
    freshDone.outputStorageProvider = dubResult.storageProvider;
    freshDone.subtitlesUrl = subsStore.url;
    freshDone.durationSeconds = Math.round(
      dubResult.durationSeconds || totalDuration || 0,
    );
    freshDone.segments = (dubResult.segments || []).map((s) => ({
      start: s.start,
      end: s.end,
      text: s.text,
      spokenText: s.spokenText || s.text || "",
      sourceText: s.sourceText || "",
    }));
    // keep chapters; ensure they fit final duration
    freshDone.chapters = (freshDone.chapters || []).map((c) => ({
      ...c,
      time: formatChapterTime(c.seconds || 0),
    }));
    await freshDone.save();
  } catch (error) {
    console.error("[compilation] failed:", error);
    const fresh = await CourseCompilation.findById(compilationId);
    if (fresh) {
      fresh.status = "failed";
      fresh.error = error?.message || "Compilation failed";
      fresh.completedAt = new Date();
      await fresh.save();
    }
  } finally {
    cleanup(tempFiles);
  }
};
