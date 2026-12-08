import { asyncHandler } from "../utils/asyncHandler.js";
const YOUTUBE_API_URL = "https://www.googleapis.com/youtube/v3";
// Every connected account keeps its own tokens, because the channel a video
// is published to can live on another Google account than the default one.
const YOUTUBE_TOKEN_FIELDS =
  "+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken";
import Video from "../models/Video.js";
import cloudinary, { isCloudinaryConfigured } from "../config/cloudinary.js";
import { env } from "../config/env.js";
import fs from "fs";
import path from "path";
import {
  storeBuffer,
  storeFile,
  deleteStored,
  isLocalStorage,
  readSourceBuffer,
  resolveSourcePath,
  renameLocalStoredFile,
} from "../services/storage.service.js";
import { transcribeAudio } from "../services/transcription.service.js";
import { publishProgress, subscribeProgress } from "../lib/progressBus.js";
import {
  analyzeTranscript,
  answerQuestion,
  condenseTranslationForDuration,
  evaluateTranslationSegments,
  generateEducationalScript,
  findUntranslatedSegments,
  improvePublishSeo,
  generateYouTubeSeoPackage,
  translatePublishMetadata,
  translateTranscriptSegments,
} from "../services/aiMetadata.service.js";
import { generateDubbedVideo, generateDubbedMp3Track } from "../services/dubbing.service.js";
import { EDGE_VOICE_OPTIONS, VOICES, synthesizeSpeech } from "../services/tts.service.js";
import { parseSubtitle } from "../services/subtitle.service.js";
import { generateLessonVideo } from "../services/lessonVideo.service.js";
import { generateEducationalPipelineVideo } from "../services/educationalPipeline.service.js";
import { ElevenLabsClient } from "elevenlabs";
import {
  getValidYouTubeAccessToken,
  listYouTubeComments as fetchYouTubeComments,
  listYouTubePlaylists as fetchYouTubePlaylists,
  publishYouTubeVideo,
  updateYouTubeVideo,
  deletePlaylistItem,
  deleteYouTubeVideo,
  youtubeFetch,
  setYouTubeThumbnail,
  replyYouTubeComment as replyToYouTubeComment,
  postYouTubeComment,
} from "../services/youtubePublish.service.js";
import User from "../models/User.js";
import Course from "../models/Course.js";
import {
  ensureCoursePlaylist,
  getVideoYouTubeState,
  reconcilePublishedLesson,
} from "../services/youtubeSync.service.js";
import { buildPublishDescription } from "../services/publishScheduler.service.js";

const emitVideoProgress = (video) => {
  if (!video) return;
  const videoId = String(video._id || video.id);
  const payload = {
    type: "video:progress",
    videoId,
    status: video.status,
    currentStage: video.currentStage,
    progress: video.progress,
    lastError: video.lastError,
    dubbing: video.dubbing,
    lessonGeneration: video.lessonGeneration,
    dubs: video.dubs,
    lessonVideos: video.lessonVideos,
    transcript: video.transcript,
    transcriptSegments: video.transcriptSegments,
    translations: video.translations,
    aiMetadata: video.aiMetadata,
  };
  publishProgress(`video:${videoId}`, payload);
  if (video.user) publishProgress(`user:${video.user}`, payload);
};

const STAGE_LABELS = {
  queued: "Queued for processing",
  transcription: "Transcribing audio with Whisper...",
  transcribed: "Transcription complete. Next: AI metadata generation.",
  analysis: "Generating titles, chapters, tags with AI...",
  analyzed: "AI metadata ready. Next: translation.",
  translation: "Translating transcript...",
  translated: "Translations ready. Next: YouTube publishing.",
  publishing: "Publishing to YouTube...",
  published: "Published to YouTube.",
  completed: "Completed",
  failed: "Processing failed",
};



const LANGUAGE_NAMES = {
  english: "en",
  spanish: "es",
  french: "fr",
  german: "de",
  italian: "it",
  portuguese: "pt",
  russian: "ru",
  arabic: "ar",
  hindi: "hi",
  chinese: "zh",
  japanese: "ja",
  korean: "ko",
  turkish: "tr",
  dutch: "nl",
  polish: "pl",
};

/**
 * Turns a language name or code into the two letter code used everywhere.
 * Whisper reports "English", the app stores "en".
 */
const normalizeLanguageCode = (value) => {
  const raw = String(value || "").trim().toLowerCase();
  if (!raw) return "en";
  const code = raw.split(/[-_]/)[0];
  if (LANGUAGE_NAMES[code]) return LANGUAGE_NAMES[code];
  return LANGUAGE_NAMES[raw] || code || "en";
};

const normalizeLanguages = (value) => {
  if (!value) return [];
  if (Array.isArray(value))
    return value
      .map(String)
      .map((v) => v.trim())
      .filter(Boolean);
  const str = String(value).trim();
  // Support JSON-encoded arrays sent from the client.
  if (str.startsWith("[")) {
    try {
      const parsed = JSON.parse(str);
      if (Array.isArray(parsed)) {
        return parsed
          .map(String)
          .map((v) => v.trim())
          .filter(Boolean);
      }
    } catch {
      // fall through
    }
  }
  return str
    .split(/[,\n]/)
    .map((v) => v.trim())
    .filter(Boolean);
};

const normalizeLinks = (value) => {
  if (!value) return [];
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      parsed = value
        .split(/\n/)
        .map((v) => v.trim())
        .filter(Boolean)
        .map((url) => ({ name: url, url }));
    }
  }
  if (!Array.isArray(parsed)) parsed = [parsed];
  return parsed
    .map((item) => {
      if (typeof item === "string") return { name: item, url: item };
      if (item && item.url)
        return { name: item.name || item.url, url: item.url };
      return null;
    })
    .filter(Boolean);
};

const stripExt = (name = "") => String(name || "").replace(/\.[^.]+$/, "").trim();

// Windows 8.3 short names (13INST~1) and one/two letter leftovers are not a
// usable lesson name, so a clearer name is preferred whenever one exists.
export const isVagueUploadName = (name = "") => {
  const n = String(name || "").trim();
  if (!n) return true;
  if (/~\d/.test(n)) return true;
  if (n.length <= 2) return true;
  return false;
};

export const uploadVideo = asyncHandler(async (req, res) => {
  const videoFile = req.files?.video?.[0];
  if (!videoFile) {
    const err = new Error('No video file provided (field name: "video")');
    err.statusCode = 400;
    throw err;
  }

  const providedTitle = (req.body?.title || "").toString().trim();
  const originalBase = stripExt(videoFile.originalname || "");
  const requestedOriginalName = (req.body?.originalFilename || "").toString().trim();
  const requestedOriginalBase = stripExt(requestedOriginalName);
  let title = providedTitle || originalBase || requestedOriginalBase || (videoFile.originalname || "").toString().trim();
  // Prefer a clearer name if the provided one is a vague/8.3 short name.
  if (isVagueUploadName(title)) {
    const candidates = [originalBase, requestedOriginalBase, providedTitle].filter(Boolean);
    const better = candidates.find((c) => !isVagueUploadName(c));
    if (better) title = better;
  }
  title = String(title || "Untitled video").replace(/[<>]/g, "").trim().slice(0, 100);
  const description = (req.body?.description || "").toString().trim();
  const originalFilename = [videoFile.originalname, requestedOriginalName].find((n) => n && !isVagueUploadName(stripExt(n)))
    || videoFile.originalname
    || requestedOriginalName
    || "";
  const originalLanguage =
    (req.body?.originalLanguage || "en").toString().trim() || "en";
  const targetLanguages = normalizeLanguages(req.body?.targetLanguages);
  const links = normalizeLinks(req.body?.links);

  const subtitleFile =
    req.files?.subtitle?.[0] ||
    req.files?.subtitles?.[0] ||
    req.files?.srt?.[0] ||
    req.files?.srtFile?.[0] ||
    req.files?.caption?.[0] ||
    req.files?.captions?.[0] ||
    null;
  let parsedSubtitle = null;
  if (subtitleFile) {
    try {
      parsedSubtitle = parseSubtitle(
        subtitleFile.buffer.toString("utf8"),
        subtitleFile.originalname,
      );
    } catch (error) {
      console.error("[uploadVideo] subtitle parse failed:", error?.message);
      parsedSubtitle = null;
    }
  }

  // Hybrid storage: keep old Cloudinary videos as-is, but store new uploads
  // locally when Cloudinary is unavailable/at limit or STORAGE_PROVIDER=local.
  // Save the file using the written/actual lesson name when possible.
  const desiredVideoName = (title || originalBase || requestedOriginalBase || "video").toString().trim();
  let videoResult;
  try {
    videoResult = await storeBuffer({
      buffer: videoFile.buffer,
      subdir: "videos",
      originalName: originalFilename || videoFile.originalname,
      desiredName: desiredVideoName,
      keepName: !isVagueUploadName(desiredVideoName),
      mimeType: videoFile.mimetype,
      preferLocal: env.storageProvider === "local",
      cloudinaryOptions: {
        resource_type: "video",
        folder: env.cloudinaryFolder,
        use_filename: true,
        unique_filename: true,
        overwrite: false,
      },
    });
  } catch (error) {
    const err = new Error(error?.message || "Video upload failed");
    err.statusCode = 502;
    throw err;
  }

  // Upload attachments.
  const attachmentFiles = req.files?.attachments || [];
  const attachments = [];

  // Links first.
  for (const link of links) {
    attachments.push({
      name: link.name,
      type: "link",
      url: link.url,
      publicId: null,
      storageProvider: "cloudinary",
      sizeBytes: 0,
      mimeType: null,
    });
  }

  for (const file of attachmentFiles) {
    try {
      const resourceType = file.mimetype.startsWith("image/") ? "image" : "raw";
      const result = await storeBuffer({
        buffer: file.buffer,
        subdir: "attachments",
        originalName: file.originalname,
        mimeType: file.mimetype,
        cloudinaryOptions: {
          resource_type: resourceType,
          folder: `${env.cloudinaryFolder}/attachments`,
          use_filename: true,
          unique_filename: true,
          overwrite: false,
        },
      });
      attachments.push({
        name: file.originalname,
        type: "file",
        url: result.url,
        publicId: result.provider === "cloudinary" ? result.storagePath : null,
        storageProvider: result.provider,
        sizeBytes: file.size,
        mimeType: file.mimetype,
      });
    } catch (error) {
      console.error("[uploadVideo] attachment upload failed:", error?.message);
    }
  }

  const cleanAttachments = attachments.filter((a) => a.url);

  // Upload original subtitle (SRT/VTT) if provided.
  const subtitleEntries = [];
  if (subtitleFile) {
    try {
      const result = await storeBuffer({
        buffer: subtitleFile.buffer,
        subdir: "subtitles",
        originalName: subtitleFile.originalname,
        mimeType: subtitleFile.mimetype,
        cloudinaryOptions: {
          resource_type: "raw",
          folder: `${env.cloudinaryFolder}/subtitles`,
          use_filename: true,
          unique_filename: true,
          overwrite: false,
        },
      });
      subtitleEntries.push({
        language: originalLanguage,
        url: result.url,
        path: result.storagePath,
        storageProvider: result.provider,
      });
    } catch (error) {
      console.error("[uploadVideo] subtitle upload failed:", error?.message);
    }
  }

  const video = await Video.create({
    user: req.user._id,
    title,
    description,
    originalFilename: originalFilename || videoFile.originalname,
    mimeType: videoFile.mimetype,
    sizeBytes: videoFile.size,
    publicUrl: videoResult.url,
    storagePath: videoResult.storagePath,
    storageProvider: videoResult.provider,
    durationSeconds: Math.round(videoResult.duration || 0),
    thumbnailUrl: videoResult.eager?.[0]?.secure_url || null,
    originalLanguage,
    targetLanguages,
    attachments: cleanAttachments,
    subtitles: subtitleEntries,
    transcript: parsedSubtitle?.text || "",
    transcriptSegments: parsedSubtitle?.segments || [],
    transcriptLanguage: parsedSubtitle ? originalLanguage : "en",
    status: "pending",
    currentStage: "uploaded",
    progress: 0,
  });

  res
    .status(201)
    .json({ success: true, message: "Video uploaded", data: { video } });
});

export const listMyVideos = asyncHandler(async (req, res) => {
  const page = Math.max(Number(req.query.page) || 1, 1);
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const skip = (page - 1) * limit;

  const filter = { user: req.user._id };

  const [items, total] = await Promise.all([
    Video.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Video.countDocuments(filter),
  ]);

  res.status(200).json({
    success: true,
    data: {
      items,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    },
  });
});

export const getVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id).lean();
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    const err = new Error("Not authorized to view this video");
    err.statusCode = 403;
    throw err;
  }
  res.status(200).json({ success: true, data: { video } });
});

export const deleteVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    const err = new Error("Not authorized to delete this video");
    err.statusCode = 403;
    throw err;
  }

  try {
    await deleteStored({
      storagePath: video.storagePath,
      storageProvider: video.storageProvider,
      resourceType: "video",
      url: video.publicUrl,
    });
    for (const att of video.attachments || []) {
      if (att.type === "link") continue;
      const rt = att.mimeType?.startsWith("image/") ? "image" : "raw";
      await deleteStored({
        storagePath: att.publicId || att.path,
        storageProvider: att.storageProvider,
        resourceType: rt,
        url: att.url,
      });
    }
    for (const sub of video.subtitles || []) {
      await deleteStored({
        storagePath: sub.path,
        storageProvider: sub.storageProvider,
        resourceType: "raw",
        url: sub.url,
      });
    }
    for (const dub of video.dubs || []) {
      await deleteStored({
        storagePath: dub.storagePath,
        storageProvider: dub.storageProvider,
        resourceType: "video",
        url: dub.url,
      });
    }
    for (const lesson of video.lessonVideos || []) {
      await deleteStored({
        storagePath: lesson.storagePath,
        storageProvider: lesson.storageProvider,
        resourceType: "video",
        url: lesson.url,
      });
    }
  } catch {
    // ignore
  }

  await video.deleteOne();
  res.status(200).json({ success: true, message: "Video deleted" });
});

