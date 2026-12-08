import { asyncHandler } from '../utils/asyncHandler.js';
import Course from '../models/Course.js';
import Video from '../models/Video.js';
import User from '../models/User.js';
import CourseCompilation from '../models/CourseCompilation.js';
import { saveBufferLocally } from '../services/storage.service.js';
import { publishCourseToYouTube } from '../services/coursePublish.service.js';
import {
  applyCourseYouTubeSync,
  getCourseYouTubeStateById,
} from '../services/youtubeSync.service.js';
import {
  createYouTubePlaylist,
  getValidYouTubeAccessToken,
  publishYouTubeVideo,
  updateYouTubeVideo,
  setYouTubeThumbnail,
  addVideoToPlaylist,
} from '../services/youtubePublish.service.js';
import { buildPublishDescription } from '../services/publishScheduler.service.js';
import {
  createCourseCompilation,
  listCourseCompilations,
  getCourseCompilation,
  runCourseCompilation,
} from '../services/compilation.service.js';
import { improvePublishSeo, generateCompilationSeoPackage } from '../services/aiMetadata.service.js';

const SUPPORTED_LANGUAGES = new Set([
  'en', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'ar', 'hi', 'zh', 'ja', 'ko', 'tr', 'nl', 'pl',
]);

const normalizeLanguage = (value) => {
  const code = String(value || '').trim().toLowerCase().split('-')[0];
  return SUPPORTED_LANGUAGES.has(code) ? code : 'en';
};

/**
 * Finds a channel of the user and returns it with its language.
 *
 * The channel language is what the course language follows, so a course
 * published to the Arabic channel is an Arabic course.
 */
const findUserChannel = async (userId, channelId) => {
  const user = await User.findById(userId).select(
    '+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken',
  );
  if (!user) return null;

  const all = [];
  const push = (container) => {
    for (const channel of container?.channels || []) {
      all.push({
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        language: channel.language || null,
      });
    }
  };
  push(user.youtube);
  for (const account of user.youtubeAccounts || []) push(account);

  if (all.length === 0 && user.youtube?.channelId) {
    all.push({
      channelId: user.youtube.channelId,
      channelTitle: user.youtube.channelTitle,
      language: user.youtube.language || null,
    });
  }

  if (!channelId) return all[0] || null;
  return all.find((channel) => channel.channelId === channelId) || null;
};

/** Only the videos the user owns can be added to a course. */
const ownedVideoIds = async (userId, videoIds) => {
  const ids = (Array.isArray(videoIds) ? videoIds : [])
    .map((id) => String(id || '').trim())
    .filter(Boolean);
  if (ids.length === 0) return [];

  const videos = await Video.find({
    _id: { $in: ids },
    user: userId,
  })
    .select('_id title status durationSeconds thumbnailUrl')
    .lean();

  const byId = new Map(videos.map((video) => [String(video._id), video]));
  // Keep the order the user picked.
  return ids
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((video) => video._id);
};

const withSummary = (course) => ({
  ...course,
  videos: (course.videos || []).map((entry) => ({
    video: entry.video,
    order: entry.order,
    addedAt: entry.addedAt,
    language: entry.language,
    youtubeVideoId: entry.youtubeVideoId,
    youtubeUrl: entry.youtubeUrl,
    publishedAt: entry.publishedAt,
  })),
});

// ---------- Courses: list ----------
export const listCourses = asyncHandler(async (req, res) => {
  const courses = await Course.find({ owner: req.user._id })
    .sort({ createdAt: -1 })
    .populate({
      path: 'videos.video',
      select: 'title status durationSeconds thumbnailUrl targetLanguages lessonVideos dubs',
    })
    .lean();

  res.status(200).json({
    success: true,
    data: {
      items: courses.map((course) => ({
        ...course,
        videos: (course.videos || []).map((entry) => ({
          order: entry.order,
          addedAt: entry.addedAt,
          language: entry.language,
          youtubeVideoId: entry.youtubeVideoId,
          youtubeUrl: entry.youtubeUrl,
          publishedAt: entry.publishedAt,
          video: entry.video
            ? {
                _id: entry.video._id,
                title: entry.video.title,
                status: entry.video.status,
                durationSeconds: entry.video.durationSeconds,
                thumbnailUrl: entry.video.thumbnailUrl,
                targetLanguages: entry.video.targetLanguages,
                lessonVideos: entry.video.lessonVideos,
                dubs: entry.video.dubs,
              }
            : null,
        })),
      })),
    },
  });
});

