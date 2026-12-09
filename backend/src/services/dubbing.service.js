import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import ffmpegStatic from 'ffmpeg-static';
import { env } from '../config/env.js';
import { repairDubTranslationSegmentsWithAI } from './aiMetadata.service.js';
import { parseSubtitle } from './subtitle.service.js';
import { resolveSourcePath, storeFile, isLocalStorage } from './storage.service.js';
import { repairTranslationSegments } from './technicalTerms.service.js';
import { synthesizeSpeech, VOICES } from './tts.service.js';
import {
  translateTranscriptSegments,
  findUntranslatedSegments,
  condenseTranslationForDuration,
} from './aiMetadata.service.js';

const TEMP_DIR = os.tmpdir();

const writeTempFile = (name, buffer) => {
  const file = path.join(TEMP_DIR, name);
  fs.writeFileSync(file, buffer);
  return file;
};

const cleanup = (files) => {
  for (const file of files) {
    try {
      if (file && fs.existsSync(file)) fs.unlinkSync(file);
    } catch {
      // best-effort cleanup
    }
  }
};

const runFfmpeg = (args, options = {}) =>
  new Promise((resolve, reject) => {
    const proc = spawn(ffmpegStatic, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      cwd: options.cwd || undefined,
    });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed (${code}): ${stderr.slice(-800)}`));
    });
  });

const formatSrtTime = (seconds) => {
  const total = Math.max(0, Number(seconds) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = Math.floor(total % 60);
  const millis = Math.round((total - Math.floor(total)) * 1000);
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
};

const toSrt = (segments) =>
  segments
    .map((segment, index) => {
      const start = formatSrtTime(segment.start);
      const end = formatSrtTime(Math.max(segment.end, segment.start + 0.4));
      const text = String(segment.text || '').replace(/\r\n?/g, '\n').trim();
      return `${index + 1}\n${start} --> ${end}\n${text}\n`;
    })
    .join('\n');

// Yellow subtitles, compact and readable: current spoken phrase in 1-2 short
// lines near the bottom without covering the screen.
const SUBTITLE_STYLE =
  "FontName=Arial,FontSize=20,Bold=1,PrimaryColour=&H0000FFFF,OutlineColour=&H00000000,BackColour=&H80000000,BorderStyle=1,Outline=2,Shadow=0,MarginV=20,MarginL=60,MarginR=60,Alignment=2,WrapStyle=2";
// When burning subtitles below the video, add black bottom padding (20% of final canvas)
// and place subtitles inside that area so they never cover the video.
const SUBTITLE_STYLE_BELOW =
  "FontName=Arial,FontSize=22,Bold=1,PrimaryColour=&H0000FFFF,OutlineColour=&H00000000,BackColour=&H80000000,BorderStyle=1,Outline=2,Shadow=0,MarginV=45,MarginL=60,MarginR=60,Alignment=2,WrapStyle=2";

// Arabic diacritics (tashkeel) overlap badly in burned-in subtitles and add
// nothing for reading, so they are removed from the subtitle text only. The
// spoken text keeps them for a correct TTS pronunciation.
const stripArabicTashkeel = (text = '') =>
  String(text || '').replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED]/g, '');

const getAudioDurationSeconds = async (filePath) => {
  return new Promise((resolve) => {
    const proc = spawn(ffmpegStatic, ['-hide_banner', '-i', filePath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    proc.on('close', () => {
      const match = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (match) {
        resolve(
          Number(match[1]) * 3600 +
            Number(match[2]) * 60 +
            Number(match[3]),
        );
      } else {
        resolve(0);
      }
    });
    proc.on('error', () => resolve(0));
  });
};

const estimateSpeechSeconds = (text, language) => {
  const rates = { ar: 12, en: 14, default: 13 };
  const rate = rates[language] || rates.default;
  return Math.max(0.5, String(text || '').trim().length / rate);
};

const wrapSubtitleText = (text, maxCharsPerLine = 34, maxLines = 2) => {
  // Keep display text as-is except whitespace normalization and wrapping.
  // (Do not strip Arabic tashkeel globally here; callers may rely on original text.)
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const words = clean.split(' ');
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      line = candidate;
    } else {
      if (line) lines.push(line);
      // If a single word is very long, hard-wrap it.
      if (word.length > maxCharsPerLine) {
        let rest = word;
        while (rest.length > maxCharsPerLine && lines.length < maxLines) {
          lines.push(rest.slice(0, maxCharsPerLine));
          rest = rest.slice(maxCharsPerLine);
        }
        line = rest;
      } else {
        line = word;
      }
      if (lines.length === maxLines) break;
    }
  }
  if (lines.length < maxLines && line) lines.push(line);
  return lines.slice(0, maxLines).join('\n');
};

const splitTextForSubtitles = (text, maxChunkChars = 70) => {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChunkChars) return [clean];
  // Prefer splitting at sentence/phrase boundaries, then by words.
  const parts = clean
    .split(/(?<=[.!?ØŸØŒ,Ø›:])\s+|\s+[â€“â€”-]\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const units = parts.length > 1 ? parts : clean.split(/\s+/);
  const chunks = [];
  let current = '';
  const pushCurrent = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };
  for (const unit of units) {
    if (!unit) continue;
    const candidate = current ? `${current} ${unit}` : unit;
    if (candidate.length <= maxChunkChars) {
      current = candidate;
      continue;
    }
    if (current) pushCurrent();
    if (unit.length <= maxChunkChars) {
      current = unit;
    } else {
      // Hard-split very long units by words.
      const words = unit.split(/\s+/);
      let buf = '';
      for (const w of words) {
        const cand = buf ? `${buf} ${w}` : w;
        if (cand.length <= maxChunkChars) buf = cand;
        else {
          if (buf) chunks.push(buf.trim());
          buf = w.length > maxChunkChars ? w.slice(0, maxChunkChars) : w;
          if (w.length > maxChunkChars) {
            chunks.push(buf);
            buf = w.slice(maxChunkChars);
          }
        }
      }
      current = buf;
    }
  }
  pushCurrent();
  return chunks.length ? chunks : [clean];
};

const buildBurnSubtitleCues = (block, startAt, fittedDuration, videoDuration) => {
  const blockStart = Math.max(0, Number(startAt) || 0);
  const naturalEnd = blockStart + Math.max(0.4, Number(fittedDuration) || 0);
  const blockEnd = videoDuration > 0 ? Math.min(naturalEnd, videoDuration) : naturalEnd;
  const duration = Math.max(0.4, blockEnd - blockStart);

  // Prefer preserving original segment texts/timing proportions (from reference
  // SRT/transcript segments) when available, so subtitles stay closer to the
  // source cues instead of being arbitrarily re-chunked.
  const items = Array.isArray(block?.items) ? block.items.filter((it) => String(it?.text || '').trim()) : [];
  if (items.length > 0) {
    const sourceStart = Math.min(...items.map((it) => Number(it.start) || 0));
    const sourceEnd = Math.max(...items.map((it) => Math.max(Number(it.end) || 0, (Number(it.start) || 0) + 0.01)));
    const sourceSpan = Math.max(0.01, sourceEnd - sourceStart);
    const cues = [];
    for (let i = 0; i < items.length; i += 1) {
      const it = items[i];
      const relStart = Math.max(0, Math.min(1, ((Number(it.start) || 0) - sourceStart) / sourceSpan));
      const relEnd = Math.max(relStart + 0.01, Math.min(1, ((Number(it.end) || 0) - sourceStart) / sourceSpan));
      let start = blockStart + duration * relStart;
      let end = blockStart + duration * (i === items.length - 1 ? 1 : relEnd);
      end = Math.max(start + 0.25, Math.min(blockEnd, end));
      start = Math.min(start, end - 0.2);
      const text = wrapSubtitleText(String(it.text || '').trim()) || String(it.text || '').trim();
      if (!text) continue;
      cues.push({ start, end, text });
    }
    if (cues.length) {
      cues[0].start = blockStart;
      cues[cues.length - 1].end = blockEnd;
      for (let i = 1; i < cues.length; i += 1) {
        if (cues[i].start < cues[i - 1].end) cues[i].start = cues[i - 1].end;
        if (cues[i].end <= cues[i].start) cues[i].end = Math.min(blockEnd, cues[i].start + 0.25);
      }
      cues[cues.length - 1].end = Math.max(cues[cues.length - 1].end, blockEnd);
      return cues;
    }
  }

  const text = String(block?.text || '').replace(/\s+/g, ' ').trim();
  if (!text) return [];

  const chunks = splitTextForSubtitles(text, 70);
  if (chunks.length <= 1) {
    return [{ start: blockStart, end: blockEnd, text: wrapSubtitleText(text) || text }];
  }

  const weights = chunks.map((c) => Math.max(1, c.replace(/\s+/g, '').length));
  const total = weights.reduce((a, b) => a + b, 0) || chunks.length;
  let cursor = blockStart;
  const cues = [];
  for (let i = 0; i < chunks.length; i += 1) {
    const isLast = i === chunks.length - 1;
    const end = isLast
      ? blockEnd
      : Math.min(blockEnd, cursor + duration * (weights[i] / total));
    const safeEnd = Math.max(cursor + 0.25, end);
    cues.push({ start: cursor, end: safeEnd, text: wrapSubtitleText(chunks[i]) || chunks[i] });
    cursor = safeEnd;
  }
  if (cues.length) cues[cues.length - 1].end = Math.max(cues[cues.length - 1].end, blockEnd);
  return cues;
};

const createSilenceWav = async (durationSeconds, filePath) => {
  if (durationSeconds <= 0.02) return false;
  await runFfmpeg([
    '-y',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=24000:cl=mono',
    '-t',
    durationSeconds.toFixed(3),
    '-acodec',
    'pcm_s16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    filePath,
  ]);
  return fs.existsSync(filePath);
};

const normalizeToWav = async (inputPath, outputPath) => {
  await runFfmpeg([
    '-y',
    '-i',
    inputPath,
    '-acodec',
    'pcm_s16le',
    '-ar',
    '24000',
    '-ac',
    '1',
    outputPath,
  ]);
};

const stripNonSpeechTags = (text = '') =>
  String(text || '')
    .replace(/[(music|applause|laughter|cheering|crowd|silence|noise|inaudible| applause | music )]/gi, ' ')
    .replace(/s+/g, ' ')
    .trim();

export const getTranslationSegments = async (video, language, onProgress = null) => {
  const originalLanguage = video.originalLanguage || video.transcriptLanguage || 'en';
  const toSegment = (s) => ({
    start: Number(s.start) || 0,
    end: Number(s.end) || 0,
    text: stripNonSpeechTags(s.text || ''),
    spokenText: stripNonSpeechTags(s.spokenText || s.text || ''),
  });

  if (String(language).toLowerCase() === String(originalLanguage).toLowerCase()) {
    return (video.transcriptSegments || []).map(toSegment);
  }

  const existing = (video.translations || []).find(
    (t) => String(t.language).toLowerCase() === String(language).toLowerCase(),
  );
  if (existing?.segments?.length) {
    // Stored translations were produced before the technical-term glossary
    // existed, so they can still say "erminal" or "gues edition". Repairing
    // them here fixes an already saved dub without another model call.
    const segments = repairTranslationSegments({
      segments: existing.segments,
      sourceSegments: video.transcriptSegments || [],
      targetLanguage: language,
    }).map(toSegment);

    // If the user manually uploaded this translation SRT, trust it as-is.
    // Re-translating would discard the user's reviewed wording.
    if (existing?.source === 'uploaded') {
      return segments;
    }

    // A stored translation can be stale, or it can have been saved while the
    // AI provider was rate limited and still contain the source language.
    // Dubbing it would speak English with a foreign voice, so it is verified
    // first and re-translated when it is not really in the target language.
    const untranslated = findUntranslatedSegments({
      segments,
      targetLanguage: language,
      sourceSegments: video.transcriptSegments || [],
      sourceLanguage: originalLanguage,
    });

    // A translation without a spoken version would read the English technical
    // names with the Arabic voice, so it is regenerated as well.
    const missingSpoken = segments.filter(
      (s) => !String(s.spokenText || '').trim(),
    ).length;

    if (untranslated.length === 0 && missingSpoken === 0) {
      return segments;
    }
    console.warn(
      `[dubbing] stored translation for ${language} needs regenerating (${untranslated.length} untranslated, ${missingSpoken} without a spoken version) - re-translating`,
    );
  }

  if (Array.isArray(video.transcriptSegments) && video.transcriptSegments.length) {
    const translated = await translateTranscriptSegments({
      segments: video.transcriptSegments,
      targetLanguage: language,
      originalLanguage,
      onProgress,
    });

    const untranslated = findUntranslatedSegments({
      segments: translated,
      targetLanguage: language,
      sourceSegments: video.transcriptSegments || [],
      sourceLanguage: originalLanguage,
    });
    if (untranslated.length > 0) {
      const err = new Error(
        `Translation to ${language} is incomplete: ${untranslated.length} of ${translated.length} segments are still in ${originalLanguage}. The AI provider is most likely rate limited - please try again.`,
      );
      err.code = 'TRANSLATION_FAILED';
      err.statusCode = 502;
      throw err;
    }

    return translated.map(toSegment);
  }

  return [];
};


const normalizeSegmentTiming = (segments, totalDuration) => {
  const normalized = (segments || [])
    .map((segment) => ({
      start: Math.max(0, Number(segment?.start) || 0),
      end: Math.max(Number(segment?.end) || 0, (Number(segment?.start) || 0) + 0.1),
      text: String(segment?.text || '').trim(),
    }))
    .filter((segment) => segment.text)
    .sort((a, b) => a.start - b.start);

  if (normalized.length === 0) return normalized;

  if (totalDuration > 0) {
    // Keep the final cue visible through the end of the source video so the
    // subtitles never finish while the video is still playing.
    normalized[normalized.length - 1].end = Math.max(
      normalized[normalized.length - 1].end,
      totalDuration,
    );
    let cursor = 0;
    for (const segment of normalized) {
      if (segment.start < cursor) segment.start = cursor;
      if (segment.end <= segment.start) segment.end = segment.start + 0.1;
      cursor = segment.end;
    }
  }

  return normalized;
};

// Arabic and other non-latin languages need noticeably longer than English
// for the same content. Keep tempo close to natural and fit speech to the
// original (SRT/reference) segment timing as much as possible to avoid drift.
const DUB_AUDIO_LEAD_OFFSET = Number(process.env.DUB_AUDIO_LEAD_OFFSET) || 0.5;
const MAX_TEMPO = 1.3;
const MIN_TEMPO = 0.85;
const MAX_SLOT_TEMPO = 1.45;

/**
 * Merge subtitle cues into whole sentences.
 *
 * Dubbing cue-by-cue forces every short cue to fit its own ~2s slot, which is
 * what produced the 2x speed-ups and the mid-word cuts. Speaking whole
 * sentences and letting them use the surrounding pauses sounds natural.
 */
export const mergeCuesIntoSentences = (segments, videoDuration) => {
  const blocks = [];
  let current = null;

  for (const segment of segments) {
    const spoken = String(segment.spokenText || segment.text || '').trim();
    if (!current) {
      current = {
        start: segment.start,
        end: segment.end,
        texts: [segment.text],
        spoken: [spoken],
      };
      continue;
    }
    const gap = segment.start - current.end;
    const combined = `${current.texts.join(" ")} ${segment.text}`.replace(/\s+/g, " ");
    const endsSentence = /[.!?؟…]["'\)\]]?\s*$/.test(current.texts[current.texts.length - 1]);
    if (gap <= 0.9 && combined.length <= 320 && !endsSentence) {
      current.end = segment.end;
      current.texts.push(segment.text);
      current.spoken.push(spoken);
    } else {
      blocks.push(current);
      current = {
        start: segment.start,
        end: segment.end,
        texts: [segment.text],
        spoken: [spoken],
      };
    }
  }
  if (current) blocks.push(current);

  return blocks
    .map((block, index) => ({
      start: block.start,
      end: block.end,
      nextStart:
        index + 1 < blocks.length
          ? blocks[index + 1].start
          : Math.max(block.end, videoDuration || block.end),
      // The subtitles keep the English technical names in Latin script, the
      // narration reads them the way an Arabic speaker pronounces them.
      text: block.texts.join(" ").replace(/\s+/g, " ").trim(),
      spokenText: block.spoken.join(" ").replace(/\s+/g, " ").trim(),
    }))
    .filter((block) => block.text);
};

/**
 * Applies a single tempo factor to a clip.
 *
 * The whole dub uses one uniform tempo (see `planDubTiming`) instead of
 * speeding every sentence up individually, which is what made some sentences
 * sound rushed while others stayed natural.
 */
const applyTempo = async (inputPath, outputPath, tempo) => {
  if (tempo > 1.02 || tempo < 0.98) {
    await runFfmpeg([
      '-y',
      '-i',
      inputPath,
      '-filter:a',
      `atempo=${tempo.toFixed(4)}`,
      '-acodec',
      'pcm_s16le',
      '-ar',
      '24000',
      '-ac',
      '1',
      outputPath,
    ]);
  } else {
    await normalizeToWav(inputPath, outputPath);
  }
  return (await getAudioDurationSeconds(outputPath)) || 0;
};

/**
 * Works out the single tempo that lets the whole narration fit the video.
 *
 * The target language is usually longer than the English source (Arabic needs
 * ~1.3x the time for the same content), so the dub has to be compressed to
 * stay in sync. Compressing it once, uniformly, keeps the voice natural -
 * per-sentence clamping produced a rushed voice on some lines and a slow one
 * on others.
 */
export const planDubTiming = ({ totalSpeechSeconds, videoDuration }) => {
  const totalSpeech = Math.max(0, Number(totalSpeechSeconds) || 0);
  const available = Math.max(0, Number(videoDuration) || 0);

  if (!totalSpeech || !available) return 1;

  const required = totalSpeech / available;
  if (required <= 1.02) return 1;

  return Math.min(MAX_TEMPO, required);
};

export const generateDubbedVideo = async ({ video, language, voice = null, elevenLabsVoiceId = null, onProgress = null, sourcePathOverride = null, outputSubdir = 'dubs', outputNamePrefix = null }) => {
  const fileId = outputNamePrefix || String(video?._id || 'compilation');
  // Local storage is used for dub output (Cloudinary uploads disabled).

  const videoDuration = Math.max(0, Number(video.durationSeconds) || 0);
  const reportProgress = async (value) => {
    if (!onProgress) return;
    try {
      await onProgress(value);
    } catch (progressError) {
      if (progressError?.code === 'DUB_CANCELLED') throw progressError;
    }
  };

  const segments = normalizeSegmentTiming(
    (await getTranslationSegments(video, language, async (ratio) => {
      // Translating the transcript is the slowest part of a dub, so it gets
      // its own slice of the progress bar instead of looking stuck.
      await reportProgress(Math.min(35, 10 + Math.round(ratio * 25)));
    })).map((s) => ({
      start: Math.max(0, Number(s.start) || 0),
      end: Math.max(Number(s.end) || 0, (Number(s.start) || 0) + 0.1),
      text: String(s.text || '').trim(),
    })),
    videoDuration,
  )
    .filter((s) => s.text)
    .sort((a, b) => a.start - b.start);

  if (segments.length === 0) {
    const err = new Error('No timed transcript segments available for dubbing');
    err.statusCode = 400;
    throw err;
  }

  const selectedVoice = voice || VOICES[language] || VOICES.en;
  // Detect the provider of the chosen voice so the comparison below only
  // tries providers that actually match it. An Edge voice name always ends in
  // "Neural"; a Google voice name looks like "ar-XA-Wavenet-A"; anything else
  // is treated as an ElevenLabs voice id.
  const looksLikeEdgeVoice = /^[a-z]{2,3}-[A-Z]{2,4}-[A-Za-z]+Neural$/.test(String(selectedVoice));
  const looksLikeGoogleVoice =
    !looksLikeEdgeVoice &&
    /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(String(selectedVoice));

  // One voice for the whole dub. Mixing providers per sentence produced an
  // incoherent narration that did not match the video. The provider is chosen
  // once, from the voice the user picked, and used for every sentence.
  const looksLikeElevenLabsVoice = !looksLikeEdgeVoice && !looksLikeGoogleVoice && Boolean(String(selectedVoice || '').trim());
  const providerForDub = looksLikeEdgeVoice
    ? 'edge'
    : looksLikeGoogleVoice
      ? 'google'
      : looksLikeElevenLabsVoice && env.elevenLabsApiKey
        ? 'elevenlabs'
        : env.googleTtsApiKey && env.googleTtsVoice
          ? 'google'
          : 'edge';
  const voiceForDub =
    providerForDub === 'edge'
      ? (looksLikeEdgeVoice ? selectedVoice : (VOICES[language] || VOICES.en))
      : providerForDub === 'google'
        ? (looksLikeGoogleVoice ? selectedVoice : env.googleTtsVoice)
        : (String(elevenLabsVoiceId || selectedVoice || env.elevenLabsDefaultVoiceId || '').trim());

  const isUploadedTranslation = (video?.translations || []).some(
    (t) => String(t?.language || '').toLowerCase() === String(language || '').toLowerCase() && t?.source === 'uploaded'
  );
  // For manually uploaded SRT translations, keep cue timings as authored to avoid timing drift/repetition.
  const blocks = isUploadedTranslation
    ? segments.map((s, idx) => ({
        start: Number(s.start) || 0,
        end: Math.max(Number(s.end) || 0, (Number(s.start) || 0) + 0.1),
        nextStart: Number(segments[idx + 1]?.start) || Math.max(Number(s.end) || 0, (Number(s.start) || 0) + 0.1),
        text: String(s.text || '').trim(),
        spokenText: String(s.spokenText || s.text || '').trim(),
      })).filter((b) => b.text || b.spokenText)
    : mergeCuesIntoSentences(segments, videoDuration);

  const tempFiles = [];
  const clips = [];
  const burnSegments = [];
  const prepared = [];

  // Phase 1 - speak every sentence at natural speed and measure it.
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];

    if (videoDuration > 0 && block.start >= videoDuration) break;

    // The narration uses the spoken version for TTS; subtitles keep the display text.
    let spokenText = String(block.spokenText || block.text || '').trim();

    // Per-block fitting: if this sentence's natural speech is longer than
    // its slot on the timeline, condense the spoken text (never the subtitle
    // text) so the sentence finishes inside its slot instead of being cut
    // mid-word by the global -t. Condensing is per-block (not per-cue) so
    // the voice stays natural - a single uniform tempo is still applied
    // afterwards to the whole narration.
    const slotEnd = Number(block.nextStart) > block.start
      ? Number(block.nextStart)
      : (videoDuration > 0 ? videoDuration : block.end);
    const slot = Math.max(0.4, slotEnd - block.start);

    const synthesize = async (text) => {
      const candidates = [];

      if (providerForDub === 'edge') {
        try {
        const tts = await synthesizeSpeech(text, selectedVoice, {
          provider: 'edge',
          rate: '+2%',
          mixedScript: false,
        });
        if (tts?.buffer?.length) {
          const f = path.join(
            TEMP_DIR,
            `dub-tts-${fileId}-${language}-${i}-${Date.now()}.mp3`,
          );
          tempFiles.push(f);
          fs.writeFileSync(f, tts.buffer);
          let d = await getAudioDurationSeconds(f);
          if (!d) d = estimateSpeechSeconds(text, language);
          candidates.push({ provider: 'edge', file: f, duration: d });
        }
      } catch (error) {
        console.warn('[dubbing] Edge TTS failed for sentence', i + 1, error?.message);
      }
      } // end if (looksLikeEdgeVoice)

      // ElevenLabs: use the selected ElevenLabs voice.
      if (providerForDub === 'elevenlabs' && env.elevenLabsApiKey) {
        try {
          const elevenVoiceToTry = String(elevenLabsVoiceId || selectedVoice || env.elevenLabsDefaultVoiceId || "").trim();
          if (!elevenVoiceToTry) throw new Error("ElevenLabs voice ID is missing");
          const tts = await synthesizeSpeech(
            text,
            elevenVoiceToTry,
            { provider: 'elevenlabs', voiceId: elevenVoiceToTry },
          );
          if (tts?.buffer?.length) {
            const f = path.join(
              TEMP_DIR,
              `dub-tts-${fileId}-${language}-${i}-${Date.now()}-el.mp3`,
            );
            tempFiles.push(f);
            fs.writeFileSync(f, tts.buffer);
            let d = await getAudioDurationSeconds(f);
            if (!d) d = estimateSpeechSeconds(text, language);
            candidates.push({ provider: 'elevenlabs', file: f, duration: d });
          }
        } catch (error) {
          console.warn('[dubbing] ElevenLabs TTS failed for sentence', i + 1, error?.message);
        }
      }

      // Third option: Google Cloud TTS (when configured). Use the user's
      // selected Google voice if it is one, otherwise the env default, but only
      // when it matches the language being dubbed.
      const googleVoiceToTry = looksLikeGoogleVoice
        ? selectedVoice
        : env.googleTtsVoice;
      if (
        providerForDub === 'google' &&
        env.googleTtsApiKey &&
        googleVoiceToTry &&
        String(googleVoiceToTry).toLowerCase().startsWith(String(language || '').toLowerCase().split('-')[0])
      ) {
        try {
          const tts = await synthesizeSpeech(
            text,
            googleVoiceToTry,
            { provider: 'google', googleVoice: googleVoiceToTry },
          );
          if (tts?.buffer?.length) {
            const f = path.join(
              TEMP_DIR,
              `dub-tts-${fileId}-${language}-${i}-${Date.now()}-gcp.mp3`,
            );
            tempFiles.push(f);
            fs.writeFileSync(f, tts.buffer);
            let d = await getAudioDurationSeconds(f);
            if (!d) d = estimateSpeechSeconds(text, language);
            candidates.push({ provider: 'google', file: f, duration: d });
          }
        } catch (error) {
          console.warn('[dubbing] Google TTS failed for sentence', i + 1, error?.message);
        }
      }

      // Single voice for the whole dub: return the (only) candidate.
      if (candidates.length === 0) return null;
      const chosen = candidates[0];
      return { file: chosen.file, duration: chosen.duration };
    };

    let synth = await synthesize(spokenText);
    if (!synth) throw new Error(`TTS returned no audio for sentence ${i + 1}`);

    // Condensing via AI sometimes produced incomprehensible text, so it is
    // disabled. Overflow is handled by the uniform tempo (MAX_TEMPO) instead.
    prepared.push({ block, index: i, rawFile: synth.file, duration: synth.duration, spokenText });

    await reportProgress(
      Math.min(60, 35 + Math.round(((i + 1) / blocks.length) * 25)),
    );
  }

  if (prepared.length === 0) {
    throw new Error('Audio timeline assembly produced no clips');
  }

  // Phase 2/3 - per-block timing: fit each sentence into its own slot so audio
  // stays aligned with the original (SRT/reference) segment timing and does not
  // drift. Short sentences may be stretched slightly; long ones are compressed.
  const totalSpeech = prepared.reduce((sum, item) => sum + item.duration, 0);
  const videoFitTempo = planDubTiming({ totalSpeechSeconds: totalSpeech, videoDuration });
  if (videoFitTempo > 1.02) {
    console.log(
      `[dubbing] estimated overall compression ${videoFitTempo.toFixed(3)}x to fit ${videoDuration}s (per-slot timing applied)`,
    );
  }

  let cursor = 0;

  for (let i = 0; i < prepared.length; i += 1) {
    const { block, index, rawFile, duration } = prepared[i];

    const naturalEnd = Number(block.nextStart) > block.start
      ? Number(block.nextStart)
      : (videoDuration > 0 ? videoDuration : block.end);
    // Prefer the original segment start; if previous audio overflowed, continue
    // from cursor to avoid overlap (small local drift is better than overlap).
    const startAt = Math.max(block.start, cursor);
    const slotEnd = Math.max(startAt + 0.25, videoDuration > 0 ? Math.min(naturalEnd, videoDuration) : naturalEnd);
    const slotDuration = Math.max(0.3, slotEnd - startAt);

    const leadingGap = startAt - cursor;
    if (leadingGap > 0.02) {
      const silenceFile = path.join(
        TEMP_DIR,
        `dub-silence-${fileId}-${index}-${Date.now()}.wav`,
      );
      tempFiles.push(silenceFile);
      if (await createSilenceWav(leadingGap, silenceFile)) {
        clips.push(silenceFile);
        cursor += leadingGap;
      }
    }

    const rawDur = Number(duration) || (await getAudioDurationSeconds(rawFile)) || estimateSpeechSeconds(block.spokenText || block.text || '', language);
    let tempo = rawDur / slotDuration;
    if (!Number.isFinite(tempo) || tempo <= 0) tempo = 1;
    tempo = Math.min(MAX_SLOT_TEMPO, Math.max(MIN_TEMPO, tempo));
    // If it still won't fit at max tempo, keep max tempo (may overflow slightly)
    // rather than speeding up to unintelligible levels.
    const fittedFile = path.join(
      TEMP_DIR,
      `dub-fit-${fileId}-${language}-${index}-${Date.now()}.wav`,
    );
    tempFiles.push(fittedFile);

    const fittedDuration = await applyTempo(rawFile, fittedFile, tempo);

    clips.push(fittedFile);
    const cues = buildBurnSubtitleCues(block, startAt, fittedDuration, videoDuration);
    for (const cue of cues) {
      burnSegments.push({
        start: Number(cue.start.toFixed(3)),
        end: Number(cue.end.toFixed(3)),
        text: cue.text,
      });
    }
    cursor += fittedDuration > 0 ? fittedDuration : Math.max(0.4, block.end - block.start);

    if (onProgress) {
      try {
        await onProgress(Math.min(90, 60 + Math.round(((i + 1) / prepared.length) * 30)));
      } catch (progressError) {
        // A cancellation must stop the dub; other progress errors are harmless.
        if (progressError?.code === 'DUB_CANCELLED') throw progressError;
      }
    }
  }

  if (videoDuration > cursor + 0.02) {
    const trailingFile = path.join(
      TEMP_DIR,
      `dub-tail-${fileId}-${Date.now()}.wav`,
    );
    tempFiles.push(trailingFile);
    if (await createSilenceWav(videoDuration - cursor, trailingFile)) {
      clips.push(trailingFile);
      cursor = videoDuration;
    }
  }

  if (clips.length === 0) {
    throw new Error('Audio timeline assembly produced no clips');
  }

  const listFile = path.join(TEMP_DIR, `dub-concat-${fileId}-${Date.now()}.txt`);
  tempFiles.push(listFile);
  fs.writeFileSync(
    listFile,
    clips
      .map((file) => `file '${file.replace(/'/g, "'\''")}'`)
      .join('\n'),
  );

  const mergedAudio = path.join(
    TEMP_DIR,
    `dub-merged-${fileId}-${language}-${Date.now()}.wav`,
  );
  tempFiles.push(mergedAudio);

  await runFfmpeg([
    '-y',
    '-f',
    'concat',
    '-safe',
    '0',
    '-i',
    listFile,
    '-c',
    'copy',
    mergedAudio,
  ]);

  const outputFile = path.join(
    TEMP_DIR,
    `dubbed-${fileId}-${language}-${Date.now()}.mp4`,
  );
  tempFiles.push(outputFile);

  // Burn the translated subtitles into the dub so the video is self-contained.
  let subtitleFile = null;
  if (burnSegments.length > 0) {
    subtitleFile = path.join(
      TEMP_DIR,
      `dub-subs-${fileId}-${language}-${Date.now()}.srt`,
    );
    tempFiles.push(subtitleFile);
    fs.writeFileSync(subtitleFile, toSrt(burnSegments), 'utf8');
  }

  const videoArgs = subtitleFile
    ? [
        '-vf',
        // Keep original video in top 80% and add 20% black bottom area for burned subtitles.
        // Example: 1000px final => 800px video + 200px subtitle area.
        `scale=trunc(iw/2)*2:trunc(ih/2)*2,pad=iw:trunc(ih*1.25/2)*2:0:0:black,subtitles=${path.basename(subtitleFile)}:force_style='${SUBTITLE_STYLE_BELOW}'`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-pix_fmt',
        'yuv420p',
      ]
    : ['-c:v', 'copy'];

  try {
    // Fade the narration out over the last 0.6s so the dub ends smoothly
    // instead of being cut mid-word. The video keeps its original length.
    const fadeStart = Math.max(0, (videoDuration || 0) - 0.6);
    const audioFilter =
      videoDuration > 0
        ? `afade=t=out:st=${fadeStart.toFixed(3)}:d=0.6`
        : null;

    const sourceInput = sourcePathOverride || resolveSourcePath(video) || video.publicUrl;
    const args = [
      '-y',
      '-i',
      sourceInput,
      '-i',
      mergedAudio,
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      ...videoArgs,
      '-c:a',
      'aac',
      '-b:a',
      '160k',
      ...(audioFilter ? ['-af', audioFilter] : []),
      '-movflags',
      '+faststart',
      ...(videoDuration > 0
        ? ['-t', String(videoDuration)]
        : ['-shortest']),
      outputFile,
    ];

    await runFfmpeg(args, { cwd: TEMP_DIR });

    const result = await storeFile({
      filePath: outputFile,
      subdir: outputSubdir,
      originalName: path.basename(outputFile),
      mimeType: 'video/mp4',
      // If the source is local (Cloudinary limit/quota case), keep outputs local too.
      preferLocal: env.storageProvider === 'local' || isLocalStorage(video),
      cloudinaryOptions: {
        resource_type: 'video',
        folder: `${env.cloudinaryFolder}/${outputSubdir}`,
        use_filename: true,
        unique_filename: true,
        overwrite: false,
      },
    });

    return {
      language,
      url: result.url,
      storagePath: result.storagePath,
      storageProvider: result.provider,
      durationSeconds: Math.round(result.duration || result.raw?.duration || videoDuration || 0),
      voice: selectedVoice,
      subtitlesBurned: Boolean(subtitleFile),
      segments: burnSegments,
    };
  } finally {
    cleanup([...tempFiles, mergedAudio, outputFile]);
  }
};