const isOwnerOrAdmin = (video, user) =>
  video.user.toString() === user._id.toString() || user.role === "admin";

export const runPipeline = async (videoId) => {
  const video = await Video.findById(videoId);
  if (!video) return;
  if (video.status !== "processing") return;

  try {
    const originalLanguage = video.transcriptLanguage || video.originalLanguage || "en";
    const hasTranscript =
      Array.isArray(video.transcriptSegments) &&
      video.transcriptSegments.length > 0 &&
      String(video.transcript || "").trim().length > 0;
    const hasAiMetadata = Boolean(video.aiMetadata?.summary);
    const targetLanguages = Array.isArray(video.targetLanguages)
      ? video.targetLanguages
      : [];
    const translatedLanguageSet = new Set((video.translations || []).map((t) => t.language));
    const translationComplete =
      targetLanguages.length === 0 ||
      targetLanguages.every((lang) => translatedLanguageSet.has(lang));

    video.status = "processing";
    video.lastError = null;
    video.processingStartedAt = video.processingStartedAt || new Date();

    const saveVideo = async (nextStage, nextProgress) => {
      if (nextStage) video.currentStage = nextStage;
      if (typeof nextProgress === "number") video.progress = nextProgress;
      await video.save();
      emitVideoProgress(video);
    };

    if (!hasTranscript) {
      await saveVideo("transcription", 10);

      if (!video.publicUrl && !video.storagePath) {
        throw new Error("No uploaded video available for transcription");
      }

      let buffer;
      let filename = video.originalFilename || "video.mp4";
      let mimeType = video.mimeType || "video/mp4";

      const local = await readSourceBuffer(video);
      let inputPath = null;
      if (local) {
        buffer = local.buffer;
        inputPath = local.path || null;
      } else {
        let fetchUrl = video.publicUrl;
        if (video.publicUrl.includes("/video/upload/")) {
          fetchUrl = video.publicUrl
            .replace("/video/upload/", "/video/upload/ac_mp3/")
            .replace(/\.[^/.]+$/, ".mp3");
        }

        let response = await fetch(fetchUrl, { signal: AbortSignal.timeout(300000) });
        if (!response.ok && fetchUrl !== video.publicUrl) {
          response = await fetch(video.publicUrl, { signal: AbortSignal.timeout(300000) });
          fetchUrl = video.publicUrl;
        }
        if (!response.ok) {
          throw new Error(`Failed to download video for transcription (${response.status})`);
        }

        const arrayBuffer = await response.arrayBuffer();
        buffer = Buffer.from(arrayBuffer);
        filename = fetchUrl.endsWith(".mp3") ? "audio.mp3" : video.originalFilename || "video.mp4";
        mimeType = fetchUrl.endsWith(".mp3") ? "audio/mpeg" : video.mimeType;
      }

      const result = await transcribeAudio({
        buffer,
        filename,
        mimeType,
        inputPath,
        language: video.originalLanguage || video.transcriptLanguage || "en",
      });

      video.transcript = result.text || "";
      // Whisper returns the language name ("English"), but every language
      // used in the app is a code ("en"). Storing the name broke every
      // comparison against the language of a translation.
      video.transcriptLanguage = normalizeLanguageCode(
        result.language || video.originalLanguage || "en",
      );
      video.transcriptSegments = (result.segments || [])
        .map((s) => ({
          start: Number(s.start) || 0,
          end: Number(s.end) || 0,
          text: String(s.text || "").trim(),
        }))
        .filter((s) => s.text);
      await saveVideo("transcribed", 40);
    } else {
      if (!video.currentStage || video.currentStage === "queued" || video.currentStage === "uploaded") {
        await saveVideo("transcribed", 40);
      }
    }

    if (!hasAiMetadata && String(video.transcript || "").trim()) {
      await saveVideo("analysis", 65);
      const ai = await analyzeTranscript({
        transcript: video.transcript,
        title: video.title,
        originalLanguage: video.transcriptLanguage || video.originalLanguage || "en",
      });

      video.aiMetadata = {
        ...video.aiMetadata,
        titles: ai.titles,
        descriptions: ai.descriptions,
        tags: ai.tags,
        chapters: ai.chapters,
        summary: ai.summary,
        keyPoints: ai.keyPoints,
        actionItems: ai.actionItems,
        decisions: ai.decisions,
        openQuestions: ai.openQuestions,
        language: video.transcriptLanguage || "en",
        model: ai.model,
        generatedAt: new Date(),
      };

      // A vague upload name (Windows 8.3 short name such as 13INST~1) is
      // replaced by the first AI title so the lesson is always identifiable,
      // and the local file is renamed to match.
      if (isVagueUploadName(video.title)) {
        const aiTitle = Array.isArray(video.aiMetadata?.titles)
          ? video.aiMetadata.titles[0]
          : null;
        if (aiTitle) {
          const nextTitle = String(aiTitle).replace(/[<>]/g, "").trim().slice(0, 100);
          if (nextTitle) {
            video.title = nextTitle;
            if (isLocalStorage(video)) {
              try {
                const renamed = await renameLocalStoredFile(video.storagePath, nextTitle);
                if (renamed) {
                  video.storagePath = renamed.storagePath;
                  video.publicUrl = renamed.url;
                  video.originalFilename = path.basename(renamed.relativePath);
                }
              } catch (renameError) {
                console.warn(
                  "[processVideo] could not rename the local file:",
                  renameError?.message,
                );
              }
            }
          }
        }
      }

      await saveVideo("analyzed", 70);
    }

    const remainingLanguages = targetLanguages.filter((lang) => !translatedLanguageSet.has(lang));
    if (remainingLanguages.length > 0) {
      await saveVideo("translation", 85);

      // Prefer fast translation for many-languages / long-transcript videos.
      const fastTranslation =
        targetLanguages.length > 3 ||
        (Array.isArray(video.transcriptSegments) && video.transcriptSegments.length > 12);

      for (const language of remainingLanguages) {
        try {
          const segments = await translateTranscriptSegments({
            segments: video.transcriptSegments,
            targetLanguage: language,
            originalLanguage: video.transcriptLanguage || video.originalLanguage || "en",
            fast: fastTranslation,
          });

          if (video.durationSeconds > 0 && segments.length > 0) {
            const last = segments[segments.length - 1];
            last.end = Math.max(Number(last.end) || 0, video.durationSeconds);
          }

          const qualityScores = segments
            .map((s) => s.qualityScore)
            .filter((n) => typeof n === "number");
          const avgQuality =
            qualityScores.length > 0
              ? qualityScores.reduce((sum, n) => sum + n, 0) / qualityScores.length
              : null;

          const translation = {
            language,
            transcript: segments.map((s) => s.text).join(" "),
            segments,
            qualityScore: avgQuality,
            qualityStatus:
              qualityScores.length === 0
                ? "unknown"
                : segments.every((s) => s.qualityStatus !== "failed")
                ? "passed"
                : "failed",
            translationAttempts: Math.max(1, ...segments.map((s) => s.translationAttempts || 1)),
          };

          if (!Array.isArray(video.translations)) video.translations = [];
          video.translations = [
            ...(video.translations || []).filter((t) => t.language !== language),
            translation,
          ];
          translatedLanguageSet.add(language);
          await saveVideo("translation", 85);
        } catch (error) {
          console.error(`[processVideo] translation failed for ${language}:`, error?.message);
        }
      }
    }

    video.status = "completed";
    video.currentStage = "translated";
    video.progress = 100;
    video.processingCompletedAt = new Date();
    await saveVideo("translated", 100);
  } catch (error) {
    video.status = "failed";
    video.currentStage = video.currentStage || "failed";
    video.lastError = {
      message: error?.message || "Processing failed",
      stage: video.currentStage || "processing",
      occurredAt: new Date(),
    };
    await video.save();
    emitVideoProgress(video);
  }
};

export const processVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdmin(video, req.user)) {
    const err = new Error("Not authorized to process this video");
    err.statusCode = 403;
    throw err;
  }

  // Allow re-running failed processing.
  if (video.status === "processing") {
    return res.status(202).json({
      success: true,
      message: "Video is already processing",
      data: { video },
    });
  }

  video.status = "processing";
  video.currentStage = "queued";
  video.progress = 5;
  video.lastError = null;
  await video.save();
  emitVideoProgress(video);
  emitVideoProgress(video);

  // Fire and forget; clients receive SSE progress updates.
  runPipeline(video._id).catch((err) => {
    console.error("[processVideo] pipeline error:", err);
  });

  res.status(202).json({
    success: true,
    message: "Processing started",
    data: { video },
  });
});

export const answerVideoQuestion = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id).select("+transcript");
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    const err = new Error("Not authorized");
    err.statusCode = 403;
    throw err;
  }

  const question = String(req.body?.question || "").trim();
  if (!question) {
    const err = new Error("Question is required");
    err.statusCode = 400;
    throw err;
  }

  const answer = await answerQuestion({
    transcript: video.transcript,
    question,
  });
  res.status(200).json({
    success: true,
    data: { answer, question, videoId: video._id },
  });
});

const UPDATE_FIELDS = [
  "title",
  "description",
  "originalLanguage",
  "targetLanguages",
  "youtubeVisibility",
  "youtubeCategoryId",
  "scheduledPublishAt",
  "publishedTitle",
  "publishedDescription",
  "publishedTags",
  "transcript",
];

export const updateVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    const err = new Error("Not authorized to update this video");
    err.statusCode = 403;
    throw err;
  }

  const body = req.body || {};
  for (const field of UPDATE_FIELDS) {
    if (body[field] !== undefined) {
      if (field === "targetLanguages" || field === "publishedTags") {
        video[field] = normalizeLanguages(body[field]);
      } else if (field === "scheduledPublishAt") {
        video[field] = body[field] ? new Date(body[field]) : null;
      } else {
        video[field] = body[field];
      }
    }
  }

  if (body.aiMetadata && typeof body.aiMetadata === "object") {
    const current = video.aiMetadata ? video.aiMetadata.toObject() : {};
    video.aiMetadata = { ...current, ...body.aiMetadata };
  }

  await video.save();
  emitVideoProgress(video);
  const saved = await Video.findById(video._id).lean();
  res
    .status(200)
    .json({ success: true, message: "Video updated", data: { video: saved } });
});

const isOwnerOrAdminVideo = (video, user) =>
  video.user.toString() === user._id.toString() || user.role === "admin";

const runDubbing = async (videoId, language, elevenLabsVoiceId = null, edgeVoice = null) => {
  const video = await Video.findById(videoId);
  if (!video) return;

  const originalLanguage =
    video.transcriptLanguage || video.originalLanguage || "en";

  try {
    // Make sure a usable translation exists before dubbing. A stored
    // translation can still contain the source language when the AI provider
    // was rate limited while it was created, and dubbing it would speak
    // English with a foreign voice.
    const needsTranslation =
      language !== originalLanguage &&
      Array.isArray(video.transcriptSegments) &&
      video.transcriptSegments.length > 0;

    if (needsTranslation) {
      const stored = (video.translations || []).find(
        (t) => String(t.language).toLowerCase() === String(language).toLowerCase(),
      );
      const storedIsUsable =
        stored?.segments?.length > 0 &&
        findUntranslatedSegments({
          segments: stored.segments,
          targetLanguage: language,
          sourceSegments: video.transcriptSegments,
          sourceLanguage: originalLanguage,
        }).length === 0 &&
        // A translation without a spoken version would read the English
        // technical names with the Arabic voice.
        stored.segments.every((s) => String(s.spokenText || '').trim());

      if (!storedIsUsable) {
        if (stored?.segments?.length) {
          console.warn(
            `[runDubbing] stored ${language} translation is not fully translated - re-translating`,
          );
        }

        const segments = await translateTranscriptSegments({
          segments: video.transcriptSegments,
          targetLanguage: language,
          originalLanguage,
          // Translating is the slowest part of a dub, so it reports progress
          // too. Without this the bar sits at 5% and looks frozen.
          onProgress: async (ratio) => {
            try {
              const fresh = await Video.findById(videoId).select("dubbing").lean();
              if (!fresh) return;
              fresh.dubbing = {
                ...(fresh.dubbing || {}),
                status: "processing",
                progress: Math.min(32, 8 + Math.round(ratio * 24)),
                error: null,
              };
              await Video.updateOne(
                { _id: videoId },
                { $set: { dubbing: fresh.dubbing } },
              );
              emitVideoProgress(fresh);
            } catch {
              // progress updates must never break the dub
            }
          },
        });

        const untranslated = findUntranslatedSegments({
          segments,
          targetLanguage: language,
          sourceSegments: video.transcriptSegments,
          sourceLanguage: originalLanguage,
        });
        if (untranslated.length > 0) {
          const err = new Error(
            `Translation to ${language} is incomplete: ${untranslated.length} of ${segments.length} segments could not be translated. The AI provider is rate limited (the Groq daily token limit is the usual cause) - try again later, add credit to the provider, or use a different provider.`,
          );
          err.statusCode = 502;
          throw err;
        }

        if (video.durationSeconds > 0 && segments.length > 0) {
          const last = segments[segments.length - 1];
          last.end = Math.max(Number(last.end) || 0, video.durationSeconds);
        }
        const qualityScores = segments
          .map((s) => s.qualityScore)
          .filter((n) => typeof n === "number");
        const avgQuality =
          qualityScores.length > 0
            ? qualityScores.reduce((sum, n) => sum + n, 0) / qualityScores.length
            : null;

        // Replace any stale translation and cache the good one, so the next
        // dub of the same language is instant.
        video.translations = [
          ...(video.translations || []).filter(
            (t) =>
              String(t.language).toLowerCase() !== String(language).toLowerCase(),
          ),
          {
            language,
            transcript: segments.map((s) => s.text).join(" "),
            segments,
            qualityScore: avgQuality,
            qualityStatus:
              qualityScores.length === 0
                ? "unknown"
                : segments.every((s) => s.qualityStatus !== "failed")
                ? "passed"
                : "failed",
            translationAttempts: Math.max(
              1,
              ...segments.map((s) => s.translationAttempts || 1),
            ),
          },
        ];
        await Video.updateOne({ _id: video._id }, { $set: { translations: video.translations } });
        emitVideoProgress(video);
      }
    }

    video.dubbing = {
      language,
      status: "processing",
      progress: 10,
      error: null,
      startedAt: video.dubbing?.startedAt || new Date(),
      completedAt: null,
    };
    await Video.updateOne({ _id: video._id }, { $set: { dubbing: video.dubbing } });
    emitVideoProgress(video);

    let lastReportedProgress = video.dubbing?.progress ?? 10;
    const dub = await generateDubbedVideo({
      video,
      language,
      voice: edgeVoice || elevenLabsVoiceId,
      elevenLabsVoiceId,
      onProgress: async (value) => {
        if (value - lastReportedProgress < 5) return;
        lastReportedProgress = value;
        const fresh = await Video.findById(video._id).select("dubbing.status").lean();
        if (fresh?.dubbing?.status && fresh.dubbing.status !== "processing") {
          const cancelError = new Error("Dubbing cancelled by user");
          cancelError.code = "DUB_CANCELLED";
          throw cancelError;
        }
        video.dubbing.progress = value;
        await Video.updateOne({ _id: video._id }, { $set: { dubbing: video.dubbing } });
        emitVideoProgress(video);
      },
    });

    video.dubbing = {
      language,
      status: "completed",
      progress: 100,
      error: null,
      startedAt: video.dubbing?.startedAt || new Date(),
      completedAt: new Date(),
    };

    const existing = (video.dubs || []).filter(
      (d) =>
        !(
          d.language === language &&
          String(d.voice || "") === String(dub.voice || "")
        ),
    );
    video.dubs = [...existing, dub];
    await Video.updateOne({ _id: video._id }, { $set: { dubs: video.dubs, dubbing: video.dubbing } });
    emitVideoProgress(video);
  } catch (error) {
    video.dubbing = {
      language,
      status: "failed",
      progress: video.dubbing?.progress || 0,
      error: error?.message || "Dubbing failed",
      startedAt: video.dubbing?.startedAt || new Date(),
      completedAt: new Date(),
    };
    await Video.updateOne({ _id: video._id }, { $set: { dubbing: video.dubbing } });
    emitVideoProgress(video);
  }
};