// ---------- Courses: create ----------
export const createCourse = asyncHandler(async (req, res) => {
  const title = String(req.body?.title || '').trim();
  if (!title) {
    const err = new Error('Course title is required');
    err.statusCode = 400;
    throw err;
  }

  const channelId = String(req.body?.channelId || '').trim() || null;
  const channel = await findUserChannel(req.user._id, channelId);

  if (channelId && !channel) {
    const err = new Error('Channel not found');
    err.statusCode = 404;
    throw err;
  }

  // The channel decides the language of the course unless one is given.
  const language = req.body?.language
    ? normalizeLanguage(req.body.language)
    : normalizeLanguage(channel?.language || 'en');

  const videoIds = await ownedVideoIds(req.user._id, req.body?.videoIds);

  // The course image can be sent with the course itself.
  let thumbnailUrl = String(req.body?.thumbnailUrl || '').trim() || null;
  const dataUrl = String(req.body?.thumbnailDataUrl || '').trim();
  if (!thumbnailUrl && dataUrl.startsWith('data:image/')) {
    try {
      const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
      if (match) {
        const buffer = Buffer.from(match[2], 'base64');
        const saved = await saveBufferLocally({
          buffer,
          subdir: 'courses',
          originalName: `course-thumbnail.${match[1].split('/')[1] || 'png'}`,
          mimeType: match[1],
        });
        thumbnailUrl = saved.url;
      }
    } catch (error) {
      console.warn('[createCourse] image upload failed:', error?.message);
    }
  }

  let playlistId = String(req.body?.playlistId || '').trim() || null;
  let playlistTitle = String(req.body?.playlistTitle || '').trim() || null;

  let playlistWarning = null;
  // One playlist per course: create it now on the course channel. The
  // tokens of the account that owns that channel are used, not the ones of
  // whichever channel happens to be active.
  if (req.body?.createPlaylist && channel) {
    try {
      const user = await User.findById(req.user._id).select(
        '+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken',
      );
      const accessToken = await getValidYouTubeAccessToken(user, channel.channelId);
      const playlist = await createYouTubePlaylist(accessToken, {
        title,
        description: String(req.body?.description || '').trim(),
      });
      playlistId = playlist.id;
      playlistTitle = playlist.title;
    } catch (error) {
      console.warn('[createCourse] playlist creation skipped:', error?.message);
      playlistWarning = 'Course created, but YouTube playlist was not created. Reconnect YouTube token, then set playlist from the course page.';
      playlistId = null;
      playlistTitle = null;
    }
  }

  const course = await Course.create({
    title,
    description: String(req.body?.description || '').trim(),
    language,
    thumbnailUrl,
    channelId: channel?.channelId || null,
    channelTitle: channel?.channelTitle || null,
    channelLanguage: channel?.language || null,
    playlistId,
    playlistTitle,
    owner: req.user._id,
    videos: videoIds.map((video, index) => ({
      video,
      order: index,
      addedAt: new Date(),
      language,
    })),
  });

  res.status(201).json({ success: true, message: playlistWarning || 'Course created', data: { course, playlistWarning } });
});

// ---------- Courses: read ----------
export const getCourse = asyncHandler(async (req, res) => {
  // Load raw first so we keep the video id even when the referenced Video
  // document is missing (populate would replace it with null and lose the id).
  const raw = await Course.findOne({ _id: req.params.id, owner: req.user._id }).lean();
  if (!raw) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const course = await Course.populate(raw, {
    path: 'videos.video',
    select: 'title status durationSeconds thumbnailUrl targetLanguages lessonVideos dubs',
  });

  res.status(200).json({
    success: true,
    data: {
      course: {
        ...course,
        videos: (course.videos || []).map((entry, index) => {
          const rawVideoId = raw.videos?.[index]?.video || null;
          const populated = entry.video && typeof entry.video === 'object' && entry.video._id ? entry.video : null;
          const videoId = populated?._id || rawVideoId || null;
          return {
            videoId: videoId ? String(videoId) : null,
            order: entry.order,
            addedAt: entry.addedAt,
            language: entry.language,
            youtubeVideoId: entry.youtubeVideoId,
            youtubeUrl: entry.youtubeUrl,
            publishedAt: entry.publishedAt,
            resources: Array.isArray(entry.resources) ? entry.resources : [],
            video: populated
              ? {
                  _id: populated._id,
                  title: populated.title,
                  status: populated.status,
                  durationSeconds: populated.durationSeconds,
                  thumbnailUrl: populated.thumbnailUrl,
                  targetLanguages: populated.targetLanguages,
                  lessonVideos: populated.lessonVideos,
                  dubs: populated.dubs,
                }
              : null,
          };
        }),
      },
    },
  });
});

// ---------- Courses: update ----------
export const createCoursePlaylist = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) { const err = new Error('Course not found'); err.statusCode = 404; throw err; }
  const channelId = String(req.body?.channelId || course.channelId || '').trim();
  if (!channelId) { const err = new Error('Select a YouTube channel first'); err.statusCode = 400; throw err; }
  const channel = await findUserChannel(req.user._id, channelId);
  if (!channel) { const err = new Error('Channel not found'); err.statusCode = 404; throw err; }
  const user = await User.findById(req.user._id).select('+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken');
  const accessToken = await getValidYouTubeAccessToken(user, channel.channelId);
  const playlist = await createYouTubePlaylist(accessToken, {
    title: course.title,
    description: String(course.description || '').trim(),
  });
  course.channelId = channel.channelId;
  course.channelTitle = channel.channelTitle || null;
  course.channelLanguage = channel.language || null;
  course.playlistId = playlist.id;
  course.playlistTitle = playlist.title;
  course.youtubePlaylistId = playlist.id;
  course.youtubePlaylistUrl = `https://www.youtube.com/playlist?list=${playlist.id}`;
  await course.save();
  res.status(200).json({ success: true, message: 'Playlist created', data: { course, playlist } });
});

