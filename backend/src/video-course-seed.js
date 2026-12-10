import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { enrolClassMember } from "./class-enrolment.js";
import { validateLessonContent } from "./lesson-content.js";

const BACKEND_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VIDEO_COURSE_MANIFEST = path.join(BACKEND_DIR, "video-course-manifest.json");
export const VIDEO_ASSETS_DIR = path.join(BACKEND_DIR, "content", "video-assets");

const OBJECTIVE = "Follow the computer skill in the video and practise it.";
const QUIZ = [{
  question: "What is a good way to learn the skill shown in this lesson?",
  options: ["Watch the steps and practise them.", "Skip the steps.", "Switch off the computer before finishing."],
  correctAnswerIndex: 0,
  explanation: "Practising the steps helps you use the computer skill yourself.",
}];

function seconds(timestamp) {
  const match = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/.exec(timestamp);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) + Number(match[4]) / 1000;
}

export function parseSubtitleSections(srt) {
  const cues = [];
  for (const block of srt.replace(/^\uFEFF/, "").replace(/\r/g, "").split(/\n\s*\n/)) {
    const lines = block.split("\n").map((line) => line.trim()).filter(Boolean);
    const timingIndex = lines.findIndex((line) => line.includes("-->"));
    if (timingIndex < 0) continue;
    const timing = /^(\S+)\s+-->\s+(\S+)/.exec(lines[timingIndex]);
    if (!timing) continue;
    const start = seconds(timing[1]);
    const end = seconds(timing[2]);
    const text = lines.slice(timingIndex + 1).join(" ").replace(/<[^>]*>/g, "").trim();
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && text) cues.push({ start, end, text });
  }
  if (!cues.length) throw new Error("Subtitle file has no timed captions.");

  const groups = [];
  let group = null;
  for (const cue of cues) {
    if (!group || cue.start - group.firstStart >= 60 || group.textLength > 1800) {
      group = { firstStart: cue.start, startTime: cue.start, endTime: cue.end, textLength: 0, lines: [] };
      groups.push(group);
    }
    group.endTime = Math.max(group.endTime, cue.end);
    group.textLength += cue.text.length;
    group.lines.push(cue.text);
  }
  let previousEnd = 0;
  return groups.map((item, index) => {
    const startTime = Math.max(item.startTime, previousEnd);
    const endTime = Math.max(item.endTime, startTime + 0.1);
    previousEnd = endTime;
    return {
      heading: `Section ${index + 1}`,
      content: item.lines.join(" "),
      startTime,
      endTime,
    };
  });
}

async function buildLessonLanguages(entry) {
  const content = {};
  for (const file of entry.files) {
    const srtPath = path.join(VIDEO_ASSETS_DIR, entry.folder, file.sourceLanguageFolder, "subtitles.srt");
    const sections = parseSubtitleSections(await fs.readFile(srtPath, "utf8"));
    const value = {
      title: entry.title,
      objectives: [OBJECTIVE],
      sections,
      keyPoints: [OBJECTIVE],
      quiz: structuredClone(QUIZ),
    };
    const error = validateLessonContent(value);
    if (error) throw new Error(`${entry.key} (${file.language}): ${error}`);
    content[file.language] = value;
  }
  if (!content.en) throw new Error(`${entry.key} is missing its English video and subtitles.`);
  return content;
}

async function ensureModule(pool, courseId, title) {
  const found = await pool.query("SELECT id FROM modules WHERE course_id=$1 AND title=$2", [courseId, title]);
  if (found.rows[0]) return found.rows[0].id;
  const inserted = await pool.query(`
    INSERT INTO modules (course_id,title,position)
    VALUES ($1,$2,(SELECT COALESCE(max(position),-1)+1 FROM modules WHERE course_id=$1))
    RETURNING id
  `, [courseId, title]);
  return inserted.rows[0].id;
}

async function findExistingLesson(pool, contentKey) {
  const result = await pool.query(`
    SELECT l.id,l.status,l.published_lesson_version_id
    FROM lessons l
    JOIN lesson_versions lv ON lv.lesson_id=l.id
    WHERE lv.provenance_json->>'contentKey'=$1
    ORDER BY lv.version DESC LIMIT 1
  `, [contentKey]);
  return result.rows[0] || null;
}

async function attachVideos(pool, lessonId, files) {
  for (const file of files) {
    await pool.query(`
      INSERT INTO lesson_media
        (lesson_id,media_type,storage_key,content_type,role,language,approved_at)
      VALUES ($1,'video',$2,'video/mp4','video',$3,now())
      ON CONFLICT (lesson_id,storage_key) DO UPDATE SET
        media_type='video',content_type='video/mp4',role='video',language=EXCLUDED.language,
        approved_at=COALESCE(lesson_media.approved_at,EXCLUDED.approved_at)
    `, [lessonId, file.storageKey, file.language]);
  }
}