export const dubVideoMp3 = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) { const err = new Error('Video not found'); err.statusCode = 404; throw err; }
  if (!isOwnerOrAdminVideo(video, req.user)) { const err = new Error('Not authorized to dub this video'); err.statusCode = 403; throw err; }
  const language = String(req.body?.language || video.targetLanguages?.[0] || video.transcriptLanguage || 'en').trim();
  const voice = String(req.body?.voice || req.body?.voiceId || '').trim() || null;
  const voiceName = String(req.body?.voiceName || '').trim() || null;
  const provider = String(req.body?.provider || '').trim() || null;
  const noTrim = req.body?.noTrim !== false;
  const aiRepair = req.body?.aiRepair === true;
  const directSrt = req.body?.directSrt === true;
  const result = await generateDubbedMp3Track({ video, language, voice, noTrim, aiRepair: directSrt ? false : aiRepair, directSrt });
  const track = {
    language,
    url: result.url,
    storagePath: result.storagePath || null,
    storageProvider: result.storageProvider || 'local',
    durationSeconds: Number(result.durationSeconds) || 0,
    voice: result.voice || voice || null,
    voiceName: voiceName || result.voice || voice || null,
    provider: provider || (result.voice && /^[a-z]{2,3}-[A-Z]{2}-/.test(String(result.voice)) ? 'google' : (result.voice ? 'elevenlabs' : null)),
    qaReport: result.qaReport || null,
    finalSrtUrl: result.finalSrtUrl || null,
    createdAt: new Date(),
  };
  const updatedVideo = await Video.findByIdAndUpdate(
    video._id,
    { $push: { dubAudioTracks: { $each: [track], $position: 0 } } },
    { new: true }
  ).lean();
  if (updatedVideo) emitVideoProgress(updatedVideo);
  res.status(200).json({ success: true, message: 'Dubbed MP3 track generated', data: { ...result, track, video: updatedVideo } });
});
export const dubVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error("Not authorized to dub this video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(
    req.body?.language ||
      video.targetLanguages?.[0] ||
      video.transcriptLanguage ||
      "en",
  ).trim();
  if (!language) {
    const err = new Error("Target language is required");
    err.statusCode = 400;
    throw err;
  }

  const hasTranslation = (video.translations || []).some(
    (t) => t.language === language,
  );
  const hasTranscript = Boolean((video.transcript || "").trim());
  if (!hasTranslation && !hasTranscript) {
    const err = new Error(
      "Process the video first to generate a transcript/translation",
    );
    err.statusCode = 400;
    throw err;
  }

  video.dubbing = {
    language,
    status: "processing",
    progress: 5,
    error: null,
    startedAt: new Date(),
    completedAt: null,
  };
  await video.save();
  emitVideoProgress(video);

  const dubElevenLabsVoiceId = String(
    req.body?.voiceId || req.body?.elevenLabsVoiceId || "",
  ).trim() || null;
  const dubEdgeVoice = String(
    req.body?.voice || req.body?.edgeVoice || "",
  ).trim() || null;
  runDubbing(video._id, language, dubElevenLabsVoiceId, dubEdgeVoice).catch((err) => {
    console.error("[dubVideo] pipeline error:", err);
  });

  res.status(202).json({
    success: true,
    message: `Dubbing started for ${language}`,
    data: { video: await Video.findById(video._id).lean() },
  });
});

export const runLessonGeneration = async (
  videoId,
  language,
  voiceId = null,
  voice = null,
  backgroundOnly = false,
) => {
  const video = await Video.findById(videoId);
  if (!video) return;
  console.log("[lesson] loaded", videoId, "lang", language);

  try {
    video.lessonGeneration = {
      language,
      status: "processing",
      progress: 10,
      error: null,
      startedAt: video.lessonGeneration?.startedAt || new Date(),
      completedAt: null,
    };
    await video.save();
    emitVideoProgress(video);

    const updateProgress = async (progress) => {
      try {
        const fresh = await Video.findById(videoId);
        if (fresh) {
          fresh.lessonGeneration = {
            ...(fresh.lessonGeneration?.toObject?.() ||
              fresh.lessonGeneration ||
              {}),
            progress,
          };
          await fresh.save();
        }
      } catch {
        // best effort
      }
    };

    const lesson = await generateLessonVideo({
      video,
      language,
      voiceId,
      voice,
      backgroundOnly,
      onProgress: updateProgress,
    });

    video.lessonGeneration = {
      language,
      status: "completed",
      progress: 100,
      error: null,
      startedAt: video.lessonGeneration?.startedAt || new Date(),
      completedAt: new Date(),
    };
    // Keep dub-publish records for the same language, and keep the YouTube
    // linkage of a previous lesson render so republishing updates the existing
    // YouTube video instead of creating a duplicate.
    const previousPublish = (video.lessonVideos || []).find(
      (item) => item.language === language && (item.source || "lesson") === "lesson",
    );
    const publishKeys = [
      "youtubeVideoId",
      "youtubeUrl",
      "youtubePublishedAt",
      "youtubeChannelId",
      "youtubeChannelTitle",
      "youtubePlaylistId",
      "youtubePlaylistItemId",
      "youtubeVisibility",
      "youtubeCategoryId",
      "youtubeTitle",
      "youtubeDescription",
      "youtubeTags",
      "thumbnailUrl",
    ];
    const preservedPublish = previousPublish
      ? Object.fromEntries(
          publishKeys
            .filter((key) => previousPublish[key] !== undefined && previousPublish[key] !== null && previousPublish[key] !== "")
            .map((key) => [key, previousPublish[key]]),
        )
      : {};
    const others = (video.lessonVideos || []).filter(
      (item) => !(item.language === language && (item.source || "lesson") === "lesson"),
    );
    video.lessonVideos = [...others, { ...lesson, source: "lesson", ...preservedPublish }];
    await video.save();
    emitVideoProgress(video);
  } catch (error) {
    video.lessonGeneration = {
      language,
      status: "failed",
      progress: video.lessonGeneration?.progress || 0,
      error: error?.message || "Lesson generation failed",
      startedAt: video.lessonGeneration?.startedAt || new Date(),
      completedAt: new Date(),
    };
    await Video.updateOne({ _id: video._id }, { $set: { lessonGeneration: video.lessonGeneration } });
    emitVideoProgress(video);
  }
};

export const generateLesson = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    const err = new Error("Not authorized to generate a lesson video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(
    req.body?.language ||
      video.targetLanguages?.[0] ||
      video.transcriptLanguage ||
      "en",
  ).trim();
  const voiceId =
    String(req.body?.voiceId || req.body?.voice_id || "").trim() || null;
  const voice =
    String(req.body?.voice || req.body?.edgeVoice || "").trim() || null;
  const backgroundOnly = Boolean(
    req.body?.backgroundOnly || req.body?.background || req.body?.voiceoverOnly,
  );
  if (!language) {
    const err = new Error("Target language is required");
    err.statusCode = 400;
    throw err;
  }
  if (!(video.aiMetadata?.summary || video.transcript)) {
    const err = new Error("Process the video first to generate AI metadata");
    err.statusCode = 400;
    throw err;
  }

  video.lessonGeneration = {
    language,
    status: "processing",
    progress: 5,
    error: null,
    startedAt: new Date(),
    completedAt: null,
  };
  await video.save();
  emitVideoProgress(video);

  runLessonGeneration(video._id, language, voiceId, voice, backgroundOnly).catch(
    (err) => {
      console.error("[generateLesson] pipeline error:", err);
    },
  );

  res.status(202).json({
    success: true,
    message: `Lesson video generation started for ${language}`,
    data: { video: await Video.findById(video._id).lean() },
  });
});

export const runEducationalPipeline = async (videoId, language, voice = null) => {
  const video = await Video.findById(videoId);
  if (!video) return;
  try {
    video.lessonGeneration = {
      language, status: "processing", progress: 8, error: null,
      startedAt: video.lessonGeneration?.startedAt || new Date(), completedAt: null,
    };
    await video.save();
    emitVideoProgress(video);

    const updateProgress = async (progress) => {
      try {
        const fresh = await Video.findById(videoId);
        if (fresh) {
          fresh.lessonGeneration = { ...(fresh.lessonGeneration?.toObject?.() || fresh.lessonGeneration || {}), progress };
          await fresh.save();
          emitVideoProgress(fresh);
        }
      } catch {}
    };

    const result = await generateEducationalPipelineVideo({ video, language, voice, onProgress: updateProgress });

    const freshDone = await Video.findById(videoId);
    if (!freshDone) return;
    freshDone.lessonGeneration = {
      language, status: "completed", progress: 100, error: null,
      startedAt: freshDone.lessonGeneration?.startedAt || new Date(), completedAt: new Date(),
    };
    const others = (freshDone.lessonVideos || []).filter((item) => !(item.language === language && (item.source || "lesson") === "pipeline"));
    freshDone.lessonVideos = [...others, { ...result, source: "pipeline" }];
    await freshDone.save();
    emitVideoProgress(freshDone);
  } catch (error) {
    console.error("[educationalPipeline] error:", error);
    try {
      const fresh = await Video.findById(videoId);
      if (fresh) {
        fresh.lessonGeneration = {
          ...(fresh.lessonGeneration?.toObject?.() || fresh.lessonGeneration || {}),
          status: "failed", error: error?.message || "Educational pipeline failed", completedAt: new Date(),
        };
        await fresh.save();
        emitVideoProgress(fresh);
      }
    } catch {}
  }
};

export const generateEducationalPipeline = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) { const err = new Error("Video not found"); err.statusCode = 404; throw err; }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
    const err = new Error("Not authorized"); err.statusCode = 403; throw err;
  }
  const language = String(req.body?.language || video.targetLanguages?.[0] || video.transcriptLanguage || "ar").trim();
  const voice = String(req.body?.voice || req.body?.edgeVoice || "").trim() || null;
  if (!(video.aiMetadata?.summary || video.transcript)) {
    const err = new Error("Process the video first to generate AI metadata/transcript"); err.statusCode = 400; throw err;
  }
  video.lessonGeneration = { language, status: "processing", progress: 5, error: null, startedAt: new Date(), completedAt: null };
  await video.save();
  emitVideoProgress(video);
  runEducationalPipeline(video._id, language, voice).catch((err) => console.error("[educationalPipeline] bg error:", err));
  res.status(202).json({ success: true, message: `Educational pipeline started for ${language}`, data: { video: await Video.findById(video._id).lean() } });
});