export const updateCourse = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  if (req.body?.title !== undefined) {
    const title = String(req.body.title).trim();
    if (!title) {
      const err = new Error('Course title is required');
      err.statusCode = 400;
      throw err;
    }
    course.title = title;
  }
  if (req.body?.description !== undefined) {
    course.description = String(req.body.description).trim();
  }
  if (req.body?.language !== undefined) {
    course.language = normalizeLanguage(req.body.language);
  }
  if (req.body?.thumbnailUrl !== undefined) {
    course.thumbnailUrl = String(req.body.thumbnailUrl).trim() || null;
  }
  if (req.body?.channelId !== undefined) {
    const channelId = String(req.body.channelId || '').trim() || null;
    if (channelId) {
      const channel = await findUserChannel(req.user._id, channelId);
      if (!channel) {
        const err = new Error('Channel not found');
        err.statusCode = 404;
        throw err;
      }
      course.channelId = channel.channelId;
      course.channelTitle = channel.channelTitle;
      course.channelLanguage = channel.language || null;
      // The playlist belongs to the old channel, so it cannot be kept.
      course.playlistId = null;
      course.playlistTitle = null;
    } else {
      course.channelId = null;
      course.channelTitle = null;
      course.channelLanguage = null;
      course.playlistId = null;
      course.playlistTitle = null;
    }
  }
  if (req.body?.playlistId !== undefined) {
    course.playlistId = String(req.body.playlistId || '').trim() || null;
    course.playlistTitle = String(req.body.playlistTitle || '').trim() || null;
  }

  await course.save();
  res.status(200).json({ success: true, message: 'Course updated', data: { course } });
});

// ---------- Courses: read the real YouTube state ----------
export const getCourseYouTube = asyncHandler(async (req, res) => {
  const state = await getCourseYouTubeStateById(req.params.id, req.user._id);
  res.status(200).json({ success: true, data: { youtube: state } });
});

// ---------- Courses: sync the database with YouTube ----------
export const syncCourseYouTube = asyncHandler(async (req, res) => {
  const result = await applyCourseYouTubeSync({
    courseId: req.params.id,
    userId: req.user._id,
    deleteDuplicates: Boolean(req.body?.deleteDuplicates),
    reorderPlaylist:
      req.body?.reorderPlaylist === undefined
        ? true
        : Boolean(req.body.reorderPlaylist),
  });

  res.status(200).json({
    success: true,
    message: 'Course synced with YouTube',
    data: result,
  });
});

// ---------- Courses: publish ----------
export const publishCourse = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }
  if (!course.videos?.length) {
    const err = new Error('Add at least one lesson before publishing the course');
    err.statusCode = 400;
    throw err;
  }
  if (course.publishing?.status === 'processing') {
    const err = new Error('This course is already being published');
    err.statusCode = 409;
    throw err;
  }

  // The upload runs in the background: a course means uploading every lesson.
  publishCourseToYouTube({
    courseId: course._id,
    userId: req.user._id,
    schedule: req.body?.schedule === undefined ? false : Boolean(req.body.schedule),
    startAt: req.body?.startAt || null,
    gapHours: req.body?.gapHours || null,
    onProgress: async (progress) => {
      const fresh = await Course.findById(course._id);
      if (!fresh) return;
      fresh.publishing = { ...(fresh.publishing?.toObject?.() ?? fresh.publishing ?? {}), progress };
      await fresh.save();
    },
  }).catch(async (error) => {
    console.error('[publishCourse] failed:', error);
    const fresh = await Course.findById(course._id);
    if (!fresh) return;
    fresh.publishing = {
      ...(fresh.publishing?.toObject?.() ?? fresh.publishing ?? {}),
      status: 'failed',
      error: error?.message || 'Publishing failed',
      completedAt: new Date(),
    };
    await fresh.save();
  });

  res.status(202).json({
    success: true,
    message: 'Publishing started',
    data: { courseId: course._id },
  });
});

// ---------- Courses: list the channels and playlists available ----------
export const listCourseDestinations = asyncHandler(async (req, res) => {
  const channels = [];
  const user = await User.findById(req.user._id).select(
    '+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken',
  );

  const push = (container) => {
    for (const channel of container?.channels || []) {
      channels.push({
        channelId: channel.channelId,
        channelTitle: channel.channelTitle,
        language: channel.language || null,
      });
    }
  };
  push(user?.youtube);
  for (const account of user?.youtubeAccounts || []) push(account);

  const unique = [];
  const seen = new Set();
  for (const channel of channels) {
    if (!channel.channelId || seen.has(channel.channelId)) continue;
    seen.add(channel.channelId);
    unique.push(channel);
  }

  let playlists = [];
  try {
    const accessToken = await getValidYouTubeAccessToken(user);
    const { listChannelPlaylists } = await import('../services/coursePublish.service.js');
    playlists = await listChannelPlaylists(accessToken);
  } catch {
    // Playlists are optional: the user may not be connected yet.
    playlists = [];
  }

  res.status(200).json({
    success: true,
    data: { channels: unique, playlists },
  });
});

