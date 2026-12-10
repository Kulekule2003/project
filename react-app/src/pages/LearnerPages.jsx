import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import PageFontLoader from "../components/PageFontLoader.jsx";
import { LearnerHeader } from "../components/SiteHeaders.jsx";
import { LocalizedContent } from "../context/LanguageContext.jsx";
import learnerStyles from "../styles/legacy/pages/learner.css?inline";
import { apiRequest, formatDate } from "../lib/api.js";
import { SKILL_STATUS_LABELS, evidenceLabel } from "../lib/skills.js";
import { LESSON_LANGUAGES, lessonLanguageName } from "../lib/lesson-languages.js";
import { UI_LANGUAGES, uiLanguageByCode } from "../i18n/languages.js";
import {
  getOfflineLesson,
  ensureOfflineOwner,
  queueOfflineChange,
  saveOfflineLesson,
  synchronisePendingChanges,
} from "../offline.js";

function LearnerLayout({ currentPath, children }) {
  return (
    <LocalizedContent page={currentPath}>
      <>
        <style>{learnerStyles}</style>
        <PageFontLoader includeCaveat />
        <LearnerHeader currentPath={currentPath} />
        {children}
      </>
    </LocalizedContent>
  );
}

function SummaryItem({ title, value, tone, icon }) {
  const toneClass = {
    purple: "summary-purple",
    yellow: "summary-yellow",
    orange: "summary-orange",
    blue: "summary-blue",
  }[tone];

  return (
    <article className={`summary-card ${toneClass}`}>
      <div className="learner-icon">
        <i className={`fas ${icon}`} aria-hidden="true" />
      </div>
      <p>{title}</p>
      <h2>{value}</h2>
    </article>
  );
}