export const streamVideoEvents = async (req, res) => {
  const video = await Video.findById(req.params.id).lean();
  if (!video) return res.status(404).end();
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    return res.status(403).end();
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const send = (payload) => {
    if (!payload || payload.videoId !== req.params.id) return;
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };

  // Send initial snapshot.
  res.write(
    `data: ${JSON.stringify({
      type: "video:progress",
      videoId: req.params.id,
      status: video.status,
      currentStage: video.currentStage,
      progress: video.progress,
      lastError: video.lastError,
      dubbing: video.dubbing,
      lessonGeneration: video.lessonGeneration,
      dubs: video.dubs,
      lessonVideos: video.lessonVideos,
    })}\n\n`,
  );

  const unsubscribe = subscribeProgress(`video:${req.params.id}`, send);

  const keepAlive = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    unsubscribe();
    res.end();
  });
};

export const streamGlobalEvents = async (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  res.write(
    `data: ${JSON.stringify({ type: "connected", userId: req.user._id })}\n\n`,
  );

  const send = (payload) => {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  };
  const unsubscribe = subscribeProgress(`user:${req.user._id}`, send);

  const keepAlive = setInterval(() => {
    res.write(": ping\n\n");
  }, 15000);

  req.on("close", () => {
    clearInterval(keepAlive);
    unsubscribe();
    res.end();
  });
};

export const streamLessonSubtitle = async (req, res) => {
  const video = await Video.findById(req.params.id).lean();
  if (!video) return res.status(404).end();
  if (
    video.user.toString() !== req.user._id.toString() &&
    req.user.role !== "admin"
  ) {
    return res.status(403).end();
  }

  const lesson =
    (video.lessonVideos || []).find(
      (item) => item.language === req.params.language && (item.source || "lesson") === "lesson",
    ) ||
    (video.lessonVideos || []).find((item) => item.language === req.params.language);
  if (!lesson) return res.status(404).end();

  let vtt = "";
  if (lesson.subtitlesUrl) {
    try {
      const upstream = await fetch(lesson.subtitlesUrl);
      if (upstream.ok) vtt = await upstream.text();
    } catch {
      // fall through to local segment data
    }
  }

  if (!vtt) {
    const format = (value) => {
      const total = Math.max(0, value || 0);
      const hours = Math.floor(total / 3600);
      const minutes = Math.floor((total % 3600) / 60);
      const seconds = Math.floor(total % 60);
      const millis = Math.floor((total - Math.floor(total)) * 1000);
      return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
    };
    const segments = lesson.segments || [];
    vtt = "WEBVTT\n\n";
    segments.forEach((segment, index) => {
      if (!segment?.text) return;
      const start = format(segment.start);
      const end = format(Math.max(segment.end, segment.start + 0.25));
      vtt += `${index + 1}\n${start} --> ${end}\n${segment.text}\n\n`;
    });
  }

  res.setHeader("Content-Type", "text/vtt; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.status(200).send(vtt);
};

export const listElevenLabsVoices = asyncHandler(async (req, res) => {
  if (!env.elevenLabsApiKey) {
    return res.status(200).json({ success: true, data: { voices: [] } });
  }
  try {
    const client = new ElevenLabsClient({ apiKey: env.elevenLabsApiKey });

    // Determine the account tier so we only suggest voices the current user
    // is actually allowed to use (e.g. exclude creator-tier voices for free).
    let tier = null;
    try {
      const user = await client.user.get();
      tier = user?.subscription?.tier || null;
    } catch {
      tier = null;
    }

    const result = await client.voices.getAll();
    const voices = (result.voices || [])
      .filter((v) => {
        const allowed = v.available_for_tiers || [];
        if (!allowed.length) return true; // available for all tiers
        if (tier && allowed.includes(tier)) return true;
        return false;
      })
      .map((v) => ({
        voice_id: v.voice_id,
        name: v.name,
        category: v.category,
        available_for_tiers: v.available_for_tiers || [],
      }));
    return res.status(200).json({ success: true, data: { voices } });
  } catch (error) {
    return res
      .status(200)
      .json({ success: true, data: { voices: [], error: error?.message } });
  }
});

export const listGoogleVoices = asyncHandler(async (req, res) => {
  if (!env.googleTtsApiKey) {
    return res.status(200).json({ success: true, data: { voices: {}, provider: "google" } });
  }

  const language = String(req.query.language || "").trim().toLowerCase();
  const baseToCodes = {
    ar: ["ar-XA"],
    de: ["de-DE"],
    en: ["en-US", "en-GB"],
    es: ["es-ES", "es-US"],
    fr: ["fr-FR", "fr-CA"],
    hi: ["hi-IN"],
    it: ["it-IT"],
    ja: ["ja-JP"],
    ko: ["ko-KR"],
    nl: ["nl-NL"],
    pl: ["pl-PL"],
    pt: ["pt-BR", "pt-PT"],
    ru: ["ru-RU"],
    tr: ["tr-TR"],
    zh: ["cmn-CN"],
    cmn: ["cmn-CN"],
  };

  const genderLabel = (g) => {
    const v = String(g || "").toUpperCase();
    if (v === "MALE") return "Male";
    if (v === "FEMALE") return "Female";
    if (v === "NEUTRAL") return "Neutral";
    return "Unknown";
  };

  const voiceType = (name) => {
    const n = String(name || "");
    if (n.includes("Standard")) return "Standard";
    if (n.includes("Wavenet")) return "WaveNet";
    if (n.includes("Neural2")) return "Neural2";
    if (n.includes("Studio")) return "Studio";
    if (n.includes("Polyglot")) return "Polyglot";
    if (n.includes("News")) return "News";
    return "Other";
  };

  const codes = language
    ? (baseToCodes[language] || [language])
    : Array.from(new Set(Object.values(baseToCodes).flat()));

  const data = {};
  for (const code of codes) {
    if (!code) continue;
    try {
      const r = await fetch(
        `https://texttospeech.googleapis.com/v1/voices?languageCode=${encodeURIComponent(code)}&key=${encodeURIComponent(env.googleTtsApiKey)}`,
      );
      const json = await r.json().catch(() => ({}));
      const base = code.split("-")[0].toLowerCase();
      const items = (json.voices || [])
        .map((v) => {
          const name = String(v?.name || "").trim();
          if (!name) return null;
          const type = voiceType(name);
          const gender = genderLabel(v?.ssmlGender);
          return {
            name,
            gender,
            type,
            isStandard: type === "Standard",
            languageCode: code,
            label: `${name} â€” ${type} â€” ${gender}`,
          };
        })
        .filter(Boolean);

      const existing = data[base] || [];
      const byName = new Map(existing.map((x) => [x.name, x]));
      for (const item of items) byName.set(item.name, item);
      data[base] = Array.from(byName.values()).sort((a, b) => {
        if (a.isStandard !== b.isStandard) return a.isStandard ? -1 : 1;
        if (a.gender !== b.gender) return a.gender.localeCompare(b.gender);
        return a.name.localeCompare(b.name);
      });
    } catch (error) {
      console.warn("[listGoogleVoices] failed for", code, error?.message);
    }
  }

  // Backward-compatible plain names list for older clients.
  const voicesByName = {};
  for (const [lang, items] of Object.entries(data)) {
    voicesByName[lang] = items.map((i) => i.name);
  }

  res.status(200).json({
    success: true,
    message: "Google voices",
    data: { voices: data, voicesByName, provider: "google" },
  });
});
export const listYouTubePlaylists = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select(YOUTUBE_TOKEN_FIELDS);
  // The playlists belong to a channel, and every channel can sit on another
  // Google account, so the request has to say which channel it asks for.
  const channelId = String(req.query.channelId || "").trim();
  const accessToken = await getValidYouTubeAccessToken(user, channelId || null);
  const playlists = await fetchYouTubePlaylists(accessToken, channelId || null);
  res.status(200).json({ success: true, data: { playlists } });
});