// ---------- Courses: the playlists of every channel ----------
export const listChannelPlaylists = asyncHandler(async (req, res) => {
  const user = await User.findById(req.user._id).select(
    '+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken',
  );

  // The playlists live on a Google account, so they are fetched once per
  // account and then grouped by the channel they belong to.
  const accounts = [];
  for (const account of user?.youtubeAccounts || []) {
    const channels = (account.channels || []).map((channel) => ({
      channelId: channel.channelId,
      channelTitle: channel.channelTitle,
      language: channel.language || null,
    }));
    if (!channels.length && account.channelId) {
      channels.push({
        channelId: account.channelId,
        channelTitle: account.channelTitle,
        language: account.language || null,
      });
    }
    if (!channels.length) continue;
    accounts.push({ account, channels });
  }
  if (!accounts.length && user?.youtube?.channelId) {
    accounts.push({
      account: user.youtube,
      channels: [
        {
          channelId: user.youtube.channelId,
          channelTitle: user.youtube.channelTitle,
          language: user.youtube.language || null,
        },
      ],
    });
  }

  const playlistsByChannel = new Map();
  for (const { account, channels } of accounts) {
    let playlists = [];
    try {
      const accessToken = await getValidYouTubeAccessToken(user, account.channelId);
      const res2 = await fetch(
        'https://www.googleapis.com/youtube/v3/playlists?part=snippet&mine=true&maxResults=50',
        { headers: { Authorization: `Bearer ${accessToken}` } },
      );
      const data = await res2.json().catch(() => ({}));
      playlists = (data.items || []).map((item) => ({
        id: item.id,
        title: item.snippet?.title || 'Untitled playlist',
        description: item.snippet?.description || '',
        channelId: item.snippet?.channelId || null,
        thumbnailUrl: item.snippet?.thumbnails?.default?.url || null,
      }));
    } catch {
      // This account is not authorized any more.
      playlists = [];
    }

    for (const playlist of playlists) {
      // The API gives the channel of the playlist; fall back to the account
      // when it does not.
      const ownerChannel =
        channels.find((channel) => channel.channelId === playlist.channelId) ||
        channels[0];
      if (!ownerChannel) continue;
      const list = playlistsByChannel.get(ownerChannel.channelId) || [];
      list.push(playlist);
      playlistsByChannel.set(ownerChannel.channelId, list);
    }
  }

  const allChannels = [];
  const seen = new Set();
  for (const { channels } of accounts) {
    for (const channel of channels) {
      if (!channel.channelId || seen.has(channel.channelId)) continue;
      seen.add(channel.channelId);
      allChannels.push({
        ...channel,
        playlists: playlistsByChannel.get(channel.channelId) || [],
      });
    }
  }

  res.status(200).json({
    success: true,
    data: { channels: allChannels },
  });
});

// ---------- Courses: the image of the course ----------
export const uploadCourseThumbnail = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const dataUrl = String(req.body?.thumbnailDataUrl || '').trim();
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) {
    const err = new Error('A valid image data URL is required');
    err.statusCode = 400;
    throw err;
  }

  const buffer = Buffer.from(match[2], 'base64');
  const saved = await saveBufferLocally({
    buffer,
    subdir: 'courses',
    originalName: `course-${course._id}.${match[1].split('/')[1] || 'png'}`,
    mimeType: match[1],
  });

  course.thumbnailUrl = saved.url;
  await course.save();

  res.status(200).json({
    success: true,
    message: 'Course image updated',
    data: { thumbnailUrl: course.thumbnailUrl },
  });
});

// ---------- Courses: delete ----------
export const deleteCourse = asyncHandler(async (req, res) => {
  const course = await Course.findOneAndDelete({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }
  res.status(200).json({ success: true, message: 'Course deleted' });
});

// ---------- Courses: add videos ----------
export const addCourseVideos = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const videoIds = await ownedVideoIds(req.user._id, req.body?.videoIds);
  const existing = new Set((course.videos || []).map((entry) => String(entry.video)));

  let order = course.videos?.length || 0;
  for (const video of videoIds) {
    if (existing.has(String(video))) continue;
    course.videos.push({ video, order: order++, addedAt: new Date() });
  }

  await course.save();
  res.status(200).json({
    success: true,
    message: 'Videos added to the course',
    data: { course: withSummary(course.toObject()) },
  });
});

