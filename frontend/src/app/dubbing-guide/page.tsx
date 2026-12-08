'use client';

import Link from 'next/link';
import { AuthGuard } from '@/components/auth-guard';
import { AppShell } from '@/components/app-shell';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { CheckCircle2, AlertTriangle, Headphones, FileAudio, Upload, Youtube } from 'lucide-react';

const steps = [
  {
    title: '1) الفيديو الأصلي يبقى كما هو (إنجليزي)',
    desc: 'لا ترفع فيديو مدبلج بدل الأصلي. الهدف هو إنتاج ملف صوت MP3 عربي متزامن مع نفس الفيديو.',
  },
  {
    title: '2) جهّز ملف ترجمة عربي مضبوط التوقيت (SRT/VTT)',
    desc: 'هذا الملف هو مصدر الحقيقة للنص والتوقيت. راجع التوقيت والنص قبل الرفع.',
  },
  {
    title: '3) ارفع ملف الترجمة في صفحة الفيديو',
    desc: 'من سكشن Dubbed original video استخدم "استخدام ملف ترجمة جاهز للدبلجة" وارفع الملف. تأكد أن الحالة تظهر "مرفوع يدويًا".',
  },
  {
    title: '4) اختر الصوت العربي',
    desc: 'اختر صوت Google مناسب (مثل ar-XA-Wavenet-B أو ar-XA-Wavenet-C) من قائمة Dub voice. يمكنك معاينة الصوت قبل التوليد.',
  },
  {
    title: '5) اضغط Generate Dub MP3',
    desc: 'سيولّد النظام مسار صوت MP3 عربي فقط (ليس فيديو) بنفس توقيت الفيديو الأصلي. انتظر حتى تظهر رسالة الاكتمال ورابط التنزيل.',
  },
  {
    title: '6) اسمع الملف محليًا قبل أي رفع',
    desc: 'تأكد: لا يوجد كلام فوق بعضه، لا كلمات ناقصة، والتوقيت مطابق للفيديو. إذا كان الصوت متداخلًا أو ناقصًا لا ترفعه.',
  },
  {
    title: '7) ارفع MP3 إلى YouTube كمسار صوتي',
    desc: 'من YouTube Studio > Languages / Audio tracks ارفع ملف MP3 كدبلجة عربية للفيديو الأصلي الإنجليزي.',
  },
];

const mistakes = [
  'رفع ملف MP3 ليوتيوب قبل سماعه: يوتيوب لا يصلح التزامن أو التداخل تلقائيًا.',
  'استخدام ملف SRT بتوقيت خاطئ أو متداخل: الناتج سيكون متداخلًا أو سابقًا/لاحقًا.',
  'الظن أن Generate Dub MP3 ينتج فيديو: هو ينتج ملف صوت MP3 فقط.',
  'الظن أن Dub original video هو نفس مسار يوتيوب الصوتي: الأول فيديو مدبلج بترجمة محروقة، والثاني (MP3) مناسب لميزة Audio Track في يوتيوب.',
  'بعد تعديل كود/باك إند وعدم إعادة التشغيل: قد يعمل النظام بكود قديم ويعطي نتيجة قديمة.',
];

export default function DubbingGuidePage() {
  return (
    <AuthGuard>
      <AppShell>
        <div className="space-y-6">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                <Headphones className="h-6 w-6 text-primary" />
                <h1 className="text-2xl font-semibold tracking-tight">دليل دبلجة يوتيوب (MP3 Audio Track)</h1>
              </div>
              <p className="text-sm text-muted-foreground max-w-3xl">
                هذا الدليل يشرح الطريقة الصحيحة: فيديو إنجليزي أصلي + ملف ترجمة SRT + توليد MP3 عربي متزامن + رفعه كمسار صوتي في YouTube.
              </p>
            </div>
            <Badge variant="secondary" className="gap-1">
              <Youtube className="h-3.5 w-3.5" /> YouTube Audio Track
            </Badge>
          </div>

          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 text-amber-950 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-100">
            <div className="flex items-start gap-3">
              <AlertTriangle className="mt-0.5 h-4 w-4" />
              <div>
                <p className="font-medium">قاعدة مهمة</p>
                <p className="text-sm mt-1">
                  YouTube <strong>لا يصلح</strong> الصوت تلقائيًا. إذا كان ملف MP3 فيه كلام فوق بعضه أو توقيت غلط، يجب إعادة توليده وإصلاح السبب قبل الرفع.
                </p>
              </div>
            </div>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2"><FileAudio className="h-5 w-5" />الخطوات الكاملة</CardTitle>
              <CardDescription>نفّذها بالترتيب داخل كل صفحة فيديو.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {steps.map((step) => (
                <div key={step.title} className="rounded-lg border p-4">
                  <div className="flex items-start gap-3">
                    <CheckCircle2 className="mt-0.5 h-4 w-4 text-emerald-600" />
                    <div className="space-y-1">
                      <p className="font-medium">{step.title}</p>
                      <p className="text-sm text-muted-foreground">{step.desc}</p>
                    </div>
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><AlertTriangle className="h-5 w-5 text-amber-600" />أخطاء شائعة</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                {mistakes.map((m) => (
                  <div key={m} className="flex items-start gap-2 text-sm">
                    <span className="mt-1 h-1.5 w-1.5 rounded-full bg-amber-500" />
                    <span>{m}</span>
                  </div>
                ))}
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2"><Upload className="h-5 w-5" />قبل رفع MP3 إلى YouTube</CardTitle>
                <CardDescription>Checklist سريع</CardDescription>
              </CardHeader>
              <CardContent className="space-y-2 text-sm">
                {[
                  'سمعت الملف كاملًا من البداية للنهاية.',
                  'لا يوجد كلام فوق بعضه.',
                  'المصطلحات الإنجليزية المهمة مسموعة وواضحة.',
                  'التوقيت مطابق لمشهد/كلام الفيديو الأصلي.',
                  'مدة MP3 قريبة من مدة الفيديو الأصلي.',
                  'رفعت الملف على المسار الصوتي الصحيح (اللغة العربية) وليس كفيديو جديد.',
                ].map((item) => (
                  <label key={item} className="flex items-start gap-2 rounded-md border p-2">
                    <input type="checkbox" className="mt-1" />
                    <span>{item}</span>
                  </label>
                ))}
                <p className="pt-2 text-xs text-muted-foreground">
                  تلميح: إذا كان الكلام متداخلًا بعد التوليد، أعد تشغيل backend من آخر كود ثم أعد توليد MP3. لا تستخدم الملف القديم.
                </p>
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardHeader>
              <CardTitle>أين أجد الأدوات داخل صفحة الفيديو؟</CardTitle>
            </CardHeader>
            <CardContent className="text-sm text-muted-foreground space-y-2">
              <p>افتح أي فيديو من صفحة <Link href="/videos" className="text-primary underline">Videos</Link> ثم اذهب إلى سكشن <strong>Dubbed original video</strong>.</p>
              <p>ستجد: اختيار اللغة، رفع ملف الترجمة SRT، اختيار الصوت، زر <strong>Generate Dub MP3</strong>، وزر <strong>Dub original video</strong>.</p>
            </CardContent>
          </Card>
        </div>
      </AppShell>
    </AuthGuard>
  );
}