export const publishLessonVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
    const err = new Error("Not authorized to publish this video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(req.params.language || "").trim();
  const requestedVoice = String(req.body?.voice || "").trim();
  const updateOnly = req.body?.updateOnly === true || req.body?.updateOnly === "true";

  const languageDubs = (video.dubs || []).filter((item) => item.language === language && item.url);
  const dub =
    (requestedVoice
      ? languageDubs.find((item) => String(item.voice || "") === requestedVoice)
      : null) ||
    languageDubs[0] ||
    null;
  const lessonEntry =
    (video.lessonVideos || []).find(
      (item) => item.language === language && (item.source || "lesson") === "lesson" && item.url,
    ) || null;

  const requestedSource = String(req.body?.source || "").trim();
  const publishedRecord = (video.lessonVideos || []).find(
    (item) => item.language === language && item.youtubeVideoId,
  );
  const source =
    requestedSource === "dub" || requestedSource === "lesson"
      ? requestedSource
      : publishedRecord?.source === "dub" || publishedRecord?.source === "lesson"
        ? publishedRecord.source
        : dub
          ? "dub"
          : lessonEntry
            ? "lesson"
            : null;

  // In metadata-only mode we update an already published YouTube video (no re-upload).
  // Resolve the target published record up front and relax local render requirements.
  let lesson = null;
  if (updateOnly) {
    if (!source) {
      const err = new Error("Cannot update on YouTube: no published lesson/source found for this language.");
      err.statusCode = 400;
      throw err;
    }
    lesson =
      (video.lessonVideos || []).find(
        (item) =>
          item.language === language &&
          (item.source || "lesson") === source &&
          item.youtubeVideoId &&
          (source !== "dub" || !requestedVoice || String(item.voice || "") === String(requestedVoice)),
      ) ||
      (video.lessonVideos || []).find(
        (item) =>
          item.language === language &&
          (item.source || "lesson") === source &&
          item.youtubeVideoId,
      ) ||
      null;
    if (!lesson?.youtubeVideoId) {
      const err = new Error(
        "No published YouTube video found to update for this language/source. Publish it first (upload) before updating metadata.",
      );
      err.statusCode = 400;
      throw err;
    }
  } else {
    if (!source) {
      const err = new Error(
        "Nothing to publish for this language yet. Dub the original video or generate a study-journey lesson first.",
      );
      err.statusCode = 400;
      throw err;
    }
    if (source === "dub" && !dub) {
      const err = new Error("No dubbed video found for this language. Dub the original video first.");
      err.statusCode = 404;
      throw err;
    }
    if (source === "lesson" && !lessonEntry) {
      const err = new Error("Generated lesson video not found for this language");
      err.statusCode = 404;
      throw err;
    }
  }

  const mediaUrl = updateOnly
    ? (lesson?.url || (source === "dub" ? dub?.url : lessonEntry?.url) || "")
    : (source === "dub" ? dub.url : lessonEntry.url);
  const mediaDuration = updateOnly
    ? Number(lesson?.durationSeconds || (source === "dub" ? dub?.durationSeconds : lessonEntry?.durationSeconds) || 0)
    : (source === "dub" ? Number(dub.durationSeconds || 0) : Number(lessonEntry.durationSeconds || 0));
  const translation = (video.translations || []).find((item) => item.language === language);

  // Each (language, source) pair keeps its own publish record so publishing the
  // dub does not overwrite the study-journey entry.
  if (!updateOnly) {
    lesson = (video.lessonVideos || []).find(
      (item) =>
        item.language === language &&
        (item.source || "lesson") === source &&
        (source !== "dub" || String(item.voice || "") === String(dub?.voice || "")),
    );
    // When publishing a new dub for a language that already has a published
    // lesson, update the existing YouTube video instead of creating a new
    // lesson entry / uploading a duplicate video to the playlist.
    // A different voice means different audio, which YouTube cannot swap inside
    // an existing video: that case uploads a new video and removes the old one.
    if (!lesson && source === "dub" && !requestedVoice) {
      lesson = (video.lessonVideos || []).find(
        (item) =>
          item.language === language &&
          (item.source || "lesson") === "dub" &&
          item.youtubeVideoId,
      );
    }

    if (!lesson) {
      lesson = {
        language,
        source,
        url: mediaUrl,
        storagePath: source === "dub" ? dub.storagePath || null : lessonEntry.storagePath || null,
        durationSeconds: mediaDuration,
        voice: source === "dub" ? dub.voice || null : lessonEntry.voice || null,
        script: translation?.transcript || "",
        segments: translation?.segments || [],
        subtitlesUrl: null,
        createdAt: new Date(),
      };
      video.lessonVideos = [...(video.lessonVideos || []), lesson];
    } else {
      lesson.source = source;
      lesson.url = mediaUrl;
      lesson.durationSeconds = mediaDuration;
      if (!lesson.segments?.length && translation?.segments?.length) {
        lesson.segments = translation.segments;
      }
      if (!lesson.script && translation?.transcript) {
        lesson.script = translation.transcript;
      }
    }
  } else {
    // Keep existing record/source/voice/media as-is; only metadata/thumbnail/playlist fields are updated.
    lesson.source = lesson.source || source;
    if (!lesson.segments?.length && translation?.segments?.length) {
      lesson.segments = translation.segments;
    }
    if (!lesson.script && translation?.transcript) {
      lesson.script = translation.transcript;
    }
  }

  // The course decides the playlist and the position of the lesson in it.
  // When publishing to a selected playlist/channel, auto-attach the lesson to
  // the matching target-language course so it appears in the correct course
  // without manual steps.
  const requestedPlaylistId = req.body?.playlistId
    ? String(req.body.playlistId).trim()
    : null;
  const requestedChannelId = req.body?.channelId
    ? String(req.body.channelId).trim()
    : null;
  const publishLangBase = String(language || "").toLowerCase().split("-")[0];

  let targetCourse = null;
  if (requestedPlaylistId) {
    targetCourse = await Course.findOne({
      owner: req.user._id,
      $or: [
        { playlistId: requestedPlaylistId },
        { youtubePlaylistId: requestedPlaylistId },
      ],
    });
  }
  if (!targetCourse && requestedChannelId) {
    targetCourse =
      (await Course.findOne({
        owner: req.user._id,
        channelId: requestedChannelId,
        language: publishLangBase,
      })) ||
      (await Course.findOne({
        owner: req.user._id,
        channelId: requestedChannelId,
      }));
  }

  const coursesContaining = await Course.find({
    owner: req.user._id,
    "videos.video": video._id,
  });

  const targetCourseInContaining = targetCourse
    ? coursesContaining.find((c) => String(c._id) === String(targetCourse._id))
    : null;
  const targetCourseDoc = targetCourseInContaining || targetCourse || null;

  let course = null;
  if (requestedPlaylistId && targetCourseDoc) {
    // Publishing to an explicitly selected playlist: use its course.
    course = targetCourseDoc;
  } else if (requestedChannelId && targetCourseDoc) {
    course = targetCourseDoc;
  } else {
    course =
      coursesContaining.find(
        (item) =>
          String(item.language || "").toLowerCase().split("-")[0] === publishLangBase &&
          item.playlistId,
      ) ||
      coursesContaining.find(
        (item) => String(item.language || "").toLowerCase().split("-")[0] === publishLangBase,
      ) ||
      targetCourseDoc ||
      coursesContaining.find((item) => item.playlistId) ||
      coursesContaining[0] ||
      null;
  }

  // If the chosen publish course doesn't contain this lesson yet, add it (end
  // of course, next order) so it appears in the course/playlist automatically.
  let addedToCourse = false;
  if (
    course &&
    !(course.videos || []).some((entry) => String(entry.video) === String(video._id))
  ) {
    const maxOrder = (course.videos || []).reduce(
      (m, e) => Math.max(m, Number(e.order ?? 0)),
      -1,
    );
    course.videos = [
      ...(course.videos || []),
      {
        video: video._id,
        order: maxOrder + 1,
        addedAt: new Date(),
        language,
      },
    ];
    addedToCourse = true;
  }

  const courseEntry = course
    ? (course.videos || []).find(
        (entry) => String(entry.video) === String(video._id),
      )
    : null;
  const coursePosition =
    course && courseEntry
      ? [...course.videos]
          .sort((a, b) => (a.order || 0) - (b.order || 0))
          .findIndex((entry) => String(entry.video) === String(video._id))
      : null;
  // Older published copies of this lesson that a new upload replaces.
  // Metadata-only updates must never delete/replace existing YouTube videos.
  const stalePublishedRecords = updateOnly
    ? []
    : (video.lessonVideos || []).filter(
        (item) =>
          item !== lesson &&
          item.language === language &&
          (item.source || "lesson") === source &&
          item.youtubeVideoId,
      );

  const user = await User.findById(req.user._id).select(YOUTUBE_TOKEN_FIELDS);
  const channelId = req.body?.channelId ? String(req.body.channelId).trim() : (lesson.youtubeChannelId || null);
  // The token belongs to a Google account, not to a channel. The upload has
  // to run with the account that owns the target channel, otherwise a video
  // picked for another language lands on the default channel instead.
  const accessToken = await getValidYouTubeAccessToken(user, channelId || null);

  // The course owns the playlist the lesson belongs to. A course without one
  // gets it created now, so the lesson can be placed at its position.
  let coursePlaylistId = course?.playlistId || null;
  if (course && !coursePlaylistId && course.channelId) {
    try {
      coursePlaylistId = await ensureCoursePlaylist(course, accessToken);
    } catch (error) {
      console.warn("[publishLessonVideo] playlist creation failed:", error?.message);
    }
  }

  const rawTitle = String(req.body?.title || (lesson.youtubeTitle || `${video.title} (${language})`)).trim();
  // YouTube rejects titles containing '<' or '>' and requires a non-empty
  // title of at most 100 characters.
  const title = rawTitle
    .replace(/[<>]/g, "")
    .slice(0, 100)
    .trim() || `${String(video.title || "Lesson").trim()} (${language})`.slice(0, 100).trim();
  const description = buildPublishDescription({
    description: String(req.body?.description || lesson.youtubeDescription || video.aiMetadata?.summary || video.description || "").trim(),
    playlistId: req.body?.playlistId ? String(req.body.playlistId).trim() : (lesson.youtubePlaylistId || coursePlaylistId || null),
    channelId: String(req.body?.channelId || lesson.youtubeChannelId || "").trim() || null,
    courseTitle: course?.title || "",
  });
  const tags = Array.isArray(req.body?.tags)
    ? req.body.tags
    : (lesson.youtubeTags?.length ? lesson.youtubeTags : (video.aiMetadata?.tags || []));
  const categoryId = String(req.body?.categoryId || lesson.youtubeCategoryId || video.youtubeCategoryId || "27");
  const requestedScheduleRaw = req.body?.scheduledPublishAt;
  const scheduledPublishAt = requestedScheduleRaw
    ? new Date(requestedScheduleRaw)
    : null;
  if (scheduledPublishAt && Number.isNaN(scheduledPublishAt.getTime())) {
    const err = new Error("scheduledPublishAt is not a valid date");
    err.statusCode = 400;
    throw err;
  }
  const publishAt =
    scheduledPublishAt && scheduledPublishAt.getTime() > Date.now() + 60_000
      ? scheduledPublishAt.toISOString()
      : null;
  const visibility = publishAt
    ? "private"
    : String(req.body?.visibility || lesson.youtubeVisibility || video.youtubeVisibility || "private");
  const playlistId = req.body?.playlistId ? String(req.body.playlistId).trim() : (lesson.youtubePlaylistId || coursePlaylistId || null);
  // The YouTube Automation Form checklist fields for this language.
  const madeForKids = req.body?.madeForKids === undefined ? Boolean(lesson.youtubeMadeForKids) : Boolean(req.body.madeForKids);
  const selfDeclaredAiContent = req.body?.selfDeclaredAiContent === undefined ? Boolean(lesson.youtubeSelfDeclaredAiContent) : Boolean(req.body.selfDeclaredAiContent);
  const paidPromotion = req.body?.paidPromotion === undefined ? Boolean(lesson.youtubePaidPromotion) : Boolean(req.body.paidPromotion);
  const allowEmbedding = req.body?.allowEmbedding === undefined ? Boolean(lesson.youtubeAllowEmbedding) : Boolean(req.body.allowEmbedding);
  const publishToSubs = req.body?.publishToSubs === undefined ? Boolean(lesson.youtubePublishToSubs) : Boolean(req.body.publishToSubs);
  const shortsRemixing = req.body?.shortsRemixing === "disallow" ? "disallow" : String(req.body?.shortsRemixing || lesson.youtubeShortsRemixing || "allow");
  const automaticChapters = req.body?.automaticChapters === undefined ? Boolean(lesson.youtubeAutomaticChapters) : Boolean(req.body.automaticChapters);
  const videoLanguage = String(req.body?.videoLanguage || lesson.youtubeVideoLanguage || language || "en");
  const titleDescriptionLanguage = String(req.body?.titleDescriptionLanguage || lesson.youtubeTitleDescriptionLanguage || language || "en");
  const recordingDate = req.body?.recordingDate ? String(req.body.recordingDate) : (lesson.youtubeRecordingDate ? String(lesson.youtubeRecordingDate) : null);
  const location = String(req.body?.location || lesson.youtubeLocation || "");

  const channelRes = await youtubeFetch(accessToken, `${YOUTUBE_API_URL}/channels?part=snippet&mine=true&maxResults=50`);
  const channels = channelRes.items || [];
  const channel =
    (channelId ? channels.find((c) => c.id === channelId) : null) ||
    channels[0] ||
    null;

  const thumbnailUrl = req.body?.thumbnailUrl
    ? String(req.body.thumbnailUrl).trim()
    : (lesson.thumbnailUrl || video.thumbnailUrl || "");

  const isUpdate = Boolean(lesson.youtubeVideoId);
  let youtubeVideoId = lesson.youtubeVideoId;

  if (!isUpdate) {
    if (updateOnly) {
      const err = new Error(
        "Cannot update on YouTube without re-uploading because no existing YouTube video ID was found for this lesson.",
      );
      err.statusCode = 400;
      throw err;
    }
    const mediaRes = await fetch(mediaUrl);
    if (!mediaRes.ok) {
      const err = new Error(`Failed to download the ${source} video for upload (${mediaRes.status})`);
      err.statusCode = 502;
      throw err;
    }
    const mediaBuffer = Buffer.from(await mediaRes.arrayBuffer());
    const uploaded = await publishYouTubeVideo(
      accessToken,
      {
        title,
        description,
        tags,
        categoryId,
        visibility,
        publishAt,
        madeForKids,
        videoLanguage,
        mimeType: "video/mp4",
      },
      mediaBuffer,
    );
    youtubeVideoId = uploaded.id;
  } else {
    await updateYouTubeVideo(accessToken, youtubeVideoId, {
      title,
      description,
      tags,
      categoryId,
      visibility,
      publishAt,
      madeForKids,
      videoLanguage,
    });
  }

  // The lesson belongs to exactly one playlist: the one picked on the form,
  // the one it was published to before, or the playlist of its course.
  if (playlistId) {
    if (
      lesson.youtubePlaylistItemId &&
      playlistId !== (lesson.youtubePlaylistId || null)
    ) {
      try {
        await deletePlaylistItem(accessToken, lesson.youtubePlaylistItemId);
      } catch (error) {
        console.warn("[publishLessonVideo] playlist item removal failed:", error?.message);
      }
      lesson.youtubePlaylistItemId = null;
    }
    lesson.youtubePlaylistId = playlistId;
  } else if (lesson.youtubePlaylistId) {
    if (lesson.youtubePlaylistItemId) {
      try {
        await deletePlaylistItem(accessToken, lesson.youtubePlaylistItemId);
      } catch (error) {
        console.warn("[publishLessonVideo] playlist item removal failed:", error?.message);
      }
    }
    lesson.youtubePlaylistId = null;
    lesson.youtubePlaylistItemId = null;
  }

  if (thumbnailUrl) {
    try {
      const imageRes = await fetch(thumbnailUrl);
      if (!imageRes.ok) {
        throw new Error(`Thumbnail download failed (${imageRes.status})`);
      }
      const imageBuffer = Buffer.from(await imageRes.arrayBuffer());
      const mimeType = imageRes.headers.get("content-type") || "image/jpeg";
      await setYouTubeThumbnail(accessToken, youtubeVideoId, imageBuffer, mimeType);
      lesson.thumbnailUrl = thumbnailUrl;
    } catch (error) {
      console.warn("[publishLessonVideo] thumbnail upload failed:", error?.message);
    }
  }

  // Do not remove a video that another lesson on the channel uses.
  const protectedVideoIds = new Set();
  if (course?.channelId) {
    const channelCourses = await Course.find({
      owner: req.user._id,
      channelId: course.channelId,
    })
      .select('videos')
      .lean();
    for (const other of channelCourses) {
      for (const entry of other.videos || []) {
        if (String(entry.video) === String(video._id)) continue;
        if (entry.youtubeVideoId) protectedVideoIds.add(entry.youtubeVideoId);
      }
    }
  }
  for (const stale of stalePublishedRecords) {
    if (stale.youtubeVideoId) protectedVideoIds.delete(stale.youtubeVideoId);
  }

  // The channel is the source of truth: keep this video in the playlist at the
  // correct position. In metadata-only mode, never delete other YouTube videos.
  const reconcile = await reconcilePublishedLesson({
    accessToken,
    channelId: channel?.id || lesson.youtubeChannelId || null,
    video,
    language,
    keepVideoId: youtubeVideoId,
    title,
    playlistId: lesson.youtubePlaylistId || null,
    position: coursePosition,
    deleteDuplicates: !updateOnly,
    protectedVideoIds,
  });
  if (reconcile.playlistItemId) {
    lesson.youtubePlaylistItemId = reconcile.playlistItemId;
  }
  for (const warning of reconcile.warnings) {
    console.warn("[publishLessonVideo] YouTube reconcile:", warning);
  }

  // A new upload (new voice) replaces the old video instead of leaving it on
  // the channel as a second copy of the same lesson. Never run in metadata-only mode.
  if (!updateOnly) {
    for (const stale of stalePublishedRecords) {
      if (!stale.youtubeVideoId || stale.youtubeVideoId === youtubeVideoId) continue;
      try {
        await deleteYouTubeVideo(accessToken, stale.youtubeVideoId);
      } catch (error) {
        console.warn("[publishLessonVideo] old video removal failed:", error?.message);
      }
      stale.youtubeVideoId = null;
      stale.youtubeUrl = null;
      stale.youtubePublishedAt = null;
      stale.youtubePlaylistId = null;
      stale.youtubePlaylistItemId = null;
    }
  }

  lesson.youtubeVideoId = youtubeVideoId;
  lesson.youtubeUrl = `https://www.youtube.com/watch?v=${youtubeVideoId}`;
  lesson.youtubePublishedAt = publishAt ? lesson.youtubePublishedAt : (lesson.youtubePublishedAt || new Date());
  lesson.youtubeVisibility = visibility;
  lesson.youtubeScheduledPublishAt = publishAt ? scheduledPublishAt : null;
  lesson.youtubeCategoryId = categoryId;
  lesson.youtubeTitle = title;
  lesson.youtubeDescription = description;
  lesson.youtubeTags = tags;
  lesson.youtubeMadeForKids = madeForKids;
  lesson.youtubeSelfDeclaredAiContent = selfDeclaredAiContent;
  lesson.youtubePaidPromotion = paidPromotion;
  lesson.youtubeAllowEmbedding = allowEmbedding;
  lesson.youtubePublishToSubs = publishToSubs;
  lesson.youtubeShortsRemixing = shortsRemixing;
  lesson.youtubeAutomaticChapters = automaticChapters;
  lesson.youtubeVideoLanguage = videoLanguage;
  lesson.youtubeTitleDescriptionLanguage = titleDescriptionLanguage;
  lesson.youtubeRecordingDate = recordingDate;
  lesson.youtubeLocation = location;
  lesson.youtubeChannelId = channel?.id || lesson.youtubeChannelId;
  lesson.youtubeChannelTitle = channel?.snippet?.title || lesson.youtubeChannelTitle;
  await video.save();

  // Keep the course in sync too, so its playlist view shows the same link.
  if (course && courseEntry) {
    courseEntry.youtubeVideoId = youtubeVideoId;
    courseEntry.youtubeUrl = lesson.youtubeUrl;
    courseEntry.youtubePlaylistItemId = lesson.youtubePlaylistItemId || null;
    courseEntry.publishedAt = courseEntry.publishedAt || new Date();
    await course.save();
  }

  // Post up to 3 of the AI-generated open questions as top-level comments on
  // the published video, so viewers can answer them. Best-effort: a comment
  // failure never fails the publish. Pinned comments are not available via
  // the YouTube Data API, so pinning must be done manually in YouTube Studio.
  const localizedQuestions = Array.isArray(video.aiMetadata?.localized?.[language.toLowerCase()]?.openQuestions)
    ? video.aiMetadata.localized[language.toLowerCase()].openQuestions
    : null;
  const openQuestions = (localizedQuestions || video.aiMetadata?.openQuestions || [])
    .map((q) => String(q || "").trim())
    .filter(Boolean)
    .slice(0, 3);
  const commentWarnings = [];
  for (const question of openQuestions) {
    try {
      await postYouTubeComment(accessToken, youtubeVideoId, question);
    } catch (error) {
      const msg = error?.message || "comment posting failed";
      console.warn("[publishLessonVideo] comment posting failed:", msg);
      commentWarnings.push(msg);
    }
  }

  res.status(200).json({
    success: true,
    message: isUpdate
      ? `Updated ${source === "dub" ? "dubbed video" : "lesson"} (${language}) on YouTube`
      : `Published ${source === "dub" ? "dubbed video" : "lesson"} (${language}) to YouTube`,
    data: {
      mode: isUpdate ? "updated" : "published",
      source,
      youtubeVideoId,
      youtubeUrl: lesson.youtubeUrl,
      channelTitle: lesson.youtubeChannelTitle,
      playlistId: lesson.youtubePlaylistId,
      playlistPosition: coursePosition,
      removedDuplicates: reconcile.deleted,
      reconcileWarnings: reconcile.warnings,
      commentWarnings,
      addedToCourse,
      courseId: course?._id ? String(course._id) : null,
      courseTitle: course?.title || null,
    },
  });
});