// ---------- Courses: remove a video ----------
export const removeCourseVideo = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const videoId = String(req.params.videoId || '').trim();
  const orderParam = req.query?.order ?? req.body?.order;
  const order = orderParam !== undefined && orderParam !== null && orderParam !== ''
    ? Number(orderParam)
    : null;

  const before = (course.videos || []).length;
  if (videoId && videoId !== 'null' && videoId !== 'undefined' && videoId !== 'entry') {
    course.videos = (course.videos || []).filter(
      (entry) => String(entry.video || '') !== videoId,
    );
  } else if (Number.isFinite(order)) {
    // Remove by position/order when the entry has no video reference (e.g. a
    // missing/orphan lesson slot). Match by stored order, else by array index.
    const idxByOrder = (course.videos || []).findIndex((e) => Number(e.order) === order);
    const idx = idxByOrder >= 0 ? idxByOrder : order;
    if (idx >= 0 && idx < course.videos.length) {
      course.videos.splice(idx, 1);
    }
  } else {
    const err = new Error('A video id or lesson order is required to remove this lesson.');
    err.statusCode = 400;
    throw err;
  }

  if ((course.videos || []).length === before) {
    // Nothing matched — still normalize order and report clearly.
  }

  course.videos.forEach((entry, index) => {
    entry.order = index;
  });

  await course.save();
  res.status(200).json({
    success: true,
    message: (course.videos || []).length === before
      ? 'Lesson not found in the course (order refreshed).'
      : 'Lesson removed from the course.',
    data: { course: withSummary(course.toObject()) },
  });
});

// ---------- Courses: reorder ----------
export const reorderCourseVideos = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }

  const order = Array.isArray(req.body?.videoIds) ? req.body.videoIds : [];
  const byId = new Map((course.videos || []).map((entry) => [String(entry.video), entry]));
  const reordered = [];

  for (const videoId of order) {
    const entry = byId.get(String(videoId));
    if (!entry) continue;
    entry.order = reordered.length;
    reordered.push(entry);
    byId.delete(String(videoId));
  }
  // Keep the videos the user did not mention.
  for (const entry of byId.values()) {
    entry.order = reordered.length;
    reordered.push(entry);
  }

  course.videos = reordered;
  await course.save();
  res.status(200).json({
    success: true,
    message: 'Course order updated',
    data: { course: withSummary(course.toObject()) },
  });
});

const compilationYouTubeFields = '+youtube.accessToken +youtube.refreshToken +youtubeAccounts.accessToken +youtubeAccounts.refreshToken';

const buildCompilationChaptersText = (chapters = []) =>
  (chapters || [])
    .filter((c) => c?.title)
    .map((c) => `${c.time || '00:00'} ${String(c.title).trim()}`)
    .join('\n');

const buildCompilationDefaultMetadata = (compilation, course) => {
  const chapters = Array.isArray(compilation?.chapters) ? compilation.chapters : [];
  const chaptersText = buildCompilationChaptersText(chapters);
  const lessonTitles = (compilation?.items || []).map((i) => i.title).filter(Boolean);
  const title = String(compilation?.title || course?.title || 'Course Compilation').slice(0, 100);
  const playlistUrl = course?.youtubePlaylistUrl || (course?.playlistId ? `https://www.youtube.com/playlist?list=${course.playlistId}` : '');
  const channelUrl = course?.channelId ? `https://www.youtube.com/channel/${course.channelId}` : '';

  // Collect lesson resources for merged lessons.
  const courseVideos = Array.isArray(course?.videos) ? course.videos : [];
  const resourceLines = [];
  for (const item of (compilation?.items || [])) {
    const vid = String(item?.videoId?._id || item?.videoId || item?.video || '');
    const match = courseVideos.find((v) => String(v?.video?._id || v?.video || v?.videoId || '') === vid);
    const resources = Array.isArray(match?.resources) ? match.resources : [];
    for (const r of resources) {
      if (r?.url) resourceLines.push(`- ${item?.title || 'Lesson'}: ${r.title || 'Resource'} — ${r.url}`);
    }
  }
  const summary = `?? ?? ??? ??????? ????? ?????? ???? ??????? ?? ???? "${course?.title || ''}" ?? ????? ???? ???? ?????? ???????? ???????? ???? ?????.`;

  const tags = [
    course?.title,
    compilation?.language,
    'course',
    'compilation',
    '????',
    '???',
    ...(lessonTitles.slice(0, 8) || []),
  ].filter(Boolean).map((t) => String(t || '').trim()).filter(Boolean);

  const hashtags = Array.from(new Set(tags
    .slice(0, 10)
    .map((t) => '#' + String(t).trim().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}_-]/gu, ''))
    .filter((t) => t.length > 2)))
    .join(' ');

  const descriptionParts = [
    summary,
    '',
    chaptersText ? '⏱️ الفصول / Chapters:' : null,
    chaptersText || null,
    '',
    lessonTitles.length ? '📚 الدروس المدمجة في هذا الفيديو:' : null,
    ...lessonTitles.map((t, i) => `- ${i + 1}. ${t}`),
    '',
    resourceLines.length ? '🔗 ملفات/مصادر الدروس:' : null,
    ...resourceLines,
    resourceLines.length ? '' : null,
    channelUrl ? `🔔 اشترك في القناة لمتابعة باقي الدروس: ${channelUrl}` : '🔔 اشترك في القناة لمتابعة باقي الدروس.',
    playlistUrl ? `▶️ شاهد قائمة تشغيل الكورس كاملة هنا: ${playlistUrl}` : null,
    '',
    hashtags || null,
  ].filter((v) => v !== null && v !== undefined);

  return {
    title,
    description: descriptionParts.join('\n').slice(0, 5000),
    tags,
    chapters,
  };
};

