import { Router } from 'express';
import { asyncHandler } from '../utils/asyncHandler.js';
import { protect } from '../middleware/auth.middleware.js';
import * as course from '../controllers/course.controller.js';

const router = Router();

router.use(protect);

router.get('/', course.listCourses);
router.post('/', course.createCourse);
router.get('/destinations', course.listCourseDestinations);
router.get('/channels', course.listChannelPlaylists);
router.get('/:id', course.getCourse);
router.get('/:id/youtube', course.getCourseYouTube);
router.post('/:id/youtube/sync', course.syncCourseYouTube);
router.patch('/:id', course.updateCourse);
router.post('/:id/playlist', course.createCoursePlaylist);
router.delete('/:id', course.deleteCourse);
router.post('/:id/thumbnail', course.uploadCourseThumbnail);
router.post('/:id/publish', course.publishCourse);
router.get('/:id/compilations', course.listCompilations);
router.post('/:id/compilations', course.createCompilation);
router.get('/:id/compilations/:compilationId', course.getCompilation);
router.post('/:id/compilations/:compilationId/improve-seo', course.improveCompilationSeo);
router.post('/:id/compilations/:compilationId/rerun', course.rerunCompilation);
router.post('/:id/compilations/:compilationId/cancel', course.cancelCompilation);
router.post('/:id/compilations/:compilationId/thumbnail', course.uploadCompilationThumbnail);
router.post('/:id/compilations/:compilationId/publish', course.publishCompilation);
router.delete('/:id/compilations/:compilationId', course.deleteCompilation);
router.post('/:id/videos', course.addCourseVideos);
router.delete('/:id/videos/:videoId', course.removeCourseVideo);
router.put('/:id/videos/order', course.reorderCourseVideos);

router.post('/:id/videos/:videoId/resources', course.addCourseLessonResource);
router.delete('/:id/videos/:videoId/resources/:resourceIndex', course.deleteCourseLessonResource);

export default router;