export const getVideoYouTube = asyncHandler(async (req, res) => {
  const state = await getVideoYouTubeState(req.params.id, req.user._id);
  res.status(200).json({ success: true, data: state });
});

export const listYouTubeComments = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select(YOUTUBE_TOKEN_FIELDS);
  const youtubeVideoId = String(req.params.youtubeVideoId || "").trim();
  // The comments belong to the channel that published the video, and that
  // channel can sit on another Google account.
  const owner = await Video.findOne({ "lessonVideos.youtubeVideoId": youtubeVideoId })
    .select("lessonVideos")
    .lean();
  const channelId =
    owner?.lessonVideos?.find((lesson) => lesson.youtubeVideoId === youtubeVideoId)?.youtubeChannelId || null;
  const accessToken = await getValidYouTubeAccessToken(user, channelId);
  const comments = await fetchYouTubeComments(accessToken, youtubeVideoId);
  res.status(200).json({ success: true, data: { comments } });
});

export const replyYouTubeComment = asyncHandler(async (req, res) => {
  const text = String(req.body?.text || "").trim();
  if (!text) {
    const err = new Error("Reply text is required");
    err.statusCode = 400;
    throw err;
  }
  const user = await User.findById(req.user._id).select(YOUTUBE_TOKEN_FIELDS);
  // Only the channel that owns the video may reply to its comments.
  const channelId = String(req.body?.channelId || "").trim() || null;
  const accessToken = await getValidYouTubeAccessToken(user, channelId);
  const result = await replyToYouTubeComment(accessToken, req.params.commentId, text);
  res.status(200).json({ success: true, data: { comment: result } });
});

export const markInterruptedJobsAsFailed = async () => {
  try {
    // Jobs that were running when the server stopped can never finish: the
    // process that owned them is gone. Mark them as failed so the viewer is
    // not stuck on "Dubbing 5%" forever and can retry.
    const interrupted = await Video.find({
      $or: [
        { "dubbing.status": "processing" },
        { "lessonGeneration.status": "processing" },
      ],
    })
      .select("_id dubbing lessonGeneration")
      .lean();

    for (const item of interrupted) {
      const updates = {};
      if (item.dubbing?.status === "processing") {
        updates.dubbing = {
          ...item.dubbing,
          status: "failed",
          error:
            "Dubbing was interrupted by a server restart. Please start it again.",
          completedAt: new Date(),
        };
      }
      if (item.lessonGeneration?.status === "processing") {
        updates.lessonGeneration = {
          ...item.lessonGeneration,
          status: "failed",
          error:
            "The lesson render was interrupted by a server restart. Please start it again.",
          completedAt: new Date(),
        };
      }
      if (Object.keys(updates).length > 0) {
        await Video.updateOne({ _id: item._id }, { $set: updates });
        console.log(`[startup] marked interrupted job as failed: ${item._id}`);
      }
    }
  } catch (error) {
    console.error(
      "[startup] failed to clear interrupted jobs:",
      error?.message || error,
    );
  }
};

export const resumeStuckVideoPipelines = async () => {
  try {
    // Re-queue videos left in "processing" by a previous server instance/crash.
    // runPipeline is idempotent enough for this: it restarts from transcription.
    const stuck = await Video.find({ status: "processing" }).select("_id").lean();
    if (stuck.length === 0) return;
    (async () => {
      for (const item of stuck) {
        console.log(`[startup] resuming processing for video ${item._id}`);
        try {
          await runPipeline(String(item._id));
        } catch (err) {
          console.error("[startup] resume pipeline error:", err?.message || err);
        }
      }
    })();
  } catch (error) {
    console.error("[startup] failed to resume stuck videos:", error?.message || error);
  }
};

export const uploadCanvasThumbnail = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdmin(video, req.user)) {
    const err = new Error("Not authorized to update this video");
    err.statusCode = 403;
    throw err;
  }

  const dataUrl = String(req.body?.thumbnailDataUrl || "").trim();
  if (!dataUrl.startsWith("data:image/")) {
    const err = new Error("A valid image data URL is required");
    err.statusCode = 400;
    throw err;
  }

  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    const err = new Error("A valid image data URL is required");
    err.statusCode = 400;
    throw err;
  }
  const mimeType = match[1];
  const ext = mimeType.split("/")[1] === "jpeg" ? "jpg" : mimeType.split("/")[1] || "png";
  const buffer = Buffer.from(match[2], "base64");

  const result = await storeBuffer({
    buffer,
    subdir: "thumbnails",
    originalName: `${String(video._id)}-thumbnail.${ext}`,
    mimeType,
    cloudinaryOptions: {
      folder: `${env.cloudinaryFolder}/thumbnails`,
      resource_type: "image",
    },
    preferLocal: env.storageProvider === "local",
  });

  video.thumbnailUrl = result.url;
  await video.save();
  emitVideoProgress(video);

  res.status(200).json({
    success: true,
    message: "Thumbnail uploaded",
    data: { thumbnailUrl: result.url },
  });
});

const buildNanoBananaThumbnailPrompt = ({ title, language, meta, lessonNumber, courseTitle }) => {
  const cleanTitle = String(title || meta?.titles?.[0] || '').trim().replace(/^\d+\s*[.\-–:)]\s*/, '');
  const tags = Array.isArray(meta?.tags) ? meta.tags.map((t) => String(t || '').trim()).filter(Boolean) : [];
  const keyPoints = Array.isArray(meta?.keyPoints) ? meta.keyPoints.map((t) => String(t || '').trim()).filter(Boolean) : [];
  const summary = String(meta?.summary || '').trim();
  const chapters = Array.isArray(meta?.chapters) ? meta.chapters.map((c) => String(c?.title || '').trim()).filter(Boolean) : [];
  const techTerms = tags.slice(0, 12).join(', ');
  const topicHints = chapters.slice(0, 4).join(', ');
  const mainTakeaway = keyPoints[keyPoints.length - 1] || keyPoints[0] || summary || cleanTitle || 'the key result of the lesson';
  const learnPoints = keyPoints.slice(0, 5).join('; ');
  const lessonLabel = lessonNumber ? `Lesson ${lessonNumber}` : '';
  const courseCtx = courseTitle ? `Course: ${String(courseTitle).trim()}. ` : '';

  return [
    'Create a highly realistic, photorealistic, real-world YouTube educational thumbnail background image (16:9, 1280x720).',
    courseCtx + (lessonLabel ? `${lessonLabel}. ` : '') + `Lesson topic: "${cleanTitle || 'Educational lesson'}". Make the main subject and scene clearly communicate this topic at a glance.`,
    techTerms ? `Technologies/tools/context to show realistically in the scene: ${techTerms}.` : 'Show realistic tools, devices, environment, and objects that clearly represent the lesson topic.',
    topicHints ? `Topic elements/steps to reflect visually: ${topicHints}.` : '',
    learnPoints ? `What the lesson teaches: ${learnPoints}.` : '',
    `Lesson conclusion/takeaway to visualize: ${mainTakeaway}. Represent this conclusion/result clearly inside the same realistic scene using visual cues and markers (for example: a correct setup/result on screen or device, a completed connection/process, a green checkmark icon/indicator, success status light, highlighted target area, arrow or path showing the outcome, comparison of before/after state, or other clear visual symbols) — naturally integrated into the real-world environment, not as overlay text.`,
    'Visual direction: realistic photography/cinematic realism, natural lighting, believable materials and depth of field, clean and uncluttered composition, strong focal point on the topic, clear visual storytelling that shows both the topic and its conclusion.',
    'Style: ultra-realistic, high detail, sharp focus, professional educational look, high contrast and vibrant but natural colors.',
    'Important: no text, no letters, no words, no numbers, no logos, no watermarks, no human faces. Leave clear visual space for a title overlay.',
  ].filter(Boolean).join(' ');
};

