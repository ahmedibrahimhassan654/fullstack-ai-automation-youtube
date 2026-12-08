import mongoose from 'mongoose';

const compilationItemSchema = new mongoose.Schema(
  {
    video: { type: mongoose.Schema.Types.ObjectId, ref: 'Video', required: true },
    order: { type: Number, default: 0 },
    title: { type: String, default: '' },
    durationSeconds: { type: Number, default: 0 },
  },
  { _id: false }
);

const compilationChapterSchema = new mongoose.Schema(
  {
    time: { type: String, default: '00:00' },
    seconds: { type: Number, default: 0 },
    title: { type: String, default: '' },
    videoId: { type: mongoose.Schema.Types.ObjectId, ref: 'Video', default: null },
  },
  { _id: false }
);

const compilationSegmentSchema = new mongoose.Schema(
  {
    start: { type: Number, default: 0 },
    end: { type: Number, default: 0 },
    text: { type: String, default: '' },
    spokenText: { type: String, default: '' },
    sourceText: { type: String, default: '' },
  },
  { _id: false }
);

const courseCompilationSchema = new mongoose.Schema(
  {
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true, index: true },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    title: { type: String, default: '' },
    description: { type: String, default: '' },
    language: { type: String, default: 'en' },
    voice: { type: String, default: null },
    source: { type: String, enum: ['merged_original', 'dubbed'], default: 'merged_original' },
    items: { type: [compilationItemSchema], default: [] },
    chapters: { type: [compilationChapterSchema], default: [] },
    mergedSourceUrl: { type: String, default: null },
    mergedSourceStoragePath: { type: String, default: null },
    mergedSourceStorageProvider: { type: String, enum: ['local', 'cloudinary'], default: 'local' },
    outputUrl: { type: String, default: null },
    outputStoragePath: { type: String, default: null },
    outputStorageProvider: { type: String, enum: ['local', 'cloudinary'], default: 'local' },
    subtitlesUrl: { type: String, default: null },
    segments: { type: [compilationSegmentSchema], default: [] },
    durationSeconds: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ['idle', 'merging', 'dubbing', 'completed', 'failed', 'cancelled'],
      default: 'idle',
    },
    progress: { type: Number, default: 0 },
    error: { type: String, default: null },
    cancelRequestedAt: { type: Date, default: null },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    youtubeVideoId: { type: String, default: null },
    youtubeUrl: { type: String, default: null },
    youtubePublishedAt: { type: Date, default: null },
    youtubePlaylistId: { type: String, default: null },
    youtubePlaylistItemId: { type: String, default: null },
    youtubeVisibility: { type: String, default: 'private' },
    youtubeTitle: { type: String, default: null },
    youtubeDescription: { type: String, default: null },
    youtubeTags: { type: [String], default: [] },
  },
  { timestamps: true }
);

courseCompilationSchema.index({ course: 1, createdAt: -1 });

export default mongoose.model('CourseCompilation', courseCompilationSchema);