async function publishForLearner(pool, lessonId) {
  const version = await pool.query(
    "SELECT id,content_json,status FROM lesson_versions WHERE lesson_id=$1 ORDER BY version DESC LIMIT 1",
    [lessonId],
  );
  if (!version.rows[0]) return false;
  const row = version.rows[0];
  if (row.status === "published") return false;
  const versionId = row.id;
  await pool.query(`
    UPDATE lesson_versions
    SET editorial_status='approved',status='published',published_at=now(),
        english_approved_at=COALESCE(english_approved_at,now()),
        luganda_approved_at=COALESCE(luganda_approved_at,now())
    WHERE id=$1
  `, [versionId]);
  await pool.query(`
    UPDATE lessons
    SET status='published',editorial_status='published',published_lesson_version_id=$2,updated_at=now()
    WHERE id=$1
  `, [lessonId, versionId]);
  await pool.query(`
    INSERT INTO publication_records (lesson_version_id)
    SELECT $1 WHERE NOT EXISTS (
      SELECT 1 FROM publication_records WHERE lesson_version_id=$1 AND revoked_at IS NULL
    )
  `, [versionId]);
  return true;
}

async function ensureDemoFoundationsClasses(pool, courseId) {
  const demoOrgs = await pool.query("SELECT id,slug FROM organisations WHERE slug LIKE 'demo-%' AND status='active'");
  let classesCreated = 0;
  for (const organisation of demoOrgs.rows) {
    const existing = await pool.query(`
      SELECT id,organisation_id,course_id FROM classes
      WHERE organisation_id=$1 AND title='Digital Foundations demo class'
    `, [organisation.id]);
    let classRow = existing.rows[0];
    if (!classRow) {
      const instructor = await pool.query(`
        SELECT om.user_id FROM organisation_memberships om
        JOIN roles r ON r.id=om.role_id
        WHERE om.organisation_id=$1 AND om.status='active' AND r.name='instructor'
        ORDER BY om.created_at LIMIT 1
      `, [organisation.id]);
      const created = await pool.query(`
        INSERT INTO classes (organisation_id,title,description,created_by,course_id)
        VALUES ($1,'Digital Foundations demo class','Explore the computer fundamentals video lessons.', $2, $3)
        RETURNING id,organisation_id,course_id
      `, [organisation.id, instructor.rows[0]?.user_id || null, courseId]);
      classRow = created.rows[0];
      classesCreated++;
    }
    const learners = await pool.query(`
      SELECT u.id,u.email FROM users u
      JOIN organisation_memberships om ON om.user_id=u.id AND om.organisation_id=$1 AND om.status='active'
      JOIN roles r ON r.id=om.role_id AND r.name='learner'
      WHERE u.status='active'
    `, [organisation.id]);
    for (const learner of learners.rows) {
      await pool.query(`
        INSERT INTO class_members (class_id,email,learner_id,status,joined_at)
        VALUES ($1,$2,$3,'active',now())
        ON CONFLICT (class_id,email) DO UPDATE SET learner_id=EXCLUDED.learner_id,status='active'
      `, [classRow.id, learner.email, learner.id]);
      await enrolClassMember(pool, classRow, learner.id);
    }
  }
  return classesCreated;
}

export async function seedVideoLessons(db, { manifestPath = VIDEO_COURSE_MANIFEST } = {}) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  const course = await db.pool.query(
    "SELECT id FROM courses WHERE ownership_type='platform' AND lower(title)=lower($1)",
    [manifest.course],
  );
  if (!course.rows[0]) throw new Error(`Platform course ${manifest.course} was not found.`);
  const courseId = course.rows[0].id;
  const moduleId = await ensureModule(db.pool, courseId, manifest.module);
  const counts = { lessons: 0, videos: 0, published: 0, demoClasses: 0 };

  for (const entry of manifest.lessons) {
    let lesson = await findExistingLesson(db.pool, entry.key);
    if (!lesson) {
      const content = await buildLessonLanguages(entry);
      const created = await db.createTextLesson({
        moduleId,
        title: entry.title,
        description: entry.description,
        content,
        editorialStatus: "approved",
        provenance: { source: "platform_r2_video_content", contentKey: entry.key },
      });
      lesson = { id: created.id, status: created.status, published_lesson_version_id: null };
      counts.lessons++;
    }
    await attachVideos(db.pool, lesson.id, entry.files);
    counts.videos += entry.files.length;
    if (await publishForLearner(db.pool, lesson.id)) counts.published++;
  }
  counts.demoClasses = await ensureDemoFoundationsClasses(db.pool, courseId);
  return counts;
}