const generateImageWithNanoBanana = async (prompt) => {
  const apiKey = String(env.geminiApiKey || '').trim();
  if (!apiKey) return { error: 'GEMINI_API_KEY is not configured' };

  const preferred = [
    'gemini-2.5-flash-image',
    'gemini-2.5-flash-preview-image-generation',
    'gemini-2.0-flash-preview-image-generation',
    'gemini-2.0-flash-exp-image-generation',
    'gemini-3.1-flash-image-preview',
  ];
  let models = [...preferred];
  try {
    const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`);
    const listData = await listRes.json().catch(() => ({}));
    const available = Array.isArray(listData?.models) ? listData.models : [];
    const imageModels = available
      .filter((m) => {
        const name = String(m?.name || '').toLowerCase();
        const methods = Array.isArray(m?.supportedGenerationMethods) ? m.supportedGenerationMethods : [];
        const supportsGenerate = methods.includes('generateContent');
        const looksImage = name.includes('image') || name.includes('imagen');
        return supportsGenerate && looksImage;
      })
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
    if (imageModels.length) {
      const set = new Set([...preferred.filter((p) => imageModels.includes(p)), ...imageModels]);
      models = [...set];
    }
  } catch {
    // fall back to preferred list
  }

  let lastError = null;
  for (const model of models) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = data?.error?.message || `Gemini image generation failed (${res.status}) for ${model}`;
        lastError = msg;
        // try next model on not found / unsupported
        if (res.status === 404 || /not found|not supported/i.test(msg)) continue;
        continue;
      }
      const parts = data?.candidates?.[0]?.content?.parts || [];
      const imgPart = parts.find((p) => p.inlineData?.data);
      if (imgPart?.inlineData?.data) {
        const mime = imgPart.inlineData.mimeType || 'image/png';
        return { imageDataUrl: `data:${mime};base64,${imgPart.inlineData.data}`, provider: 'nano-banana', model };
      }
      lastError = `No image returned by ${model}`;
    } catch (e) {
      lastError = e?.message || String(e);
    }
  }
  return { error: lastError || 'Nano Banana image generation failed' };
};

export const generateAiThumbnail = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error('Video not found');
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error('Not authorized to update this video');
    err.statusCode = 403;
    throw err;
  }

  const language = String(req.body?.language || req.query?.language || 'en').trim() || 'en';
  const lessonNumber = req.body?.lessonNumber ?? null;
  const courseTitle = String(req.body?.courseTitle || '').trim();
  const originalLanguage = video.transcriptLanguage || video.originalLanguage || 'en';
  const isOriginal = language.toLowerCase().startsWith(String(originalLanguage).toLowerCase());
  const cacheKey = language.toLowerCase();
  let meta = video.aiMetadata ? video.aiMetadata.toObject() : {};
  const localized = video.aiMetadata?.localized || {};
  if (!isOriginal) {
    if (localized[cacheKey]) meta = { ...meta, ...localized[cacheKey] };
    else {
      try { meta = await translatePublishMetadata({ metadata: meta, targetLanguage: language, originalLanguage }); } catch {}
    }
  }

  const prompt = buildNanoBananaThumbnailPrompt({
    title: String(req.body?.title || '').trim() || video.title || '',
    language,
    meta,
    lessonNumber,
    courseTitle,
  });

  // Prompt-only mode: user generates the image externally (e.g. Nano Banana) and uploads it.
  res.status(200).json({
    success: true,
    message: 'Thumbnail prompt generated',
    data: {
      prompt,
      imageDataUrl: null,
      provider: null,
      model: null,
      warning: null,
    },
  });
});

export const getPublishPrefill = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error("Not authorized to view this video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(req.query.language || "en").trim() || "en";
  const originalLanguage =
    video.transcriptLanguage || video.originalLanguage || "en";
  const isOriginal = language.toLowerCase().startsWith(originalLanguage.toLowerCase());

  let metadata = video.aiMetadata ? video.aiMetadata.toObject() : {};
  const localized = video.aiMetadata?.localized || {};
  const cacheKey = language.toLowerCase();

  if (isOriginal) {
    // no translation needed
  } else if (localized[cacheKey]) {
    metadata = { ...metadata, ...localized[cacheKey] };
  } else {
    metadata = await translatePublishMetadata({
      metadata,
      targetLanguage: language,
      originalLanguage,
    });
    if (!video.aiMetadata) video.aiMetadata = {};
    if (!video.aiMetadata.localized) video.aiMetadata.localized = {};
    video.aiMetadata.localized[cacheKey] = {
      titles: metadata.titles,
      descriptions: metadata.descriptions,
      summary: metadata.summary,
      chapters: metadata.chapters,
      keyPoints: metadata.keyPoints,
      openQuestions: metadata.openQuestions,
      tags: metadata.tags,
    };
    video.markModified("aiMetadata");
    await video.save();
  }

  const v = await Video.findById(video._id).lean();
  const seoPackages = v?.aiMetadata?.youtubeSeoPackage;
  const seoPackage =
    seoPackages && typeof seoPackages === "object" && !Array.isArray(seoPackages)
      ? seoPackages[cacheKey] || seoPackages[language.toLowerCase()] || null
      : null;
  res.status(200).json({
    success: true,
    data: {
      video: v,
      metadata,
      language,
      seoPackage,
    },
  });
});

export const improveVideoSeo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error("Not authorized to update this video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(req.body?.language || req.query?.language || "en").trim() || "en";
  const originalLanguage = video.transcriptLanguage || video.originalLanguage || "en";
  const isOriginal = language.toLowerCase().startsWith(originalLanguage.toLowerCase());
  const cacheKey = language.toLowerCase();
  let metadata = video.aiMetadata ? video.aiMetadata.toObject() : {};
  const localized = video.aiMetadata?.localized || {};
  if (!isOriginal) {
    if (localized[cacheKey]) {
      metadata = { ...metadata, ...localized[cacheKey] };
    } else {
      metadata = await translatePublishMetadata({ metadata, targetLanguage: language, originalLanguage });
    }
  }

  const improved = await improvePublishSeo({
    metadata,
    targetLanguage: language,
    context: {
      currentTitle: String(req.body?.currentTitle || "").trim(),
      videoTitle: video.title || "",
      courseTitle: String(req.body?.courseTitle || "").trim(),
      lessonNumber: req.body?.lessonNumber ?? null,
    },
  });

  res.status(200).json({
    success: true,
    message: "SEO suggestions generated",
    data: { improved, language },
  });
});

export const generateVideoSeoPackage = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error("Not authorized to update this video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(req.body?.language || req.query?.language || "ar").trim() || "ar";
  const originalLanguage = video.transcriptLanguage || video.originalLanguage || "en";
  const isOriginal = language.toLowerCase().startsWith(originalLanguage.toLowerCase());
  const cacheKey = language.toLowerCase();
  let metadata = video.aiMetadata ? video.aiMetadata.toObject() : {};
  const localized = video.aiMetadata?.localized || {};
  if (!isOriginal) {
    if (localized[cacheKey]) {
      metadata = { ...metadata, ...localized[cacheKey] };
    } else {
      metadata = await translatePublishMetadata({ metadata, targetLanguage: language, originalLanguage });
    }
  }

  // Resolve course context (playlist title, lesson number, next lesson topic)
  let courseTitle = String(req.body?.courseTitle || "").trim();
  let playlistTitle = String(req.body?.playlistTitle || "").trim();
  let lessonNumber = req.body?.lessonNumber ?? null;
  let nextLessonTopic = String(req.body?.nextLessonTopic || "").trim();
  try {
    const course = await Course.findOne({ "videos.video": video._id }).lean();
    if (course) {
      courseTitle = courseTitle || String(course.title || "").trim();
      playlistTitle = playlistTitle || String(course.playlistTitle || course.title || "").trim();
      const ordered = [...(course.videos || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      const idx = ordered.findIndex((e) => String(e.video) === String(video._id));
      if (idx >= 0 && lessonNumber == null) lessonNumber = idx + 1;
      if (!nextLessonTopic && idx >= 0 && idx < ordered.length - 1) {
        const nextEntry = ordered[idx + 1];
        if (nextEntry?.video) {
          const nextVideo = await Video.findById(nextEntry.video).select("title aiMetadata").lean();
          nextLessonTopic = String(nextVideo?.title || nextVideo?.aiMetadata?.titles?.[0] || "").trim();
        }
      }
    }
  } catch {
    // course context is optional
  }

  const transcriptSnippet = (Array.isArray(video.transcriptSegments) ? video.transcriptSegments : [])
    .slice(0, 60)
    .map((s) => String(s?.text || "").trim())
    .filter(Boolean)
    .join(" ");

  const seoPackage = await generateYouTubeSeoPackage({
    metadata,
    targetLanguage: language,
    context: {
      videoTitle: video.title || "",
      courseTitle,
      playlistTitle,
      lessonNumber,
      nextLessonTopic,
      transcriptSnippet,
    },
  });

  if (!video.aiMetadata) video.aiMetadata = {};
  const existingSeoPackages =
    video.aiMetadata.youtubeSeoPackage &&
    typeof video.aiMetadata.youtubeSeoPackage === "object" &&
    !Array.isArray(video.aiMetadata.youtubeSeoPackage)
      ? video.aiMetadata.youtubeSeoPackage
      : {};
  video.aiMetadata.youtubeSeoPackage = {
    ...existingSeoPackages,
    [cacheKey]: { ...seoPackage, generatedAt: new Date().toISOString() },
  };
  video.markModified("aiMetadata");
  await video.save();

  res.status(200).json({
    success: true,
    message: "YouTube SEO package generated",
    data: { seoPackage, language },
  });
});

export const cancelLessonGeneration = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
    const err = new Error("Not authorized");
    err.statusCode = 403;
    throw err;
  }

  video.lessonGeneration = {
    ...(video.lessonGeneration?.toObject?.() || video.lessonGeneration || {}),
    status: "failed",
    progress: video.lessonGeneration?.progress || 0,
    error: "Cancelled by user",
    completedAt: new Date(),
  };
  await video.save();
  emitVideoProgress(video);

  res.status(200).json({
    success: true,
    message: "Lesson generation cancelled",
    data: { video: await Video.findById(video._id).lean() },
  });
});

export const listEdgeVoices = asyncHandler(async (req, res) => {
  const language = String(req.query.language || "").trim();
  const codes = language ? [language] : Object.keys(EDGE_VOICE_OPTIONS);
  const data = {};
  for (const code of codes) {
    data[code] = EDGE_VOICE_OPTIONS[code] || [VOICES[code] || "en-US-AriaNeural"];
  }
  res.status(200).json({
    success: true,
    message: "Edge voices",
    data: { voices: data, language: language || null },
  });
});

export const previewVoice = asyncHandler(async (req, res) => {
  const voice = String(req.body?.voice || "").trim();
  const language = String(req.body?.language || "en").trim() || "en";
  const providerHint = String(req.body?.provider || "").trim().toLowerCase();
  if (!voice) {
    const err = new Error("Voice is required");
    err.statusCode = 400;
    throw err;
  }

  const sampleTextByLang = {
    ar: "Ù…Ø±Ø­Ø¨Ø§Ù‹ØŒ Ù‡Ø°Ø§ Ø§Ø®ØªØ¨Ø§Ø± Ù„ØµÙˆØª Ø§Ù„Ø¯Ø¨Ù„Ø¬Ø©. Ø³Ù†Ù†Ø·Ù‚ Ø§Ù„Ù…ØµØ·Ù„Ø­Ø§Øª Ø§Ù„ØªÙ‚Ù†ÙŠØ© Ø¨ÙˆØ¶ÙˆØ­ Ù…Ø«Ù„ OpenVPN Ùˆ sudo.",
    es: "Hola, esta es una prueba de voz para doblaje. Pronunciaremos tÃ©rminos tÃ©cnicos como OpenVPN y sudo.",
    en: "Hello, this is a dubbing voice preview. We will pronounce technical terms clearly like OpenVPN and sudo.",
    fr: "Bonjour, ceci est un test de voix de doublage. Nous prononcerons clairement des termes techniques comme OpenVPN et sudo.",
    de: "Hallo, dies ist ein Sprachtest fÃ¼r die Vertonung. Wir sprechen technische Begriffe wie OpenVPN und sudo klar aus.",
  };
  const base = language.toLowerCase().split("-")[0];
  const text = String(req.body?.text || sampleTextByLang[base] || sampleTextByLang.en);

  const looksLikeEdgeVoice = /^[a-z]{2,3}-[A-Z]{2,4}-[A-Za-z]+Neural$/.test(voice);
  const looksLikeGoogleVoice = !looksLikeEdgeVoice && /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(voice);
  const provider = providerHint || (looksLikeEdgeVoice ? "edge" : looksLikeGoogleVoice ? "google" : "edge");

  const result = await synthesizeSpeech(text, voice, {
    provider,
    googleVoice: looksLikeGoogleVoice ? voice : undefined,
    rate: provider === "edge" ? "-2%" : undefined,
  }).catch((error) => {
    const message = String(error?.message || error || "Preview failed");
    const err = new Error(message);
    err.statusCode = error?.statusCode || 502;
    throw err;
  });
  const buffer = result?.buffer;
  if (!buffer?.length) {
    const err = new Error("Could not synthesize preview audio");
    err.statusCode = 502;
    throw err;
  }
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store");
  res.status(200).send(Buffer.from(buffer));
});

export const listYouTubeChannels = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select(YOUTUBE_TOKEN_FIELDS);

  // Every connected Google account, because each account manages its own
  // channels and its own playlists. The active connection is listed first so
  // it keeps its place when nothing else matches.
  const accounts = [];
  const seenAccounts = new Set();
  for (const account of [user.youtube, ...(user.youtubeAccounts || [])]) {
    if (!account || (!account.accessToken && !account.refreshToken)) continue;
    const key = String(account.channelId || account.refreshToken || "");
    if (!key || seenAccounts.has(key)) continue;
    seenAccounts.add(key);
    accounts.push(account);
  }

  // The language the user assigned to each channel.
  const languages = new Map();
  for (const account of [user.youtube, ...(user.youtubeAccounts || [])]) {
    for (const channel of account?.channels || []) {
      if (channel.channelId && channel.language) {
        languages.set(channel.channelId, channel.language);
      }
    }
  }

  const channels = [];
  const seenChannels = new Set();
  for (const account of accounts) {
    const primaryChannelId = account.channelId || account.channels?.[0]?.channelId || null;
    try {
      const accessToken = await getValidYouTubeAccessToken(user, primaryChannelId);
      const channelsRes = await youtubeFetch(
        accessToken,
        `${YOUTUBE_API_URL}/channels?part=snippet&mine=true&maxResults=50`,
      );
      for (const item of channelsRes.items || []) {
        if (!item.id || seenChannels.has(item.id)) continue;
        seenChannels.add(item.id);
        channels.push({
          id: item.id,
          title: item.snippet?.title || item.id,
          thumbnailUrl: item.snippet?.thumbnails?.default?.url || null,
          language: languages.get(item.id) || null,
        });
      }
    } catch (error) {
      // One broken connection must not hide the channels of the other ones.
      console.warn(
        "[youtube] could not list the channels of an account:",
        error?.message || error,
      );
    }
  }

  res.status(200).json({ success: true, message: "YouTube channels", data: { channels } });
});

export const cancelDubbing = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
    const err = new Error("Not authorized");
    err.statusCode = 403;
    throw err;
  }
  video.dubbing = {
    ...(video.dubbing?.toObject?.() || video.dubbing || {}),
    status: "failed",
    progress: video.dubbing?.progress || 0,
    error: "Cancelled by user",
    completedAt: new Date(),
  };
  await video.save();
  emitVideoProgress(video);
  res.status(200).json({ success: true, message: "Dubbing cancelled", data: { video: await Video.findById(video._id).lean() } });
});


export const deleteDubAudioTrack = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) { const err = new Error('Video not found'); err.statusCode = 404; throw err; }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== 'admin') { const err = new Error('Not authorized'); err.statusCode = 403; throw err; }
  const url = String(req.query.url || req.body?.url || '').trim();
  const createdAt = String(req.query.createdAt || req.body?.createdAt || '').trim();
  const before = (video.dubAudioTracks || []).length;
  video.dubAudioTracks = (video.dubAudioTracks || []).filter((t) => {
    if (url) return String(t.url || '') !== url;
    if (createdAt) return String(new Date(t.createdAt || 0).toISOString()) !== createdAt;
    return true;
  });
  if ((video.dubAudioTracks || []).length === before) { const err = new Error('Dub MP3 track not found'); err.statusCode = 404; throw err; }
  const updated = await Video.findByIdAndUpdate(video._id, { $set: { dubAudioTracks: video.dubAudioTracks } }, { new: true }).lean();
  if (updated) emitVideoProgress(updated);
  res.status(200).json({ success: true, message: 'Dub MP3 track deleted', data: { video: updated } });
});
export const deleteDub = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
    const err = new Error("Not authorized to delete this dub");
    err.statusCode = 403;
    throw err;
  }

  const language = String(req.query.language || req.body?.language || "").trim();
  const voice = String(req.query.voice || req.body?.voice || "").trim();
  if (!language) {
    const err = new Error("language is required");
    err.statusCode = 400;
    throw err;
  }

  const target = (video.dubs || []).find(
    (d) =>
      d.language === language &&
      (voice ? String(d.voice || "") === voice : true),
  );
  if (!target) {
    const err = new Error("Dub not found for this language/voice");
    err.statusCode = 404;
    throw err;
  }

  // Remove the matching publish record so the dashboard does not keep a dead link.
  video.lessonVideos = (video.lessonVideos || []).filter(
    (item) =>
      !(
        item.language === language &&
        (item.source || "lesson") === "dub" &&
        String(item.voice || "") === String(target.voice || "")
      ),
  );
  video.dubs = (video.dubs || []).filter((d) => d !== target && !(d.language === target.language && String(d.voice || "") === String(target.voice || "")));
  // Start completely fresh for this language on next dub: remove cached translation
  // so it is re-translated and re-timed from the current (uploaded) reference segments.
  video.translations = (video.translations || []).filter((t) => String(t.language) !== String(language));
  video.targetLanguages = (video.targetLanguages || []).filter((l) => String(l) !== String(language));

  await video.save();

  if (target.storagePath) {
    try {
      await cloudinary.uploader.destroy(target.storagePath, { resource_type: "video" });
    } catch (error) {
      console.warn("[deleteDub] Cloudinary delete failed:", error?.message);
    }
  }

  emitVideoProgress(video);
  res.status(200).json({
    success: true,
    message: "Dubbed video deleted",
    data: { video: await Video.findById(video._id).lean() },
  });
});

export const cancelProcessing = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (video.user.toString() !== req.user._id.toString() && req.user.role !== "admin") {
    const err = new Error("Not authorized to cancel processing");
    err.statusCode = 403;
    throw err;
  }
  if (video.status !== "processing") {
    return res.status(200).json({
      success: true,
      message: "Video is not currently processing",
      data: { video: await Video.findById(video._id).lean() },
    });
  }

  video.status = "failed";
  video.currentStage = "failed";
  video.lastError = {
    message: "Cancelled by user",
    stage: video.currentStage === "failed" ? "unknown" : (video.currentStage || "processing"),
    occurredAt: new Date(),
  };
  await video.save();
  emitVideoProgress(video);

  res.status(200).json({
    success: true,
    message: "Processing cancelled",
    data: { video: await Video.findById(video._id).lean() },
  });
});

export const getProcessingLabel = (stage) =>
  STAGE_LABELS[stage] || stage || "Processing";

export const translateVideo = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error("Not authorized to translate this video");
    err.statusCode = 403;
    throw err;
  }

  const language = String(
    req.body?.language ||
      video.targetLanguages?.[0] ||
      video.transcriptLanguage ||
      "en",
  ).trim();
  if (!language) {
    const err = new Error("Target language is required");
    err.statusCode = 400;
    throw err;
  }

  if (
    !Array.isArray(video.transcriptSegments) ||
    video.transcriptSegments.length === 0
  ) {
    const err = new Error("Process the video first to generate a transcript");
    err.statusCode = 400;
    throw err;
  }

  video.lessonGeneration = video.lessonGeneration || {};
  // Reuse dubbing state to report translation progress.
  video.dubbing = video.dubbing || {
    language,
    status: "processing",
    progress: 5,
    error: null,
    startedAt: new Date(),
    completedAt: null,
  };

  const originalLanguage =
    video.transcriptLanguage || video.originalLanguage || "en";

  const segments = await translateTranscriptSegments({
    segments: video.transcriptSegments,
    targetLanguage: language,
    originalLanguage,
  });

  // Never store a half-translated transcript: the dubbing step reads these
  // segments, and a segment that is still in the source language is spoken
  // with the target voice, which sounds like broken English in an Arabic dub.
  const untranslated = findUntranslatedSegments({
    segments,
    targetLanguage: language,
    sourceSegments: video.transcriptSegments,
    sourceLanguage: originalLanguage,
  });
  if (untranslated.length > 0) {
    const fresh = await Video.findById(video._id);
    if (fresh) {
      fresh.dubbing = {
        language,
        status: "failed",
        progress: 0,
        error: `Translation incomplete: ${untranslated.length} of ${segments.length} segments are still in ${originalLanguage}. The AI provider is most likely rate limited - please try again.`,
        startedAt: fresh.dubbing?.startedAt || new Date(),
        completedAt: new Date(),
      };
      await fresh.save();
    }
    const err = new Error(
      `Translation to ${language} is incomplete: ${untranslated.length} of ${segments.length} segments could not be translated. The AI provider is most likely rate limited - please try again.`,
    );
    err.statusCode = 502;
    throw err;
  }

  if (video.durationSeconds > 0 && segments.length > 0) {
    const last = segments[segments.length - 1];
    last.end = Math.max(Number(last.end) || 0, video.durationSeconds);
  }

  const qualityScores = segments
    .map((s) => s.qualityScore)
    .filter((n) => typeof n === "number");
  const avgQuality =
    qualityScores.length > 0
      ? qualityScores.reduce((sum, n) => sum + n, 0) / qualityScores.length
      : null;

  const translation = {
    language,
    transcript: segments.map((s) => s.text).join(" "),
    segments,
    qualityScore: avgQuality,
    qualityStatus:
      qualityScores.length === 0
        ? "unknown"
        : segments.every((s) => s.qualityStatus !== "failed")
        ? "passed"
        : "failed",
    translationAttempts: Math.max(
      1,
      ...segments.map((s) => s.translationAttempts || 1),
    ),
  };

  const saveTranslation = async () => {
    const fresh = await Video.findById(video._id);
    if (!fresh) {
      const err = new Error("Video not found");
      err.statusCode = 404;
      throw err;
    }
    const existing = (fresh.translations || []).filter((t) => t.language !== language);
    fresh.translations = [...existing, translation];
    if (!fresh.targetLanguages) fresh.targetLanguages = [];
    if (!fresh.targetLanguages.includes(language)) {
      fresh.targetLanguages.push(language);
    }
    await fresh.save();
    return fresh;
  };

  let saved;
  try {
    saved = await saveTranslation();
  } catch (e) {
    if (e?.name === "VersionError") {
      saved = await saveTranslation();
    } else {
      throw e;
    }
  }
  emitVideoProgress(saved);

  res.status(200).json({
    success: true,
    message: `Transcript translated to ${language}`,
    data: { video: await Video.findById(saved._id).lean() },
  });
});

export const importTranscriptTranslation = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) { const err = new Error("Video not found"); err.statusCode = 404; throw err; }
  if (!isOwnerOrAdminVideo(video, req.user)) { const err = new Error("Not authorized to update this video"); err.statusCode = 403; throw err; }

  const file = req.file;
  if (!file?.buffer?.length) { const err = new Error("Upload an .srt or .vtt subtitle file"); err.statusCode = 400; throw err; }

  const parsed = parseSubtitle(file.buffer.toString("utf8"), file.originalname || "subtitle.srt");
  const segments = (parsed?.segments || [])
    .map((s) => ({ start: Number(s.start) || 0, end: Number(s.end) || 0, text: String(s.text || "").trim(), spokenText: String(s.text || "").trim() }))
    .filter((s) => s.text);
  if (!segments.length) { const err = new Error("Could not parse any timed segments from the uploaded subtitle file"); err.statusCode = 400; throw err; }

  const language = String(req.body?.language || "").trim();
  if (!language) { const err = new Error("language is required"); err.statusCode = 400; throw err; }

  // Save uploaded subtitle asset
  const savedSub = await storeBuffer({
    buffer: file.buffer,
    subdir: "subtitles",
    originalName: file.originalname || `translation-${language}.srt`,
    mimeType: file.mimetype || "application/x-subrip",
  });
  const subEntry = { language, url: savedSub.url, path: savedSub.storagePath, storageProvider: savedSub.provider };
  video.subtitles = Array.isArray(video.subtitles) ? video.subtitles : [];
  const subIdx = video.subtitles.findIndex((s) => s?.language === language);
  if (subIdx >= 0) video.subtitles[subIdx] = { ...(video.subtitles[subIdx].toObject?.() || video.subtitles[subIdx]), ...subEntry };
  else video.subtitles.push(subEntry);

  // For manually uploaded translated SRT/VTT, preserve the uploaded text and timings as-is.
  // Mapping to source segments can drop or scramble user-provided wording.
  const sourceSegs = Array.isArray(video.transcriptSegments) ? video.transcriptSegments : [];
  const translationSegments = segments.map((s, i) => {
    const start = Number(s.start) || 0;
    const end = Number(s.end) || 0;
    const mid = start + ((end - start) / 2);
    const srcByTime = sourceSegs.find((src) => mid >= (Number(src.start) || 0) && mid <= (Number(src.end) || 0) + 0.05);
    const src = srcByTime || sourceSegs[i] || {};
    const text = String(s.text || "").trim();
    return {
      start,
      end,
      text,
      spokenText: text,
      originalText: String(src.text || "").trim(),
      originalSpokenText: String(src.spokenText || src.text || "").trim(),
    };
  });

  video.translations = Array.isArray(video.translations) ? video.translations : [];
  const trIdx = video.translations.findIndex((t) => t?.language === language);
  const payload = {
    language,
    text: translationSegments.map((s) => s.text).join(" ").trim(),
    segments: translationSegments,
    source: "uploaded",
    qualityStatus: "passed",
  };
  if (trIdx >= 0) video.translations[trIdx] = { ...(video.translations[trIdx].toObject?.() || video.translations[trIdx]), ...payload };
  else video.translations.push(payload);

  video.targetLanguages = Array.from(new Set([...(video.targetLanguages || []), language]));

  await video.save();
  emitVideoProgress(video);
  res.status(200).json({
    success: true,
    message: `Imported ${segments.length} translated subtitle segments for ${language}`,
    data: { video: await Video.findById(video._id).lean() },
  });
});

export const deleteTranscriptTranslation = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) { const err = new Error('Video not found'); err.statusCode = 404; throw err; }
  if (!isOwnerOrAdminVideo(video, req.user)) { const err = new Error('Not authorized to update this video'); err.statusCode = 403; throw err; }
  const language = String(req.query?.language || req.body?.language || '').trim();
  if (!language) { const err = new Error('language is required'); err.statusCode = 400; throw err; }
  video.translations = (video.translations || []).filter(t => t?.language !== language);
  video.subtitles = (video.subtitles || []).filter(s => s?.language !== language);
  video.targetLanguages = (video.targetLanguages || []).filter(l => l !== language);
  await video.save();
  emitVideoProgress(video);
  res.status(200).json({ success: true, message: `Deleted uploaded translation for ${language}`, data: { video: await Video.findById(video._id).lean() } });
});

export const importTranscriptReference = asyncHandler(async (req, res) => {
  const video = await Video.findById(req.params.id);
  if (!video) {
    const err = new Error("Video not found");
    err.statusCode = 404;
    throw err;
  }
  if (!isOwnerOrAdminVideo(video, req.user)) {
    const err = new Error("Not authorized to update this video");
    err.statusCode = 403;
    throw err;
  }

  const file = req.file;
  if (!file?.buffer?.length) {
    const err = new Error("Upload an .srt or .vtt subtitle file");
    err.statusCode = 400;
    throw err;
  }

  const parsed = parseSubtitle(file.buffer.toString("utf8"), file.originalname || "subtitle.srt");
  const segments = (parsed?.segments || [])
    .map((s) => ({
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      text: String(s.text || "").trim(),
      // Seed spokenText with text; translation pipeline will generate/refine spokenText per target language.
      spokenText: String(s.text || "").trim(),
    }))
    .filter((s) => s.text);

  if (!segments.length) {
    const err = new Error("Could not parse any timed segments from the uploaded subtitle file");
    err.statusCode = 400;
    throw err;
  }

  const transcriptLanguage = String(
    req.body?.language || video.transcriptLanguage || video.originalLanguage || "en",
  ).trim() || "en";

  video.transcript = String(parsed?.text || segments.map((s) => s.text).join(" ")).trim();
  video.transcriptSegments = segments;
  video.transcriptLanguage = transcriptLanguage;
  video.originalLanguage = video.originalLanguage || transcriptLanguage;
  const ext = String(file.originalname || "").split(".").pop()?.toLowerCase() || parsed?.format || null;
  let savedRef = null;
  try {
    savedRef = await storeBuffer({
      buffer: file.buffer,
      subdir: "subtitles",
      originalName: file.originalname || `reference-${transcriptLanguage}.${ext || "srt"}`,
      mimeType: file.mimetype || "application/x-subrip",
    });
  } catch {}
  video.transcriptReferenceFile = {
    name: String(file.originalname || "subtitles"),
    format: ext,
    segmentCount: segments.length,
    uploadedAt: new Date(),
    language: transcriptLanguage,
    url: savedRef?.url || video.transcriptReferenceFile?.url || null,
    storagePath: savedRef?.storagePath || video.transcriptReferenceFile?.storagePath || null,
    storageProvider: savedRef?.provider || video.transcriptReferenceFile?.storageProvider || null,
  };
  // This file is the timed dubbing reference; clear cached translations so target-language dubs
  // are regenerated from these exact segments/timings.
  video.translations = [];
  video.targetLanguages = [];

  if (video.durationSeconds > 0 && video.transcriptSegments.length > 0) {
    const last = video.transcriptSegments[video.transcriptSegments.length - 1];
    last.end = Math.max(Number(last.end) || 0, Number(video.durationSeconds) || 0);
  }

  await video.save();
  emitVideoProgress(video);

  res.status(200).json({
    success: true,
    message: `Imported ${segments.length} timed segments as dubbing reference`,
    data: { video: await Video.findById(video._id).lean() },
  });
});