const escapeXml = (str = "") => String(str).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const TECH_TERMS = { API:"إيه بي آي", REST:"رست", GraphQL:"جراف كيو إل", JSON:"جيسون", SQL:"إس كيو إل", NoSQL:"نو إس كيو إل", Docker:"دوكر", Kubernetes:"كوبرنيتيس", Linux:"لينكس", Bash:"باش", Git:"جيت", GitHub:"جيت هب", Node:"نود", "Node.js":"نود جي إس", React:"ريأكت", "Next.js":"نكست جي إس", TypeScript:"تايب سكريبت", JavaScript:"جافا سكريبت", MongoDB:"مونجو دي بي", Redis:"ريديس", HTTP:"إتش تي تي بي", HTTPS:"إتش تي تي بي إس", URL:"يو آر إل", CLI:"سي إل آي", SSH:"إس إس إتش", MAC:"ماك", WEP:"ويب", "WPA2":"دبليو بي إيه 2", "WPA3":"دبليو بي إيه 3", WPA:"دبليو بي إيه", WiFi:"واي فاي", "Wi-Fi":"واي فاي", IP:"آي بي", DNS:"دي إن إس", msfconsole:"إم إس إف كونسول", Meterpreter:"ميتر بريتر", Metasploit:"ميتاسبلويت" };
const FILLER_WORDS = ["أمم","امم","آه","اه","إيه","ايه","um","uh","er","mmm"];
const applyTechGlossary = (text) => {
  let result = String(text || "");
  const sortedKeys = Object.keys(TECH_TERMS).sort((a,b)=>b.length-a.length);
  for (const term of sortedKeys) {
    const escapedTerm = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(?<![A-Za-z0-9_-])${escapedTerm}(?![A-Za-z0-9_-])`, "gi");
    result = result.replace(regex, TECH_TERMS[term]);
  }
  return result;
};
const buildSsmlFromText = (rawText, { basePitch = 0, baseRate = 1.0, lang='ar-XA' } = {}) => {
  let processed = String(rawText || "").trim();
  processed = applyTechGlossary(processed);
  const fillerPattern = new RegExp(`\\b(${FILLER_WORDS.join("|")})\\b[،,.…]*`, "gi");
  processed = processed.replace(fillerPattern, (match) => {
    const cleanWord = match.replace(/[،,.…]+$/g, "").trim();
    return `[[FILLER:${cleanWord}]]`;
  });
  processed = processed.replace(/\.{2,}|…+/g, "[[BREAK:350ms]]");
  processed = processed.replace(/([،,؛;])\s*/g, "$1[[BREAK:180ms]]");
  processed = processed.replace(/([.!?؟!])\s*/g, "$1[[BREAK:280ms]]");
  let xmlSafe = escapeXml(processed);
  xmlSafe = xmlSafe.replace(/\[\[FILLER:([^\]]+)\]\]/g, (_m, word) => `<prosody rate="92%" pitch="-1st">${word}</prosody><break time="220ms"/>`);
  xmlSafe = xmlSafe.replace(/\[\[BREAK:(\d+ms)\]\]/g, (_m, duration) => `<break time="${duration}"/>`);
  let effectivePitch = basePitch;
  let effectiveRate = baseRate;
  const endsWithQuestion = /[؟?]\s*(?:<break[^>]*\/>)*\s*$/.test(xmlSafe);
  const endsWithExclamation = /[!]\s*(?:<break[^>]*\/>)*\s*$/.test(xmlSafe);
  if (endsWithQuestion) effectivePitch = Math.min(20, basePitch + 2.5);
  else if (endsWithExclamation) { effectivePitch = Math.min(20, basePitch + 1.5); effectiveRate = Math.min(1.5, baseRate * 1.03); }
  const pitchStr = `${effectivePitch >= 0 ? "+" : ""}${effectivePitch}st`;
  const ratePercent = `${Math.round(effectiveRate * 100)}%`;
  // Safely wrap Latin words for pronunciation, but never inside SSML tags.
  xmlSafe = xmlSafe.replace(/([A-Za-z][A-Za-z0-9+_.:-]*)(?![^<]*>)/g, (m) => `<lang xml:lang=\"en-US\">${m}</lang>`);
  return `<speak><prosody pitch="${pitchStr}" rate="${ratePercent}">${xmlSafe}</prosody></speak>`;
};

const synthesizeGoogleSsmlToFile = async (ssml, voiceName, outFile, { speakingRate = 1.0 } = {}) => {
  if (!env.googleTtsApiKey) throw new Error("GOOGLE_TTS_API_KEY is not configured");
  const name = String(voiceName || env.googleTtsVoice || "ar-XA-Wavenet-B").trim();
  const languageCode = name.split("-").slice(0,2).join("-");
  const url = `https://texttospeech.googleapis.com/v1/text:synthesize?key=${encodeURIComponent(env.googleTtsApiKey)}`;
  const safeRate = Math.min(2.0, Math.max(0.7, Number(speakingRate) || 1.0));
  const res = await fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ input:{ ssml }, voice:{ languageCode, name }, audioConfig:{ audioEncoding:'MP3', speakingRate: safeRate, pitch: 0.0 } }) });
  const data = await res.json().catch(()=> ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Google TTS failed (${res.status})`);
  const buffer = Buffer.from(String(data.audioContent || ""), 'base64');
  if (!buffer.length) throw new Error('Google TTS returned empty audio');
  fs.writeFileSync(outFile, buffer);
  return outFile;
};

const repairDubSegmentsFromReference = (segments = [], referenceSegments = []) => {
  const ref = Array.isArray(referenceSegments) ? referenceSegments : [];
  const findRef = (seg) => {
    const start = Number(seg?.start) || 0;
    const end = Number(seg?.end) || start;
    const mid = start + ((end - start) / 2);
    return ref.find((r) => mid >= (Number(r.start) || 0) - 0.2 && mid <= (Number(r.end) || 0) + 0.2)
      || ref.find((r) => Math.abs((Number(r.start) || 0) - start) < 1.0)
      || null;
  };
  const techPronounce = { MAC:'ماك', WEP:'ويب', WPA:'دبليو بي إيه', WPA2:'دبليو بي إيه 2', WPA3:'دبليو بي إيه 3', IP:'آي بي', DNS:'دي إن إس', DHCP:'دي إتش سي بي', SSH:'إس إس إتش', HTTP:'إتش تي تي بي', HTTPS:'إتش تي تي بي إس', URL:'يو آر إل', VPN:'في بي إن', LAN:'لان', WAN:'واي إيه إن', SSID:'إس إس آي دي', ARP:'إيه آر بي', TCP:'تي سي بي', UDP:'يو دي بي' };
  return (Array.isArray(segments) ? segments : []).map((seg) => {
    let text = String(seg?.text || '').trim();
    let spokenText = String(seg?.spokenText || seg?.text || '').trim();
    const refSeg = findRef(seg);
    const refText = String(refSeg?.text || refSeg?.spokenText || '').trim();
    if (refText) {
      const has = (t, rx) => rx.test(String(t || ''));
      if (has(refText, /\bWEP\b/i)) {
        text = text.replace(/\bW\s*\.$/, 'WEP.').replace(/\bW\s*$/,'WEP').replace(/\bويب\b/g, 'WEP');
        spokenText = spokenText.replace(/\bW\s*\.$/, 'ويب.').replace(/\bW\s*$/,'ويب');
      }
      if (has(refText, /\bWPA2\b/i) && !has(text, /\bWPA2\b/i)) {
        text = text.replace(/WPA\s*أو\s*WPA(?!\d)/g, 'WPA أو WPA2').replace(/\bWPA\b(?!\s*أو\s*WPA2)(?!2)/, 'WPA2');
      }
      if (has(refText, /\bWPA3\b/i) && !has(text, /\bWPA3\b/i)) {
        text = text.replace(/\bWPA\b/g, 'WPA3');
      }
      // Ensure technical acronyms present in English are pronounceable in spoken text.
      for (const token of Object.keys(techPronounce)) {
        const rx = new RegExp(`\\b${token}\\b`, 'i');
        if (rx.test(refText)) {
          if (!rx.test(text) && new RegExp(techPronounce[token]).test(spokenText) === false) {
            // keep original text unchanged except known broken cases above; only enrich spokenText
          }
          if (rx.test(text) && !new RegExp(techPronounce[token]).test(spokenText)) {
            spokenText = spokenText.replace(new RegExp(`\\b${token}\\b`, 'gi'), techPronounce[token]);
          }
          if (!rx.test(text) && rx.test(refText) && /(^|\s)(W|WEB|WPA)\s*$/i.test(text) === false) {
            // no-op: avoid injecting unrelated tokens
          }
        }
      }
      // punctuation: if English ends a sentence and Arabic doesn't, add period/question mark
      const endPunc = (refText.match(/[.!?؟]$/) || [])[0];
      if (endPunc && !/[.!?؟…]$/.test(text)) {
        const arPunc = endPunc === '?' ? '؟' : '.';
        text += arPunc;
        spokenText += arPunc;
      }
    }
    // always normalize spokenText acronyms present in text
    for (const token of Object.keys(techPronounce)) {
      const rx = new RegExp(`\\b${token}\\b`, 'gi');
      if (rx.test(text) && !new RegExp(techPronounce[token]).test(spokenText)) {
        spokenText = spokenText.replace(rx, techPronounce[token]);
      }
    }
    return { ...seg, text, spokenText };
  });
};

export const generateDubbedMp3Track = async ({ video, language, voice = null, noTrim = true, aiRepair = false, directSrt = false, onProgress = null }) => {
  const fileId = String(video?._id || 'dub');
  const videoDuration = Math.max(0, Number(video?.durationSeconds) || 0);
  let segments = normalizeSegmentTiming(
    (await getTranslationSegments(video, language, async (ratio) => {
      if (onProgress) await onProgress(Math.min(35, 10 + Math.round(ratio * 25)));
    })).map((s) => ({
      start: Math.max(0, Number(s.start) || 0),
      end: Math.max(Number(s.end) || 0, (Number(s.start) || 0) + 0.1),
      text: String(s.text || '').trim(),
      spokenText: String(s.spokenText || s.text || '').trim(),
    })),
    videoDuration,
  ).filter((s) => s.text || s.spokenText);

  // Auto-repair technical terms/punctuation using original English reference when available.
  let referenceSegments = Array.isArray(video?.transcriptSegments) ? video.transcriptSegments : [];
  try {
    const refFile = video?.transcriptReferenceFile || {};
    const refUrl = String(refFile.url || '').trim();
    const refStoragePath = String(refFile.storagePath || '').trim();
    let refText = '';
    if (refStoragePath && fs.existsSync(refStoragePath)) {
      refText = fs.readFileSync(refStoragePath, 'utf8');
    } else if (refUrl && refUrl.startsWith('/uploads/')) {
      const localPath = path.join(process.cwd(), refUrl.replace(/^\/+/, ''));
      if (fs.existsSync(localPath)) refText = fs.readFileSync(localPath, 'utf8');
    } else if (refUrl && /^https?:\/\//i.test(refUrl)) {
      const r = await fetch(refUrl);
      if (r.ok) refText = await r.text();
    }
    if (refText) {
      const parsedRef = parseSubtitle(refText, refUrl || refStoragePath || 'reference.srt');
      const parsedRefSegs = (parsedRef?.segments || []).map((seg) => ({ start: Number(seg.start)||0, end: Number(seg.end)||0, text: String(seg.text||'').trim() })).filter((seg) => seg.text);
      if (parsedRefSegs.length) referenceSegments = parsedRefSegs;
    }
  } catch (e) {
    console.warn('[dub-mp3] Failed to load reference SRT, using transcriptSegments:', e?.message || e);
  }
  if (!directSrt && aiRepair) {
    try {
      if (onProgress) await onProgress(38);
      const repaired = await repairDubTranslationSegmentsWithAI({ segments, referenceSegments, targetLanguage: language });
      if (Array.isArray(repaired) && repaired.length === segments.length) {
        segments = normalizeSegmentTiming(repaired.map((s, i) => ({
          ...segments[i],
          ...s,
          start: Number(segments[i]?.start) || 0,
          end: Number(segments[i]?.end) || 0,
        })), videoDuration);
      }
    } catch (e) {
      console.warn('[dub-mp3] AI repair failed, continuing with deterministic repair:', e?.message || e);
    }
  }
  // Always align technical terms/punctuation with English reference SRT when available.
  if (referenceSegments.length) {
    segments = normalizeSegmentTiming(repairDubSegmentsFromReference(segments, referenceSegments), videoDuration);
  }

  if (!segments.length) {
    const err = new Error('No timed transcript segments available for dubbing');
    err.statusCode = 400;
    throw err;
  }

  const looksLikeEdge = /^[a-z]{2,3}-[A-Z]{2,4}-[A-Za-z]+Neural$/.test(String(voice || ''));
  const looksLikeGoogle = !looksLikeEdge && /^[a-z]{2,3}-[A-Z]{2}-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(String(voice || ''));
  const looksLikeElevenLabs = Boolean(String(voice || '').trim()) && !looksLikeEdge && !looksLikeGoogle;
  const provider = looksLikeElevenLabs ? 'elevenlabs' : (looksLikeEdge ? 'edge' : 'google');
  const selectedVoice = String(voice || '').trim() || (provider === 'google' ? (env.googleTtsVoice || 'ar-XA-Wavenet-B') : (provider === 'elevenlabs' ? (env.elevenLabsDefaultVoiceId || '') : (VOICES[language] || VOICES.en)));

  const tempFiles = [];
  const placed = [];
  const countWords = (value = '') => {
    const tokens = String(value || '')
      .replace(/[^\p{L}\p{N}\s'-]+/gu, ' ')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    return tokens.length;
  };
  let expectedWords = 0;
  let sentWords = 0;
  let generatedCues = 0;
  let skippedCues = 0;
  let compressedCues = 0;
  let trimmedCues = 0;
  const cleanCueText = (value = '') => {
    let out = String(value || '');
    // Remove SRT/VTT timing lines if they leaked into text.
    out = out.replace(/\b\d{1,2}:\d{2}:\d{2}[\.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[\.,]\d{1,3}\b/g, ' ');
    out = out.replace(/\b\d{1,2}:\d{2}[\.,]\d{1,3}\s*-->\s*\d{1,2}:\d{2}[\.,]\d{1,3}\b/g, ' ');
    // Remove standalone cue index lines/numbers.
    out = out.replace(/^\s*\d{1,5}\s*$/gm, ' ');
    out = out.replace(/\bWEBVTT\b/gi, ' ');
    return out.replace(/\s+/g, ' ').trim();
  };

  // Global retime: redistribute the full timeline so each cue gets enough time to be spoken clearly.
  if (noTrim && segments.length > 0) {
    const naturalWps = (t) => /[\u0600-\u06FF]/.test(String(t||'')) ? 1.9 : 2.4;
    const estimateNeed = (seg) => {
      const text = String(seg.spokenText || seg.text || '').trim();
      const words = countWords(text);
      const latinTerms = (text.match(/[A-Za-z][A-Za-z0-9+_.:-]*/g) || []).length;
      const punct = (text.match(/[,.!?؟،؛:]/g) || []).length;
      const base = words / naturalWps(text);
      const extra = Math.min(1.5, latinTerms * 0.18 + punct * 0.12);
      return Math.max(0.8, base + extra);
    };
    const items = segments.map((seg) => ({
      ...seg,
      start: Number(seg.start) || 0,
      end: Math.max((Number(seg.start) || 0) + 0.2, Number(seg.end) || 0),
    }));
    const needs = items.map(estimateNeed);
    const origStarts = items.map((s) => s.start);
    const origEnds = items.map((s) => s.end);
    const totalEnd = Math.max(videoDuration || 0, origEnds[origEnds.length - 1] || 0, (items[items.length - 1].start + needs[needs.length - 1] + 0.5));

    // Start from original start, but allow moving forward into big gaps; never go before original start unless there is silence gap.
    let cursor = Math.max(0, origStarts[0]);
    for (let i = 0; i < items.length; i++) {
      const needSec = needs[i];
      const origStart = origStarts[i];
      const origEnd = origEnds[i];
      const origDur = Math.max(0.2, origEnd - origStart);
      const nextOrigStart = i < items.length - 1 ? origStarts[i + 1] : totalEnd;
      const gapToNext = Math.max(0, nextOrigStart - origEnd);
      const nextNeed = i < items.length - 1 ? needs[i + 1] : 0;
      const nextOrigDur = i < items.length - 1 ? Math.max(0.2, origEnds[i + 1] - origStarts[i + 1]) : 0;
      const nextSurplus = Math.max(0, nextOrigDur - nextNeed);

      // Do not start earlier than original cue start (keeps sync with scene), except tiny safety.
      const start = Math.max(cursor, origStart);
      let end = start + Math.max(needSec, Math.min(origDur, needSec));

      // If there is a natural gap after this cue, use it.
      if (end > origEnd && gapToNext > 0) {
        end = Math.min(end, origEnd + gapToNext - 0.05);
      }
      // If still short, borrow from next cue surplus by pushing boundary (next will start later).
      if (end < start + needSec && nextSurplus > 0.15) {
        const borrow = Math.min((start + needSec) - end, nextSurplus * 0.7);
        end += borrow;
      }
      // If there is no next cue, allow extending to totalEnd.
      if (i === items.length - 1) {
        end = Math.max(end, start + needSec);
      }
      // Never overlap next original content start beyond borrowed amount; but prefer completeness.
      if (i < items.length - 1) {
        const maxEnd = Math.max(origEnd, nextOrigStart - 0.05);
        if (end > maxEnd && needSec <= (maxEnd - start)) end = maxEnd;
      }
      items[i].start = +start.toFixed(3);
      items[i].end = +Math.max(end, start + 0.2).toFixed(3);
      cursor = items[i].end;
    }

    // Second pass: pull starts forward into previous gaps if previous ended early.
    for (let i = 1; i < items.length; i++) {
      const prev = items[i - 1];
      const cur = items[i];
      const gap = cur.start - prev.end;
      if (gap > 0.15) {
        const needSec = needs[i];
        const curDur = cur.end - cur.start;
        const deficit = needSec - curDur;
        if (deficit > 0.1) {
          const pull = Math.min(gap - 0.05, deficit);
          cur.start = +(cur.start - pull).toFixed(3);
          cur.end = +(cur.end - pull).toFixed(3);
        }
      }
      if (cur.start < prev.end) cur.start = prev.end;
      if (cur.end <= cur.start + 0.2) cur.end = +(cur.start + 0.2).toFixed(3);
    }
    segments = items;
  }

  // Group fragmented cues into natural sentences for clearer, less-robotic dubbing.
  const groups = [];
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const text = cleanCueText(seg.spokenText || seg.text || '');
    if (!text) { skippedCues += 1; expectedWords += countWords(cleanCueText(seg.text || seg.spokenText || '')); continue; }
    const prev = groups[groups.length - 1];
    const prevText = prev?.text || '';
    const prevDur = prev ? (Number(prev.end) - Number(prev.start)) : 0;
    const segDur = Math.max(0.1, (Number(seg.end) || 0) - (Number(seg.start) || 0));
    const prevEndsSentence = /[.!?؟!…]$/.test(prevText);
    const shouldMerge = !directSrt && prev && !prevEndsSentence && (prevDur + segDur) <= 14 && (countWords(prevText) + countWords(text)) <= 45;
    if (shouldMerge) {
      prev.end = Number(seg.end) || prev.end;
      prev.text = (prev.text + ' ' + text).replace(/\s+/g, ' ').trim();
      prev.sourceText = ((prev.sourceText || '') + ' ' + cleanCueText(seg.text || seg.spokenText || '')).replace(/\s+/g, ' ').trim();
    } else {
      groups.push({
        start: Number(seg.start) || 0,
        end: Number(seg.end) || 0,
        text,
        sourceText: cleanCueText(seg.text || seg.spokenText || ''),
      });
    }
  }

  for (let i = 0; i < groups.length; i += 1) {
    const seg = groups[i];
    const nextSeg = groups[i + 1];
    const text = cleanCueText(seg.text || '');
    const sourceText = cleanCueText(seg.sourceText || seg.text || '');
    expectedWords += countWords(sourceText || text);
    if (!text) { skippedCues += 1; continue; }

    const nextStart = Number(nextSeg?.start);
    const cueDur = Math.max(0.4, (Number(seg.end) || 0) - (Number(seg.start) || 0));
    const maxAllowed = Number.isFinite(nextStart) && nextStart > Number(seg.start || 0)
      ? Math.max(cueDur, nextStart - Number(seg.start || 0) - 0.08)
      : Math.max(cueDur, cueDur + 2.0);
    const words = countWords(text);
    const naturalWps = /[\u0600-\u06FF]/.test(text) ? 2.1 : 2.6;
    const maxRate = noTrim ? 1.08 : 1.4;
    const neededRate = words > 0 ? Math.min(maxRate, Math.max(1.0, (words / Math.max(0.4, cueDur)) / naturalWps)) : 1.0;

    const raw = path.join(TEMP_DIR, `dub-mp3-${fileId}-${language}-${i}-${Date.now()}.mp3`);
    let synthesized = false;
    if (provider === 'google') {
      const ssml = buildSsmlFromText(text, { basePitch: 0, baseRate: 1.0, lang: selectedVoice });
      await synthesizeGoogleSsmlToFile(ssml, selectedVoice, raw, { speakingRate: neededRate });
      synthesized = true;
    } else {
      const tts = await synthesizeSpeech(text, selectedVoice, {
        provider,
        googleVoice: looksLikeGoogle ? selectedVoice : undefined,
        elevenLabsVoiceId: provider === 'elevenlabs' ? selectedVoice : undefined,
        mixedScript: /[A-Za-z]/.test(text) && /[\u0600-\u06FF]/.test(text),
      });
      if (tts?.buffer?.length) {
        fs.writeFileSync(raw, tts.buffer);
        synthesized = true;
      }
    }
    if (!synthesized) { skippedCues += 1; continue; }
    sentWords += countWords(text);
    tempFiles.push(raw);
    let dur = await getAudioDurationSeconds(raw);
    if (!dur) dur = estimateSpeechSeconds(text, language);

    let finalFile = raw;
    let finalDur = dur;
    const safeMax = Math.max(0.5, maxAllowed);
    if (dur > safeMax) {
      const maxTempo = noTrim ? 1.08 : 1.5;
      const tempo = Math.min(maxTempo, Math.max(1.0, dur / safeMax));
      if (tempo > 1.02) {
        const fitted = path.join(TEMP_DIR, `dub-mp3-fit-${fileId}-${language}-${i}-${Date.now()}.wav`);
        tempFiles.push(fitted);
        finalDur = await applyTempo(raw, fitted, tempo);
        if (finalDur > 0) { finalFile = fitted; compressedCues += 1; }
      }
    }
    const hardMax = Math.max(0.3, maxAllowed);
    if (!noTrim && (finalDur || dur) > hardMax + 0.02) {
      const trimmed = path.join(TEMP_DIR, `dub-mp3-trim-${fileId}-${language}-${i}-${Date.now()}.wav`);
      tempFiles.push(trimmed);
      await runFfmpeg([
        '-y',
        '-i', finalFile,
        '-t', hardMax.toFixed(3),
        '-af', 'afade=t=out:st=' + Math.max(0, hardMax - 0.05).toFixed(3) + ':d=0.05',
        '-ac', '1',
        '-ar', '24000',
        trimmed,
      ], { cwd: TEMP_DIR });
      finalFile = trimmed;
      finalDur = Math.min(finalDur || dur, hardMax);
      trimmedCues += 1;
    }
    generatedCues += 1;
    placed.push({ startMs: Math.round((Number(seg.start) || 0) * 1000), file: finalFile, dur: finalDur || dur, maxDur: hardMax });
    if (onProgress) await onProgress(Math.min(90, 35 + Math.round(((i + 1) / groups.length) * 55)));
  }

  if (!placed.length) throw new Error('No audio segments were generated');

  const lastCueEnd = Math.max(...segments.map((s) => Number(s.end || 0) * 1000), 0);
  const lastPlacedEnd = Math.max(0, ...placed.map((p) => (Number(p.startMs) || 0) + ((Number(p.dur) || 0) * 1000)));
  const detectedDurationMs = Math.max(videoDuration * 1000, lastCueEnd + 1000, lastPlacedEnd + 500);
  const finalLengthSec = (detectedDurationMs / 1000).toFixed(3);
  const out = path.join(TEMP_DIR, `dub-track-${fileId}-${language}-${Date.now()}.mp3`);
  tempFiles.push(out);

  const args = ['-y','-f','lavfi','-t',finalLengthSec,'-i','anullsrc=r=24000:cl=mono'];
  for (const p of placed) args.push('-i', p.file);
  const filter = ['[0:a]aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono[base]'];
  const mix = ['[base]'];
  placed.forEach((p, idx) => {
    const label = `c${idx}`;
    const delayMs = Math.max(0, Math.round(p.startMs));
    const trimDur = Math.max(0.3, Number(p.maxDur || p.dur || 0.3)).toFixed(3);
    filter.push(`[${idx + 1}:a]asetpts=PTS-STARTPTS,atrim=0:${trimDur},aformat=sample_fmts=fltp:sample_rates=24000:channel_layouts=mono,adelay=${delayMs}:all=1[${label}]`);
    mix.push(`[${label}]`);
  });
  filter.push(`${mix.join('')}amix=inputs=${mix.length}:duration=first:normalize=0,volume=1.0[outa]`);
  args.push('-filter_complex', filter.join(';'), '-map', '[outa]', '-codec:a', 'libmp3lame', '-b:a', '192k', out);

  try {
    await runFfmpeg(args, { cwd: TEMP_DIR });
    const result = await storeFile({
      filePath: out,
      subdir: 'dubs',
      originalName: path.basename(out),
      mimeType: 'audio/mpeg',
      preferLocal: env.storageProvider === 'local' || isLocalStorage(video),
      cloudinaryOptions: { resource_type: 'video', folder: `${env.cloudinaryFolder}/dubs`, use_filename: true, unique_filename: true, overwrite: false },
    });
    if (onProgress) await onProgress(100);
    // Save cleaned/final SRT used for dubbing (after auto-repair/grouping source alignment).
    let finalSrtUrl = null;
    if (!directSrt) {
    try {
      const fmtTs = (sec = 0) => {
        const ms = Math.max(0, Math.round(Number(sec) * 1000));
        const h = String(Math.floor(ms / 3600000)).padStart(2, '0');
        const m = String(Math.floor((ms % 3600000) / 60000)).padStart(2, '0');
        const s2 = String(Math.floor((ms % 60000) / 1000)).padStart(2, '0');
        const ms3 = String(ms % 1000).padStart(3, '0');
        return `${h}:${m}:${s2},${ms3}`;
      };
      const srt = segments.map((seg, idx) => `${idx + 1}\n${fmtTs(seg.start)} --> ${fmtTs(seg.end)}\n${String(seg.text || seg.spokenText || '').trim()}\n`).join('\n');
      const srtPath = path.join(TEMP_DIR, `dub-final-${fileId}-${language}-${Date.now()}.srt`);
      fs.writeFileSync(srtPath, srt, 'utf8');
      tempFiles.push(srtPath);
      const srtStored = await storeFile({
        filePath: srtPath,
        subdir: 'subtitles',
        originalName: path.basename(srtPath),
        mimeType: 'application/x-subrip',
        preferLocal: env.storageProvider === 'local' || isLocalStorage(video),
        cloudinaryOptions: { resource_type: 'raw', folder: `${env.cloudinaryFolder}/subtitles`, use_filename: true, unique_filename: true, overwrite: false },
      });
      finalSrtUrl = srtStored.url;
    } catch {}
    }

    const coveragePercent = expectedWords > 0 ? Math.round((Math.min(sentWords, expectedWords) / expectedWords) * 100) : 100;
    const qaReport = {
      expectedCues: segments.length,
      generatedCues,
      skippedCues,
      expectedWords,
      sentWords,
      coveragePercent,
      compressedCues,
      trimmedCues,
      noTrim: Boolean(noTrim),
      aiRepair: Boolean(aiRepair),
      mode: 'text-coverage', // compares uploaded translation text sent to TTS; audio ASR verification not included
      note: noTrim
        ? `لم يتم قص أي كلمات${aiRepair ? ' (بعد AI Repair)' : ''}. إذا كان الكيو قصيرًا قد يمتد الصوت قليلًا فوق الكيو التالي لتجنب فقدان الكلمات.`
        : 'مقارنة تغطية نص الترجمة المرفوع مع النص الذي تم إرساله فعليًا لتوليد الصوت. ليست تفريغًا صوتيًا (ASR).',
    };
    return { language, url: result.url, storagePath: result.storagePath, storageProvider: result.provider, voice: selectedVoice, durationSeconds: Math.round(detectedDurationMs/1000), qaReport, finalSrtUrl };
  } finally {
    cleanup(tempFiles);
  }
};