function PublishedLessons() {
  const [lessons, setLessons] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    let active = true;
    apiRequest("/api/learner/lessons")
      .then((payload) => {
        if (!Array.isArray(payload.lessons)) {
          throw new Error("The lessons response was invalid.");
        }
        if (active) setLessons(payload.lessons);
      })
      .catch((requestError) => {
        if (!active) return;
        if (requestError.status === 401) setSignedOut(true);
        else setError(requestError.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, []);

  return (
    <section className="section">
      <div className="section-title">
        <span className="eyebrow">From your instructor</span>
        <h2>Lessons for your classes</h2>
      </div>
      {loading && <p role="status">Loading your lessons...</p>}
      {error && <p role="alert">{error}</p>}
      {signedOut && (
        <p>
          <Link to="/pages/auth/login.html">Sign in</Link> to see the lessons your instructor has shared with you.
        </p>
      )}
      {!loading && !error && !signedOut && lessons.length === 0 && (
        <p>Your instructor has not shared any lessons with your class yet.</p>
      )}
      {!loading && !error && lessons.length > 0 && (
        <div className="learner-grid">
          {lessons.map((lesson) => (
            <article className="card lesson-card" key={lesson.id}>
              <span className="tag">
                {lesson.classes?.map((item) => item.title).join(", ") || "Assigned lesson"}
              </span>
              <h3>{lesson.title}</h3>
              <p>{lesson.description || "Watch the lesson and study its learning materials."}</p>
              <p className="lesson-score">
                {lesson.bestScore
                  ? `Best quiz score: ${lesson.bestScore.percentage}% (${lesson.bestScore.attempts} attempt${lesson.bestScore.attempts === 1 ? "" : "s"})`
                  : "Quiz not taken yet"}
              </p>
              <Link
                className="btn btn-primary"
                to={`/pages/learner/lesson.html?id=${encodeURIComponent(lesson.id)}`}
              >
                Open lesson
              </Link>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

export function DashboardPage({ currentPath }) {
  const [dashboard, setDashboard] = useState(null);
  const [profile, setProfile] = useState(null);

  useEffect(() => {
    let active = true;
    fetch("/api/v1/learner/dashboard", { credentials: "include" })
      .then((response) => response.ok ? response.json() : null)
      .then((payload) => {
        if (active && payload) setDashboard(payload);
      })
      .catch(() => {});
    fetch("/api/v1/users/me", { credentials: "include" })
      .then((response) => response.ok ? response.json() : null)
      .then((payload) => {
        if (active && payload) setProfile(payload);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="learner-top">
          <div>
            <span className="eyebrow">Learner space</span>
            <h1>
              Hello, <span className="text-purple">{profile?.name || "Learner"}!</span>
            </h1>
            <p>Ready to continue your digital-skills journey?</p>
          </div>
        </div>

        <section className="summary-grid">
          <SummaryItem title="Courses in progress" value={dashboard?.courses?.filter((course) => course.status !== "completed").length ?? 0} tone="purple" icon="fa-book" />
          <SummaryItem title="Lessons completed" value={dashboard?.lessonsCompleted ?? 0} tone="yellow" icon="fa-list-check" />
          <SummaryItem title="Recent activities" value={dashboard?.recentActivity?.length ?? 0} tone="orange" icon="fa-fire" />
          <SummaryItem title="Certificates earned" value={dashboard?.certificatesEarned ?? 0} tone="blue" icon="fa-certificate" />
        </section>

        <PublishedLessons />

        <section className="section">
          <div className="continue-card">
            <div>
              <span className="eyebrow">Continue learning</span>
              <h2>{dashboard?.courses?.find((course) => course.status !== "completed")?.title || "No active course"}</h2>
              <p>Server-synchronised enrolled course</p>
              <div className="progress" aria-label="Course progress">
                <div className="progress-value" style={{ width: `${dashboard?.courses?.find((course) => course.status !== "completed")?.progress || 0}%` }} />
              </div>
              <p>{dashboard?.courses?.find((course) => course.status !== "completed")?.progress || 0}% complete</p>
              <Link className="btn btn-primary" to="/pages/learner/my-learning.html">
                Continue learning
              </Link>
            </div>
            <div className="continue-art" aria-hidden="true" />
          </div>
        </section>

        <section className="section">
          <div className="section-title">
            <span className="eyebrow">Recommended next</span>
            <h2>Lessons for you</h2>
          </div>
          <div className="learner-grid">
            {(dashboard?.recommendedLessons || []).map((lesson) => (
              <article className="card lesson-card card-blue" key={lesson.id}>
                <h3>{lesson.title}</h3>
                <p>{lesson.description || "Continue with this published lesson."}</p>
                <Link className="btn btn-secondary" to={`/pages/learner/lesson.html?id=${encodeURIComponent(lesson.id)}`}>
                  Start lesson
                </Link>
              </article>
            ))}
            {(dashboard?.recommendedLessons || []).length === 0 && (
              <p>No new published lessons are currently available to recommend.</p>
            )}
          </div>
        </section>

        <section className="section">
          <div className="section-title">
            <span className="eyebrow">Recent achievements</span>
            <h2>You are making progress</h2>
          </div>
          <div className="activity-list">
            {(dashboard?.recentActivity || []).slice(0, 5).map((activity, index) => (
              <div className="activity-item" key={`${activity.activity_type}-${activity.occurred_at}-${index}`}>
                <i className="fas fa-circle-check" aria-hidden="true" />
                <span>{activity.activity_type.replaceAll("_", " ")}</span>
                <span className="tag">{new Date(activity.occurred_at).toLocaleDateString()}</span>
              </div>
            ))}
            {(dashboard?.assessmentResults || []).slice(0, 3).map((result, index) => (
              <div className="activity-item" key={`${result.title}-${index}`}>
                <i className="fas fa-award" aria-hidden="true" />
                <span>{result.title}: {result.passed ? "Passed" : "Attempt recorded"}</span>
                <span className="tag">{result.score}/{result.max_score}</span>
              </div>
            ))}
            {!dashboard?.recentActivity?.length && !dashboard?.assessmentResults?.length && (
              <p>Your completed learning activity will appear here.</p>
            )}
          </div>
        </section>
      </main>
    </LearnerLayout>
  );
}

export function MyLearningPage({ currentPath }) {
  const [activeTab, setActiveTab] = useState("progress");
  const [enrolments, setEnrolments] = useState([]);
  const [search, setSearch] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/v1/learner/enrolments/me", { credentials: "include" })
      .then((response) => response.ok ? response.json() : { enrolments: [] })
      .then((payload) => {
        if (active) setEnrolments(payload.enrolments || []);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="learner-top">
          <div>
            <span className="eyebrow">Your courses</span>
            <h1>
              My Learning <span className="text-purple">Journey</span>
            </h1>
            <p>Pick up where you left off and keep building useful skills.</p>
          </div>
        </div>

        <PublishedLessons />

        <div className="tabs learner-tabs" role="tablist" aria-label="Learning tabs">
          {[
            ["progress", "In Progress"],
            ["completed", "Completed"],
            ["not-started", "Not Started"],
          ].map(([value, label]) => (
            <button
              key={value}
              type="button"
              className="tab"
              data-tab={value}
              aria-selected={activeTab === value}
              onClick={() => setActiveTab(value)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="filter-row">
          <input
            className="search-control"
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Search enrolled courses"
            aria-label="Search enrolled courses"
          />
          <select className="select-control" defaultValue="all">
            <option value="all">All languages</option>
            {LESSON_LANGUAGES.map((option) => (
              <option key={option.code} value={option.name.toLowerCase()}>{option.name}</option>
            ))}
          </select>
        </div>

        <section data-tab-panel="progress" hidden={activeTab !== "progress"}>
          <div className="learner-grid">
            {enrolments
              .filter((enrolment) =>
                `${enrolment.course_title || ""} ${enrolment.course_description || ""}`
                  .toLowerCase()
                  .includes(search.toLowerCase()))
              .filter((enrolment) => enrolment.course_progress_status !== "completed")
              .map((enrolment, index) => {
                const progress = Number(enrolment.course_progress || 0);
                return (
                  <article
                    key={enrolment.id}
                    className={`card course-progress-card${index % 2 === 0 ? " card-yellow" : " card-blue"}`}
                  >
                    <div className={`icon-container${index % 2 === 0 ? " icon-container-yellow" : " icon-container-blue"}`}>
                      <i className="fas fa-book" aria-hidden="true" />
                    </div>
                    <h2>{enrolment.course_title || "Assigned course"}</h2>
                    <p>{enrolment.course_description || "Your enrolled learning course"}</p>
                    <div className="progress">
                      <div className="progress-value" style={{ width: `${progress}%` }} />
                    </div>
                    <strong>{progress}% complete</strong>
                    <Link className="btn btn-primary" to="/pages/learner/lesson.html">
                      Continue
                    </Link>
                  </article>
                );
              })}
            {enrolments.filter((enrolment) => enrolment.course_progress_status !== "completed").length === 0 && (
              <p>No active course enrolments are recorded.</p>
            )}
          </div>
        </section>

        <section data-tab-panel="completed" hidden={activeTab !== "completed"}>
          {enrolments
            .filter((enrolment) => enrolment.course_progress_status === "completed")
            .map((enrolment) => (
              <div className="card" key={enrolment.id}>
                <h2>{enrolment.course_title || "Completed course"}</h2>
                <p>Completed · 100% course progress</p>
                <Link className="btn btn-primary" to="/pages/learner/certificates.html">
                  View achievement
                </Link>
              </div>
            ))}
          {enrolments.filter((enrolment) => enrolment.course_progress_status === "completed").length === 0 && (
            <p>No completed courses are recorded yet.</p>
          )}
        </section>

        <section data-tab-panel="not-started" hidden={activeTab !== "not-started"}>
          {enrolments
            .filter((enrolment) =>
              !enrolment.course_progress_status || enrolment.course_progress_status === "not_started")
            .map((enrolment) => (
              <div className="card card-blue" key={enrolment.id}>
                <h2>{enrolment.course_title || "Assigned course"}</h2>
                <p>Not started · 0% course progress</p>
                <Link className="btn btn-primary" to="/pages/learner/lesson.html">
                  Start course
                </Link>
              </div>
            ))}
          {enrolments.filter((enrolment) =>
            !enrolment.course_progress_status || enrolment.course_progress_status === "not_started").length === 0 && (
            <p>No assigned courses are waiting to be started.</p>
          )}
        </section>
      </main>
    </LearnerLayout>
  );
}

function DemoLessonPage({ currentPath }) {
  const [selected, setSelected] = useState(null);
  const [feedback, setFeedback] = useState("");

  const exerciseOptions = [
    { id: "keyboard", label: "Keyboard", correct: true },
    { id: "screen", label: "Screen", correct: false },
    { id: "speaker", label: "Speaker", correct: false },
  ];

  const handleSelect = (option) => {
    setSelected(option.id);
    setFeedback(
      option.correct
        ? "Correct. The keyboard is used to enter text and commands."
        : "Not quite. Try again: the keyboard is used to enter text and commands.",
    );
  };

  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="breadcrumb">
          <Link to="/pages/learner/my-learning.html">My Learning</Link>
          <span> / Digital Foundations / Introduction to Computers</span>
        </div>

        <div className="lesson-layout">
          <article className="card lesson-content">
            <span className="eyebrow">Lesson 1 of 5 · 20% complete</span>
            <h1>Introduction to Computers</h1>
            <div className="cluster">
              <span className="tag">English</span>
              <span className="tag">{`${lessonLanguageName("lg")} translation pending approval`}</span>
            </div>

            <h2>Today’s objective</h2>
            <div className="objective">
              <p>
                Identify what a computer is and describe one way it can help with
                everyday work.
              </p>
            </div>

            <h2>What is a computer?</h2>
            <p>
              A computer is a tool that receives information, works with it and
              gives us a useful result. We can use computers to write,
              communicate, learn and solve problems.
            </p>

            <div className="audio-player">
              <button className="icon-btn" type="button" aria-label="Play audio">
                <i className="fas fa-play" aria-hidden="true" />
              </button>
              <div className="progress">
                <div className="progress-value" style={{ width: "38%" }} />
              </div>
              <span>0:38 · English audio</span>
            </div>

            <h2>Technical vocabulary</h2>
            <p>
              <strong>Device</strong>: a piece of equipment used for a purpose.
              <strong> Input</strong>: information given to a computer.
            </p>

            <div className="exercise">
              <span className="eyebrow">Try it</span>
              <h2>Which part helps you type words?</h2>
              <div className="exercise-options">
                {exerciseOptions.map((option) => (
                  <button
                    key={option.id}
                    type="button"
                    className={`exercise-option${selected === option.id ? " selected" : ""}`}
                    data-exercise-option
                    data-correct={option.correct ? "true" : "false"}
                    onClick={() => handleSelect(option)}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
              {feedback && (
                <p data-exercise-feedback>{feedback}</p>
              )}
            </div>

            <div className="lesson-actions">
              <Link className="btn btn-secondary" to="/pages/learner/my-learning.html">
                Previous lesson
              </Link>
              <Link className="btn btn-primary" to="/pages/learner/assessment.html">
                Complete and continue
              </Link>
            </div>
          </article>

          <aside className="card lesson-sidebar">
            <h2>Module progress</h2>
            <div className="progress">
              <div className="progress-value" style={{ width: "20%" }} />
            </div>
            <p>1 of 5 lessons</p>
            <h2>Lessons</h2>
            <div className="lesson-list">
              <Link to="/pages/learner/lesson.html" aria-current="page">
                ✓ Introduction to Computers
              </Link>
              <Link to="/pages/learner/lesson.html">Computer Components</Link>
              <Link to="/pages/learner/lesson.html">Hardware and Software</Link>
              <Link to="/pages/learner/lesson.html">Keyboard and Mouse</Link>
              <Link to="/pages/learner/lesson.html">Operating Systems</Link>
            </div>
          </aside>
        </div>
      </main>
    </LearnerLayout>
  );
}

function PublishedLessonPage({ currentPath, lessonId }) {
  const [lesson, setLesson] = useState(null);
  const [language, setLanguage] = useState("en");
  const [activeSectionIndex, setActiveSectionIndex] = useState(0);
  const [quizAnswers, setQuizAnswers] = useState({});
  const [quizResult, setQuizResult] = useState(null);
  const [quizError, setQuizError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [offlineMessage, setOfflineMessage] = useState("");
  const [offlineCopyOutdated, setOfflineCopyOutdated] = useState(false);
  const [completionMessage, setCompletionMessage] = useState("");
  const [offlineVideoUrl, setOfflineVideoUrl] = useState("");
  const [offlineSubtitleUrl, setOfflineSubtitleUrl] = useState("");
  const [offlineAssetUrls, setOfflineAssetUrls] = useState([]);
  const videoRef = useRef(null);
  const pendingSeekRef = useRef(null);

  useEffect(() => {
    if (!lesson?.videoBlob) {
      setOfflineVideoUrl("");
      return undefined;
    }
    const url = URL.createObjectURL(lesson.videoBlob);
    setOfflineVideoUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [lesson?.videoBlob]);

  useEffect(() => {
    if (navigator.onLine || !lesson?.subtitles?.[language]) {
      setOfflineSubtitleUrl("");
      return undefined;
    }
    const url = URL.createObjectURL(new Blob([lesson.subtitles[language]], { type: "text/vtt" }));
    setOfflineSubtitleUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [language, lesson?.subtitles]);

  useEffect(() => {
    const assets = (lesson?.offlineAssets || []).map((asset) => ({
      ...asset,
      localUrl: URL.createObjectURL(asset.blob),
    }));
    setOfflineAssetUrls(assets);
    return () => assets.forEach((asset) => URL.revokeObjectURL(asset.localUrl));
  }, [lesson?.offlineAssets]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError("");
    setLesson(null);
    setLanguage("en");
    setQuizAnswers({});
    setQuizResult(null);
    setOfflineCopyOutdated(false);
    fetch(`/api/learner/lessons/${encodeURIComponent(lessonId)}`, { credentials: "include" })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok) {
          throw new Error(payload.error || `Could not load lesson (${response.status}).`);
        }
        const contentLanguages = Object.keys(payload.lesson?.content || {});
        if (!payload.lesson?.content?.en || !contentLanguages.some((code) => code !== "en")) {
          throw new Error("This lesson does not have complete English and selected-language content.");
        }
        if (active) setLesson(payload.lesson);
        // A copy saved for offline study keeps the version it was saved with,
        // so tell the learner when the published lesson has changed since.
        getOfflineLesson(lessonId)
          .then((saved) => {
            if (active && saved && String(saved.contentVersion) !== String(payload.lesson.contentVersion || "0")) {
              setOfflineCopyOutdated(true);
            }
          })
          .catch(() => {});
      })
      .catch((requestError) => {
        getOfflineLesson(lessonId)
          .then((download) => {
            if (active && download?.lesson) {
              setLesson({
                ...download.lesson,
                videoBlob: download.videoBlob,
                offlineAssets: download.assets || [],
                isOffline: true,
              });
            }
            else if (active) setError(requestError.message);
          })
          .catch(() => {
            if (active) setError(requestError.message);
          });
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [lessonId]);

  const content = lesson?.content?.[language] || lesson?.content?.en;
  const quizLanguage = lesson?.content && Object.hasOwn(lesson.content, language) ? language : "en";
  const lessonLanguages = [...new Set([
    ...Object.keys(lesson?.content || {}),
    ...Object.keys(lesson?.videoUrls || {}),
  ])];
  const answeredCount = content?.quiz?.filter((_, index) =>
    quizAnswers[index] !== undefined,
  ).length ?? 0;
  const bestScore = quizResult?.bestScore || lesson?.quiz?.bestScore || null;

  const selectedVideoUrl = lesson?.videoUrls?.[language] || lesson?.videoUrl;
  const hasVideo = Boolean(selectedVideoUrl);

  function showSection(index) {
    setActiveSectionIndex(index);
    document.getElementById(`lesson-section-${index}`)?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }

  function seekToSection(section, index) {
    setActiveSectionIndex(index);
    if (!Number.isFinite(section.startTime) || !videoRef.current) return;
    if (videoRef.current.readyState >= 1) {
      videoRef.current.currentTime = section.startTime;
    } else {
      pendingSeekRef.current = section.startTime;
      videoRef.current.load();
    }
  }

  function updateActiveSection() {
    const currentTime = videoRef.current?.currentTime;
    if (!Number.isFinite(currentTime) || !content) return;
    const index = content.sections.findIndex((section) =>
      Number.isFinite(section.startTime)
      && Number.isFinite(section.endTime)
      && currentTime >= section.startTime
      && currentTime < section.endTime,
    );
    if (index >= 0) setActiveSectionIndex(index);
  }

  function chooseQuizAnswer(questionIndex, optionIndex) {
    setQuizResult(null);
    setQuizAnswers((current) => ({ ...current, [questionIndex]: optionIndex }));
  }

  async function submitQuiz(event) {
    event.preventDefault();
    setQuizError("");
    setSubmitting(true);
    const answers = content.quiz.map((_, index) => quizAnswers[index] ?? null);
    const offlineChange = {
      activityId: crypto.randomUUID(),
      type: "quiz_attempt",
      lessonId,
      contentVersion: String(lesson.contentVersion || "0"),
      responses: { answers, language },
    };
    try {
      if (!navigator.onLine) {
        await queueOfflineChange(offlineChange);
        setQuizResult({ provisional: true });
        return;
      }
      const result = await apiRequest(`/api/learner/lessons/${encodeURIComponent(lessonId)}/quiz-attempts`, {
        method: "POST",
        body: { answers, language: quizLanguage },
      });
      setQuizResult(result);
    } catch (requestError) {
      if (requestError.status === 0) {
        try {
          await queueOfflineChange(offlineChange);
          setQuizResult({ provisional: true });
        } catch (storageError) {
          setQuizError(storageError.message || "The quiz could not be saved on this device.");
        }
      } else {
        setQuizError(requestError.message);
      }
    } finally {
      setSubmitting(false);
    }
  }

  function retakeQuiz() {
    setQuizResult(null);
    setQuizAnswers({});
  }

  async function downloadForOffline() {
    setOfflineMessage("");
    try {
      const session = await apiRequest("/api/v1/auth/session");
      if (!session.user?.id) throw new Error("Sign in before saving a lesson for offline use.");
      await ensureOfflineOwner(session.user.id);
      const { package: offlinePackage } = await apiRequest("/api/v1/offline-content/download", {
        method: "POST",
        body: { lessonId },
      });
      const assets = await Promise.all((offlinePackage.assets || []).map(async (asset) => {
        const response = await fetch(asset.url, { credentials: "include" });
        if (!response.ok) {
          throw new Error(`Approved ${asset.role} media could not be downloaded (${response.status}).`);
        }
        return { ...asset, blob: await response.blob() };
      }));
      let videoBlob = null;
      let videoNote = "";
      const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      const videoBytes = Number(offlinePackage.lesson.videoBytes || 0);
      const saveData = Boolean(connection?.saveData);
      const slowNetwork = ["slow-2g", "2g"].includes(connection?.effectiveType);
      const videoLimit = 50 * 1024 * 1024;
      let hasStorage = false;
      if (navigator.storage?.estimate) {
        const estimate = await navigator.storage.estimate();
        hasStorage = Number(estimate.quota || 0) - Number(estimate.usage || 0) > videoBytes * 1.25;
      } else {
        hasStorage = videoBytes > 0 && videoBytes <= 8 * 1024 * 1024;
      }
      if (offlinePackage.lesson.videoUrl && videoBytes > 0 && videoBytes <= videoLimit
          && !saveData && !slowNetwork && hasStorage) {
        try {
          const response = await fetch(offlinePackage.lesson.videoUrl, { credentials: "include" });
          if (!response.ok) throw new Error(`Video download returned ${response.status}.`);
          videoBlob = await response.blob();
        } catch (videoError) {
          videoNote = ` The video was not saved: ${videoError.message}`;
        }
      } else if (offlinePackage.lesson.videoUrl) {
        videoNote = " Video was skipped to protect this device's data or storage.";
      }
      try {
        await saveOfflineLesson(
          offlinePackage.lesson,
          offlinePackage.contentVersion,
          assets,
          videoBlob,
        );
      } catch (storageError) {
        if (!videoBlob) throw storageError;
        await saveOfflineLesson(
          offlinePackage.lesson,
          offlinePackage.contentVersion,
          assets,
          null,
        );
        videoNote = ` Video was not saved because this device is low on storage.`;
      }
      setOfflineCopyOutdated(false);
      setOfflineMessage(`Lesson package saved for offline study.${videoNote}`);
    } catch (downloadError) {
      setOfflineMessage(downloadError.message || "Lesson package could not be saved for offline use.");
    }
  }

  async function saveLessonCompletion() {
    setCompletionMessage("");
    const change = {
      activityId: crypto.randomUUID(),
      type: "lesson_progress",
      lessonId,
      progress: 100,
      exerciseCompleted: answeredCount === content.quiz.length,
      contentVersion: String(lesson.contentVersion || "0"),
      firstAccessAt: new Date().toISOString(),
    };
    try {
      if (!navigator.onLine) {
        await queueOfflineChange(change);
        setCompletionMessage("Completion saved on this device and will synchronise when you reconnect.");
        return;
      }
      try {
        await apiRequest(`/api/v1/learner/progress/lessons/${encodeURIComponent(lessonId)}`, {
          method: "PUT",
          body: {
          progress: 100,
          exerciseCompleted: answeredCount === content.quiz.length,
          },
        });
      } catch (requestError) {
        if (requestError.status !== 0) throw requestError;
        await queueOfflineChange(change);
        setCompletionMessage("The server could not be reached. Completion is saved on this device.");
        return;
      }
      await synchronisePendingChanges();
      setCompletionMessage("Lesson completion saved.");
    } catch (completionError) {
      setCompletionMessage(completionError.message || "Lesson completion could not be saved.");
    }
  }

  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="breadcrumb">
          <Link to="/pages/learner/my-learning.html">My Learning</Link>
          <span> / {lesson?.title || "Published lesson"}</span>
        </div>
        {loading && <p role="status">Loading lesson...</p>}
        {error && (
          <div className="card">
            <p role="alert">{error}</p>
            <Link className="btn btn-secondary" to="/pages/learner/my-learning.html">
              Back to My Learning
            </Link>
          </div>
        )}
        {content && lesson && (
          <div className="learner-video-lesson">
            <aside className="card learner-section-menu">
              <h2>{hasVideo ? "Video sections" : "Lesson sections"}</h2>
              <nav className="learner-section-menu__list" aria-label={hasVideo ? "Video sections" : "Lesson sections"}>
                {content.sections.map((section, index) => (
                  <button
                    className="learner-section-menu__item"
                    type="button"
                    key={`${section.heading}-${index}`}
                    aria-pressed={activeSectionIndex === index}
                    disabled={hasVideo && !Number.isFinite(section.startTime)}
                    onClick={() => (hasVideo ? seekToSection(section, index) : showSection(index))}
                  >
                    {hasVideo && (
                      <span>{Number.isFinite(section.startTime)
                        ? formatLessonTime(section.startTime)
                        : "Time unavailable"}</span>
                    )}
                    {section.heading}
                  </button>
                ))}
              </nav>
            </aside>
            <article className="card lesson-content">
              <div className="cluster">
                <span className="tag">Published lesson</span>
                <label className="form-field">
                  <span className="form-label">Lesson language</span>
                  <select
                    className="select-control"
                    aria-label="Lesson language"
                    value={language}
                    onChange={(event) => setLanguage(event.target.value)}
                  >
                    {lessonLanguages.map((code) => (
                      <option key={code} value={code}>{lessonLanguageName(code)}</option>
                    ))}
                  </select>
                </label>
              </div>
              <h1>{content.title}</h1>
              {lesson.description && <p>{lesson.description}</p>}
              {!hasVideo ? null : !navigator.onLine && !offlineVideoUrl ? (
                <p role="status">Video was not included in this offline package. Lesson text and exercises remain available.</p>
              ) : (
                <video
                  ref={videoRef}
                  controls
                  preload="metadata"
                  src={offlineVideoUrl || selectedVideoUrl}
                  aria-label={`${content.title} video`}
                  onLoadedMetadata={() => {
                    if (pendingSeekRef.current !== null && videoRef.current) {
                      videoRef.current.currentTime = pendingSeekRef.current;
                      pendingSeekRef.current = null;
                    }
                  }}
                  onTimeUpdate={updateActiveSection}
                  style={{ display: "block", maxWidth: "100%", margin: "1.5rem 0" }}
                >
                  <track
                    kind="subtitles"
                    src={offlineSubtitleUrl || `/api/learner/lessons/${encodeURIComponent(lessonId)}/subtitles/${language}.vtt`}
                    srcLang={language}
                    label={lessonLanguageName(language)}
                    default
                  />
                </video>
              )}
              {offlineAssetUrls.length > 0 && (
                <section aria-label="Downloaded lesson resources">
                  <h2>Downloaded resources</h2>
                  {offlineAssetUrls.map((asset) => (
                    <div key={asset.id}>
                      {asset.role === "image" ? (
                        <img src={asset.localUrl} alt={`Lesson resource (${asset.language})`} style={{ maxWidth: "100%" }} />
                      ) : asset.role === "audio" ? (
                        <audio controls src={asset.localUrl}>Audio playback is not supported.</audio>
                      ) : (
                        <a href={asset.localUrl} download>{asset.role === "subtitles" ? "Subtitle resource" : "Approved exercise resource"}</a>
                      )}
                    </div>
                  ))}
                </section>
              )}
              <h2>Learning objectives</h2>
              <ul>
                {content.objectives.map((objective) => <li key={objective}>{objective}</li>)}
              </ul>
              {content.sections.map((section, index) => (
                <section key={`${section.heading}-${index}`} id={`lesson-section-${index}`}>
                  <h2>{section.heading}</h2>
                  {hasVideo && (
                    <p className="learner-section-time">
                      {Number.isFinite(section.startTime) && Number.isFinite(section.endTime)
                        ? `${formatLessonTime(section.startTime)} to ${formatLessonTime(section.endTime)}`
                        : "Video timing unavailable"}
                    </p>
                  )}
                  <p>{section.content}</p>
                </section>
              ))}
              <h2>Key points</h2>
              <ul>
                {content.keyPoints.map((point) => <li key={point}>{point}</li>)}
              </ul>
              <h2>Knowledge check</h2>
              <p role="status" aria-live="polite">
                {quizResult?.provisional
                  ? "Quiz saved offline. This result is provisional and awaits server validation."
                  : quizResult
                  ? `Score: ${quizResult.attempt.score} / ${quizResult.attempt.total} (${quizResult.attempt.percentage}%)`
                  : `${answeredCount} of ${content.quiz.length} answered`}
                {bestScore ? `. Your best score: ${bestScore.percentage}%` : ""}
              </p>
              <form onSubmit={submitQuiz} data-lesson-quiz>
                {content.quiz.map((question, index) => {
                  const result = quizResult?.results?.[index];
                  return (
                    <section className="exercise" key={`${index}-${question.question}`}>
                      <fieldset className="quiz-question" disabled={Boolean(quizResult)}>
                        <legend>{question.question}</legend>
                        <div className="quiz-choice-list">
                          {question.options.map((option, optionIndex) => (
                            <label className="quiz-choice" key={`${option}-${optionIndex}`}>
                              <input
                                type="radio"
                                name={`quiz-question-${index}`}
                                checked={quizAnswers[index] === optionIndex}
                                onChange={() => chooseQuizAnswer(index, optionIndex)}
                              />
                              <span>{option}</span>
                            </label>
                          ))}
                        </div>
                      </fieldset>
                      {result && (result.correct ? (
                        <p className="quiz-feedback quiz-feedback--correct">
                          Correct. {result.explanation}
                        </p>
                      ) : (
                        <p className="quiz-feedback">
                          Not quite. The correct answer is {question.options[result.correctAnswerIndex]}.
                          {" "}{result.explanation}
                        </p>
                      ))}
                    </section>
                  );
                })}
                {quizError && <p className="quiz-feedback" role="alert">{quizError}</p>}
                {quizResult ? (
                  <button className="btn btn-secondary" type="button" onClick={retakeQuiz}>
                    Try again
                  </button>
                ) : (
                  <button
                    className="btn btn-primary"
                    type="submit"
                    disabled={submitting || answeredCount === 0}
                  >
                    {submitting ? "Checking answers..." : "Submit answers"}
                  </button>
                )}
              </form>
              {offlineCopyOutdated && (
                <div className="alert" role="status">
                  <p>This lesson has been updated since you saved it for offline study.</p>
                  <button className="btn btn-secondary" type="button" onClick={downloadForOffline}>
                    Update offline copy
                  </button>
                </div>
              )}
              {offlineMessage && <p role="status">{offlineMessage}</p>}
              {completionMessage && <p role="status">{completionMessage}</p>}
              <div className="lesson-actions">
                {lesson.previousLesson ? (
                  <Link
                    className="btn btn-secondary"
                    to={`/pages/learner/lesson.html?id=${encodeURIComponent(lesson.previousLesson.id)}`}
                  >
                    Previous lesson
                  </Link>
                ) : (
                  <span />
                )}
                <button className="btn btn-secondary" type="button" onClick={downloadForOffline}>
                  Download for offline
                </button>
                <button className="btn btn-primary" type="button" onClick={saveLessonCompletion}>
                  Complete lesson
                </button>
                {lesson.nextLesson && (
                  <Link
                    className="btn btn-primary"
                    to={`/pages/learner/lesson.html?id=${encodeURIComponent(lesson.nextLesson.id)}`}
                  >
                    Next lesson
                  </Link>
                )}
              </div>
            </article>
          </div>
        )}
      </main>
    </LearnerLayout>
  );
}

function formatLessonTime(seconds) {
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = String(totalSeconds % 60).padStart(2, "0");
  return `${minutes}:${remainder}`;
}

export function LessonPage({ currentPath }) {
  const [searchParams] = useSearchParams();
  const lessonId = searchParams.get("id");
  return lessonId
    ? <PublishedLessonPage currentPath={currentPath} lessonId={lessonId} />
    : <DemoLessonPage currentPath={currentPath} />;
}

const ASSESSMENT_LIST_PATH = "/pages/learner/assessment.html";

function assessmentStatus(item) {
  if (item.waitingForMarking) return "Waiting for your lecturer to mark your practical work";
  if (item.passed) return `Passed with ${item.bestPercentage}%`;
  if (item.attempts > 0) return `Best score ${item.bestPercentage}%. You need ${item.passMark}% to pass.`;
  return "Not started";
}

function AssessmentList() {
  const [assessments, setAssessments] = useState(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    apiRequest("/api/v1/learner/assessments")
      .then((payload) => active && setAssessments(payload.assessments || []))
      .catch(() => active && setError("Assessments could not be loaded."));
    return () => { active = false; };
  }, []);

  return (
    <>
      <div className="learner-top">
        <div>
          <span className="eyebrow">Check what you know</span>
          <h1>
            Your <span className="text-purple">Assessments</span>
          </h1>
          <p>Each course ends with an assessment. Some include practical work that your lecturer marks.</p>
        </div>
      </div>
      {error && <p className="card" role="alert">{error}</p>}
      {!assessments && !error && <p role="status">Loading assessments...</p>}
      {assessments && !assessments.length && (
        <p className="card">No assessments yet. They appear here when you are enrolled in a course that has one.</p>
      )}
      <section className="instructor-grid">
        {(assessments || []).map((item) => (
          <article className="card" key={item.id} data-assessment-card>
            <span className="eyebrow" data-preserve-language>{item.courseTitle}</span>
            <h2 data-preserve-language>{item.title}</h2>
            <p>{assessmentStatus(item)}</p>
            {!item.passed && !item.waitingForMarking && (
              <Link className="btn btn-primary" to={`${ASSESSMENT_LIST_PATH}?id=${encodeURIComponent(item.id)}`}>
                {item.attempts > 0 ? "Try again" : "Start assessment"}
              </Link>
            )}
          </article>
        ))}
      </section>
    </>
  );
}

function AssessmentAttempt({ assessmentId }) {
  const [assessment, setAssessment] = useState(null);
  const [courseTitle, setCourseTitle] = useState("");
  const [questions, setQuestions] = useState([]);
  const [attemptId, setAttemptId] = useState("");
  const [questionIndex, setQuestionIndex] = useState(0);
  const [answers, setAnswers] = useState({});
  const [practical, setPractical] = useState({});
  const [saved, setSaved] = useState({});
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const [detail, list] = await Promise.all([
          apiRequest(`/api/v1/assessments/${encodeURIComponent(assessmentId)}`),
          apiRequest("/api/v1/learner/assessments").catch(() => ({ assessments: [] })),
        ]);
        const attempt = await apiRequest(`/api/v1/assessments/${encodeURIComponent(assessmentId)}/attempts`, {
          method: "POST",
          body: {},
        });
        if (!active) return;
        setAssessment(detail.assessment);
        setQuestions(detail.questions || []);
        setAttemptId(attempt.attemptId);
        setCourseTitle(list.assessments?.find((item) => item.id === assessmentId)?.courseTitle || "");
      } catch (requestError) {
        if (active) setError(requestError.message || "The assessment could not be started.");
      }
    }
    load();
    return () => { active = false; };
  }, [assessmentId]);

  const question = questions[questionIndex];
  const isLast = questionIndex === questions.length - 1;
  const practicalAnswer = question ? practical[question.id] || { text: "", link: "" } : null;

  const choose = (option) => {
    setAnswers((current) => {
      if (question.type === "multiple_choice") {
        const chosen = current[question.id] || [];
        return {
          ...current,
          [question.id]: chosen.includes(option.id) ? chosen.filter((id) => id !== option.id) : [...chosen, option.id],
        };
      }
      return { ...current, [question.id]: [option.id] };
    });
  };

  const updatePractical = (change) => setPractical((current) => ({
    ...current,
    [question.id]: { ...practicalAnswer, ...change },
  }));

  async function savePractical() {
    const answer = { text: practicalAnswer.text.trim(), link: practicalAnswer.link.trim() };
    if (!answer.text && !answer.link) throw new Error("Write your answer or add a link to your work.");
    if (saved[question.id] === JSON.stringify(answer)) return;
    await apiRequest(`/api/v1/attempts/${attemptId}/practical`, {
      method: "POST",
      body: { submission: { questionId: question.id, ...answer } },
    });
    setSaved((current) => ({ ...current, [question.id]: JSON.stringify(answer) }));
  }

  async function next() {
    setMessage("");
    setBusy(true);
    try {
      if (question.type === "practical") await savePractical();
      if (!isLast) {
        setQuestionIndex((value) => value + 1);
        return;
      }
      const responses = questions
        .filter((item) => item.type !== "practical" && answers[item.id])
        .map((item) => ({ questionId: item.id, selectedOptionIds: answers[item.id] }));
      setResult(await apiRequest(`/api/v1/attempts/${attemptId}/submit`, { method: "POST", body: { responses } }));
    } catch (requestError) {
      setMessage(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="learner-top">
        <div>
          <span className="eyebrow" data-preserve-language>{courseTitle || "Assessment"}</span>
          <h1 data-preserve-language>{assessment?.title || "Assessment"}</h1>
          {assessment && <p>You need {Number(assessment.passMark)}% to pass.</p>}
        </div>
      </div>

      <section className="card assessment-card" data-assessment>
        {error && <p role="alert">{error}</p>}
        {!error && !assessment && <p role="status">Loading assessment...</p>}
        {result && (
          <div className="feedback" role="status" data-assessment-result>
            {result.waitingForMarking
              ? `Your answers are saved. Your score so far is ${result.percentage}%. Your lecturer will mark your practical work and your final result will show on your assessments page.`
              : `Assessment complete. Score: ${result.percentage}%. ${result.passed ? "Passed." : "Not yet passed."}`}
          </div>
        )}
        {!error && !result && question && (
          <>
            <div className="question-meta">
              Question {questionIndex + 1} of {questions.length}
            </div>
            <h2 data-preserve-language>{question.prompt}</h2>
            {question.type === "practical" ? (
              <div className="stack">
                <p>Your lecturer marks this answer.</p>
                <label className="form-field">
                  <span className="form-label">Your answer</span>
                  <textarea
                    className="form-control"
                    rows="6"
                    maxLength="8000"
                    value={practicalAnswer.text}
                    onChange={(event) => updatePractical({ text: event.target.value })}
                  />
                </label>
                <label className="form-field">
                  <span className="form-label">Link to your work (optional)</span>
                  <input
                    className="form-control"
                    type="url"
                    placeholder="https://"
                    value={practicalAnswer.link}
                    onChange={(event) => updatePractical({ link: event.target.value })}
                  />
                </label>
              </div>
            ) : (
              <div className="answer-list">
                {question.options.map((option) => {
                  const chosen = (answers[question.id] || []).includes(option.id);
                  return (
                    <button
                      key={option.id}
                      type="button"
                      aria-pressed={chosen}
                      className={`answer-option${chosen ? " selected" : ""}`}
                      onClick={() => choose(option)}
                    >
                      {option.text}
                    </button>
                  );
                })}
              </div>
            )}
            {message && <div className="feedback" role="alert">{message}</div>}
            <div className="cluster" style={{ marginTop: "var(--space-5)" }}>
              {questionIndex > 0 && (
                <button className="btn btn-secondary" type="button" onClick={() => setQuestionIndex((value) => value - 1)}>
                  Previous question
                </button>
              )}
              <button className="btn btn-primary" type="button" onClick={next} disabled={busy}>
                {isLast ? "Finish" : "Next question"}
              </button>
            </div>
          </>
        )}
        <p style={{ marginTop: "var(--space-5)" }}>
          <Link to={ASSESSMENT_LIST_PATH}>Back to your assessments</Link>
        </p>
      </section>
    </>
  );
}

export function AssessmentPage({ currentPath }) {
  const [searchParams] = useSearchParams();
  const assessmentId = searchParams.get("id");
  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        {assessmentId
          ? <AssessmentAttempt key={assessmentId} assessmentId={assessmentId} />
          : <AssessmentList />}
      </main>
    </LearnerLayout>
  );
}

export function ProgressPage({ currentPath }) {
  const [dashboard, setDashboard] = useState(null);
  const [skills, setSkills] = useState(null);

  useEffect(() => {
    let active = true;
    apiRequest("/api/v1/learner/competencies/me")
      .then((payload) => active && setSkills(payload.competencies || []))
      .catch(() => active && setSkills([]));
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    fetch("/api/v1/learner/dashboard", { credentials: "include" })
      .then((response) => response.ok ? response.json() : null)
      .then((payload) => {
        if (active && payload) setDashboard(payload);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="learner-top">
          <div>
            <span className="eyebrow">Your journey</span>
            <h1>
              Your Learning <span className="text-purple">Progress</span>
            </h1>
            <p>See the small steps that are adding up.</p>
          </div>
        </div>

        <section className="summary-grid">
          <article className="summary-card summary-purple">
            <p>Overall completion</p>
            <h2>{dashboard?.courses?.length
              ? `${Math.round(dashboard.courses.reduce((sum, course) => sum + Number(course.progress || 0), 0) / dashboard.courses.length)}%`
              : "0%"}</h2>
          </article>
          <article className="summary-card summary-yellow">
            <p>Lessons completed</p>
            <h2>{dashboard?.lessonsCompleted ?? 0}</h2>
          </article>
          <article className="summary-card summary-blue">
            <p>Assessments passed</p>
            <h2>{dashboard?.assessmentResults?.filter((result) => result.passed).length ?? 0}</h2>
          </article>
          <article className="summary-card summary-orange">
            <p>Activity this week</p>
            <h2>{dashboard?.recentActivity?.length ?? 0}</h2>
          </article>
        </section>

        <section className="section two-column">
          <div className="card">
            <div className="section-title">
              <span className="eyebrow">Course completion</span>
              <h2>Keep going</h2>
            </div>
            <div className="course-progress-card">
              {(dashboard?.courses || []).map((course) => (
                <div key={course.id}>
                  <p>{course.title}</p>
                  <div className="progress">
                    <div className="progress-value" style={{ width: `${course.progress || 0}%` }} />
                  </div>
                  <p>{course.progress || 0}%</p>
                </div>
              ))}
              {!dashboard?.courses?.length && <p>No enrolled courses are recorded.</p>}
            </div>
          </div>

          <div className="card card-blue" data-skills>
            <span className="eyebrow">Recorded by your lecturers</span>
            <h2>Skills you have shown</h2>
            {!skills && <p role="status">Loading skills...</p>}
            {skills && !skills.length && (
              <p>No skills are recorded yet. They appear here when your lecturer marks your practical work.</p>
            )}
            <div className="activity-list">
              {(skills || []).map((skill) => (
                <div className="activity-item activity-item--stacked" key={skill.competencyId} data-skill>
                  <strong data-preserve-language>{skill.code}: {skill.title}</strong>
                  <span>
                    {SKILL_STATUS_LABELS[skill.status] || skill.status}, level {skill.level} of 5.
                    {" "}{evidenceLabel(skill.evidenceType)}, {formatDate(skill.demonstratedAt || skill.updatedAt)}.
                  </span>
                </div>
              ))}
            </div>
          </div>
        </section>

        <section className="section">
          <div className="section-title">
            <span className="eyebrow">Recent activity</span>
            <h2>What you’ve completed</h2>
          </div>
          <div className="activity-list">
            {(dashboard?.recentActivity || []).slice(0, 8).map((activity, index) => (
              <div className="activity-item" key={`${activity.activity_type}-${activity.occurred_at}-${index}`}>
                <i className="fas fa-circle-check" aria-hidden="true" />
                <span>{activity.activity_type.replaceAll("_", " ")}</span>
                <span className="tag">{new Date(activity.occurred_at).toLocaleDateString()}</span>
              </div>
            ))}
            {!dashboard?.recentActivity?.length && <p>No recent learner activity is recorded.</p>}
          </div>
        </section>
      </main>
    </LearnerLayout>
  );
}

export function CertificatesPage({ currentPath }) {
  const [open, setOpen] = useState(false);
  const [certificates, setCertificates] = useState([]);
  const [selectedCertificate, setSelectedCertificate] = useState(null);

  useEffect(()=>{
    let active=true;
    fetch("/api/v1/certificates/me",{credentials:"include"})
      .then((response)=>response.ok?response.json():{certificates:[]})
      .then((payload)=>{
        if(active) setCertificates(payload.certificates||[]);
      })
      .catch(()=>{});
    return ()=>{active=false};
  },[]);

  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="learner-top">
          <div>
            <span className="eyebrow">Celebrate your progress</span>
            <h1>
              Your <span className="text-purple">Achievements</span>
            </h1>
            <p>Completion records for the skills you have practised.</p>
          </div>
        </div>

        <div className="certificate-grid">
          {certificates.map((certificate)=>(
          <article className="card certificate-card" key={certificate.id}>
            <span className="eyebrow">{certificate.achievement_type==="completion"?"Completion certificate":"Assessed competency"}</span>
            <h2>{certificate.course_title||"EdTech Learning Programme"}</h2>
            <p>{certificate.issuer_name||"EdTech"}</p>
            <p>Issued {new Date(certificate.issued_at).toLocaleDateString("en-UG")} · ID: {certificate.certificate_number||certificate.id}</p>
            <span className="tag">{certificate.status==="valid"?"Valid":"Revoked"}</span>
            <div className="certificate-actions">
              <button
                className="btn btn-primary"
                type="button"
                data-certificate-open
                onClick={() => {
                  setSelectedCertificate(certificate);
                  setOpen(true);
                }}
              >
                View certificate
              </button>
              <a
                className="btn btn-secondary"
                href={`/api/v1/certificates/${certificate.id}/print`}
                target="_blank"
                rel="noreferrer"
              >
                Download PDF
              </a>
              <a className="btn btn-secondary" href={`/verify-certificate/${certificate.verification_code}`}>
                Verify
              </a>
            </div>
          </article>
          ))}
          {certificates.length===0 && (
            <article className="card" data-certificate-empty>
              <h2>No certificates yet</h2>
              <p>Your certificate for a course appears here on its own once you have:</p>
              <ol>
                <li>finished every lesson in the course,</li>
                <li>passed the course assessment,</li>
                <li>had your practical work marked as showing the skill, if the assessment has practical work.</li>
              </ol>
              <Link className="btn btn-primary" to="/pages/learner/assessment.html">Go to your assessments</Link>
            </article>
          )}
        </div>
      </main>

      <div
        className={`modal-backdrop${open ? "" : " is-hidden"}`}
        data-certificate-modal
        role="dialog"
        aria-modal="true"
      >
        <div className="modal certificate-modal">
          <button
            className="icon-btn modal-close"
            data-certificate-close
            type="button"
            aria-label="Close certificate"
            onClick={() => setOpen(false)}
          >
            <i className="fas fa-times" aria-hidden="true" />
          </button>
          <span className="eyebrow">EdTech</span>
          <h2>{selectedCertificate?.achievement_type==="completion"
            ? "Certificate of Completion"
            : "Certificate of Assessed Competency"}</h2>
          <p>This recognises that</p>
          <h3>{selectedCertificate?.learner_name || "Verified learner"}</h3>
          <p>
            {selectedCertificate?.achievement_type==="completion"
              ? "completed"
              : "demonstrated assessed competency in"}{" "}
            <strong>{selectedCertificate?.course_title || "EdTech Learning Programme"}</strong>.
          </p>
          <p>Issued by {selectedCertificate?.issuer_name || "EdTech"} · {selectedCertificate?.issued_at ? new Date(selectedCertificate.issued_at).toLocaleDateString("en-UG") : ""}</p>
          <p>Certificate ID: {selectedCertificate?.certificate_number || selectedCertificate?.id}</p>
          {selectedCertificate?.verification_code && (
            <a
              className="qr-box"
              aria-label="Open public certificate verification"
              href={`/verify-certificate/${selectedCertificate.verification_code}`}
            >
              Verify credential
            </a>
          )}
          <small>Completion record only; not a claim of national accreditation.</small>
        </div>
      </div>
    </LearnerLayout>
  );
}

export function ProfilePage({ currentPath }) {
  const [profile, setProfile] = useState(null);
  const [profileMessage, setProfileMessage] = useState("");

  useEffect(() => {
    let active = true;
    fetch("/api/v1/users/me", { credentials: "include" })
      .then((response) => response.ok ? response.json() : null)
      .then((payload) => {
        if (active && payload) setProfile(payload);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  async function saveProfile(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const csrf = document.cookie.split("; ").find((cookie) => cookie.startsWith("edtech_csrf="));
      const response = await fetch("/api/v1/users/me", {
        method: "PATCH",
        credentials: "include",
        headers: {
          "Content-Type": "application/json",
          ...(csrf ? { "X-CSRF-Token": decodeURIComponent(csrf.split("=")[1]) } : {}),
        },
        body: JSON.stringify({
          name: form.get("name"),
          locale: uiLanguageByCode(form.get("locale"))?.code ?? "en",
          learningPreferences: {
            audioExplanations: form.get("audioExplanations") === "on",
            reminders: form.get("reminders") === "on",
          },
        }),
      });
      if (!response.ok) throw new Error("Profile could not be saved.");
      setProfileMessage("Profile saved.");
    } catch (error) {
      setProfileMessage(error.message);
    }
  }

  return (
    <LearnerLayout currentPath={currentPath}>
      <main className="page-main">
        <div className="learner-top">
          <div>
            <span className="eyebrow">Account</span>
            <h1>
              Your <span className="text-purple">Profile</span>
            </h1>
            <p>Manage your learning preferences and personal information.</p>
          </div>
        </div>

        <div className="profile-grid">
          <section className="card">
            <div className="icon-container icon-container-yellow">
              <i className="fas fa-user" aria-hidden="true" />
            </div>
            <h2>Personal information</h2>
            <form className="stack" style={{ marginTop: "var(--space-5)" }} onSubmit={saveProfile}>
              <div className="form-field">
                <label className="form-label" htmlFor="profile-name">
                  Full name
                </label>
                <input className="form-control" id="profile-name" name="name" defaultValue={profile?.name || ""} />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="profile-email">
                  Email
                </label>
                <input
                  className="form-control"
                  id="profile-email"
                  value={profile?.email || ""}
                  readOnly
                />
              </div>
              <div className="form-field">
                <label className="form-label" htmlFor="profile-language">
                  Preferred language
                </label>
                <select className="select-control" id="profile-language" name="locale" defaultValue={uiLanguageByCode(profile?.locale)?.code ?? "en"}>
                  {UI_LANGUAGES.map((option) => (
                    <option key={option.code} value={option.code}>{option.name}</option>
                  ))}
                </select>
              </div>
              <button className="btn btn-primary" type="submit">
                Save changes
              </button>
            </form>
          </section>

          <section className="card card-blue">
            <h2>Learning preferences</h2>
            <div className="preference-list" style={{ marginTop: "var(--space-5)" }}>
              <label className="switch-row">
                Audio explanations
                <input className="switch" type="checkbox" name="audioExplanations" defaultChecked />
              </label>
              <label className="switch-row">
                Learning reminders
                <input className="switch" type="checkbox" name="reminders" defaultChecked />
              </label>
              <label className="switch-row">
                Download preferences
                <input className="switch" type="checkbox" />
              </label>
            </div>
            {profileMessage && <p role="status">{profileMessage}</p>}
            <h2 style={{ marginTop: "var(--space-6)" }}>Offline content</h2>
            <p>Digital Foundations · 320 MB available for demo download.</p>
          </section>

          <section className="card">
            <h2>Privacy and security</h2>
            <p>
              Review how your profile information is used and keep your account
              details up to date.
            </p>
            <Link className="btn btn-secondary" to="/pages/learner/profile.html">
              Read privacy information
            </Link>
          </section>
        </div>
      </main>
    </LearnerLayout>
  );
}