export const listCompilations = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id }).select('_id');
  if (!course) {
    const err = new Error('Course not found');
    err.statusCode = 404;
    throw err;
  }
  const items = await listCourseCompilations({ courseId: course._id, ownerId: req.user._id });
  res.status(200).json({ success: true, data: { items } });
});

export const createCompilation = asyncHandler(async (req, res) => {
  const lessonVideoIds = Array.isArray(req.body?.lessonVideoIds) ? req.body.lessonVideoIds : [];
  const language = String(req.body?.language || '').trim() || 'ar';
  const voice = String(req.body?.voice || '').trim() || null;
  const title = String(req.body?.title || '').trim() || null;

  const compilation = await createCourseCompilation({
    courseId: req.params.id,
    ownerId: req.user._id,
    lessonVideoIds,
    language,
    voice,
    title,
  });

  runCourseCompilation({ compilationId: compilation._id }).catch((error) => {
    console.error('[createCompilation] background failed:', error);
  });

  const fresh = await CourseCompilation.findById(compilation._id).lean();
  res.status(202).json({ success: true, message: 'Compilation started', data: { compilation: fresh } });
});

export const getCompilation = asyncHandler(async (req, res) => {
  const compilation = await getCourseCompilation({
    courseId: req.params.id,
    compilationId: req.params.compilationId,
    ownerId: req.user._id,
  });
  if (!compilation) {
    const err = new Error('Compilation not found');
    err.statusCode = 404;
    throw err;
  }
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id }).lean();
  const defaults = buildCompilationDefaultMetadata(compilation, course);
  res.status(200).json({ success: true, data: { compilation, publishDefaults: defaults } });
});

export const cancelCompilation = asyncHandler(async (req, res) => {
  const compilation = await CourseCompilation.findOne({ _id: req.params.compilationId, course: req.params.id, owner: req.user._id });
  if (!compilation) { const err = new Error('Compilation not found'); err.statusCode = 404; throw err; }
  if (!['merging', 'dubbing'].includes(compilation.status)) {
    const err = new Error('Compilation is not running');
    err.statusCode = 400;
    throw err;
  }
  compilation.cancelRequestedAt = new Date();
  compilation.status = 'cancelled';
  compilation.error = null;
  await compilation.save();
  res.status(200).json({ success: true, message: 'Compilation cancelled', data: { compilation } });
});

export const deleteCompilation = asyncHandler(async (req, res) => {
  const compilation = await CourseCompilation.findOne({ _id: req.params.compilationId, course: req.params.id, owner: req.user._id });
  if (!compilation) { const err = new Error('Compilation not found'); err.statusCode = 404; throw err; }
  if (['merging', 'dubbing'].includes(compilation.status)) {
    const err = new Error('Cannot delete a compilation while it is running');
    err.statusCode = 409;
    throw err;
  }
  await compilation.deleteOne();
  res.status(200).json({ success: true, message: 'Compilation deleted' });
});

export const rerunCompilation = asyncHandler(async (req, res) => {
  const compilation = await CourseCompilation.findOne({ _id: req.params.compilationId, course: req.params.id, owner: req.user._id });
  if (!compilation) { const err = new Error('Compilation not found'); err.statusCode = 404; throw err; }
  if (['merging', 'dubbing'].includes(compilation.status)) {
    const err = new Error('Compilation is already running');
    err.statusCode = 409;
    throw err;
  }
  compilation.status = 'merging';
  compilation.progress = 2;
  compilation.error = null;
  compilation.cancelRequestedAt = null;
  compilation.startedAt = new Date();
  compilation.completedAt = null;
  compilation.outputUrl = null;
  compilation.outputStoragePath = null;
  compilation.outputStorageProvider = 'local';
  compilation.subtitlesUrl = null;
  compilation.segments = [];
  compilation.mergedSourceUrl = null;
  compilation.mergedSourceStoragePath = null;
  compilation.mergedSourceStorageProvider = 'local';
  compilation.youtubeVideoId = compilation.youtubeVideoId || null; // keep published link? better keep
  // Keep YouTube publish fields as-is; rerun only regenerates media.
  await compilation.save();

  runCourseCompilation({ compilationId: compilation._id }).catch((error) => {
    console.error('[rerunCompilation] background failed:', error);
  });

  res.status(202).json({ success: true, message: 'Compilation rerun started', data: { compilation: compilation.toObject() } });
});

