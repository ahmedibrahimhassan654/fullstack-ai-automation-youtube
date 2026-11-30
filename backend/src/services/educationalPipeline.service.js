import fs from "fs";
import os from "os";
import path from "path";
import { spawn } from "child_process";
import ffmpegStatic from "ffmpeg-static";
import { env } from "../config/env.js";
import { storeFile } from "./storage.service.js";
import { resolveSourcePath } from "./storage.service.js";
import { callQualityChat } from "./aiMetadata.service.js";
import { synthesizeSpeech, VOICES } from "./tts.service.js";

const TEMP_DIR = os.tmpdir();

const cleanup = (files) => { for (const f of files) try { if (f && fs.existsSync(f)) fs.unlinkSync(f); } catch {} };

const runFfmpeg = (args, cwd = TEMP_DIR) => new Promise((resolve, reject) => {
  const p = spawn(ffmpegStatic, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  let err = "";
  p.stderr.on("data", (d) => (err += d.toString()));
  p.on("error", reject);
  p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg ${code}: ${err.slice(-800)}`))));
});

const ffprobeDur = async (file) => {
  // ffprobe may not be present; fallback to ffmpeg -i parse
  try {
    const p = spawn(ffmpegStatic, ["-i", file], { stdio: ["ignore", "pipe", "pipe"] });
    let err = ""; p.stderr.on("data", d => err += d.toString());
    const code = await new Promise(r => p.on("close", r));
    const m = err.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (m) return (+m[1])*3600 + (+m[2])*60 + (+m[3]);
  } catch {}
  return 0;
};

const parseJson = (content) => {
  let text = String(content || "").trim().replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  text = text.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  try { return JSON.parse(text); } catch { const m = text.match(/\{[\s\S]*\}/); if (m) try { return JSON.parse(m[0]); } catch {} }
  return null;
};

const escDraw = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'").replace(/\[/g, "\\[").replace(/\]/g, "\\]").replace(/%/g, "\\%");

const toSrt = (segments) => {
  const fmt = (v) => { const t=Math.max(0,v||0),h=Math.floor(t/3600),m=Math.floor((t%3600)/60),s=Math.floor(t%60),ms=Math.floor((t-Math.floor(t))*1000); return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")},${String(ms).padStart(3,"0")}`; };
  return (segments||[]).filter(s=>s?.text).map((s,i)=>`${i+1}\n${fmt(s.start)} --> ${fmt(Math.max(s.end,(s.start||0)+0.2))}\n${s.text}\n`).join("\n");
};
const toVtt = (segments) => {
  const fmt = (v) => { const t=Math.max(0,v||0),h=Math.floor(t/3600),m=Math.floor((t%3600)/60),s=Math.floor(t%60),ms=Math.floor((t-Math.floor(t))*1000); return `${String(h).padStart(2,"0")}:${String(m).padStart(2,"0")}:${String(s).padStart(2,"0")}.${String(ms).padStart(3,"0")}`; };
  let out = "WEBVTT\n\n";
  (segments||[]).filter(s=>s?.text).forEach((s,i)=>{ out += `${i+1}\n${fmt(s.start)} --> ${fmt(Math.max(s.end,(s.start||0)+0.2))}\n${s.text}\n\n`; });
  return out;
};

async function generateScenePlan({ video, targetLanguage, maxScenes = 8 }) {
  const transcript = String(video.transcript || "").trim().slice(0, 12000);
  const keyPoints = Array.isArray(video.aiMetadata?.keyPoints) ? video.aiMetadata.keyPoints : [];
  const summary = String(video.aiMetadata?.summary || "").trim();
  const system = [
    "You are an expert educational video producer.",
    "Create a complete, factual educational video scene plan from the provided original lesson content.",
    "Return ONLY valid JSON with shape:",
    '{"title":"...","hook":"...","scenes":[{"id":1,"type":"source|slide","startSec":0,"endSec":10,"narration":"...","onScreenText":"...","visualPrompt":"...","keyPoint":"..."}],"cta":"..."}',
    "Rules:",
    "- 5-8 scenes, total duration 60-180 seconds unless content is short.",
    "- type=source uses a real clip from original video; provide startSec/endSec within source duration.",
    "- type=slide is a generated explanatory/summary slide.",
    "- narration should be clear, educational, and in target language.",
    "- Keep technical terms in English where appropriate.",
    "- Make it a complete lesson: hook, explanation, key points, takeaway/CTA.",
  ].join("\n");
  const user = `Target language: ${targetLanguage}\nVideo title: ${video.title || ""}\nDuration seconds: ${video.durationSeconds || 0}\nSummary: ${summary}\nKey points: ${JSON.stringify(keyPoints)}\nTranscript/source:\n${transcript}`;
  const content = await callQualityChat([
    { role: "system", content: system },
    { role: "user", content: user },
  ], { temperature: 0.4, maxTokens: 5000, responseFormat: { type: "json_object" } });
  const plan = parseJson(content) || {};
  const scenes = Array.isArray(plan.scenes) ? plan.scenes : [];
  const dur = Number(video.durationSeconds) || 0;
  const cleanScenes = scenes.slice(0, maxScenes).map((s, i) => {
    const type = s?.type === "source" && dur > 0 ? "source" : "slide";
    let startSec = Math.max(0, Number(s?.startSec) || 0);
    let endSec = Math.max(startSec + 2, Number(s?.endSec) || startSec + 8);
    if (type === "source" && dur > 0) { startSec = Math.min(startSec, Math.max(0,dur-2)); endSec = Math.min(endSec, dur); if (endSec - startSec < 2) endSec = Math.min(dur, startSec+4); }
    return {
      id: i + 1,
      type,
      startSec, endSec,
      narration: String(s?.narration || s?.keyPoint || "").trim(),
      onScreenText: String(s?.onScreenText || s?.keyPoint || "").trim().slice(0, 120),
      visualPrompt: String(s?.visualPrompt || "").trim(),
      keyPoint: String(s?.keyPoint || "").trim(),
    };
  }).filter(s => s.narration);
  return { title: String(plan.title || video.title || "Lesson").trim(), hook: String(plan.hook || "").trim(), cta: String(plan.cta || "").trim(), scenes: cleanScenes };
}

async function renderSlideScene({ scene, duration, outFile, tempFiles }) {
  const dur = Math.max(2, duration || 6);
  const text = (scene.onScreenText || scene.keyPoint || scene.narration || "Lesson").slice(0, 100);
  const lines = text.match(/.{1,34}(\s|$)/g)?.map(s=>s.trim()).filter(Boolean).slice(0,3) || [text.slice(0,34)];
  const font = "C\\:/Windows/Fonts/arial.ttf";
  const draw = lines.map((line, idx) => {
    const y = `(h/2-${(lines.length-1)*40}+${idx*80})`;
    return `drawtext=fontfile='${font}':text='${escDraw(line)}':fontcolor=white:fontsize=48:box=1:boxcolor=black@0.45:boxborderw=20:x=(w-text_w)/2:y=${y}`;
  }).join(",");
  const vf = draw || "null";
  try {
    await runFfmpeg(["-y","-f","lavfi","-i","color=c=0x0f172a:s=1280x720:r=30:d="+dur,"-vf",vf,"-c:v","libx264","-preset","veryfast","-crf","24","-pix_fmt","yuv420p","-an",outFile]);
  } catch {
    // fallback without drawtext
    await runFfmpeg(["-y","-f","lavfi","-i","color=c=0x0f172a:s=1280x720:r=30:d="+dur,"-c:v","libx264","-preset","veryfast","-crf","24","-pix_fmt","yuv420p","-an",outFile]);
  }
  return outFile;
}

async function renderSourceScene({ scene, sourcePath, outFile }) {
  const dur = Math.max(2, (Number(scene.endSec)||0) - (Number(scene.startSec)||0));
  await runFfmpeg(["-y","-ss",String(scene.startSec||0),"-t",String(dur),"-i",sourcePath,"-an","-vf","scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black","-c:v","libx264","-preset","veryfast","-crf","23","-pix_fmt","yuv420p","-r","30",outFile]);
  return outFile;
}

async function ttsToFile(text, voice, lang, idx, tempFiles) {
  const tts = await synthesizeSpeech(text, voice, { provider: /^[a-z]{2,3}-[A-Z]{2}-/i.test(voice) ? "google" : "edge", googleVoice: voice });
  const f = path.join(TEMP_DIR, `edupipe-a-${idx}-${Date.now()}.mp3`);
  fs.writeFileSync(f, tts.buffer);
  tempFiles.push(f);
  const d = await ffprobeDur(f);
  return { file: f, duration: d || Math.max(2, String(text).split(/\s+/).length/2.5) };
}

async function muxScene(videoFile, audioFile, outFile, duration) {
  await runFfmpeg(["-y","-i",videoFile,"-i",audioFile,"-filter_complex",`[1:a]apad,atrim=0:${duration},asetpts=N/SR/TB[a]`,"-map","0:v:0","-map","[a]","-t",String(duration),"-c:v","libx264","-preset","veryfast","-crf","23","-pix_fmt","yuv420p","-c:a","aac","-b:a","128k",outFile]);
  return outFile;
}

export async function generateEducationalPipelineVideo({ video, language = "ar", voice = null, onProgress }) {
  const report = async (p) => { try { await onProgress?.(p); } catch {} };
  const tempFiles = [];
  try {
    await report(5);
    const sourcePath = await resolveSourcePath(video);
    if (!sourcePath || !fs.existsSync(sourcePath)) throw new Error("Original video source file not found");

    await report(12);
    const plan = await generateScenePlan({ video, targetLanguage: language, maxScenes: 8 });
    if (!plan.scenes.length) throw new Error("Could not generate scene plan");

    const selectedVoice = voice || VOICES[language] || VOICES.en;
    const sceneFiles = [];
    const subtitles = [];
    let cursor = 0;

    for (let i=0; i<plan.scenes.length; i++) {
      const scene = plan.scenes[i];
      await report(15 + Math.round((i / plan.scenes.length) * 55));
      const { file: audioFile, duration: audioDur } = await ttsToFile(scene.narration, selectedVoice, language, i, tempFiles);
      const sceneDur = Math.max(3, Math.min(45, audioDur + 0.3));
      const vFile = path.join(TEMP_DIR, `edupipe-v-${video._id}-${i}-${Date.now()}.mp4`);
      tempFiles.push(vFile);
      if (scene.type === "source") {
        try { await renderSourceScene({ scene: { ...scene, endSec: Math.min(scene.endSec, scene.startSec + sceneDur) }, sourcePath, outFile: vFile }); }
        catch { await renderSlideScene({ scene, duration: sceneDur, outFile: vFile, tempFiles }); }
      } else {
        await renderSlideScene({ scene, duration: sceneDur, outFile: vFile, tempFiles });
      }
      const muxed = path.join(TEMP_DIR, `edupipe-s-${video._id}-${i}-${Date.now()}.mp4`);
      tempFiles.push(muxed);
      await muxScene(vFile, audioFile, muxed, sceneDur);
      sceneFiles.push(muxed);
      subtitles.push({ start: cursor, end: cursor + sceneDur, text: scene.narration });
      cursor += sceneDur;
    }

    await report(75);
    // concat
    const listFile = path.join(TEMP_DIR, `edupipe-list-${video._id}-${Date.now()}.txt`);
    tempFiles.push(listFile);
    fs.writeFileSync(listFile, sceneFiles.map(f => `file '${f.replace(/\\/g,'/').replace(/'/g,"'\\''")}'`).join("\n"));
    const concatOut = path.join(TEMP_DIR, `edupipe-concat-${video._id}-${Date.now()}.mp4`);
    tempFiles.push(concatOut);
    await runFfmpeg(["-y","-f","concat","-safe","0","-i",listFile,"-c","copy",concatOut]);

    // burn subtitles
    await report(85);
    const srtFile = path.join(TEMP_DIR, `edupipe-${video._id}-${Date.now()}.srt`);
    const vttFile = path.join(TEMP_DIR, `edupipe-${video._id}-${Date.now()}.vtt`);
    tempFiles.push(srtFile, vttFile);
    fs.writeFileSync(srtFile, toSrt(subtitles));
    fs.writeFileSync(vttFile, toVtt(subtitles));
    const subFilter = `subtitles=${srtFile.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1\\\\:")}:force_style='FontSize=22,PrimaryColour=&HFFFFFF,OutlineColour=&H000000,Outline=2,Shadow=1,MarginV=35'`;
    const finalOut = path.join(TEMP_DIR, `edupipe-final-${video._id}-${Date.now()}.mp4`);
    tempFiles.push(finalOut);
    await runFfmpeg(["-y","-i",concatOut,"-vf",subFilter,"-c:v","libx264","-preset","veryfast","-crf","23","-pix_fmt","yuv420p","-c:a","aac","-b:a","128k",finalOut]);

    await report(92);
    const result = await storeFile({ filePath: finalOut, subdir: "lessons", originalName: path.basename(finalOut), mimeType: "video/mp4" });
    let subtitlesUrl = null;
    try { const up = await storeFile({ filePath: vttFile, subdir: "subtitles", originalName: path.basename(vttFile), mimeType: "text/vtt" }); subtitlesUrl = up.url; } catch {}

    await report(100);
    return {
      language,
      url: result.url,
      storagePath: result.storagePath,
      storageProvider: result.provider,
      durationSeconds: Math.round(cursor),
      voice: selectedVoice,
      script: plan.scenes.map(s=>s.narration).join("\n\n"),
      segments: subtitles,
      subtitlesUrl,
      pipeline: { title: plan.title, hook: plan.hook, cta: plan.cta, sceneCount: plan.scenes.length, scenes: plan.scenes },
    };
  } finally {
    cleanup(tempFiles);
  }
}
