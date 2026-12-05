"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { ExternalLink, Loader2, RefreshCw } from "lucide-react";
import { AuthGuard } from "@/components/auth-guard";
import { AppShell } from "@/components/app-shell";
import { api } from "@/lib/api";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useToast } from "@/components/toast-provider";
import { cn } from "@/lib/utils";

type Chapter = { time: string; seconds: number; title: string; videoId?: string | null };
type Compilation = {
  _id: string;
  title?: string;
  description?: string;
  language?: string;
  durationSeconds?: number;
  outputUrl?: string | null;
  chapters?: Chapter[];
  youtubeVideoId?: string | null;
  youtubeUrl?: string | null;
  youtubePlaylistId?: string | null;
  youtubeVisibility?: string | null;
  youtubeTitle?: string | null;
  youtubeDescription?: string | null;
  youtubeTags?: string[];
  completedAt?: string | null;
};

function wrapCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const test = current ? `${current} ${word}` : word;
    if (ctx.measureText(test).width <= maxWidth || !current) current = test;
    else { lines.push(current); current = word; }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [""];
}

function loadImage(url: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = url;
  });
}

async function drawThumbnailBackground(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D, courseImageUrl?: string | null) {
  if (courseImageUrl) {
    const image = await loadImage(courseImageUrl);
    if (image) {
      const scale = Math.max(canvas.width / image.width, canvas.height / image.height);
      const width = image.width * scale;
      const height = image.height * scale;
      ctx.drawImage(image, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
      ctx.fillStyle = "rgba(0,0,0,0.35)";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }
  }
  const g = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
  g.addColorStop(0, "#0f172a");
  g.addColorStop(1, "#1d4ed8");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

async function createCanvasThumbnailDataUrl({ title, courseImageUrl, lessonNumber }: { title: string; courseImageUrl?: string | null; lessonNumber?: number | null; }) {
  const canvas = document.createElement("canvas");
  canvas.width = 1280;
  canvas.height = 720;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  await drawThumbnailBackground(canvas, ctx, courseImageUrl);
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.fillRect(60, 420, 1160, 240);
  ctx.fillStyle = "#ffffff";
  ctx.font = "bold 72px Arial";
  const lines = wrapCanvasText(ctx, title, 1100).slice(0, 2);
  lines.forEach((line, i) => ctx.fillText(line, 90, 500 + i * 86));
  if (lessonNumber) {
    ctx.fillStyle = "#facc15";
    ctx.fillRect(60, 60, 260, 90);
    ctx.fillStyle = "#111827";
    ctx.font = "bold 48px Arial";
    ctx.fillText(`LESSON ${lessonNumber}`, 90, 120);
  }
  return canvas.toDataURL("image/jpeg", 0.92);
}

function buildChaptersText(chapters: Chapter[]) {
  return (chapters || []).filter((c) => c?.title).map((c) => `${c.time || "00:00"} ${c.title}`).join("\n");
}

function seoScore({ title, description, tags, thumbnailUrl, chaptersText }: { title: string; description: string; tags: string[]; thumbnailUrl: string; chaptersText: string; }) {
  let score = 0;
  const checks: { ok: boolean; label: string }[] = [];
  const add = (ok: boolean, points: number, label: string) => { checks.push({ ok, label }); if (ok) score += points; };
  add(title.trim().length >= 20 && title.trim().length <= 100, 20, "عنوان واضح (20-100)");
  add(description.trim().length >= 120, 20, "وصف كافٍ");
  add(tags.length >= 5, 15, "5 كلمات دلالية+");
  add(chaptersText.split("\n").filter(Boolean).length >= 2, 20, "Chapters/timestamps موجودة");
  add(/#\S+/.test(description), 10, "Hashtags");
  add(Boolean(thumbnailUrl.trim()), 15, "Thumbnail");
  const level = score >= 80 ? "Strong" : score >= 60 ? "Good" : score >= 40 ? "Fair" : "Weak";
  return { score: Math.min(100, score), checks, level };
}

export default function CompilationPublishPage() {
  const params = useParams<{ id: string; compilationId: string }>();
  const courseId = String(params?.id || "");
  const compilationId = String(params?.compilationId || "");
  const router = useRouter();
  const toast = useToast();

  const [compilation, setCompilation] = useState<Compilation | null>(null);
  const [courseTitle, setCourseTitle] = useState("");
  const [courseImageUrl, setCourseImageUrl] = useState("");
  const [loading, setLoading] = useState(true);
  const [publishing, setPublishing] = useState(false);
  const [improving, setImproving] = useState(false);
  const [regeneratingThumb, setRegeneratingThumb] = useState(false);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [tags, setTags] = useState("");
  const [thumbnailPrompt, setThumbnailPrompt] = useState("");
  const [thumbnailUrl, setThumbnailUrl] = useState("");
  const [visibility, setVisibility] = useState("private");
  const [categoryId, setCategoryId] = useState("27");
  const [channelId, setChannelId] = useState("");
  const [playlistId, setPlaylistId] = useState("");
  const [channels, setChannels] = useState<{ id: string; title: string; language?: string | null }[]>([]);
  const [playlists, setPlaylists] = useState<{ id: string; title: string }[]>([]);

  const chaptersText = useMemo(() => buildChaptersText(compilation?.chapters || []), [compilation?.chapters]);
  const seo = useMemo(() => seoScore({ title, description, tags: tags.split(",").map((t) => t.trim()).filter(Boolean), thumbnailUrl, chaptersText }), [title, description, tags, thumbnailUrl, chaptersText]);

  const load = async () => {
    setLoading(true);
    const [compRes, courseRes, channelsRes] = await Promise.all([
      api.get<{ compilation: Compilation; publishDefaults: { title: string; description: string; tags: string[] } }>(`/api/courses/${courseId}/compilations/${compilationId}`),
      api.get<{ course: { title?: string; channelId?: string | null; playlistId?: string | null; thumbnailUrl?: string | null } }>(`/api/courses/${courseId}`),
      api.get<{ channels: { id: string; title: string; language?: string | null }[] }>("/api/videos/youtube/channels"),
    ]);
    if (compRes.success && compRes.data?.compilation) {
      const c = compRes.data.compilation;
      const d = compRes.data.publishDefaults;
      setCompilation(c);
      setTitle(c.youtubeTitle || d?.title || c.title || "");
      setDescription(c.youtubeDescription || d?.description || "");
      setTags((c.youtubeTags && c.youtubeTags.length ? c.youtubeTags : (d?.tags || [])).join(", "));
      setVisibility(c.youtubeVisibility || "private");
      setPlaylistId(c.youtubePlaylistId || "");
    } else {
      toast.error(compRes.message || "Failed to load compilation.");
    }
    if (courseRes.success) {
      setCourseTitle(courseRes.data?.course?.title || "");
      setCourseImageUrl(courseRes.data?.course?.thumbnailUrl || "");
      setChannelId((prev) => prev || courseRes.data?.course?.channelId || "");
      setPlaylistId((prev) => prev || courseRes.data?.course?.playlistId || "");
    }
    if (channelsRes.success) setChannels(channelsRes.data?.channels || []);
    setLoading(false);
  };

  useEffect(() => { void load(); }, [courseId, compilationId]); // eslint-disable-line

  useEffect(() => {
    if (!channelId) { setPlaylists([]); return; }
    (async () => {
      const res = await api.get<{ playlists: { id: string; title: string }[] }>(`/api/videos/youtube/playlists?channelId=${encodeURIComponent(channelId)}`);
      if (res.success) setPlaylists(res.data?.playlists || []);
    })();
  }, [channelId]);

  const improveSeo = async () => {
    setImproving(true);
    const res = await api.post<{ improved: { title: string; description: string; tags: string[]; thumbnailPrompt?: string } }>(`/api/courses/${courseId}/compilations/${compilationId}/improve-seo`, {
      title,
      description,
      tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
    });
    if (res.success && res.data?.improved) {
      setTitle(res.data.improved.title || title);
      setDescription(res.data.improved.description || description);
      setTags((res.data.improved.tags || []).join(", "));
      if (res.data.improved.thumbnailPrompt) setThumbnailPrompt(res.data.improved.thumbnailPrompt);
      toast.success("تم تحسين بيانات النشر.");
    } else {
      toast.error(res.message || "فشل تحسين SEO.");
    }
    setImproving(false);
  };

  const regenerateThumbnail = async () => {
    setRegeneratingThumb(true);
    try {
      const titleForImage = String(title || "").trim().replace(/^\d+\s*[.\-):]\s*/, "");
      const dataUrl = await createCanvasThumbnailDataUrl({ title: titleForImage, courseImageUrl, lessonNumber: null });
      if (!dataUrl) { toast.error("The thumbnail could not be drawn."); return; }
      setThumbnailUrl(dataUrl);
      toast.success("تم توليد معاينة thumbnail.");
    } catch (e: any) {
      toast.error(e?.message || "Thumbnail failed.");
    } finally {
      setRegeneratingThumb(false);
    }
  };

  const uploadThumbnailFile = async (file: File) => {
    const reader = new FileReader();
    reader.onload = async () => {
      const dataUrl = String(reader.result || "");
      const res = await api.post<{ thumbnailUrl: string }>(`/api/courses/${courseId}/compilations/${compilationId}/thumbnail`, { thumbnailDataUrl: dataUrl });
      if (res.success && res.data?.thumbnailUrl) {
        setThumbnailUrl(res.data.thumbnailUrl);
        toast.success("تم رفع صورة الـ thumbnail.");
      } else {
        toast.error(res.message || "فشل رفع الصورة.");
      }
    };
    reader.readAsDataURL(file);
  };

  const publish = async () => {
    if (!compilation) return;
    setPublishing(true);
    const res = await api.post<{ youtubeUrl?: string; compilation?: Compilation }>(`/api/courses/${courseId}/compilations/${compilationId}/publish`, {
      title,
      description,
      tags: tags.split(",").map((t) => t.trim()).filter(Boolean),
      visibility,
      categoryId,
      channelId: channelId || undefined,
      playlistId: playlistId || undefined,
      thumbnailUrl: thumbnailUrl && !thumbnailUrl.startsWith("data:") ? thumbnailUrl : undefined,
      updateOnly: Boolean(compilation.youtubeVideoId),
    });
    if (res.success) {
      toast.success(res.message || "تم النشر.");
      if (res.data?.compilation) setCompilation(res.data.compilation);
      await load();
    } else {
      toast.error(res.message || "فشل النشر.");
    }
    setPublishing(false);
  };

  const applyChaptersToDescription = () => {
    if (!chaptersText) return;
    if (description.includes(chaptersText.split("\n")[0])) return;
    setDescription((prev) => `${prev.trim()}\n\nالفصول / Chapters:\n${chaptersText}`.trim());
  };

  return (
    <AuthGuard>
      <AppShell
        title="Prepare YouTube Publish"
        description="Review the title, description and thumbnail before publishing"
        contentClassName="max-w-3xl"
        actions={
          <div className="flex items-center gap-2">
            <Link href={`/courses/${courseId}`} className={buttonVariants({ variant: "outline", size: "sm" })}>Open course</Link>
            {compilation?.outputUrl ? <a href={compilation.outputUrl} target="_blank" rel="noreferrer" className={buttonVariants({ variant: "outline", size: "sm" })}>Open video</a> : null}
          </div>
        }
      >
        {loading ? (
          <div className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />Loading...</div>
        ) : !compilation ? (
          <p className="text-sm text-destructive">Compilation not found.</p>
        ) : (
          <Card>
            <CardHeader>
              <CardTitle>Review before publishing</CardTitle>
              <CardDescription>Compilation: {compilation.title || "-"} • Language: {compilation.language || "ar"}</CardDescription>
              <div className="mt-2 flex flex-wrap items-center gap-3 rounded-md border bg-muted/30 p-3">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium">SEO:</span>
                  <span className={cn(
                    "rounded-full border px-2.5 py-0.5 text-xs font-semibold",
                    seo.level === "Strong" && "border-emerald-500/30 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
                    seo.level === "Good" && "border-blue-500/30 bg-blue-500/15 text-blue-700 dark:text-blue-400",
                    seo.level === "Fair" && "border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-400",
                    seo.level === "Weak" && "border-rose-500/30 bg-rose-500/15 text-rose-700 dark:text-rose-400",
                  )}>{seo.score}/100 • {seo.level}</span>
                  <span className="text-xs text-muted-foreground">({seo.checks.filter((c) => c.ok).length}/{seo.checks.length} checks)</span>
                </div>
                <Button type="button" variant="secondary" size="sm" disabled={improving || !compilation} onClick={() => void improveSeo()}>
                  {improving ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Improving SEO…</> : "Improve SEO"}
                </Button>
              </div>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="title">Title</Label>
                <Input id="title" value={title} onChange={(e) => setTitle(e.target.value)} />
              </div>

              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor="description">Description</Label>
                  <Button type="button" variant="ghost" size="sm" onClick={applyChaptersToDescription}>Add chapters to description</Button>
                </div>
                <textarea id="description" className="min-h-[260px] w-full rounded-md border p-2 text-sm" value={description} onChange={(e) => setDescription(e.target.value)} />
              </div>

              <div className="space-y-2">
                <Label htmlFor="tags">Tags (comma separated)</Label>
                <Input id="tags" value={tags} onChange={(e) => setTags(e.target.value)} />
              </div>

              <div className="space-y-2">
                <Label>Chapters (من الدروس المدمجة)</Label>
                <div className="rounded-md border p-3 text-sm space-y-1 max-h-56 overflow-auto">
                  {compilation.chapters?.length ? compilation.chapters.map((c, i) => (
                    <div key={`${c.time}-${i}`} className="flex gap-3">
                      <span className="w-16 font-mono text-muted-foreground">{c.time}</span>
                      <span>{c.title}</span>
                    </div>
                  )) : <p className="text-muted-foreground">No chapters.</p>}
                </div>
              </div>

              <div className="space-y-2">
                <Label>Thumbnail</Label>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" onClick={() => void regenerateThumbnail()} disabled={regeneratingThumb}>
                    {regeneratingThumb ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
                    Generate thumbnail preview
                  </Button>
                  <label className={cn(buttonVariants({ variant: "outline" }), "cursor-pointer")}>
                    رفع صورة Thumbnail
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) void uploadThumbnailFile(f);
                        e.currentTarget.value = "";
                      }}
                    />
                  </label>
                </div>
                <Input value={thumbnailUrl.startsWith("data:") ? "" : thumbnailUrl} onChange={(e) => setThumbnailUrl(e.target.value)} placeholder="Thumbnail URL (https://...)" />
                {thumbnailUrl ? <img src={thumbnailUrl} alt="thumbnail" className="mt-2 max-h-48 rounded border object-cover" /> : null}
                {thumbnailUrl.startsWith("data:") ? <p className="text-xs text-amber-700">المعاينة محلية (data URL). ارفع صورة أو استخدم رابطًا مستضافًا قبل النشر.</p> : null}
                {thumbnailPrompt ? (
                  <div className="space-y-1.5">
                    <Label>Thumbnail Prompt (AI)</Label>
                    <textarea className="min-h-[120px] w-full rounded-md border p-2 text-sm" value={thumbnailPrompt} onChange={(e) => setThumbnailPrompt(e.target.value)} />
                  </div>
                ) : null}
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                <div className="space-y-2">
                  <Label>Channel</Label>
                  <select className="h-9 w-full rounded-md border px-2 text-sm" value={channelId} onChange={(e) => setChannelId(e.target.value)}>
                    <option value="">Select channel</option>
                    {channels.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
                  </select>
                </div>
                <div className="space-y-2">
                  <Label>Playlist</Label>
                  <select className="h-9 w-full rounded-md border px-2 text-sm" value={playlistId} onChange={(e) => setPlaylistId(e.target.value)}>
                    <option value="">No playlist</option>
                    {playlists.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
                  </select>
                </div>
                <div className="space-y-2">
                  <Label>Visibility</Label>
                  <select className="h-9 w-full rounded-md border px-2 text-sm" value={visibility} onChange={(e) => setVisibility(e.target.value)}>
                    <option value="private">private</option>
                    <option value="unlisted">unlisted</option>
                    <option value="public">public</option>
                  </select>
                </div>
                <div className="space-y-2">
                  <Label>Category ID</Label>
                  <Input value={categoryId} onChange={(e) => setCategoryId(e.target.value)} />
                </div>
              </div>

              {compilation.youtubeUrl ? (
                <p className="text-sm">Published: <a href={compilation.youtubeUrl} target="_blank" rel="noreferrer" className="underline inline-flex items-center gap-1">{compilation.youtubeUrl} <ExternalLink className="h-3 w-3" /></a></p>
              ) : null}

              <div className="flex gap-2">
                <Button onClick={() => void publish()} disabled={publishing || !compilation.outputUrl}>
                  {publishing ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Publishing...</> : (compilation.youtubeVideoId ? "Update on YouTube" : "Publish to YouTube")}
                </Button>
                <Button variant="outline" onClick={() => router.push(`/courses/${courseId}`)}>Cancel</Button>
              </div>
            </CardContent>
          </Card>
        )}
      </AppShell>
    </AuthGuard>
  );
}