export const improveCompilationSeo = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id }).lean();
  if (!course) { const err = new Error('Course not found'); err.statusCode = 404; throw err; }
  const compilation = await CourseCompilation.findOne({ _id: req.params.compilationId, course: req.params.id, owner: req.user._id }).lean();
  if (!compilation) { const err = new Error('Compilation not found'); err.statusCode = 404; throw err; }
  const defaults = buildCompilationDefaultMetadata(compilation, course);
  const playlistUrl = course?.youtubePlaylistUrl || (course?.playlistId ? `https://www.youtube.com/playlist?list=${course.playlistId}` : '');

  const seo = await generateCompilationSeoPackage({
    courseTitle: course.title || '',
    channelName: course.channelTitle || req.user?.name || '',
    playlistUrl,
    chapters: defaults.chapters || [],
    language: compilation.language || 'ar',
    currentTitle: String(req.body?.title || defaults.title || ''),
    currentDescription: String(req.body?.description || defaults.description || ''),
    currentTags: Array.isArray(req.body?.tags) ? req.body.tags : defaults.tags || [],
  });

  // Ensure chapters block and CTA/playlist stay present.
  const chaptersText = buildCompilationChaptersText(defaults.chapters || []);
  let description = String(seo.description || defaults.description || '').trim();
  if (chaptersText && !description.includes(chaptersText.split('\n')[0])) {
    description = `${description}\n\n?????? / Chapters:\n${chaptersText}`.trim();
  }
  if (playlistUrl && !description.includes(playlistUrl)) {
    description = `${description}\n\n???? ????? ????? ?????? ????? ???: ${playlistUrl}`.trim();
  }
  const channelUrl = course?.channelId ? `https://www.youtube.com/channel/${course.channelId}` : '';
  if (channelUrl && !description.includes(channelUrl)) {
    description = `${description}\n????? ?? ?????? ??????? ???? ??????: ${channelUrl}`.trim();
  }

  res.status(200).json({
    success: true,
    data: {
      improved: {
        title: String(seo.title || defaults.title || '').trim(),
        description: description.slice(0, 5000),
        tags: Array.isArray(seo.tags) && seo.tags.length ? seo.tags : defaults.tags,
        thumbnailPrompt: seo.thumbnailPrompt || '',
      },
    },
  });
});

export const addCourseLessonResource = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) { const err = new Error('Course not found'); err.statusCode = 404; throw err; }
  const videoId = String(req.params.videoId || '');
  const entry = (course.videos || []).find((v) => String(v.video?._id || v.video) === videoId);
  if (!entry) { const err = new Error('Lesson not found in this course'); err.statusCode = 404; throw err; }

  const kind = String(req.body?.kind || 'link').trim() === 'file' ? 'file' : 'link';
  const title = String(req.body?.title || '').trim().slice(0, 200);
  let url = String(req.body?.url || '').trim();
  let provider = String(req.body?.provider || (kind === 'link' ? 'external' : 'local')).trim();
  let mimeType = req.body?.mimeType ? String(req.body.mimeType) : null;
  let sizeBytes = req.body?.sizeBytes ? Number(req.body.sizeBytes) : null;

  const dataUrl = String(req.body?.fileDataUrl || '').trim();
  if (kind === 'file' && dataUrl) {
    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) { const err = new Error('A valid file data URL is required'); err.statusCode = 400; throw err; }
    const buffer = Buffer.from(match[2], 'base64');
    const safeName = String(req.body?.fileName || 'resource').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'resource';
    const saved = await saveBufferLocally({
      buffer,
      subdir: 'courses/resources',
      originalName: safeName,
      mimeType: match[1],
    });
    url = saved.url;
    provider = 'local';
    mimeType = match[1];
    sizeBytes = buffer.length;
  }

  if (!url) { const err = new Error('Resource URL is required'); err.statusCode = 400; throw err; }

  entry.resources = Array.isArray(entry.resources) ? entry.resources : [];
  entry.resources.push({ title: title || (kind === 'file' ? 'File' : 'Link'), url, kind, provider, mimeType, sizeBytes, createdAt: new Date() });
  await course.save();

  res.status(201).json({ success: true, message: 'Resource added', data: { resources: entry.resources } });
});

export const deleteCourseLessonResource = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) { const err = new Error('Course not found'); err.statusCode = 404; throw err; }
  const videoId = String(req.params.videoId || '');
  const entry = (course.videos || []).find((v) => String(v.video?._id || v.video) === videoId);
  if (!entry) { const err = new Error('Lesson not found in this course'); err.statusCode = 404; throw err; }
  const idx = Number(req.params.resourceIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx >= (entry.resources || []).length) {
    const err = new Error('Resource not found'); err.statusCode = 404; throw err;
  }
  entry.resources.splice(idx, 1);
  await course.save();
  res.status(200).json({ success: true, message: 'Resource removed', data: { resources: entry.resources } });
});

export const uploadCompilationThumbnail = asyncHandler(async (req, res) => {
  const compilation = await CourseCompilation.findOne({ _id: req.params.compilationId, course: req.params.id, owner: req.user._id });
  if (!compilation) { const err = new Error('Compilation not found'); err.statusCode = 404; throw err; }
  const dataUrl = String(req.body?.thumbnailDataUrl || '').trim();
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/);
  if (!match) { const err = new Error('A valid image data URL is required'); err.statusCode = 400; throw err; }
  const buffer = Buffer.from(match[2], 'base64');
  const saved = await saveBufferLocally({
    buffer,
    subdir: 'thumbnails',
    originalName: `compilation-${compilation._id}.${match[1].split('/')[1] || 'png'}`,
    mimeType: match[1],
  });
  // store on compilation? no field, return URL
  res.status(200).json({ success: true, data: { thumbnailUrl: saved.url } });
});

export const publishCompilation = asyncHandler(async (req, res) => {
  const course = await Course.findOne({ _id: req.params.id, owner: req.user._id });
  if (!course) { const err = new Error('Course not found'); err.statusCode = 404; throw err; }
  const compilation = await CourseCompilation.findOne({ _id: req.params.compilationId, course: course._id, owner: req.user._id });
  if (!compilation) { const err = new Error('Compilation not found'); err.statusCode = 404; throw err; }
  if (compilation.status !== 'completed' || !compilation.outputUrl) {
    const err = new Error('Compilation is not ready for publishing yet');
    err.statusCode = 400;
    throw err;
  }

  const user = await User.findById(req.user._id).select(compilationYouTubeFields);
  const channelId = String(req.body?.channelId || course.channelId || '').trim() || null;
  const playlistId = String(req.body?.playlistId || course.playlistId || course.youtubePlaylistId || '').trim() || null;
  const accessToken = await getValidYouTubeAccessToken(user, channelId);

  const defaults = buildCompilationDefaultMetadata(compilation.toObject(), course.toObject());
  const title = String(req.body?.title || defaults.title || '').replace(/[<>]/g, '').slice(0, 100).trim();
  const description = buildPublishDescription({
    description: String(req.body?.description || defaults.description || ''),
    playlistId,
    channelId,
    courseTitle: course.title,
  });
  const tags = Array.isArray(req.body?.tags)
    ? req.body.tags.map((t) => String(t || '').trim()).filter(Boolean).slice(0, 30)
    : defaults.tags.slice(0, 30);
  const visibility = String(req.body?.visibility || 'private').trim() || 'private';
  const categoryId = String(req.body?.categoryId || '27').trim() || '27';
  const videoLanguage = String(req.body?.videoLanguage || compilation.language || 'ar').trim();

  const metadata = {
    title,
    description,
    tags,
    categoryId,
    visibility,
    mimeType: 'video/mp4',
    videoLanguage,
    madeForKids: Boolean(req.body?.madeForKids),
  };

  let youtubeVideoId = compilation.youtubeVideoId;
  const updateOnly = Boolean(req.body?.updateOnly) && youtubeVideoId;
  if (updateOnly) {
    await updateYouTubeVideo(accessToken, youtubeVideoId, metadata);
  } else {
    const mediaRes = await fetch(compilation.outputUrl);
    if (!mediaRes.ok) {
      const err = new Error(`Failed to download compilation media (${mediaRes.status})`);
      err.statusCode = 502;
      throw err;
    }
    const mediaBuffer = Buffer.from(await mediaRes.arrayBuffer());
    const uploaded = await publishYouTubeVideo(accessToken, metadata, mediaBuffer);
    youtubeVideoId = uploaded.id;
  }

  let playlistItemId = compilation.youtubePlaylistItemId || null;
  if (playlistId && youtubeVideoId) {
    try {
      if (!playlistItemId) {
        const added = await addVideoToPlaylist(accessToken, playlistId, youtubeVideoId);
        playlistItemId = added?.id || null;
      }
    } catch (error) {
      console.warn('[publishCompilation] playlist add failed:', error?.message);
    }
  }

  const thumbnailUrl = String(req.body?.thumbnailUrl || '').trim();
  if (thumbnailUrl && youtubeVideoId) {
    try {
      const tRes = await fetch(thumbnailUrl);
      if (tRes.ok) {
        const buf = Buffer.from(await tRes.arrayBuffer());
        const contentType = tRes.headers.get('content-type') || 'image/jpeg';
        await setYouTubeThumbnail(accessToken, youtubeVideoId, buf, contentType);
      }
    } catch (error) {
      console.warn('[publishCompilation] thumbnail failed:', error?.message);
    }
  }

  compilation.youtubeVideoId = youtubeVideoId;
  compilation.youtubeUrl = youtubeVideoId ? `https://www.youtube.com/watch?v=${youtubeVideoId}` : compilation.youtubeUrl;
  compilation.youtubePublishedAt = compilation.youtubePublishedAt || new Date();
  compilation.youtubePlaylistId = playlistId || compilation.youtubePlaylistId;
  compilation.youtubePlaylistItemId = playlistItemId;
  compilation.youtubeVisibility = visibility;
  compilation.youtubeTitle = title;
  compilation.youtubeDescription = description;
  compilation.youtubeTags = tags;
  await compilation.save();

  res.status(200).json({
    success: true,
    message: updateOnly ? 'Compilation metadata updated on YouTube' : 'Compilation published on YouTube',
    data: { compilation: compilation.toObject(), youtubeUrl: compilation.youtubeUrl },
  });
});
