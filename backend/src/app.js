import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import express from "express";
import multer from "multer";
import { insertDraftAssessment } from "./assessment-store.js";
import { canAssessLearner, classLessonIdsSql } from "./class-enrolment.js";
import { validateLessonContent } from "./lesson-content.js";
import { SUNBIRD_TARGET_LANGUAGES } from "./providers/sunbird-translate.js";
import { LESSON_LANGUAGES, isLessonLanguage, isUiLocale, languagesNeedingOwnApproval } from "./languages.js";
import { createPlans } from "./plans.js";
import { createBillingProvider } from "./billing.js";
import { registerOrganisationRoutes } from "./routes/organisations.js";
import { registerInvitationRoutes } from "./routes/invitations.js";
import { createInvitations } from "./invitations.js";
import { classInvitationAcceptHook, registerClassRoutes } from "./routes/classes.js";
import { registerLearnerLessonRoutes } from "./routes/learner-lessons.js";
import { registerSessionRoutes } from "./routes/session.js";
import { registerLessonReviewRoutes } from "./routes/lesson-review.js";
import { registerDashboardRoutes } from "./routes/dashboards.js";
import { registerPublicCourseRoutes } from "./routes/public-courses.js";
import { registerPracticalWorkRoutes } from "./routes/practical-work.js";
import { registerSubscriptionRoutes } from "./routes/subscriptions.js";
import { recalculateAttemptResult, recordPracticalCompetencies } from "./assessment-results.js";
import { checkEligibility, issueCertificate, tryAutoIssue } from "./certificates.js";
import { canOpenLesson, createQuizAttempts, hideQuizAnswers } from "./learner-lessons.js";
import { createNotificationService } from "./notifications.js";
import {
  canTeachLesson,
  listTeachingModules,
  isPlatformAdminSession,
  teachingOrganisationIds,
} from "./class-lessons.js";

const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".webm"]);
function hasSupportedVideoSignature(filePath) {
  const bytes = fs.readFileSync(filePath).subarray(0, 64);
  if (bytes.length < 4) return false;
  if (bytes.subarray(0, 4).toString("hex") === "1a45dfa3") return true;
  if (bytes.length < 12) return false;
  const mp4OrMov = bytes.subarray(4, 8).toString("ascii") === "ftyp";
  return mp4OrMov;
}

function safeLesson(lesson) {
  const publicFields = {
    ...lesson,
    courseId: lesson.course_id,
    has_video: Boolean(lesson.video_path || lesson.video_storage_key),
  };
  delete publicFields.video_path;
  delete publicFields.video_storage_key;
  delete publicFields.video_content_type;
  delete publicFields.video_size_bytes;
  delete publicFields.course_id;
  return publicFields;
}

function cleanText(value, maxLength) {
  const text = typeof value === "string" ? value.trim() : "";
  return text.length <= maxLength ? text : null;
}

function buildSimplePdf(lines) {
  const escapePdfText = (value) => String(value ?? "")
    .replaceAll("\\", "\\\\")
    .replaceAll("(", "\\(")
    .replaceAll(")", "\\)")
    .replace(/[^\x20-\x7E]/g, "?");
  const streamLines = [
    "BT",
    "/F1 10 Tf",
    "50 780 Td",
    ...lines.flatMap((line, index) => [
      index === 0 ? "" : "0 -14 Td",
      `(${escapePdfText(line).slice(0, 220)}) Tj`,
    ]),
    "ET",
  ];
  const stream = streamLines.join("\n");
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += "0000000000 65535 f \n";
  offsets.slice(1).forEach((offset) => {
    pdf += `${String(offset).padStart(10,"0")} 00000 n \n`;
  });
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf, "binary");
}

function validateMetadata(body) {
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const description = typeof body.description === "string" ? body.description.trim() : "";
  const courseId = typeof body.courseId === "string" ? body.courseId.trim() : "";
  const moduleId = typeof body.moduleId === "string" ? body.moduleId.trim() : "";
  const rawTargetLanguages = body.targetLanguages === undefined
    ? ["lg"]
    : Array.isArray(body.targetLanguages)
      ? body.targetLanguages
      : [body.targetLanguages];
  const targetLanguages = [...new Set(rawTargetLanguages
    .filter((language) => typeof language === "string")
    .map((language) => language.trim().toLowerCase()))];

  if (!title || title.length > 200) {
    return { error: "Title is required and must be 200 characters or fewer." };
  }
  if (description.length > 2000 || courseId.length > 200 || moduleId.length > 200) {
    return { error: "Description or course ID exceeds its allowed length." };
  }
  if (targetLanguages.length === 0
      || targetLanguages.length !== rawTargetLanguages.length
      || targetLanguages.some((language) =>
        !Object.hasOwn(SUNBIRD_TARGET_LANGUAGES, language))) {
    return {
      error: `Choose at least one supported translation language: ${Object.keys(SUNBIRD_TARGET_LANGUAGES).join(", ")}.`,
    };
  }
  return { title, description, courseId, moduleId, targetLanguages };
}

function uploadMiddleware(config, mediaStorage) {
  const storage = multer.diskStorage({
    destination(_request, _file, callback) {
      callback(null, mediaStorage.stagingDir);
    },
    filename(_request, file, callback) {
      const extension = path.extname(file.originalname).toLowerCase();
      callback(null, `${crypto.randomUUID()}${extension}`);
    },
  });

  return multer({
    storage,
    limits: { fileSize: config.maxVideoBytes, files: 1 },
    fileFilter(_request, file, callback) {
      const extension = path.extname(file.originalname).toLowerCase();
      if (!VIDEO_EXTENSIONS.has(extension) || !file.mimetype.startsWith("video/")) {
        callback(new Error("Upload an MP4, MOV, or WebM video."));
        return;
      }
      callback(null, true);
    },
  }).single("video");
}

export function createApp({
  config,
  db,
  queue,
  auth,
  email,
  mediaStorage,
  notificationService,
  translator,
}) {
  if (!auth) {
    throw new Error("createApp requires an auth service.");
  }
  fs.mkdirSync(config.uploadsDir, { recursive: true });
  if (!mediaStorage) {
    throw new Error("createApp requires a media storage provider.");
  }
  const app = express();
  const parseUpload = uploadMiddleware(config, mediaStorage);
  const requestMetrics = new Map();
  const requireSession = async (request, response) => {
    if (!auth.csrfSafe(request) && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      response.status(403).json({ error: "CSRF validation failed." });
      return null;
    }
    const session = await auth.requireMembership(request);
    if (!session) {
      response.status(401).json({ error: "Authentication is required." });
      return null;
    }
    return session;
  };
  const canManageOrg = (session, organisationId) =>
    session.memberships.some((membership) =>
      ["organisation_admin", "platform_admin"].includes(membership.role)
      && (membership.role === "platform_admin"
        || membership.organisation_id === organisationId),
    );

  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxyHops ?? 0);
  app.use((request, response, next) => {
    const startedAt = Date.now();
    response.once("finish", () => {
      const method = request.method;
      const route = typeof request.route?.path === "string" ? request.route.path : "unmatched";
      const statusClass = `${Math.floor(response.statusCode / 100)}xx`;
      const key = `${method} ${route} ${statusClass}`;
      const metric = requestMetrics.get(key) || {
        method,
        route,
        statusClass,
        count: 0,
        totalDurationMs: 0,
      };
      metric.count += 1;
      metric.totalDurationMs += Date.now() - startedAt;
      requestMetrics.set(key, metric);
    });
    if (request.path.startsWith("/api/")) {
      response.setHeader("Cache-Control", "no-store");
    }
    next();
  });
  const rateWindows = new Map();
  const maxRateWindows = 10_000;
  let nextRateWindowCleanupAt = 0;
  const rateLimit = (request, response, next) => {
    if (!["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
      next();
      return;
    }
    const now = Date.now();
    if (now >= nextRateWindowCleanupAt) {
      for (const [key, window] of rateWindows) {
        if (now - window.startedAt >= 60_000) rateWindows.delete(key);
      }
      nextRateWindowCleanupAt = now + 60_000;
    }
    const route = request.path.replace(/\/[A-Za-z0-9_-]{32,}(?=\/|$)/g, "/:token");
    const key = `${request.ip || "unknown"}:${route}`;
    const window = rateWindows.get(key);
    if (!window && rateWindows.size >= maxRateWindows) {
      response.setHeader("Retry-After", "60");
      response.status(429).json({ error: "Too many requests. Please retry later." });
      return;
    }
    const entries = window && now - window.startedAt < 60_000
      ? window.entries
      : [];
    entries.push(now);
    const recent = entries.filter((timestamp) => now - timestamp < 60_000);
    rateWindows.set(key, { startedAt: now, entries: recent });
    if (recent.length > 60) {
      response.setHeader("Retry-After", "60");
      response.status(429).json({ error: "Too many requests. Please retry later." });
      return;
    }
    next();
  };

  app.use((request, response, next) => {
    const origin=request.headers.origin;
    if(!origin || origin===config.frontendOrigin) {
      if(origin) response.setHeader("Access-Control-Allow-Origin",config.frontendOrigin);
      response.setHeader("X-Content-Type-Options","nosniff");
      response.setHeader("X-Frame-Options","DENY");
      response.setHeader("Referrer-Policy","strict-origin-when-cross-origin");
      response.setHeader("Permissions-Policy","camera=(), microphone=(), geolocation=()");
      response.setHeader("Content-Security-Policy","default-src 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'");
    } else {
      response.status(403).json({error:"Origin not allowed."});
      return;
    }
    response.setHeader("Vary","Origin");
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
    if (request.method === "OPTIONS") {
      response.sendStatus(204);
      return;
    }
    next();
  });
  app.use(express.json({ limit: "1mb" }));
  app.use(rateLimit);

  const requireInstructor = async (request, response, next) => {
    try {
      if (!auth.csrfSafe(request)) {
        response.status(403).json({ error: "CSRF validation failed." });
        return;
      }
      const session = await auth.requireMembership(request);
      if (!session) {
        response.status(401).json({ error: "Authentication is required." });
        return;
      }
      const authorised = session.memberships.some((membership) =>
        ["instructor", "organisation_admin", "platform_admin"].includes(membership.role),
      );
      if (!authorised) {
        response.status(403).json({ error: "Instructor access is required." });
        return;
      }
      request.auth = session;
      next();
    } catch (error) {
      next(error);
    }
  };

  const liveness = (_request, response) => {
    response.json({ status: "ok" });
  };
  app.get("/api/health/live", liveness);
  // Backward-compatible alias for existing callers and operational probes.
  app.get("/api/health", liveness);

  app.get("/api/health/ready", async (_request, response) => {
    let databaseReady = false;
    let mediaStorageReady = false;
    try {
      await db.pool.query("SELECT 1");
      databaseReady = true;
    } catch {
      databaseReady = false;
    }
    try {
      await mediaStorage.checkReady();
      mediaStorageReady = true;
    } catch {
      mediaStorageReady = false;
    }
    const ready = databaseReady && mediaStorageReady;
    response.status(ready ? 200 : 503).json({
      status: ready ? "ok" : "degraded",
      checks: {
        database: databaseReady ? "ok" : "unavailable",
        mediaStorage: mediaStorageReady ? "ok" : "unavailable",
      },
    });
  });

  app.get("/api/v1/admin/operations/metrics", async (request, response, next) => {
    try {
      const session = await auth.requireMembership(request);
      if (!session) {
        response.status(401).json({ error: "Authentication is required." });
        return;
      }
      if (!isPlatformAdminSession(session)) {
        response.status(403).json({ error: "Platform administrator access is required." });
        return;
      }
      let storage = { status: "unavailable", totalBytes: null, availableBytes: null };
      try {
        storage = await mediaStorage.getMetrics();
      } catch {
        storage = { status: "unavailable", totalBytes: null, availableBytes: null };
      }
      const endpoints = [...requestMetrics.values()].map((metric) => ({
        method: metric.method,
        route: metric.route,
        statusClass: metric.statusClass,
        count: metric.count,
        averageDurationMs: Math.round(metric.totalDurationMs / metric.count),
      }));
      response.json({
        uptimeSeconds: Math.floor(process.uptime()),
        requests: {
          total: endpoints.reduce((total, metric) => total + metric.count, 0),
          serverErrors: endpoints
            .filter((metric) => metric.statusClass === "5xx")
            .reduce((total, metric) => total + metric.count, 0),
          endpoints,
        },
        database: { status: "available" },
        storage,
        jobs: queue?.metrics?.() || { enabled: false, pendingCount: 0, activeCount: 0 },
      });
    } catch (error) {
      next(error);
    }
  });

  const plans = createPlans(db.pool);
  const notifications = notificationService || createNotificationService({ pool: db.pool, email });
  const billing = createBillingProvider(config);
  registerSessionRoutes(app, { auth });
  registerOrganisationRoutes(app, { db, auth, plans, billing });
  const invitations = createInvitations({ pool: db.pool, email, config, plans });
  registerInvitationRoutes(app, {
    db,
    auth,
    invitations,
    notifications,
    acceptHooks: [classInvitationAcceptHook],
  });
  const quizAttempts = createQuizAttempts(db.pool);
  registerClassRoutes(app, { db, auth, plans, invitations, notifications, quizAttempts });
  registerLearnerLessonRoutes(app, {
    db,
    auth,
    quizAttempts,
    mediaStorage,
    r2PublicBaseUrl: config.cloudflareR2PublicBaseUrl,
  });
  registerLessonReviewRoutes(app, { db, auth });
  registerDashboardRoutes(app, { db, auth });
  registerPublicCourseRoutes(app, { db });
  registerPracticalWorkRoutes(app, { db, auth });
  registerSubscriptionRoutes(app, { db, auth, plans });

  // A certificate that is due is issued without stopping the request that made it due.
  async function issueDueCertificate(learnerId, courseId) {
    try {
      return await tryAutoIssue(db.pool, notifications, { learnerId, courseId });
    } catch (error) {
      console.error("certificate_auto_issue_failed", { code: error?.code || "unknown" });
      return null;
    }
  }

  if (auth) {
    app.post("/api/v1/auth/register", async (request, response, next) => {
      try {
        const user = await auth.register(request.body || {});
        const verification = await auth.requestEmailVerification(user.id);
        response.status(201).json({
          user: {
            id: user.id,
            name: user.display_name,
            email: user.email,
          },
          verification: verification.rawToken
            ? { mode: "development", token: verification.rawToken }
            : { mode: "email" },
        });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.post("/api/v1/auth/email-verification/request", async (request, response, next) => {
      try {
        if (!auth.csrfSafe(request)) {
          response.status(403).json({ error: "CSRF validation failed." });
          return;
        }
        const session = await auth.requireMembership(request);
        if (!session) {
          response.status(401).json({ error: "Authentication is required." });
          return;
        }
        const result = await auth.requestEmailVerification(session.user_id);
        response.status(202).json({
          message: "Email verification instructions have been queued.",
          delivery: result.rawToken ? { mode: "development", token: result.rawToken } : { mode: "delivery-adapter" },
        });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/auth/email-verification/confirm", async (request, response, next) => {
      try {
        await auth.confirmEmailVerification(request.body?.token);
        response.json({ message: "Email address verified." });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.post("/api/v1/auth/bootstrap", async (request, response, next) => {
      try {
        const supplied = typeof request.body?.bootstrapToken === "string"
          ? request.body.bootstrapToken
          : "";
        const expected = config.platformBootstrapToken || "";
        if (!expected || expected.length < 32
            || supplied.length !== expected.length
            || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected))) {
          response.status(403).json({ error: "Bootstrap access is not authorised." });
          return;
        }
        const existing = await db.pool.query(`
          SELECT 1 FROM platform_administrators
          UNION ALL
          SELECT 1
          FROM organisation_memberships om
          JOIN roles r ON r.id=om.role_id
          WHERE r.name='platform_admin' AND om.status='active'
          LIMIT 1
        `);
        if (existing.rows.length) {
          response.status(409).json({ error: "A platform administrator already exists." });
          return;
        }
        const user = await auth.register({
          name: request.body?.name,
          email: request.body?.email,
          password: request.body?.password,
          termsAccepted: true,
          privacyAccepted: true,
        });
        await db.pool.query(`
          INSERT INTO platform_administrators (user_id)
          SELECT $1
          WHERE NOT EXISTS (SELECT 1 FROM platform_administrators)
            AND NOT EXISTS (
              SELECT 1 FROM organisation_memberships om
              JOIN roles r ON r.id=om.role_id
              WHERE r.name='platform_admin' AND om.status='active'
            )
        `, [user.id]);
        response.status(201).json({
          user: { id: user.id, name: user.display_name, email: user.email },
          membershipRole: "platform_admin",
        });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.post("/api/v1/auth/sessions", async (request, response, next) => {
      try {
        const result = await auth.login(
          request.body?.email,
          request.body?.password,
        );
        auth.setSessionCookies(response, result.session);
        response.json({
          user: result.user,
          memberships: result.memberships,
        });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.delete("/api/v1/auth/sessions/current", async (request, response, next) => {
      try {
        if (!auth.csrfSafe(request)) {
          response.status(403).json({ error: "CSRF validation failed." });
          return;
        }
        await auth.logout(request);
        response.setHeader("Set-Cookie", [
          "edtech_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
          "edtech_csrf=; Path=/; SameSite=Lax; Max-Age=0",
        ]);
        response.status(204).end();
      } catch (error) {
        next(error);
      }
    });

    app.delete("/api/v1/auth/sessions", async (request, response, next) => {
      try {
        if (!auth.csrfSafe(request)) {
          response.status(403).json({ error: "CSRF validation failed." });
          return;
        }
        const revoked = await auth.logoutAll(request);
        if (!revoked) {
          response.status(401).json({ error: "Authentication is required." });
          return;
        }
        response.setHeader("Set-Cookie", [
          "edtech_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0",
          "edtech_csrf=; Path=/; SameSite=Lax; Max-Age=0",
        ]);
        response.status(204).end();
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/auth/password-reset/request", async (request, response, next) => {
      try {
        const result = await auth.requestPasswordReset(request.body?.email);
        response.status(202).json({
          message: "If an account exists, recovery instructions will be sent if email delivery is available.",
          delivery: result.rawToken ? { mode: "development", token: result.rawToken } : { mode: "delivery-adapter" },
        });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/auth/password-reset/confirm", async (request, response, next) => {
      try {
        await auth.confirmPasswordReset(request.body?.token, request.body?.password);
        response.status(200).json({ message: "Password updated. All sessions have been revoked." });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.get("/api/v1/users/me", async (request, response, next) => {
      try {
        const session = await auth.requireMembership(request);
        if (!session) {
          response.status(401).json({ error: "Authentication is required." });
          return;
        }
        const profile = await db.pool.query(
          "SELECT learning_preferences_json FROM user_profiles WHERE user_id=$1",
          [session.user_id],
        );
        response.json({
          id: session.user_id,
          email: session.email,
          name: session.display_name,
          locale: session.locale,
          learningPreferences: profile.rows[0]?.learning_preferences_json || {},
          emailVerified: Boolean(session.email_verified_at),
          memberships: session.memberships,
        });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/users/me", async (request, response, next) => {
      try {
        if (!auth.csrfSafe(request)) {
          response.status(403).json({ error: "CSRF validation failed." });
          return;
        }
        const session = await auth.requireMembership(request);
        if (!session) {
          response.status(401).json({ error: "Authentication is required." });
          return;
        }
        const name = typeof request.body?.name === "string" ? request.body.name.trim() : "";
        if (name.length < 2 || name.length > 100) {
          response.status(400).json({ error: "Name must contain 2 to 100 characters." });
          return;
        }
        const locale = isUiLocale(request.body?.locale)
          ? request.body.locale
          : "en";
        const learningPreferences = request.body?.learningPreferences
          && typeof request.body.learningPreferences === "object"
          ? request.body.learningPreferences
          : {};
        await db.pool.query(`
          UPDATE users
          SET display_name=$2,locale=$3,updated_at=now()
          WHERE id=$1
        `, [session.user_id,name,locale]);
        await db.pool.query(`
          INSERT INTO user_profiles (user_id,learning_preferences_json)
          VALUES ($1,$2::jsonb)
          ON CONFLICT (user_id) DO UPDATE SET
            learning_preferences_json=EXCLUDED.learning_preferences_json,
            updated_at=now()
        `, [session.user_id,JSON.stringify(learningPreferences)]);
        response.json({ id: session.user_id, name, locale, learningPreferences });
      } catch (error) {
        next(error);
      }
    });

    const requireSession = async (request, response) => {
      if (!auth.csrfSafe(request) && ["POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
        response.status(403).json({ error: "CSRF validation failed." });
        return null;
      }
      const session = await auth.requireMembership(request);
      if (!session) {
        response.status(401).json({ error: "Authentication is required." });
        return null;
      }
      return session;
    };

    const membershipForOrg = (session, organisationId) =>
      session.memberships.find((membership) => membership.organisation_id === organisationId);

    const canManageOrg = (session, organisationId) =>
      session.memberships.some((membership) =>
        membership.organisation_id === organisationId
        && ["organisation_admin", "platform_admin"].includes(membership.role),
      );

    app.post("/api/v1/organisations", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        if (!session.memberships.some((membership) => membership.role === "platform_admin")) {
          response.status(403).json({ error: "Platform administrator access is required." });
          return;
        }
        const name = cleanText(request.body?.name, 200);
        const slug = cleanText(request.body?.slug, 100)?.toLowerCase();
        if (!name || !slug || !/^[a-z0-9-]+$/.test(slug)) {
          response.status(400).json({ error: "Valid organisation name and slug are required." });
          return;
        }
        const type = ["school", "ngo", "training_centre", "other"].includes(request.body?.organisationType)
          ? request.body.organisationType
          : "other";
        const result = await db.pool.query(`
          INSERT INTO organisations
            (name, slug, description, organisation_type, contact_email, contact_phone, location, status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,'active')
          RETURNING *
        `, [
          name,
          slug,
          cleanText(request.body?.description, 2000) || "",
          type,
          cleanText(request.body?.contactEmail, 254),
          cleanText(request.body?.contactPhone, 50),
          cleanText(request.body?.location, 300),
        ]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id, actor_id, action, resource_type, resource_id)
          VALUES ($1,$2,'organisation.created','organisation',$3::text)
        `, [result.rows[0].id, session.user_id, result.rows[0].id]);
        response.status(201).json({ organisation: result.rows[0] });
      } catch (error) {
        if (error.code === "23505") {
          response.status(409).json({ error: "Organisation slug already exists." });
          return;
        }
        next(error);
      }
    });

    app.get("/api/v1/organisations", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const result = platformAdmin
          ? await db.pool.query("SELECT * FROM organisations ORDER BY name")
          : await db.pool.query(`
              SELECT o.* FROM organisations o
              JOIN organisation_memberships om ON om.organisation_id=o.id
              WHERE om.user_id=$1 AND om.status='active'
              ORDER BY o.name
            `, [session.user_id]);
        response.json({ organisations: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/organisations/:organisationId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.params.organisationId;
        if (!canManageOrg(session, organisationId)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const status = request.body?.status;
        if (status !== undefined && !["active", "suspended"].includes(status)) {
          response.status(400).json({ error: "Organisation status must be active or suspended." });
          return;
        }
        const result = await db.pool.query(`
          UPDATE organisations SET
            name=COALESCE(NULLIF($2,''),name),
            description=COALESCE($3,description),
            organisation_type=COALESCE($4,organisation_type),
            contact_email=COALESCE($5,contact_email),
            contact_phone=COALESCE($6,contact_phone),
            location=COALESCE($7,location),
            status=COALESCE($8,status),
            updated_at=now()
          WHERE id=$1
          RETURNING *
        `, [
          organisationId,
          cleanText(request.body?.name, 200) || "",
          request.body?.description === undefined ? null : cleanText(request.body.description, 2000),
          ["school", "ngo", "training_centre", "other"].includes(request.body?.organisationType)
            ? request.body.organisationType : null,
          request.body?.contactEmail === undefined ? null : cleanText(request.body.contactEmail, 254),
          request.body?.contactPhone === undefined ? null : cleanText(request.body.contactPhone, 50),
          request.body?.location === undefined ? null : cleanText(request.body.location, 300),
          status || null,
        ]);
        if (!result.rows.length) {
          response.status(404).json({ error: "Organisation not found." });
          return;
        }
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'organisation.updated','organisation',$1)
        `, [organisationId, session.user_id]);
        response.json({ organisation: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/organisations/:organisationId/settings", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.params.organisationId;
        if (!canManageOrg(session, organisationId)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const organisation = await db.pool.query(
          "SELECT * FROM organisations WHERE id=$1",
          [organisationId],
        );
        if (!organisation.rows.length) {
          response.status(404).json({ error: "Organisation not found." });
          return;
        }
        const settings = await db.pool.query(
          "SELECT settings_json FROM organisation_settings WHERE organisation_id=$1",
          [organisationId],
        );
        response.json({
          organisation: organisation.rows[0],
          settings: settings.rows[0]?.settings_json || {},
        });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/organisations/:organisationId/settings", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.params.organisationId;
        if (!canManageOrg(session, organisationId)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const settings = request.body?.settings;
        if (!settings || typeof settings !== "object" || Array.isArray(settings)) {
          response.status(400).json({ error: "Settings must be a JSON object." });
          return;
        }
        const result = await db.pool.query(`
          INSERT INTO organisation_settings (organisation_id,settings_json)
          VALUES ($1,$2::jsonb)
          ON CONFLICT (organisation_id) DO UPDATE SET
            settings_json=EXCLUDED.settings_json,
            updated_at=now()
          RETURNING *
        `, [organisationId, JSON.stringify(settings)]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'organisation.settings.updated','organisation',$3)
        `, [organisationId, session.user_id, organisationId]);
        response.json({ settings: result.rows[0].settings_json });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/organisations/:organisationId/members", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.params.organisationId;
        if (!canManageOrg(session, organisationId) && !session.memberships.some((m) => m.organisation_id === organisationId && m.role === "instructor")) {
          response.status(403).json({ error: "Organisation access is required." });
          return;
        }
        const [result, classes, attempts] = await Promise.all([
          db.pool.query(`
            SELECT u.id,u.email,u.display_name,u.status,
                   r.name AS role,om.status AS membership_status,
                   om.id AS membership_id,om.created_at AS joined_at
            FROM organisation_memberships om
            JOIN users u ON u.id=om.user_id
            JOIN roles r ON r.id=om.role_id
            WHERE om.organisation_id=$1
            ORDER BY u.display_name
          `, [organisationId]),
          db.pool.query(`
            SELECT cm.learner_id,c.title,
                   (SELECT count(*) FROM (${classLessonIdsSql("c")}) taught) AS lesson_count
            FROM class_members cm
            JOIN classes c ON c.id=cm.class_id
            WHERE c.organisation_id=$1 AND c.status='active' AND cm.status='active'
            ORDER BY c.title
          `, [organisationId]),
          db.pool.query(`
            SELECT cm.learner_id,count(DISTINCT a.lesson_id) AS attempted
            FROM class_members cm
            JOIN classes c ON c.id=cm.class_id
            JOIN lesson_quiz_attempts a ON a.learner_id=cm.learner_id
              AND a.lesson_id IN (${classLessonIdsSql("c")})
            WHERE c.organisation_id=$1 AND c.status='active' AND cm.status='active'
            GROUP BY cm.learner_id
          `, [organisationId]),
        ]);
        const attempted = new Map(attempts.rows.map((row) => [row.learner_id, Number(row.attempted)]));
        response.json({
          members: result.rows.map((member) => {
            const own = classes.rows.filter((row) => row.learner_id === member.id);
            return {
              ...member,
              classes: own.map((row) => row.title),
              lessons_assigned: own.reduce((total, row) => total + Number(row.lesson_count), 0),
              lessons_attempted: attempted.get(member.id) || 0,
            };
          }),
        });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/memberships/:membershipId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const membershipResult = await db.pool.query(`
          SELECT om.*,r.name AS current_role
          FROM organisation_memberships om
          JOIN roles r ON r.id=om.role_id
          WHERE om.id=$1
        `, [request.params.membershipId]);
        if (!membershipResult.rows.length) {
          response.status(404).json({ error: "Membership not found." });
          return;
        }
        const membership = membershipResult.rows[0];
        if (!canManageOrg(session, membership.organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const status = request.body?.status;
        const roleName = request.body?.role;
        if (status && !["active", "suspended", "removed"].includes(status)) {
          response.status(400).json({ error: "Invalid membership status." });
          return;
        }
        if (roleName && !["learner", "instructor", "organisation_admin"].includes(roleName)) {
          response.status(400).json({ error: "Invalid membership role." });
          return;
        }
        const result = await db.pool.query(`
          UPDATE organisation_memberships om SET
            status=COALESCE($2,status),
            role_id=CASE WHEN $3='' THEN role_id ELSE (SELECT id FROM roles WHERE name=$3) END,
            updated_at=now()
          WHERE om.id=$1
          RETURNING *
        `, [membership.id, status || null, roleName || ""]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id,metadata_json)
          VALUES ($1,$2,'membership.updated','organisation_membership',$3,$4::jsonb)
        `, [membership.organisation_id, session.user_id, membership.id, JSON.stringify({ status, role: roleName })]);
        response.json({ membership: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/learner/enrolments/me", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const result = await db.pool.query(`
          SELECT e.*, c.id AS course_id,c.title AS course_title,c.description AS course_description,
                 c.status AS course_status,c.languages,c.completion_rules_json,
                 cp.progress AS course_progress,cp.status AS course_progress_status,
                 cp.completed_at AS course_completed_at
          FROM enrolments e
          LEFT JOIN courses c ON c.id=COALESCE(e.course_id,(
            SELECT pc.course_id FROM programme_courses pc
            WHERE pc.programme_id=e.programme_id ORDER BY pc.position LIMIT 1
          ))
          LEFT JOIN course_progress cp
            ON cp.learner_id=e.learner_id AND cp.course_id=c.id
          WHERE e.learner_id=$1 AND e.status='active'
          ORDER BY e.created_at DESC
        `, [session.user_id]);
        response.json({ enrolments: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/learner/enrolments", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.body?.organisationId;
        const courseId = request.body?.courseId;
        const learnerId = request.body?.learnerId || session.user_id;
        if (!organisationId || !courseId) {
          response.status(400).json({ error: "Organisation and course are required." });
          return;
        }
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const organisationAdmin = canManageOrg(session, organisationId);
        if (learnerId !== session.user_id && !platformAdmin && !organisationAdmin) {
          response.status(403).json({ error: "Learner enrolment authority is required." });
          return;
        }
        const course = await db.pool.query(`
          SELECT c.id,c.title,c.ownership_type,c.organisation_id
          FROM courses c
          WHERE c.id=$1
            AND (
              c.ownership_type='platform'
              OR c.organisation_id=$2
              OR EXISTS (
                SELECT 1 FROM course_licenses cl
                WHERE cl.course_id=c.id AND cl.organisation_id=$2
                  AND cl.status='active'
                  AND (cl.starts_at IS NULL OR cl.starts_at<=now())
                  AND (cl.ends_at IS NULL OR cl.ends_at>=now())
              )
            )
        `, [courseId, organisationId]);
        if (!course.rows.length) {
          response.status(404).json({ error: "Course is not available to this organisation." });
          return;
        }
        const membership = await db.pool.query(`
          SELECT 1 FROM organisation_memberships om
          JOIN roles r ON r.id=om.role_id
          WHERE om.organisation_id=$1 AND om.user_id=$2
            AND om.status='active' AND r.name='learner'
          LIMIT 1
        `, [organisationId, learnerId]);
        if (!membership.rows.length) {
          response.status(400).json({ error: "Learner must be an active organisation member." });
          return;
        }
        const result = await db.pool.query(`
          INSERT INTO enrolments
            (organisation_id,learner_id,course_id,scope_type,status,starts_at,ends_at)
          VALUES ($1,$2,$3,'course','active',$4,$5)
          ON CONFLICT (learner_id,organisation_id,programme_id,cohort_id,course_id)
          DO UPDATE SET status='active',starts_at=COALESCE(EXCLUDED.starts_at,enrolments.starts_at),
                        ends_at=COALESCE(EXCLUDED.ends_at,enrolments.ends_at),updated_at=now()
          RETURNING *
        `, [
          organisationId,
          learnerId,
          courseId,
          request.body?.startsAt || null,
          request.body?.endsAt || null,
        ]);
        await db.pool.query(`
          INSERT INTO learning_events
            (learner_id,organisation_id,course_id,event_type,dedupe_key,payload_json)
          VALUES ($1,$2,$3,'course_enrolled',$4,$5::jsonb)
          ON CONFLICT DO NOTHING
        `, [
          learnerId,
          organisationId,
          courseId,
          `course-enrolled:${learnerId}:${organisationId}:${courseId}`,
          JSON.stringify({ scopeType:"course", enrolmentId:result.rows[0].id }),
        ]);
        await notifications.notifyUser({
          userId: learnerId,
          organisationId,
          title: "Course enrolment confirmed",
          body: `You are enrolled in ${course.rows[0].title}.`,
          eventType: "enrolment_created",
          destination: "/pages/learner/my-learning.html",
          dedupeKey: `course-enrolment:${result.rows[0].id}`,
        });
        response.status(201).json({ enrolment: result.rows[0] });
      } catch (error) {
        if (error.code === "23505") {
          response.status(409).json({ error: "Learner is already enrolled in this course." });
          return;
        }
        next(error);
      }
    });

    app.get("/api/v1/learner/dashboard", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const [courses, completedLessons, activities, certificates, assessmentResults, recommended] = await Promise.all([
          db.pool.query(`
            SELECT c.id,c.title,cp.progress,cp.status,cp.completed_at,
                   count(lp.lesson_id) FILTER (WHERE lp.status='completed')::int AS completed_lesson_count
            FROM enrolments e
            JOIN courses c ON c.id=COALESCE(e.course_id,(
            SELECT pc.course_id FROM programme_courses pc
            WHERE pc.programme_id=e.programme_id ORDER BY pc.position LIMIT 1
          ))
            LEFT JOIN course_progress cp ON cp.course_id=c.id AND cp.learner_id=$1
            LEFT JOIN modules m ON m.course_id=c.id
            LEFT JOIN lesson_progress lp ON lp.lesson_id IN (
              SELECT l.id FROM lessons l WHERE l.module_id=m.id
            ) AND lp.learner_id=$1
            WHERE e.learner_id=$1 AND e.status='active'
            GROUP BY c.id,c.title,cp.progress,cp.status,cp.completed_at
            ORDER BY c.title
          `, [session.user_id]),
          db.pool.query(
            "SELECT count(*)::int AS count FROM lesson_progress WHERE learner_id=$1 AND status='completed'",
            [session.user_id],
          ),
          db.pool.query(
            "SELECT activity_type,activity_json,occurred_at FROM lesson_activity WHERE learner_id=$1 ORDER BY occurred_at DESC LIMIT 10",
            [session.user_id],
          ),
          db.pool.query(
            "SELECT count(*)::int AS count FROM certificate_issuances WHERE learner_id=$1 AND revoked_at IS NULL",
            [session.user_id],
          ),
          db.pool.query(`
            SELECT a.title,ar.score,ar.max_score,ar.passed,ar.calculated_at
            FROM assessment_results ar
            JOIN assessment_attempts aa ON aa.id=ar.attempt_id
            JOIN assessment_versions av ON av.id=aa.assessment_version_id
            JOIN assessments a ON a.id=av.assessment_id
            WHERE aa.learner_id=$1
            ORDER BY ar.calculated_at DESC
            LIMIT 10
          `, [session.user_id]),
          db.pool.query(`
            SELECT DISTINCT l.id,l.title,l.description,l.status,
                   m.course_id,l.updated_at
            FROM lessons l
            JOIN modules m ON m.id=l.module_id
            JOIN courses c ON c.id=m.course_id
            JOIN enrolments e ON e.learner_id=$1 AND e.status='active'
              AND (e.course_id=c.id OR e.cohort_id IS NOT NULL)
            LEFT JOIN lesson_progress lp ON lp.learner_id=$1 AND lp.lesson_id=l.id
            WHERE l.status='published'
              AND l.published_lesson_version_id IS NOT NULL
              AND COALESCE(lp.status,'not_started') <> 'completed'
            ORDER BY l.updated_at DESC
            LIMIT 6
          `, [session.user_id]),
        ]);
        response.json({
          courses: courses.rows,
          lessonsCompleted: completedLessons.rows[0].count,
          recentActivity: activities.rows,
          certificatesEarned: certificates.rows[0].count,
          assessmentResults: assessmentResults.rows,
          recommendedLessons: recommended.rows,
        });
      } catch (error) {
        next(error);
      }
    });

    app.put("/api/v1/learner/progress/lessons/:lessonId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const progress = Number(request.body?.progress);
        if (!Number.isFinite(progress) || progress < 0 || progress > 100) {
          response.status(400).json({ error: "Progress must be between 0 and 100." });
          return;
        }
        const status = progress >= 100
          ? "completed"
          : progress > 0
            ? "in_progress"
            : "not_started";
        const lesson = await db.pool.query(`
          SELECT l.*,lv.status AS version_status,c.id AS course_id,c.completion_rules_json
          FROM lessons l
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          LEFT JOIN lesson_versions lv ON lv.id=(
            SELECT id FROM lesson_versions
            WHERE lesson_id=l.id ORDER BY version DESC LIMIT 1
          )
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length || lesson.rows[0].status !== "published") {
          response.status(404).json({ error: "Published lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        if (!await canOpenLesson(db.pool, session, row)) {
          response.status(404).json({ error: "Published lesson not found." });
          return;
        }
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`
            INSERT INTO lesson_progress
              (learner_id,lesson_id,progress,status,completed_at,exercise_completed_at,last_activity_at)
            VALUES (
              $1,$2,$3,$4,
              CASE WHEN $4='completed' THEN now() ELSE NULL END,
              CASE WHEN $5=true THEN now() ELSE NULL END,
              now()
            )
            ON CONFLICT (learner_id,lesson_id) DO UPDATE SET
              progress=GREATEST(lesson_progress.progress,EXCLUDED.progress),
              status=CASE WHEN EXCLUDED.status='completed' THEN 'completed' ELSE lesson_progress.status END,
              completed_at=COALESCE(EXCLUDED.completed_at,lesson_progress.completed_at),
              exercise_completed_at=COALESCE(EXCLUDED.exercise_completed_at,lesson_progress.exercise_completed_at),
              last_activity_at=now(),
              updated_at=now()
          `, [session.user_id,row.id,progress,status,request.body?.exerciseCompleted === true]);
          await client.query(`
            INSERT INTO lesson_activity
              (learner_id,lesson_id,activity_type,activity_json,occurred_at)
            VALUES ($1,$2,$3,$4::jsonb,now())
          `, [
            session.user_id,
            row.id,
            status === "completed" ? "lesson_completed" : "lesson_progress",
            JSON.stringify({ progress, exerciseCompleted: request.body?.exerciseCompleted === true }),
          ]);
          await client.query(`
            INSERT INTO learning_events
              (learner_id,organisation_id,course_id,lesson_id,lesson_version_id,event_type,dedupe_key,payload_json)
            VALUES ($1,$2,$3,$4,NULL,$5,$6,$7::jsonb)
            ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
          `, [
            session.user_id,
            null,
            row.course_id,
            row.id,
            status === "completed" ? "lesson_completed" : "lesson_started",
            `lesson-progress:${session.user_id}:${row.id}:${status}`,
            JSON.stringify({ progress,exerciseCompleted:request.body?.exerciseCompleted === true }),
          ]);
          if (row.course_id) {
            // The course is complete once every published lesson in it is complete.
            const lessons = await client.query(`
              SELECT count(*) AS total,
                     count(lp.lesson_id) FILTER (WHERE lp.status='completed') AS completed
              FROM lessons l
              JOIN modules m ON m.id=l.module_id
              LEFT JOIN lesson_progress lp ON lp.lesson_id=l.id AND lp.learner_id=$1
              WHERE m.course_id=$2 AND l.status='published'
            `, [session.user_id,row.course_id]);
            const total = Number(lessons.rows[0].total);
            const completed = Number(lessons.rows[0].completed);
            const courseProgress = total ? Math.round((completed / total) * 100) : 0;
            await client.query(`
              INSERT INTO course_progress
                (learner_id,course_id,progress,status,completed_at,last_activity_at)
              VALUES ($1,$2,$3,
                      CASE WHEN $3>=100 THEN 'completed' WHEN $3>0 THEN 'in_progress' ELSE 'not_started' END,
                      CASE WHEN $3>=100 THEN now() ELSE NULL END,now())
              ON CONFLICT (learner_id,course_id) DO UPDATE SET
                progress=GREATEST(course_progress.progress,EXCLUDED.progress),
                status=CASE
                  WHEN course_progress.status='completed' OR EXCLUDED.status='completed' THEN 'completed'
                  WHEN GREATEST(course_progress.progress,EXCLUDED.progress)>0 THEN 'in_progress'
                  ELSE 'not_started'
                END,
                completed_at=COALESCE(course_progress.completed_at,EXCLUDED.completed_at),
                last_activity_at=now(),
                updated_at=now()
            `, [session.user_id,row.course_id,courseProgress]);
            if (courseProgress >= 100) {
              await client.query(`
                INSERT INTO learning_events
                  (learner_id,course_id,event_type,dedupe_key,payload_json)
                VALUES ($1,$2,'course_completed',$3,$4::jsonb)
                ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
              `, [
                session.user_id,row.course_id,
                `course-completed:${session.user_id}:${row.course_id}`,
                JSON.stringify({ progress: courseProgress }),
              ]);
            }
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        const certificate = row.course_id ? await issueDueCertificate(session.user_id, row.course_id) : null;
        response.json({ lessonId: row.id, progress, status, certificateIssued: Boolean(certificate) });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/programmes", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.query.organisationId;
        if (!organisationId || !session.memberships.some((m) => m.organisation_id === organisationId)) {
          response.status(403).json({ error: "Organisation access is required." });
          return;
        }
        const result = await db.pool.query(
          "SELECT * FROM programmes WHERE organisation_id=$1 ORDER BY created_at DESC",
          [organisationId],
        );
        response.json({ programmes: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/programmes", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.body?.organisationId;
        if (!canManageOrg(session, organisationId)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const title = cleanText(request.body?.title, 200);
        if (!title) {
          response.status(400).json({ error: "Programme title is required." });
          return;
        }
        const status = ["draft", "active", "completed", "suspended"].includes(request.body?.status)
          ? request.body.status : "draft";
        const objectives = Array.isArray(request.body?.learningObjectives)
          ? request.body.learningObjectives.filter((item) => typeof item === "string").slice(0, 20)
          : [];
        const result = await db.pool.query(`
          INSERT INTO programmes
            (organisation_id,title,description,status,learning_objectives,intended_audience,duration,starts_at,ends_at,target_learner_ids)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          RETURNING *
        `, [
          organisationId,title,
          cleanText(request.body?.description, 2000) || "",
          status,objectives,
          cleanText(request.body?.intendedAudience, 500) || "",
          cleanText(request.body?.duration, 100) || "",
          request.body?.startsAt || null,
          request.body?.endsAt || null,
          Array.isArray(request.body?.targetLearnerIds)
            ? [...new Set(request.body.targetLearnerIds.filter((id) => typeof id === "string"))]
            : [],
        ]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'programme.created','programme',$3)
        `, [organisationId, session.user_id, result.rows[0].id]);
        response.status(201).json({ programme: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/programmes/:programmeId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const existing = await db.pool.query("SELECT * FROM programmes WHERE id=$1", [request.params.programmeId]);
        if (!existing.rows.length) {
          response.status(404).json({ error: "Programme not found." });
          return;
        }
        const programme = existing.rows[0];
        if (!canManageOrg(session, programme.organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const status = request.body?.status;
        if (status !== undefined && !["draft","active","completed","suspended"].includes(status)) {
          response.status(400).json({ error: "Invalid programme status." });
          return;
        }
        const objectives = request.body?.learningObjectives === undefined
          ? programme.learning_objectives
          : request.body.learningObjectives.filter((item) => typeof item === "string").slice(0,20);
        const targetLearnerIds = request.body?.targetLearnerIds === undefined
          ? programme.target_learner_ids
          : [...new Set(request.body.targetLearnerIds.filter((item) => typeof item === "string"))];
        const result = await db.pool.query(`
          UPDATE programmes SET
            title=COALESCE($2,title),
            description=COALESCE($3,description),
            status=COALESCE($4,status),
            learning_objectives=$5,
            intended_audience=COALESCE($6,intended_audience),
            duration=COALESCE($7,duration),
            starts_at=COALESCE($8,starts_at),
            ends_at=COALESCE($9,ends_at),
            target_learner_ids=$10,
            updated_at=now()
          WHERE id=$1 RETURNING *
        `, [
          programme.id,
          cleanText(request.body?.title, 200),
          request.body?.description === undefined ? null : cleanText(request.body.description,2000),
          status || null, objectives,
          request.body?.intendedAudience === undefined ? null : cleanText(request.body.intendedAudience,500),
          request.body?.duration === undefined ? null : cleanText(request.body.duration,100),
          request.body?.startsAt || null,
          request.body?.endsAt || null,
          targetLearnerIds,
        ]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'programme.updated','programme',$3)
        `, [programme.organisation_id,session.user_id,programme.id]);
        response.json({ programme: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/programmes/:programmeId/courses", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const programme = await db.pool.query(
          "SELECT * FROM programmes WHERE id=$1",
          [request.params.programmeId],
        );
        if (!programme.rows.length) {
          response.status(404).json({ error: "Programme not found." });
          return;
        }
        if (!session.memberships.some((m) => m.organisation_id === programme.rows[0].organisation_id)
            && !session.memberships.some((m) => m.role === "platform_admin")) {
          response.status(403).json({ error: "Organisation access is required." });
          return;
        }
        const result = await db.pool.query(`
          SELECT c.*,pc.position
          FROM programme_courses pc
          JOIN courses c ON c.id=pc.course_id
          WHERE pc.programme_id=$1
          ORDER BY pc.position
        `, [programme.rows[0].id]);
        response.json({ courses: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.put("/api/v1/programmes/:programmeId/courses", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const programme = await db.pool.query(
          "SELECT * FROM programmes WHERE id=$1",
          [request.params.programmeId],
        );
        if (!programme.rows.length) {
          response.status(404).json({ error: "Programme not found." });
          return;
        }
        if (!canManageOrg(session, programme.rows[0].organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const courseIds = Array.isArray(request.body?.courseIds)
          ? [...new Set(request.body.courseIds.filter((id) => typeof id === "string"))]
          : [];
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("DELETE FROM programme_courses WHERE programme_id=$1", [programme.rows[0].id]);
          for (let index = 0; index < courseIds.length; index += 1) {
            const course = await client.query(`
              SELECT id FROM courses
              WHERE id=$1
                AND (
                  ownership_type='platform'
                  OR organisation_id=$2
                  OR EXISTS (
                    SELECT 1 FROM course_licenses
                    WHERE course_id=$1 AND organisation_id=$2
                      AND status='active'
                  )
                )
            `, [courseIds[index], programme.rows[0].organisation_id]);
            if (!course.rows.length) {
              throw Object.assign(new Error("A course is not available to this organisation."), { status: 400, code: "COURSE_NOT_AVAILABLE" });
            }
            await client.query(`
              INSERT INTO programme_courses (programme_id,course_id,position)
              VALUES ($1,$2,$3)
            `, [programme.rows[0].id, courseIds[index], index]);
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'programme.courses.updated','programme',$3)
        `, [programme.rows[0].organisation_id, session.user_id, programme.rows[0].id]);
        response.json({ programmeId: programme.rows[0].id, courseIds });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.get("/api/v1/cohorts", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.query.organisationId;
        if (!organisationId || !session.memberships.some((m) => m.organisation_id === organisationId)) {
          response.status(403).json({ error: "Organisation access is required." });
          return;
        }
        const result = await db.pool.query(`
          SELECT c.*,
                 p.title AS programme_title,
                 (SELECT count(*)::int FROM enrolments e WHERE e.cohort_id=c.id AND e.status='active') AS learner_count
          FROM cohorts c
          JOIN programmes p ON p.id=c.programme_id
          WHERE c.organisation_id=$1
          ORDER BY c.created_at DESC
        `, [organisationId]);
        response.json({ cohorts: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/cohorts", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.body?.organisationId;
        if (!canManageOrg(session, organisationId)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const title = cleanText(request.body?.title, 200);
        const programmeId = request.body?.programmeId;
        if (!title || !programmeId) {
          response.status(400).json({ error: "Cohort title and programme are required." });
          return;
        }
        const programme = await db.pool.query(
          "SELECT id FROM programmes WHERE id=$1 AND organisation_id=$2",
          [programmeId, organisationId],
        );
        if (!programme.rows.length) {
          response.status(404).json({ error: "Programme not found in organisation." });
          return;
        }
        const status = ["draft","active","completed","suspended"].includes(request.body?.status)
          ? request.body.status : "draft";
        const result = await db.pool.query(`
          INSERT INTO cohorts
            (organisation_id,programme_id,title,starts_at,ends_at,status)
          VALUES ($1,$2,$3,$4,$5,$6)
          RETURNING *
        `, [organisationId,programmeId,title,request.body?.startsAt||null,request.body?.endsAt||null,status]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'cohort.created','cohort',$3)
        `, [organisationId,session.user_id,result.rows[0].id]);
        response.status(201).json({ cohort: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/cohorts/:cohortId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const existing = await db.pool.query("SELECT * FROM cohorts WHERE id=$1", [request.params.cohortId]);
        if (!existing.rows.length) {
          response.status(404).json({ error: "Cohort not found." });
          return;
        }
        const cohort = existing.rows[0];
        if (!canManageOrg(session, cohort.organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const status = request.body?.status;
        if (status !== undefined && !["draft","active","completed","suspended"].includes(status)) {
          response.status(400).json({ error: "Invalid cohort status." });
          return;
        }
        const result = await db.pool.query(`
          UPDATE cohorts SET
            title=COALESCE($2,title),
            starts_at=COALESCE($3,starts_at),
            ends_at=COALESCE($4,ends_at),
            status=COALESCE($5,status),
            updated_at=now()
          WHERE id=$1 RETURNING *
        `, [
          cohort.id,
          cleanText(request.body?.title,200),
          request.body?.startsAt || null,
          request.body?.endsAt || null,
          status || null,
        ]);
        response.json({ cohort: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/cohorts/:cohortId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const cohort = await db.pool.query(`
          SELECT c.*,p.title AS programme_title
          FROM cohorts c
          JOIN programmes p ON p.id=c.programme_id
          WHERE c.id=$1
        `, [request.params.cohortId]);
        if (!cohort.rows.length) {
          response.status(404).json({ error: "Cohort not found." });
          return;
        }
        const row = cohort.rows[0];
        if (!session.memberships.some((m) => m.organisation_id === row.organisation_id)
            && !session.memberships.some((m) => m.role === "platform_admin")) {
          response.status(403).json({ error: "Organisation access is required." });
          return;
        }
        const [learners, instructors, courses] = await Promise.all([
          db.pool.query(`
            SELECT u.id,u.display_name,u.email,e.status,e.created_at
            FROM enrolments e
            JOIN users u ON u.id=e.learner_id
            WHERE e.cohort_id=$1
            ORDER BY u.display_name
          `, [row.id]),
          db.pool.query(`
            SELECT u.id,u.display_name,u.email
            FROM cohort_instructors ci
            JOIN users u ON u.id=ci.user_id
            WHERE ci.cohort_id=$1
            ORDER BY u.display_name
          `, [row.id]),
          db.pool.query(`
            SELECT c.*,cc.position
            FROM cohort_courses cc
            JOIN courses c ON c.id=cc.course_id
            WHERE cc.cohort_id=$1
            ORDER BY cc.position
          `, [row.id]),
        ]);
        response.json({
          cohort: row,
          learners: learners.rows,
          instructors: instructors.rows,
          courses: courses.rows,
        });
      } catch (error) {
        next(error);
      }
    });

    app.put("/api/v1/cohorts/:cohortId/courses", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const cohort = await db.pool.query(
          "SELECT * FROM cohorts WHERE id=$1",
          [request.params.cohortId],
        );
        if (!cohort.rows.length) {
          response.status(404).json({ error: "Cohort not found." });
          return;
        }
        if (!canManageOrg(session, cohort.rows[0].organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const courseIds = Array.isArray(request.body?.courseIds)
          ? [...new Set(request.body.courseIds.filter((id) => typeof id === "string"))]
          : [];
        const previousCourses = await db.pool.query(
          "SELECT course_id FROM cohort_courses WHERE cohort_id=$1",
          [cohort.rows[0].id],
        );
        const previouslyAssigned = new Set(previousCourses.rows.map((item) => item.course_id));
        const newlyAssignedCourseIds = courseIds.filter((id) => !previouslyAssigned.has(id));
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("DELETE FROM cohort_courses WHERE cohort_id=$1", [cohort.rows[0].id]);
          for (let index = 0; index < courseIds.length; index += 1) {
            const available = await client.query(`
              SELECT pc.course_id
              FROM programme_courses pc
              JOIN courses c ON c.id=pc.course_id
              WHERE pc.programme_id=$1 AND pc.course_id=$2
            `, [cohort.rows[0].programme_id, courseIds[index]]);
            if (!available.rows.length) {
              throw Object.assign(new Error("Cohort courses must be assigned to the programme first."), { status: 400, code: "COURSE_NOT_IN_PROGRAMME" });
            }
            await client.query(`
              INSERT INTO cohort_courses (cohort_id,course_id,position)
              VALUES ($1,$2,$3)
            `, [cohort.rows[0].id, courseIds[index], index]);
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        if (newlyAssignedCourseIds.length) {
          const [courses, learners] = await Promise.all([
            db.pool.query(
              `SELECT id,title FROM courses WHERE id IN (${newlyAssignedCourseIds.map((_id, index) => `$${index + 1}`).join(",")})`,
              newlyAssignedCourseIds,
            ),
            db.pool.query(
              "SELECT learner_id FROM enrolments WHERE cohort_id=$1 AND status='active'",
              [cohort.rows[0].id],
            ),
          ]);
          for (const learner of learners.rows) {
            for (const course of courses.rows) {
              await notifications.notifyUser({
                userId: learner.learner_id,
                organisationId: cohort.rows[0].organisation_id,
                title: "Course assigned",
                body: `${course.title} has been assigned to your cohort.`,
                eventType: "course_assigned",
                destination: "/pages/learner/my-learning.html",
                dedupeKey: `cohort-course-assigned:${cohort.rows[0].id}:${course.id}`,
              });
            }
          }
        }
        response.json({ cohortId: cohort.rows[0].id, courseIds });
      } catch (error) {
        if (error.status) {
          response.status(error.status).json({ error: error.message, code: error.code });
          return;
        }
        next(error);
      }
    });

    app.post("/api/v1/cohorts/:cohortId/instructors", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const cohort = await db.pool.query("SELECT * FROM cohorts WHERE id=$1", [request.params.cohortId]);
        if (!cohort.rows.length) {
          response.status(404).json({ error: "Cohort not found." });
          return;
        }
        if (!canManageOrg(session, cohort.rows[0].organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const instructorId = request.body?.userId;
        const membership = await db.pool.query(`
          SELECT om.user_id FROM organisation_memberships om
          JOIN roles r ON r.id=om.role_id
          WHERE om.organisation_id=$1 AND om.user_id=$2
            AND r.name='instructor' AND om.status='active'
        `, [cohort.rows[0].organisation_id,instructorId]);
        if (!membership.rows.length) {
          response.status(400).json({ error: "Instructor must be an active organisation member." });
          return;
        }
        await db.pool.query(
          "INSERT INTO cohort_instructors (cohort_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
          [cohort.rows[0].id,instructorId],
        );
        response.status(201).json({ cohortId: cohort.rows[0].id, instructorId });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/cohorts/:cohortId/enrolments", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const cohort = await db.pool.query("SELECT * FROM cohorts WHERE id=$1", [request.params.cohortId]);
        if (!cohort.rows.length) {
          response.status(404).json({ error: "Cohort not found." });
          return;
        }
        if (!canManageOrg(session, cohort.rows[0].organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const learnerId = request.body?.learnerId;
        const learnerMembership = await db.pool.query(`
          SELECT om.user_id FROM organisation_memberships om
          JOIN roles r ON r.id=om.role_id
          WHERE om.organisation_id=$1 AND om.user_id=$2
            AND r.name='learner' AND om.status='active'
        `, [cohort.rows[0].organisation_id,learnerId]);
        if (!learnerMembership.rows.length) {
          response.status(400).json({ error: "Learner must be an active organisation member." });
          return;
        }
        const inserted = await db.pool.query(`
          INSERT INTO enrolments
            (organisation_id,learner_id,programme_id,cohort_id,scope_type,status)
          VALUES ($1,$2,$3,$4,'cohort','active')
          ON CONFLICT DO NOTHING
          RETURNING *
        `, [cohort.rows[0].organisation_id,learnerId,cohort.rows[0].programme_id,cohort.rows[0].id]);
        const result = inserted.rows.length
          ? inserted
          : await db.pool.query(`
              SELECT * FROM enrolments
              WHERE organisation_id=$1 AND learner_id=$2
                AND programme_id=$3 AND cohort_id=$4
                AND course_id IS NULL AND status='active'
              LIMIT 1
            `, [cohort.rows[0].organisation_id,learnerId,cohort.rows[0].programme_id,cohort.rows[0].id]);
        if (!result.rows.length) {
          throw new Error("Active cohort enrolment could not be resolved after insert conflict.");
        }
        await db.pool.query(`
        INSERT INTO learning_events
          (learner_id,organisation_id,course_id,event_type,dedupe_key,payload_json)
        VALUES ($1,$2,$3,'course_enrolled',$4,$5::jsonb)
        ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
        `, [
        learnerId,
        cohort.rows[0].organisation_id,
        null,
        `cohort-enrolled:${learnerId}:${cohort.rows[0].id}`,
        JSON.stringify({ programmeId:cohort.rows[0].programme_id, cohortId:cohort.rows[0].id }),
        ]);
        await notifications.notifyUser({
          userId: learnerId,
          organisationId: cohort.rows[0].organisation_id,
          title: "Cohort enrolment confirmed",
          body: `You have joined ${cohort.rows[0].title}.`,
          eventType: "enrolment_created",
          destination: "/pages/learner/my-learning.html",
          dedupeKey: `cohort-enrolment:${result.rows[0].id}`,
        });
        response.status(201).json({ enrolment: result.rows[0] });
      } catch (error) {
        if (error.code === "23505") {
          response.status(409).json({ error: "Learner is already actively enrolled in this cohort." });
          return;
        }
        next(error);
      }
    });

    app.delete("/api/v1/cohorts/:cohortId/enrolments/:learnerId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const cohort = await db.pool.query("SELECT * FROM cohorts WHERE id=$1", [request.params.cohortId]);
        if (!cohort.rows.length) {
          response.status(404).json({ error: "Cohort not found." });
          return;
        }
        if (!canManageOrg(session, cohort.rows[0].organisation_id)) {
          response.status(403).json({ error: "Organisation administrator access is required." });
          return;
        }
        const result = await db.pool.query(`
          UPDATE enrolments SET status='removed',updated_at=now()
          WHERE cohort_id=$1 AND learner_id=$2
          RETURNING id
        `, [request.params.cohortId, request.params.learnerId]);
        if (!result.rows.length) {
          response.status(404).json({ error: "Active cohort enrolment not found." });
          return;
        }
        response.status(204).end();
      } catch (error) {
        next(error);
      }
    });
  }

    app.get("/api/v1/courses", async (request, response, next) => {
      try {
        const organisationId = request.query.organisationId;
        const params = [];
        let sql = `
          SELECT c.*,
                 (SELECT count(*)::int FROM modules m WHERE m.course_id=c.id) AS module_count,
                 (SELECT count(*)::int FROM lessons l
                    JOIN modules m ON m.id=l.module_id
                    WHERE m.course_id=c.id) AS lesson_count
          FROM courses c
          WHERE c.status='published'
        `;
        if (organisationId) {
          sql += ` AND (
            c.ownership_type='platform'
            OR c.organisation_id=$1
            OR EXISTS (
              SELECT 1 FROM course_licenses cl
              WHERE cl.course_id=c.id AND cl.organisation_id=$1
                AND cl.status='active'
                AND (cl.starts_at IS NULL OR cl.starts_at <= now())
                AND (cl.ends_at IS NULL OR cl.ends_at >= now())
            )
          )`;
          params.push(organisationId);
        }
        sql += " ORDER BY c.title";
        const result = await db.pool.query(sql, params);
        response.json({ courses: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/courses/:courseId/content", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const course = await db.pool.query("SELECT * FROM courses WHERE id=$1", [request.params.courseId]);
        if (!course.rows.length) {
          response.status(404).json({ error: "Course not found." });
          return;
        }
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = course.rows[0].ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session, course.rows[0].organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Course content access is required." });
          return;
        }
        const result = await db.pool.query(`
          SELECT m.id AS module_id,m.title AS module_title,m.description AS module_description,
                 m.position AS module_position,m.is_required,
                 COALESCE(
                   jsonb_agg(
                     jsonb_build_object(
                       'id',l.id,'title',l.title,'description',l.description,
                       'objective',l.objective,'position',l.position,'status',l.status
                     ) ORDER BY l.position
                   ) FILTER (WHERE l.id IS NOT NULL),
                   '[]'::jsonb
                 ) AS lessons
          FROM modules m
          LEFT JOIN lessons l ON l.module_id=m.id
          WHERE m.course_id=$1
          GROUP BY m.id,m.title,m.description,m.position,m.is_required
          ORDER BY m.position
        `, [course.rows[0].id]);
        response.json({ course: course.rows[0], modules: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/courses/manage", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        // Postgres refuses a parameter the query does not use, so only the
        // organisation branch passes the user id.
        const params = platformAdmin ? [] : [session.user_id];
        let sql = `
          SELECT c.*,
                 (SELECT count(*)::int FROM modules m WHERE m.course_id=c.id) AS module_count,
                 (SELECT count(*)::int FROM lessons l
                    JOIN modules m ON m.id=l.module_id
                    WHERE m.course_id=c.id) AS lesson_count
          FROM courses c
          WHERE 1=0
        `;
        if (platformAdmin) {
          sql = sql.replace("WHERE 1=0", "WHERE c.ownership_type='platform'");
        } else {
          sql = sql.replace("WHERE 1=0", `
            WHERE c.ownership_type='organisation'
              AND c.organisation_id IN (
                SELECT organisation_id FROM organisation_memberships
                WHERE user_id=$1 AND status='active'
                  AND role_id IN (SELECT id FROM roles WHERE name IN ('organisation_admin','instructor'))
              )
          `);
        }
        sql += " ORDER BY c.updated_at DESC";
        const result = await db.pool.query(sql, params);
        response.json({ courses: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/courses", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const title = cleanText(request.body?.title, 200);
        if (!title) {
          response.status(400).json({ error: "Course title is required." });
          return;
        }
        const organisationId = request.body?.organisationId || null;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const orgAdmin = organisationId && canManageOrg(session, organisationId);
        if (!platformAdmin && !orgAdmin) {
          response.status(403).json({ error: "Platform or organisation administrator access is required." });
          return;
        }
        const ownershipType = platformAdmin && !organisationId ? "platform" : "organisation";
        const status = ["draft", "published", "archived"].includes(request.body?.status)
          ? request.body.status : "draft";
        const difficulty = ["beginner", "intermediate", "advanced"].includes(request.body?.difficulty)
          ? request.body.difficulty : "beginner";
        const languages = Array.isArray(request.body?.languages)
          ? request.body.languages.filter(isLessonLanguage)
          : ["en"];
        const objectives = Array.isArray(request.body?.learningObjectives)
          ? request.body.learningObjectives.filter((item) => typeof item === "string").slice(0, 30)
          : [];
        const result = await db.pool.query(`
          INSERT INTO courses
            (organisation_id,ownership_type,title,description,status,
             learning_objectives,category,difficulty,target_audience,estimated_duration,languages)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          RETURNING *
        `, [
          ownershipType === "organisation" ? organisationId : null,
          ownershipType,
          title,
          cleanText(request.body?.description, 4000) || "",
          status,
          objectives,
          cleanText(request.body?.category, 100) || "",
          difficulty,
          cleanText(request.body?.targetAudience, 500) || "",
          cleanText(request.body?.estimatedDuration, 100) || "",
          languages,
        ]);
        await db.pool.query(`
          INSERT INTO course_versions (course_id,version,status,data_json,created_by)
          VALUES ($1,1,$2,$3::jsonb,$4)
        `, [result.rows[0].id, status, JSON.stringify(request.body || {}), session.user_id]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'course.created','course',$3::text)
        `, [ownershipType === "organisation" ? organisationId : null, session.user_id, result.rows[0].id]);
        response.status(201).json({ course: result.rows[0] });
      } catch (error) {
        if (error.code === "23505") {
          response.status(409).json({ error: "A platform course with this title already exists.", code: "COURSE_EXISTS" });
          return;
        }
        next(error);
      }
    });

    app.patch("/api/v1/courses/:courseId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const existing = await db.pool.query("SELECT * FROM courses WHERE id=$1", [request.params.courseId]);
        if (!existing.rows.length) {
          response.status(404).json({ error: "Course not found." });
          return;
        }
        const course = existing.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = course.ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session, course.organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Course is not owned or licensed for editing." });
          return;
        }
        const status = request.body?.status;
        if (status !== undefined && !["draft","published","archived"].includes(status)) {
          response.status(400).json({ error: "Invalid course status." });
          return;
        }
        const objectives = request.body?.learningObjectives === undefined
          ? course.learning_objectives
          : request.body.learningObjectives.filter((item) => typeof item === "string").slice(0,30);
        const result = await db.pool.query(`
          UPDATE courses SET
            title=COALESCE($2,title),
            description=COALESCE($3,description),
            status=COALESCE($4,status),
            learning_objectives=$5,
            category=COALESCE($6,category),
            difficulty=COALESCE($7,difficulty),
            target_audience=COALESCE($8,target_audience),
            estimated_duration=COALESCE($9,estimated_duration),
            languages=COALESCE($10,languages),
            updated_at=now()
          WHERE id=$1 RETURNING *
        `, [
          course.id,
          cleanText(request.body?.title,200),
          request.body?.description === undefined ? null : cleanText(request.body.description,4000),
          status || null,
          objectives,
          request.body?.category === undefined ? null : cleanText(request.body.category,100),
          ["beginner","intermediate","advanced"].includes(request.body?.difficulty) ? request.body.difficulty : null,
          request.body?.targetAudience === undefined ? null : cleanText(request.body.targetAudience,500),
          request.body?.estimatedDuration === undefined ? null : cleanText(request.body.estimatedDuration,100),
          Array.isArray(request.body?.languages)
            ? request.body.languages.filter(isLessonLanguage)
            : null,
        ]);
        const nextVersion = await db.pool.query(
          "SELECT COALESCE(max(version),0)+1 AS version FROM course_versions WHERE course_id=$1",
          [course.id],
        );
        await db.pool.query(`
          INSERT INTO course_versions (course_id,version,status,data_json,created_by)
          VALUES ($1,$2,$3,$4::jsonb,$5)
        `, [course.id,nextVersion.rows[0].version,result.rows[0].status,JSON.stringify(request.body || {}),session.user_id]);
        response.json({ course: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/courses/:courseId/licenses", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const course = await db.pool.query("SELECT * FROM courses WHERE id=$1", [request.params.courseId]);
        if (!course.rows.length) {
          response.status(404).json({ error: "Course not found." });
          return;
        }
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (course.rows[0].ownership_type === "platform" ? !platformAdmin
            : !canManageOrg(session, course.rows[0].organisation_id)) {
          response.status(403).json({ error: "Course administration access is required." });
          return;
        }
        const result = await db.pool.query(`
          SELECT cl.*,o.name AS organisation_name,o.slug AS organisation_slug
          FROM course_licenses cl
          JOIN organisations o ON o.id=cl.organisation_id
          WHERE cl.course_id=$1
          ORDER BY cl.updated_at DESC
        `, [course.rows[0].id]);
        response.json({ licenses: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.put("/api/v1/courses/:courseId/licenses/:organisationId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (!platformAdmin) {
          response.status(403).json({ error: "Platform administrator access is required." });
          return;
        }
        const course = await db.pool.query("SELECT id FROM courses WHERE id=$1", [request.params.courseId]);
        if (!course.rows.length) {
          response.status(404).json({ error: "Course not found." });
          return;
        }
        const status = ["active","revoked","expired"].includes(request.body?.status)
          ? request.body.status : "active";
        const result = await db.pool.query(`
          INSERT INTO course_licenses
            (course_id,organisation_id,status,starts_at,ends_at)
          VALUES ($1,$2,$3,$4,$5)
          ON CONFLICT (course_id,organisation_id) DO UPDATE SET
            status=EXCLUDED.status,
            starts_at=EXCLUDED.starts_at,
            ends_at=EXCLUDED.ends_at,
            updated_at=now()
          RETURNING *
        `, [
          course.rows[0].id,
          request.params.organisationId,
          status,
          request.body?.startsAt || null,
          request.body?.endsAt || null,
        ]);
        await db.pool.query(`
          INSERT INTO audit_logs (organisation_id,actor_id,action,resource_type,resource_id)
          VALUES ($1,$2,'course.license.updated','course_license',$3)
        `, [request.params.organisationId, session.user_id, result.rows[0].id]);
        response.json({ license: result.rows[0] });
      } catch (error) {
        if (error.code === "23503") {
          response.status(404).json({ error: "Organisation not found." });
          return;
        }
        next(error);
      }
    });

    app.post("/api/v1/courses/:courseId/modules", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const course = await db.pool.query("SELECT * FROM courses WHERE id=$1", [request.params.courseId]);
        if (!course.rows.length) {
          response.status(404).json({ error: "Course not found." });
          return;
        }
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = course.rows[0].ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session, course.rows[0].organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Course editing access is required." });
          return;
        }
        const title = cleanText(request.body?.title,200);
        if (!title) {
          response.status(400).json({ error: "Module title is required." });
          return;
        }
        const positionResult = await db.pool.query(
          "SELECT COALESCE(max(position),-1)+1 AS position FROM modules WHERE course_id=$1",
          [course.rows[0].id],
        );
        const position = Number.isInteger(request.body?.position)
          ? request.body.position
          : positionResult.rows[0].position;
        const result = await db.pool.query(`
          INSERT INTO modules
            (course_id,title,description,learning_objectives,position,status,is_required)
          VALUES ($1,$2,$3,$4,$5,$6,$7)
          RETURNING *
        `, [
          course.rows[0].id,
          title,
          cleanText(request.body?.description,2000) || "",
          Array.isArray(request.body?.learningObjectives)
            ? request.body.learningObjectives.filter((item) => typeof item === "string").slice(0,30)
            : [],
          position,
          ["active","inactive"].includes(request.body?.status) ? request.body.status : "active",
          request.body?.isRequired !== false,
        ]);
        response.status(201).json({ module: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/modules/:moduleId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const existing = await db.pool.query(`
          SELECT m.*,c.ownership_type,c.organisation_id
          FROM modules m JOIN courses c ON c.id=m.course_id
          WHERE m.id=$1
        `, [request.params.moduleId]);
        if (!existing.rows.length) {
          response.status(404).json({ error: "Module not found." });
          return;
        }
        const moduleRow = existing.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = moduleRow.ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session,moduleRow.organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Module editing access is required." });
          return;
        }
        const status = request.body?.status;
        if (status !== undefined && !["active","inactive"].includes(status)) {
          response.status(400).json({ error: "Invalid module status." });
          return;
        }
        const objectives = request.body?.learningObjectives === undefined
          ? moduleRow.learning_objectives
          : request.body.learningObjectives.filter((item) => typeof item === "string").slice(0,30);
        const result = await db.pool.query(`
          UPDATE modules SET
            title=COALESCE($2,title),
            description=COALESCE($3,description),
            learning_objectives=$4,
            position=COALESCE($5,position),
            status=COALESCE($6,status),
            is_required=COALESCE($7,is_required),
            updated_at=now()
          WHERE id=$1 RETURNING *
        `, [
          moduleRow.id,
          cleanText(request.body?.title,200),
          request.body?.description === undefined ? null : cleanText(request.body.description,2000),
          objectives,
          Number.isInteger(request.body?.position) ? request.body.position : null,
          status || null,
          typeof request.body?.isRequired === "boolean" ? request.body.isRequired : null,
        ]);
        response.json({ module: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/modules/:moduleId/lessons", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const moduleResult = await db.pool.query(`
          SELECT m.*,c.ownership_type,c.organisation_id
          FROM modules m JOIN courses c ON c.id=m.course_id
          WHERE m.id=$1
        `, [request.params.moduleId]);
        if (!moduleResult.rows.length) {
          response.status(404).json({ error: "Module not found." });
          return;
        }
        const moduleRow = moduleResult.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = moduleRow.ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session,moduleRow.organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Lesson editing access is required." });
          return;
        }
        const title = cleanText(request.body?.title,200);
        if (!title) {
          response.status(400).json({ error: "Lesson title is required." });
          return;
        }
        const positionResult = await db.pool.query(
          "SELECT COALESCE(max(position),-1)+1 AS position FROM lessons WHERE module_id=$1",
          [moduleRow.id],
        );
        const lessonId = crypto.randomUUID();
        const status = ["draft","unpublished","archived"].includes(request.body?.status)
          ? request.body.status : "draft";
        const now = new Date().toISOString();
        const result = await db.pool.query(`
          INSERT INTO lessons
            (id,organisation_id,module_id,course_id,title,description,status,
             objective,position,progress,progress_message,created_at,updated_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,0,'Draft content',$10,$10)
          RETURNING *
        `, [
          lessonId,
          moduleRow.organisation_id,
          moduleRow.id,
          moduleRow.course_id,
          title,
          cleanText(request.body?.description,2000) || "",
          status,
          cleanText(request.body?.objective,1000) || "",
          Number.isInteger(request.body?.position) ? request.body.position : positionResult.rows[0].position,
          now,
        ]);
        await db.pool.query(`
          INSERT INTO lesson_versions
            (lesson_id,version,status,content_json,created_by)
          VALUES ($1,1,$2,$3::jsonb,$4)
        `, [
          lessonId,
          status,
          JSON.stringify(request.body?.content || {}),
          session.user_id,
        ]);
        response.status(201).json({ lesson: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/lessons/:lessonId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const existing = await db.pool.query(`
          SELECT l.*,m.course_id AS module_course_id,c.ownership_type,c.organisation_id
          FROM lessons l
          JOIN modules m ON m.id=l.module_id
          JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!existing.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const lesson = existing.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = lesson.ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session,lesson.organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Lesson is not owned or licensed for editing." });
          return;
        }
        const status = request.body?.status;
        if (status !== undefined && !["draft","unpublished","archived"].includes(status)) {
          response.status(400).json({ error: "Invalid lesson status." });
          return;
        }
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          const result = await client.query(`
            UPDATE lessons SET
              title=COALESCE($2,title),
              description=COALESCE($3,description),
              objective=COALESCE($4,objective),
              position=COALESCE($5,position),
              status=COALESCE($6,status),
              updated_at=now()
            WHERE id=$1 RETURNING *
          `, [
            lesson.id,
            cleanText(request.body?.title,200),
            request.body?.description === undefined ? null : cleanText(request.body.description,2000),
            request.body?.objective === undefined ? null : cleanText(request.body.objective,1000),
            Number.isInteger(request.body?.position) ? request.body.position : null,
            status || null,
          ]);
          if (request.body?.content !== undefined || request.body?.changeReason) {
            const nextVersion = await client.query(
              "SELECT COALESCE(max(version),0)+1 AS version FROM lesson_versions WHERE lesson_id=$1",
              [lesson.id],
            );
            const version = await client.query(`
              INSERT INTO lesson_versions
                (lesson_id,version,status,content_json,created_by)
              VALUES ($1,$2,$3,$4::jsonb,$5)
              RETURNING id
            `, [
              lesson.id,
              nextVersion.rows[0].version,
              status || lesson.status,
              JSON.stringify(request.body.content || {}),
              session.user_id,
            ]);
            if (cleanText(request.body?.changeReason,2000)) {
              await client.query(`
                INSERT INTO lesson_change_reasons
                  (lesson_id,lesson_version_id,actor_id,reason)
                VALUES ($1,$2,$3,$4)
              `, [lesson.id,version.rows[0].id,session.user_id,cleanText(request.body.changeReason,2000)]);
            }
          }
          await client.query("COMMIT");
          response.json({ lesson: result.rows[0] });
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/lessons/:lessonId/translations", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const language = request.body?.language;
        if (!isLessonLanguage(language)) {
          response.status(400).json({ error: `Language must be one of: ${LESSON_LANGUAGES.join(", ")}.` });
          return;
        }
        const lesson = await db.pool.query(`
          SELECT l.*,m.course_id,c.ownership_type,c.organisation_id
          FROM lessons l
          JOIN modules m ON m.id=l.module_id
          JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const allowed = lesson.rows[0].ownership_type === "platform"
          ? platformAdmin
          : canManageOrg(session,lesson.rows[0].organisation_id);
        if (!allowed) {
          response.status(403).json({ error: "Translation editing access is required." });
          return;
        }
        const versionResult = await db.pool.query(`
          SELECT id FROM lesson_versions
          WHERE lesson_id=$1 ORDER BY version DESC LIMIT 1
        `, [lesson.rows[0].id]);
        if (!versionResult.rows.length) {
          response.status(409).json({ error: "A lesson version must exist before adding a translation." });
          return;
        }
        const status = ["draft","approved","rejected"].includes(request.body?.status)
          ? request.body.status : "draft";
        const result = await db.pool.query(`
          INSERT INTO lesson_translations
            (lesson_version_id,language,content_json,status)
          VALUES ($1,$2,$3::jsonb,$4)
          ON CONFLICT (lesson_version_id,language)
          DO UPDATE SET content_json=EXCLUDED.content_json,status=EXCLUDED.status,updated_at=now()
          RETURNING *
        `, [
          versionResult.rows[0].id,
          language,
          JSON.stringify(request.body?.content || {}),
          status,
        ]);
        response.status(201).json({ translation: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/lessons/:lessonId/translations", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const lesson = await db.pool.query(`
          SELECT l.id,l.organisation_id,c.ownership_type
          FROM lessons l
          JOIN modules m ON m.id=l.module_id
          JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Translation access is required." });
          return;
        }
        const result = await db.pool.query(`
          SELECT lt.*,lv.version,lv.editorial_status
          FROM lesson_versions lv
          JOIN lesson_translations lt ON lt.lesson_version_id=lv.id
          WHERE lv.lesson_id=$1
          ORDER BY lv.version DESC,lt.language
        `, [request.params.lessonId]);
        response.json({ translations: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/lessons/:lessonId/translations/:language", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const language = request.params.language;
        if (!isLessonLanguage(language)) {
          response.status(400).json({ error: `Language must be one of: ${LESSON_LANGUAGES.join(", ")}.` });
          return;
        }
        const version = await db.pool.query(`
          SELECT lv.id,l.organisation_id,c.ownership_type
          FROM lesson_versions lv
          JOIN lessons l ON l.id=lv.lesson_id
          JOIN modules m ON m.id=l.module_id
          JOIN courses c ON c.id=m.course_id
          WHERE lv.lesson_id=$1
          ORDER BY lv.version DESC
          LIMIT 1
        `, [request.params.lessonId]);
        if (!version.rows.length) {
          response.status(404).json({ error: "Lesson version not found." });
          return;
        }
        const row = version.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Translation editing access is required." });
          return;
        }
        const status = ["draft","approved","rejected"].includes(request.body?.status)
          ? request.body.status : null;
        const result = await db.pool.query(`
          UPDATE lesson_translations
          SET content_json=CASE WHEN $3::text IS NULL THEN content_json ELSE $3::jsonb END,
              status=COALESCE($4,status),
              updated_at=now()
          WHERE lesson_version_id=$1 AND language=$2
          RETURNING *
        `, [
          row.id,
          language,
          request.body?.content === undefined ? null : JSON.stringify(request.body.content),
          status,
        ]);
        if (!result.rows.length) {
          response.status(404).json({ error: "Translation not found." });
          return;
        }
        response.json({ translation: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/lessons/:lessonId/media", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const lesson = await db.pool.query(`
          SELECT l.id,l.organisation_id,c.ownership_type
          FROM lessons l
          JOIN modules m ON m.id=l.module_id
          JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Lesson media editing access is required." });
          return;
        }
        const role = ["source","video","audio","image","subtitles","download","transcript"].includes(request.body?.role)
          ? request.body.role : "download";
        const language = isLessonLanguage(request.body?.language)
          ? request.body.language : "en";
        const storageKey = cleanText(request.body?.storageKey,500);
        if (!storageKey) {
          response.status(400).json({ error: "Storage key is required." });
          return;
        }
        const sizeBytes = Number.isSafeInteger(request.body?.sizeBytes) && request.body.sizeBytes >= 0
          ? request.body.sizeBytes : null;
        const result = await db.pool.query(`
          INSERT INTO lesson_media
            (lesson_id,media_type,storage_key,original_path,content_type,size_bytes,checksum_sha256,role,language,approved_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT (lesson_id,storage_key) DO UPDATE SET
            media_type=EXCLUDED.media_type,
            original_path=EXCLUDED.original_path,
            content_type=EXCLUDED.content_type,
            size_bytes=EXCLUDED.size_bytes,
            checksum_sha256=EXCLUDED.checksum_sha256,
            role=EXCLUDED.role,
            language=EXCLUDED.language,
            approved_at=EXCLUDED.approved_at
          RETURNING *
        `, [
          row.id,
          cleanText(request.body?.mediaType,100) || role,
          storageKey,
          cleanText(request.body?.originalPath,1000) || null,
          cleanText(request.body?.contentType,200) || null,
          sizeBytes,
          cleanText(request.body?.checksumSha256,64) || null,
          role,
          language,
          request.body?.approved === true ? new Date().toISOString() : null,
        ]);
        response.status(201).json({ media: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.delete("/api/v1/lessons/:lessonId/media/:mediaId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const result = await db.pool.query(`
          SELECT lm.id,lm.storage_key,lm.original_path,lm.role,lm.media_type,
                 l.organisation_id,c.ownership_type
          FROM lesson_media lm
          JOIN lessons l ON l.id=lm.lesson_id
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE lm.id=$1 AND lm.lesson_id=$2
        `, [request.params.mediaId, request.params.lessonId]);
        if (!result.rows.length) {
          response.status(404).json({ error: "Lesson media not found." });
          return;
        }
        const media = result.rows[0];
        const platformAdmin = session.memberships.some((membership) =>
          membership.role === "platform_admin");
        if (!platformAdmin
            && (media.ownership_type === "platform"
              || !canManageOrg(session, media.organisation_id))) {
          response.status(403).json({ error: "Lesson media editing access is required." });
          return;
        }
        if (!["audio", "image", "subtitles", "download", "transcript"].includes(media.role)
            || media.media_type === "video") {
          response.status(409).json({ error: "Source lesson video and protected media cannot be deleted here." });
          return;
        }
        const expectedPrefix = media.organisation_id
          ? `organisations/${media.organisation_id}/`
          : "platform/";
        if (mediaStorage.isRemote && !media.storage_key.startsWith(expectedPrefix)) {
          response.status(409).json({ error: "Media storage ownership does not match the lesson." });
          return;
        }
        await mediaStorage.delete(media.original_path || media.storage_key);
        const deleted = await db.pool.query(
          "DELETE FROM lesson_media WHERE id=$1 AND lesson_id=$2 RETURNING id",
          [media.id, request.params.lessonId],
        );
        if (!deleted.rows.length) {
          response.status(404).json({ error: "Lesson media not found." });
          return;
        }
        await db.pool.query(`
          INSERT INTO audit_logs
            (organisation_id,actor_id,action,resource_type,resource_id,metadata_json)
          VALUES ($1,$2,'lesson_media_deleted','lesson_media',$3,$4::jsonb)
        `, [
          media.organisation_id,
          session.user_id,
          media.id,
          JSON.stringify({ role: media.role }),
        ]);
        response.status(204).end();
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/lessons/:lessonId/reviews", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const lesson = await db.pool.query(`
          SELECT l.id,l.organisation_id,c.ownership_type
          FROM lessons l
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Review access is required." });
          return;
        }
        const reviews = await db.pool.query(`
          SELECT cr.*,lv.version,lv.editorial_status
          FROM content_reviews cr
          JOIN lesson_versions lv ON lv.id=cr.lesson_version_id
          JOIN lessons l ON l.id=lv.lesson_id
          WHERE l.id=$1
          ORDER BY cr.created_at DESC
        `, [request.params.lessonId]);
        response.json({ reviews: reviews.rows });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/lessons/:lessonId/reviews", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const reviewType = request.body?.reviewType;
        const decision = request.body?.decision;
        if (!["educational","language"].includes(reviewType)) {
          response.status(400).json({ error: "Review type must be educational or language." });
          return;
        }
        if (!["approved","changes_requested","rejected"].includes(decision)) {
          response.status(400).json({ error: "Decision must be approved, changes_requested, or rejected." });
          return;
        }
        const lesson = await db.pool.query(`
          SELECT l.id,l.organisation_id,l.created_by,l.title,c.ownership_type
          FROM lessons l
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Reviewer access is required." });
          return;
        }
        const versionResult = await db.pool.query(`
          SELECT * FROM lesson_versions
          WHERE lesson_id=$1 ORDER BY version DESC LIMIT 1
        `, [request.params.lessonId]);
        if (!versionResult.rows.length) {
          response.status(409).json({ error: "No lesson version is available for review." });
          return;
        }
        const version = versionResult.rows[0];
        const client = await db.pool.connect();
        let reviewResult;
        try {
          await client.query("BEGIN");
          const review = await client.query(`
            INSERT INTO content_reviews
              (lesson_version_id,reviewer_id,assigned_reviewer_id,review_type,
               decision,comments,status,decided_by,decided_at)
            VALUES ($1,$2,$6,$3,$4,$5,'decided',$2,now())
            RETURNING *
          `, [
            version.id,
            session.user_id,
            reviewType,
            decision,
            cleanText(request.body?.comments,4000) || "",
            typeof request.body?.assignedReviewerId === "string"
              ? request.body.assignedReviewerId
              : session.user_id,
          ]);
          reviewResult = review.rows[0];
          await client.query(`
            INSERT INTO review_history
              (review_id,from_status,to_status,actor_id)
            VALUES ($1,'submitted',$2,$3)
          `, [review.rows[0].id,decision,session.user_id]);

          if (decision === "approved") {
            if (reviewType === "educational") {
              await client.query(`
                UPDATE lesson_versions
                SET english_reviewer_id=$2,english_approved_at=now(),
                    editorial_status=CASE
                      WHEN luganda_approved_at IS NULL THEN 'pending_language_review'
                      ELSE 'approved'
                    END
                WHERE id=$1
              `, [version.id,session.user_id]);
            } else {
              await client.query(`
                UPDATE lesson_versions
                SET luganda_reviewer_id=$2,luganda_approved_at=now(),
                    editorial_status=CASE
                      WHEN english_approved_at IS NULL THEN 'pending_educational_review'
                      ELSE 'approved'
                    END
                WHERE id=$1
              `, [version.id,session.user_id]);
            }
          } else if (decision === "changes_requested") {
            await client.query(
              "UPDATE lesson_versions SET editorial_status='changes_requested' WHERE id=$1",
              [version.id],
            );
          } else {
            await client.query(
              "UPDATE lesson_versions SET editorial_status='rejected' WHERE id=$1",
              [version.id],
            );
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        if (row.created_by) {
          const comments = cleanText(request.body?.comments,4000);
          await notifications.notifyUser({
            userId: row.created_by,
            organisationId: row.organisation_id || null,
            title: `Lesson review ${decision.replaceAll("_", " ")}`,
            body: comments || `Your lesson "${row.title}" received a ${decision.replaceAll("_", " ")} decision.`,
            eventType: "instructor_feedback",
            destination: "/pages/instructor/dashboard.html",
            dedupeKey: `lesson-review:${reviewResult.id}`,
          });
        }
        response.status(201).json({ review: reviewResult });
      } catch (error) {
        next(error);
      }
    });

    // Approves one lesson language that is not covered by the translations
    // review (see languagesNeedingOwnApproval). Luganda keeps using
    // luganda_approved_at through the reviews endpoint above.
    app.post("/api/v1/lessons/:lessonId/languages/:language/approval", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const language = request.params.language;
        if (!isLessonLanguage(language) || ["en","lg"].includes(language)) {
          response.status(400).json({
            error: `Language must be one of: ${LESSON_LANGUAGES.filter((code) => !["en","lg"].includes(code)).join(", ")}.`,
          });
          return;
        }
        const lesson = await db.pool.query(`
          SELECT l.id,l.organisation_id,l.title,c.ownership_type
          FROM lessons l
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Reviewer access is required." });
          return;
        }
        const versionResult = await db.pool.query(`
          SELECT id,content_json FROM lesson_versions
          WHERE lesson_id=$1 ORDER BY version DESC LIMIT 1
        `, [row.id]);
        if (!versionResult.rows.length) {
          response.status(409).json({ error: "No lesson version is available for review." });
          return;
        }
        const version = versionResult.rows[0];
        const content = typeof version.content_json === "string"
          ? JSON.parse(version.content_json)
          : version.content_json;
        if (!content || !Object.hasOwn(content, language)) {
          response.status(409).json({ error: `This lesson has no ${language} version to approve.` });
          return;
        }
        const client = await db.pool.connect();
        let approval;
        try {
          await client.query("BEGIN");
          const result = await client.query(`
            INSERT INTO lesson_language_approvals
              (lesson_version_id,language,reviewer_id,approved_at)
            VALUES ($1,$2,$3,now())
            ON CONFLICT (lesson_version_id,language)
            DO UPDATE SET reviewer_id=EXCLUDED.reviewer_id,approved_at=EXCLUDED.approved_at
            RETURNING *
          `, [version.id,language,session.user_id]);
          approval = result.rows[0];
          const review = await client.query(`
            INSERT INTO content_reviews
              (lesson_version_id,reviewer_id,assigned_reviewer_id,review_type,
               decision,comments,status,decided_by,decided_at)
            VALUES ($1,$2,$2,$3,'approved',$4,'decided',$2,now())
            RETURNING id
          `, [
            version.id,
            session.user_id,
            `language:${language}`,
            cleanText(request.body?.comments,4000) || "",
          ]);
          await client.query(`
            INSERT INTO review_history
              (review_id,from_status,to_status,actor_id)
            VALUES ($1,'submitted','approved',$2)
          `, [review.rows[0].id,session.user_id]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        response.status(201).json({ approval });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/lessons/:lessonId/unpublish", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const lesson = await db.pool.query(`
          SELECT l.*,c.ownership_type,c.organisation_id
          FROM lessons l
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Publication authority is required." });
          return;
        }
        if (row.status !== "published" || !row.published_lesson_version_id) {
          response.status(409).json({ error: "Only an actively published lesson can be unpublished." });
          return;
        }
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`
            UPDATE lessons
            SET status='unpublished',editorial_status='approved',
                published_lesson_version_id=NULL,updated_at=now()
            WHERE id=$1
          `, [row.id]);
          await client.query(`
            UPDATE publication_records
            SET revoked_at=now(),revoked_by=$2,
                revoke_reason=COALESCE(revoke_reason,'Unpublished by authorised administrator')
            WHERE lesson_version_id=$1 AND revoked_at IS NULL
          `, [row.published_lesson_version_id,session.user_id]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        response.json({ lessonId: row.id, status: "unpublished" });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/lessons/:lessonId/publish", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const lesson = await db.pool.query(`
          SELECT l.*,c.ownership_type,c.organisation_id
          FROM lessons l
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE l.id=$1
        `, [request.params.lessonId]);
        if (!lesson.rows.length) {
          response.status(404).json({ error: "Lesson not found." });
          return;
        }
        const row = lesson.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (row.ownership_type === "platform" ? !platformAdmin : !platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Publication authority is required." });
          return;
        }
        const version = await db.pool.query(`
          SELECT * FROM lesson_versions
          WHERE lesson_id=$1 ORDER BY version DESC LIMIT 1
        `, [row.id]);
        if (!version.rows.length) {
          response.status(409).json({ error: "No lesson version exists." });
          return;
        }
        const current = version.rows[0];
        if (current.editorial_status !== "approved"
            || !current.english_approved_at
            || !current.luganda_approved_at) {
          response.status(409).json({
            error: "Publication requires English and selected-language approvals.",
            required: ["english_approved","translations_approved"],
          });
          return;
        }
        const ownApprovalLanguages = languagesNeedingOwnApproval(
          typeof current.content_json === "string" ? JSON.parse(current.content_json) : current.content_json,
        );
        let languageApprovals = [];
        if (ownApprovalLanguages.length) {
          const approvals = await db.pool.query(
            "SELECT language,reviewer_id,approved_at FROM lesson_language_approvals WHERE lesson_version_id=$1",
            [current.id],
          );
          languageApprovals = approvals.rows.filter((approval) =>
            ownApprovalLanguages.includes(approval.language));
          const missing = ownApprovalLanguages.filter((language) =>
            !languageApprovals.some((approval) => approval.language === language));
          if (missing.length) {
            response.status(409).json({
              error: `Publication requires approval for each lesson language. Waiting for: ${missing.join(", ")}.`,
              required: ["language_approved"],
              missingLanguages: missing,
            });
            return;
          }
        }
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "UPDATE lesson_versions SET status='archived' WHERE lesson_id=$1 AND status='published' AND id<>$2",
            [row.id, current.id],
          );
          await client.query(`
            UPDATE lesson_versions
            SET status='published',publisher_id=$2,published_at=now()
            WHERE id=$1
          `, [current.id,session.user_id]);
          await client.query(`
            UPDATE lessons
            SET status='published',editorial_status='published',
                published_lesson_version_id=$2,updated_at=now()
            WHERE id=$1
          `, [row.id,current.id]);
          await client.query(`
            INSERT INTO publication_records
              (lesson_version_id,published_by,authorised_by,approval_snapshot)
            VALUES ($1,$2,$2,$3::jsonb)
          `, [current.id,session.user_id,JSON.stringify({
            englishApprovedAt:current.english_approved_at,
            lugandaApprovedAt:current.luganda_approved_at,
            ...(languageApprovals.length ? {
              languageApprovedAt: Object.fromEntries(languageApprovals.map((approval) =>
                [approval.language, approval.approved_at])),
            } : {}),
          })]);
          await client.query("COMMIT");
          response.json({ lessonId:row.id,version:current.version,status:"published" });
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/lessons", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const result = platformAdmin
          ? await db.pool.query(`
              SELECT l.id,l.title,l.status,l.editorial_status,l.updated_at,
                     lv.id AS latest_version_id,lv.version,
                     lv.editorial_status AS version_editorial_status,
                     lv.english_approved_at,lv.luganda_approved_at,
                     c.title AS course_title,m.title AS module_title
              FROM lessons l
              LEFT JOIN modules m ON m.id=l.module_id
              LEFT JOIN courses c ON c.id=m.course_id
              LEFT JOIN lesson_versions lv ON lv.id=(
                SELECT id FROM lesson_versions
                WHERE lesson_id=l.id ORDER BY version DESC LIMIT 1
              )
              ORDER BY l.updated_at DESC
            `)
          : await db.pool.query(`
              SELECT l.id,l.title,l.status,l.editorial_status,l.updated_at,
                     lv.id AS latest_version_id,lv.version,
                     lv.editorial_status AS version_editorial_status,
                     lv.english_approved_at,lv.luganda_approved_at,
                     c.title AS course_title,m.title AS module_title
              FROM lessons l
              JOIN modules m ON m.id=l.module_id
              JOIN courses c ON c.id=m.course_id
              JOIN organisation_memberships om
                ON om.organisation_id=c.organisation_id
               AND om.user_id=$1 AND om.status='active'
              LEFT JOIN lesson_versions lv ON lv.id=(
                SELECT id FROM lesson_versions
                WHERE lesson_id=l.id ORDER BY version DESC LIMIT 1
              )
              ORDER BY l.updated_at DESC
            `, [session.user_id]);
        response.json({ lessons: result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/ai-jobs/:lessonId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const result = await db.pool.query(`
          SELECT pj.*
          FROM processing_jobs pj
          JOIN lessons l ON l.id=pj.lesson_id
          LEFT JOIN modules m ON m.id=l.module_id
          LEFT JOIN courses c ON c.id=m.course_id
          WHERE pj.lesson_id=$1
            AND (
              EXISTS (
                SELECT 1 FROM organisation_memberships om
                JOIN roles r ON r.id=om.role_id
                WHERE om.user_id=$2 AND r.name='platform_admin'
              )
              OR c.organisation_id IN (
                SELECT organisation_id FROM organisation_memberships
                WHERE user_id=$2 AND status='active'
              )
            )
          ORDER BY pj.updated_at DESC
          LIMIT 1
        `, [request.params.lessonId,session.user_id]);
        if (!result.rows.length) {
          response.status(404).json({ error: "Processing job not found or access is not permitted." });
          return;
        }
        response.json({ job: result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/assessments", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const title = cleanText(request.body?.title, 200);
        if (!title) {
          response.status(400).json({ error: "Assessment title is required." });
          return;
        }
        const courseId = request.body?.courseId || null;
        const moduleId = request.body?.moduleId || null;
        const organisationId = request.body?.organisationId || null;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (!platformAdmin && !canManageOrg(session, organisationId)) {
          response.status(403).json({ error: "Assessment authoring access is required." });
          return;
        }
        const passMark = Number(request.body?.passMark);
        if (!Number.isFinite(passMark) || passMark < 0 || passMark > 100) {
          response.status(400).json({ error: "Pass mark must be between 0 and 100." });
          return;
        }
        const attemptLimit = request.body?.attemptLimit === undefined
          || request.body.attemptLimit === null
          ? null
          : Number(request.body?.attemptLimit);
        if (attemptLimit !== null && (!Number.isInteger(attemptLimit) || attemptLimit < 1 || attemptLimit > 100)) {
          response.status(400).json({ error: "Attempt limit must be between 1 and 100." });
          return;
        }
        const timeLimit = request.body?.timeLimitMinutes === undefined
          || request.body.timeLimitMinutes === null
          ? null
          : Number(request.body?.timeLimitMinutes);
        if (timeLimit !== null && (!Number.isInteger(timeLimit) || timeLimit < 1 || timeLimit > 1440)) {
          response.status(400).json({ error: "Time limit must be between 1 and 1440 minutes." });
          return;
        }
        const questions = Array.isArray(request.body?.questions)
          ? request.body.questions
          : [];
        if (questions.length < 1 || questions.length > 100) {
          response.status(400).json({ error: "Assessment must contain 1 to 100 questions." });
          return;
        }

        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          const created = await insertDraftAssessment(client, {
            organisationId,
            courseId,
            moduleId,
            title,
            passMark,
            attemptLimit,
            timeLimitMinutes: timeLimit,
            eligibility: request.body?.eligibility || {},
            questions,
            content: request.body || {},
            createdBy: session.user_id,
          });
          await client.query("COMMIT");
          response.status(201).json(created);
        } catch (error) {
          await client.query("ROLLBACK");
          if (error.status) {
            response.status(error.status).json({ error: error.message });
            return;
          }
          throw error;
        } finally {
          client.release();
        }
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/assessments", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const result = await db.pool.query(`
          SELECT a.id,a.title,a.course_id,a.module_id,a.status,a.pass_mark,
                 av.version,av.status AS version_status
          FROM assessments a
          LEFT JOIN assessment_versions av ON av.id=(
            SELECT id FROM assessment_versions
            WHERE assessment_id=a.id AND status='published'
            ORDER BY version DESC LIMIT 1
          )
          WHERE a.status='published'
            AND (
              $1=true
              OR a.organisation_id IS NULL
              OR EXISTS (
                SELECT 1 FROM enrolments e
                WHERE e.learner_id=$2
                  AND e.status='active'
                  AND (
                    e.course_id=a.course_id
                    OR e.organisation_id=a.organisation_id
                    AND e.cohort_id IS NOT NULL
                  )
              )
              OR a.organisation_id IN (
                SELECT organisation_id FROM organisation_memberships
                WHERE user_id=$2 AND status='active'
                  AND role_id IN (SELECT id FROM roles WHERE name='organisation_admin')
              )
            )
          ORDER BY a.title
        `, [platformAdmin,session.user_id]);
        response.json({ assessments:result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/assessments/:assessmentId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const assessment = await db.pool.query(`
          SELECT a.*,av.id AS version_id,av.version,av.status AS version_status,
                 av.pass_mark,av.attempt_limit,av.time_limit_minutes,av.eligibility_json
          FROM assessments a
          LEFT JOIN assessment_versions av ON av.id=(
            SELECT id FROM assessment_versions
            WHERE assessment_id=a.id
              AND status='published'
            ORDER BY version DESC LIMIT 1
          )
          WHERE a.id=$1
        `, [request.params.assessmentId]);
        if (!assessment.rows.length) {
          response.status(404).json({ error: "Assessment not found." });
          return;
        }
        const row = assessment.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (!platformAdmin && row.organisation_id) {
          const entitled = await db.pool.query(`
            SELECT 1 FROM enrolments
            WHERE learner_id=$1 AND organisation_id=$2
              AND status='active'
              AND (course_id=$3 OR cohort_id IS NOT NULL)
            LIMIT 1
          `, [session.user_id,row.organisation_id,row.course_id]);
          if (!entitled.rows.length) {
            response.status(403).json({ error:"Assessment is not available for this learner." });
            return;
          }
        }
        if (row.course_id) {
          const mandatoryLessons = Array.isArray(row.eligibility_json?.mandatoryLessonIds)
            ? row.eligibility_json.mandatoryLessonIds
            : Array.isArray(row.eligibility_json?.mandatoryLessons)
              ? row.eligibility_json.mandatoryLessons
              : [];
          if (mandatoryLessons.length) {
            let completedCount=0;
            for (const lessonId of mandatoryLessons) {
              const completed=await db.pool.query(
                "SELECT 1 FROM lesson_progress WHERE learner_id=$1 AND status='completed' AND lesson_id=$2",
                [session.user_id,lessonId],
              );
              if(completed.rows.length) completedCount++;
            }
            if (completedCount !== mandatoryLessons.length) {
              response.status(409).json({ error:"Required lessons must be completed before this assessment." });
              return;
            }
          }
        }
        if (row.status !== "published" || !row.version_id) {
          response.status(404).json({ error: "Assessment is not published." });
          return;
        }
        const questions = await db.pool.query(`
          SELECT q.id,q.prompt,q.question_type,q.position,q.points,q.explanation,q.metadata_json,
                 COALESCE(
                   json_agg(
                     json_build_object('id',qo.id,'text',qo.text,'position',qo.position)
                     ORDER BY qo.position
                   ) FILTER (WHERE qo.id IS NOT NULL),
                   '[]'::json
                 ) AS options
          FROM questions q
          LEFT JOIN question_options qo ON qo.question_id=q.id
          WHERE q.assessment_version_id=$1
          GROUP BY q.id
          ORDER BY q.position
        `, [row.version_id]);
        response.json({
          assessment: {
            id: row.id,
            title: row.title,
            courseId: row.course_id,
            moduleId: row.module_id,
            version: row.version,
            passMark: row.pass_mark,
            attemptLimit: row.attempt_limit,
            timeLimitMinutes: row.time_limit_minutes,
          },
          questions: questions.rows.map((question) => ({
            id: question.id,
            prompt: question.prompt,
            type: question.question_type,
            position: question.position,
            points: question.points,
            explanation: null,
            options: typeof question.options === "string" ? JSON.parse(question.options) : question.options,
          })),
        });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/assessments/:assessmentId/publish", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const assessment = await db.pool.query("SELECT * FROM assessments WHERE id=$1", [request.params.assessmentId]);
        if (!assessment.rows.length) {
          response.status(404).json({ error: "Assessment not found." });
          return;
        }
        const row = assessment.rows[0];
        if (!platformAdmin && !canManageOrg(session,row.organisation_id)) {
          response.status(403).json({ error: "Assessment publishing access is required." });
          return;
        }
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("UPDATE assessments SET status='published',updated_at=now() WHERE id=$1", [row.id]);
          await client.query(`
            UPDATE assessment_versions
            SET status='published'
            WHERE assessment_id=$1
              AND version=(SELECT max(version) FROM assessment_versions WHERE assessment_id=$1)
          `, [row.id]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        response.json({ assessmentId:row.id,status:"published" });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/assessments/:assessmentId/attempts", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const assessment = await db.pool.query(`
          SELECT a.*,av.id AS version_id,av.version,av.time_limit_minutes,av.attempt_limit
          FROM assessments a
          JOIN assessment_versions av ON av.assessment_id=a.id
          WHERE a.id=$1 AND a.status='published' AND av.status='published'
          ORDER BY av.version DESC LIMIT 1
        `, [request.params.assessmentId]);
        if (!assessment.rows.length) {
          response.status(404).json({ error: "Published assessment not found." });
          return;
        }
        const row = assessment.rows[0];
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        if (!platformAdmin && row.organisation_id) {
          const entitled = await db.pool.query(`
            SELECT 1 FROM enrolments
            WHERE learner_id=$1 AND organisation_id=$2
              AND status='active'
              AND (course_id=$3 OR cohort_id IS NOT NULL)
            LIMIT 1
          `, [session.user_id,row.organisation_id,row.course_id]);
          if (!entitled.rows.length) {
            response.status(403).json({ error:"Assessment is not available for this learner." });
            return;
          }
        }
        const mandatoryLessons = Array.isArray(row.eligibility_json?.mandatoryLessonIds)
          ? row.eligibility_json.mandatoryLessonIds
          : [];
        if (mandatoryLessons.length) {
          let completedCount=0;
          for (const lessonId of mandatoryLessons) {
            const completed=await db.pool.query(
              "SELECT 1 FROM lesson_progress WHERE learner_id=$1 AND status='completed' AND lesson_id=$2",
              [session.user_id,lessonId],
            );
            if(completed.rows.length) completedCount++;
          }
          if (completedCount !== mandatoryLessons.length) {
            response.status(409).json({ error:"Required lessons must be completed before this assessment." });
            return;
          }
        }
        const activeAttempt = await db.pool.query(`
          SELECT id FROM assessment_attempts
          WHERE learner_id=$1 AND assessment_version_id=$2 AND status='in_progress'
            AND (expires_at IS NULL OR expires_at>now())
          ORDER BY started_at DESC LIMIT 1
        `, [session.user_id,row.version_id]);
        if (activeAttempt.rows.length) {
          response.status(200).json({ attemptId:activeAttempt.rows[0].id,resumed:true });
          return;
        }
        const attemptCount = await db.pool.query(
          "SELECT count(*)::int AS count FROM assessment_attempts WHERE learner_id=$1 AND assessment_version_id=$2",
          [session.user_id,row.version_id],
        );
        if (row.attempt_limit !== null && attemptCount.rows[0].count >= row.attempt_limit) {
          response.status(409).json({ error:"Attempt limit reached.",attemptLimit:row.attempt_limit });
          return;
        }
        const attempt = await db.pool.query(`
          INSERT INTO assessment_attempts
            (assessment_version_id,learner_id,status,attempt_number,expires_at)
          VALUES ($1,$2,'in_progress',$3,
                  $4::timestamptz)
          RETURNING *
        `, [
          row.version_id,
          session.user_id,
          attemptCount.rows[0].count+1,
          row.time_limit_minutes
            ? new Date(Date.now()+row.time_limit_minutes*60*1000).toISOString()
            : null,
        ]);
        await db.pool.query(`
          INSERT INTO learning_events
            (learner_id,organisation_id,course_id,assessment_attempt_id,event_type,dedupe_key,payload_json)
          VALUES ($1,$2,$3,$4,'assessment_attempted',$5,$6::jsonb)
          ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
        `, [
          session.user_id,
          row.organisation_id,
          row.course_id,
          attempt.rows[0].id,
          `assessment-attempt:${attempt.rows[0].id}`,
          JSON.stringify({ assessmentId:row.id,attemptNumber:attempt.rows[0].attempt_number }),
        ]);
        response.status(201).json({
          attemptId:attempt.rows[0].id,
          attemptNumber:attempt.rows[0].attempt_number,
          expiresAt:attempt.rows[0].expires_at,
        });
      } catch (error) {
        next(error);
      }
    });

    app.put("/api/v1/attempts/:attemptId/responses", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const attempt = await db.pool.query(
          "SELECT * FROM assessment_attempts WHERE id=$1 AND learner_id=$2",
          [request.params.attemptId,session.user_id],
        );
        if (!attempt.rows.length) {
          response.status(404).json({ error:"Assessment attempt not found." });
          return;
        }
        if (attempt.rows[0].status !== "in_progress") {
          response.status(409).json({ error:"Assessment attempt is already submitted." });
          return;
        }
        if (attempt.rows[0].expires_at && new Date(attempt.rows[0].expires_at) <= new Date()) {
          await db.pool.query(
            "UPDATE assessment_attempts SET status='expired',submitted_at=now() WHERE id=$1",
            [attempt.rows[0].id],
          );
          response.status(409).json({ error:"Assessment attempt has expired." });
          return;
        }
        const responses = Array.isArray(request.body?.responses)
          ? request.body.responses
          : [];
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          for (const item of responses) {
            const question = await client.query(
              "SELECT id FROM questions WHERE id=$1 AND assessment_version_id=$2",
              [item.questionId,attempt.rows[0].assessment_version_id],
            );
            if (!question.rows.length) {
              throw Object.assign(new Error("Response contains a question outside this assessment."), { status:400 });
            }
            await client.query(`
              INSERT INTO assessment_responses
                (attempt_id,question_id,response_json,selected_option_ids,text_response,ordered_question_ids)
              VALUES ($1,$2,$3::jsonb,$4,$5,$6)
              ON CONFLICT (attempt_id,question_id) DO UPDATE SET
                response_json=EXCLUDED.response_json,
                selected_option_ids=EXCLUDED.selected_option_ids,
                text_response=EXCLUDED.text_response,
                ordered_question_ids=EXCLUDED.ordered_question_ids,
                updated_at=now()
            `, [
              attempt.rows[0].id,
              item.questionId,
              JSON.stringify(item),
              Array.isArray(item.selectedOptionIds) ? item.selectedOptionIds : [],
              typeof item.textResponse === "string" ? item.textResponse : null,
              Array.isArray(item.orderedQuestionIds) ? item.orderedQuestionIds : [],
            ]);
          }
          await client.query("COMMIT");
          response.json({ attemptId:attempt.rows[0].id,savedResponses:responses.length });
        } catch (error) {
          await client.query("ROLLBACK");
          if (error.status) {
            response.status(error.status).json({ error:error.message });
            return;
          }
          throw error;
        } finally {
          client.release();
        }
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/attempts/:attemptId/submit", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const attempt = await db.pool.query(`
          SELECT aa.*,COALESCE(av.pass_mark,a.pass_mark) AS pass_mark,av.assessment_id,a.title,a.organisation_id,a.course_id
          FROM assessment_attempts aa
          JOIN assessment_versions av ON av.id=aa.assessment_version_id
          JOIN assessments a ON a.id=av.assessment_id
          WHERE aa.id=$1 AND aa.learner_id=$2
        `, [request.params.attemptId,session.user_id]);
        if (!attempt.rows.length) {
          response.status(404).json({ error:"Assessment attempt not found." });
          return;
        }
        const row = attempt.rows[0];
        if (row.status !== "in_progress") {
          response.status(409).json({ error:"Assessment attempt is already submitted or expired." });
          return;
        }
        if (row.expires_at && new Date(row.expires_at)<=new Date()) {
          await db.pool.query(
            "UPDATE assessment_attempts SET status='expired',submitted_at=now() WHERE id=$1",
            [row.id],
          );
          response.status(409).json({ error:"Assessment attempt has expired." });
          return;
        }

        if (Array.isArray(request.body?.responses)) {
          const client = await db.pool.connect();
          try {
            await client.query("BEGIN");
            for (const item of request.body.responses) {
              const question = await client.query(
                "SELECT id FROM questions WHERE id=$1 AND assessment_version_id=$2",
                [item.questionId,row.assessment_version_id],
              );
              if (!question.rows.length) {
                throw Object.assign(new Error("Response contains a question outside this assessment."), { status:400 });
              }
              await client.query(`
                INSERT INTO assessment_responses
                  (attempt_id,question_id,response_json,selected_option_ids,text_response,ordered_question_ids)
                VALUES ($1,$2,$3::jsonb,$4,$5,$6)
                ON CONFLICT (attempt_id,question_id) DO UPDATE SET
                  response_json=EXCLUDED.response_json,
                  selected_option_ids=EXCLUDED.selected_option_ids,
                  text_response=EXCLUDED.text_response,
                  ordered_question_ids=EXCLUDED.ordered_question_ids,
                  updated_at=now()
              `, [
                row.id,
                item.questionId,
                JSON.stringify(item),
                Array.isArray(item.selectedOptionIds) ? item.selectedOptionIds : [],
                typeof item.textResponse === "string" ? item.textResponse : null,
                Array.isArray(item.orderedQuestionIds) ? item.orderedQuestionIds : [],
              ]);
            }
            await client.query("COMMIT");
          } catch (error) {
            await client.query("ROLLBACK");
            if (error.status) {
              response.status(error.status).json({ error:error.message });
              return;
            }
            throw error;
          } finally {
            client.release();
          }
        }

        const questions = await db.pool.query(
          "SELECT id,prompt,question_type,points FROM questions WHERE assessment_version_id=$1",
          [row.assessment_version_id],
        );
        const responses = await db.pool.query(
          "SELECT * FROM assessment_responses WHERE attempt_id=$1",
          [row.id],
        );
        const responseByQuestion = new Map(
          responses.rows.map((item)=>[item.question_id,item]),
        );
        let score = 0;
        let maxScore = 0;
        const feedback = [];
        for (const question of questions.rows) {
          const points = Number(question.points);
          maxScore += points;
          if (question.question_type === "practical") {
            feedback.push({questionId:question.id,status:"pending_practical_review"});
            continue;
          }
          const correctOptions = await db.pool.query(
            "SELECT id FROM question_options WHERE question_id=$1 AND is_correct=true",
            [question.id],
          );
          const correctIds = correctOptions.rows.map((option)=>option.id);
          const answer = responseByQuestion.get(question.id);
          const selectedIds = answer?.selected_option_ids || [];
          let correct = false;
          if (question.question_type === "multiple_choice") {
            correct = correctIds.length===selectedIds.length
              && correctIds.every((id)=>selectedIds.includes(id));
          } else if (question.question_type === "ordering") {
            const ordered = answer?.ordered_question_ids || [];
            correct = ordered.length===correctIds.length
              && ordered.every((id,index)=>id===correctIds[index]);
          } else {
            correct = selectedIds.length===1 && correctIds.includes(selectedIds[0]);
          }
          if (correct) score += points;
          feedback.push({questionId:question.id,correct,points:correct?points:0,maxPoints:points});
        }
        const practicalReviewPending = feedback.some((item) => item.status === "pending_practical_review");
        let percentage = maxScore>0 ? Number(((score/maxScore)*100).toFixed(2)) : 0;
        let passed = !practicalReviewPending && percentage >= Number(row.pass_mark);
        let reviewStatus = practicalReviewPending ? "pending" : "automatic";
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(
            "UPDATE assessment_attempts SET status='submitted',submitted_at=now() WHERE id=$1",
            [row.id],
          );
          await client.query(`
            INSERT INTO assessment_results
              (attempt_id,score,max_score,passed,percentage,feedback_json,review_status)
            VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)
            ON CONFLICT (attempt_id) DO UPDATE SET
              score=EXCLUDED.score,max_score=EXCLUDED.max_score,
              passed=EXCLUDED.passed,percentage=EXCLUDED.percentage,
              feedback_json=EXCLUDED.feedback_json,review_status=EXCLUDED.review_status,
              calculated_at=now()
          `, [row.id,score,maxScore,passed,percentage,JSON.stringify(feedback),reviewStatus]);
          // A practical answer marked before the attempt was submitted counts now.
          const recalculated = practicalReviewPending ? await recalculateAttemptResult(client, row.id) : null;
          if (recalculated) {
            score = recalculated.score;
            percentage = recalculated.percentage;
            passed = recalculated.passed;
            reviewStatus = recalculated.reviewStatus;
          }
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
        if (passed) {
          await db.pool.query(`
            INSERT INTO learning_events
              (learner_id,organisation_id,course_id,assessment_attempt_id,event_type,dedupe_key,payload_json)
            SELECT $1,a.organisation_id,a.course_id,$2,'assessment_passed',$3,$4::jsonb
            FROM assessments a
            JOIN assessment_versions av ON av.assessment_id=a.id
            WHERE av.id=$5
            ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
          `, [
            session.user_id,
            row.id,
            `assessment-passed:${row.id}`,
            JSON.stringify({ percentage,score,maxScore }),
            row.assessment_version_id,
          ]);
        }
        const stillPending = reviewStatus === "pending";
        await notifications.notifyUser({
          userId: session.user_id,
          organisationId: row.organisation_id || null,
          title: "Assessment result ready",
          body: stillPending
            ? `${row.title}: your current score is ${percentage}%. Practical answers are still awaiting review.`
            : `${row.title}: ${passed ? "passed" : "not passed"} with a score of ${percentage}%.`,
          eventType: "assessment_result",
          destination: "/pages/learner/assessment.html",
          dedupeKey: `assessment-result:${row.id}`,
        });
        response.json({
          attemptId:row.id,
          score,
          maxScore,
          percentage,
          passed,
          waitingForMarking: stillPending,
          certificateIssued: passed ? Boolean(await issueDueCertificate(session.user_id, row.course_id)) : false,
          feedback,
        });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/attempts/:attemptId/practical", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const attempt = await db.pool.query(
          "SELECT * FROM assessment_attempts WHERE id=$1 AND learner_id=$2",
          [request.params.attemptId,session.user_id],
        );
        if (!attempt.rows.length) {
          response.status(404).json({ error:"Assessment attempt not found." });
          return;
        }
        if (attempt.rows[0].status==="submitted") {
          response.status(409).json({ error:"Assessment attempt is already submitted." });
          return;
        }
        const submissionJson = request.body?.submission
          && typeof request.body.submission==="object"
          ? { ...request.body.submission }
          : {};
        if (submissionJson.questionId !== undefined) {
          const question = await db.pool.query(
            "SELECT id FROM questions WHERE id=$1 AND assessment_version_id=$2 AND question_type='practical'",
            [String(submissionJson.questionId),attempt.rows[0].assessment_version_id],
          );
          if (!question.rows.length) {
            response.status(400).json({ error:"This question does not take a practical answer." });
            return;
          }
          submissionJson.text = cleanText(submissionJson.text,8000);
          submissionJson.link = cleanText(submissionJson.link,1000);
          if (submissionJson.link && !/^https?:\/\//i.test(submissionJson.link)) {
            response.status(400).json({ error:"The link must start with http:// or https://." });
            return;
          }
          if (!submissionJson.text && !submissionJson.link) {
            response.status(400).json({ error:"Write your answer or add a link to your work." });
            return;
          }
          // A new answer to the same question replaces one that is not marked yet.
          const earlier = await db.pool.query(
            "SELECT id,submission_json FROM practical_submissions WHERE attempt_id=$1 AND status='submitted'",
            [attempt.rows[0].id],
          );
          for (const item of earlier.rows) {
            const answer = typeof item.submission_json==="string" ? JSON.parse(item.submission_json) : item.submission_json;
            if (answer?.questionId===submissionJson.questionId) {
              await db.pool.query("DELETE FROM practical_submissions WHERE id=$1",[item.id]);
            }
          }
        }
        const result = await db.pool.query(`
          INSERT INTO practical_submissions
            (attempt_id,submission_json,status,rubric_json,learner_comment)
          VALUES ($1,$2::jsonb,'submitted',$3::jsonb,$4)
          RETURNING *
        `, [
          attempt.rows[0].id,
          JSON.stringify(submissionJson),
          JSON.stringify(request.body?.rubric || {}),
          cleanText(request.body?.comment,4000) || null,
        ]);
        response.status(201).json({ submission:result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.patch("/api/v1/practical-submissions/:submissionId/review", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const instructor = session.memberships.some((membership) =>
          ["instructor","organisation_admin","platform_admin"].includes(membership.role),
        );
        if (!instructor) {
          response.status(403).json({ error:"Instructor or reviewer access is required." });
          return;
        }
        const submission = await db.pool.query(
          `SELECT ps.*,aa.learner_id,av.assessment_id,a.organisation_id,a.course_id,
                  a.title AS assessment_title
           FROM practical_submissions ps
           JOIN assessment_attempts aa ON aa.id=ps.attempt_id
           JOIN assessment_versions av ON av.id=aa.assessment_version_id
           JOIN assessments a ON a.id=av.assessment_id
           WHERE ps.id=$1`,
          [request.params.submissionId],
        );
        if (!submission.rows.length) {
          response.status(404).json({ error:"Practical submission not found." });
          return;
        }
        const reviewable = await canAssessLearner(db.pool, session, submission.rows[0].learner_id, {
          courseId: submission.rows[0].course_id,
          organisationId: submission.rows[0].organisation_id,
        });
        if (!reviewable) {
          response.status(403).json({ error:"Practical submission is outside the reviewer authority." });
          return;
        }
        const score = Number(request.body?.score);
        if (!Number.isFinite(score) || score<0 || score>100) {
          response.status(400).json({ error:"Review score must be between 0 and 100." });
          return;
        }
        const outcome = ["achieved","partially_achieved","not_achieved"].includes(request.body?.competenceOutcome)
          ? request.body.competenceOutcome
          : "partially_achieved";
        const client = await db.pool.connect();
        let result;
        let recordedCompetencies = [];
        let attemptResult = null;
        try {
          await client.query("BEGIN");
          result = await client.query(`
            INSERT INTO practical_reviews
              (submission_id,reviewer_id,score,rubric_scores_json,
               competence_outcome,comments)
            VALUES ($1,$2,$3,$4::jsonb,$5,$6)
            RETURNING *
          `, [
            submission.rows[0].id,
            session.user_id,
            score,
            JSON.stringify(request.body?.rubricScores || {}),
            outcome,
            cleanText(request.body?.comments,4000) || "",
          ]);
          await client.query(
            "UPDATE practical_submissions SET status='reviewed' WHERE id=$1",
            [submission.rows[0].id],
          );
          recordedCompetencies = await recordPracticalCompetencies(client, {
            learnerId: submission.rows[0].learner_id,
            organisationId: submission.rows[0].organisation_id,
            competencyIds: request.body?.competencyIds,
            outcome,
            score,
            submissionId: submission.rows[0].id,
            attemptId: submission.rows[0].attempt_id,
          });
          attemptResult = await recalculateAttemptResult(client, submission.rows[0].attempt_id);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          if (error.status) {
            response.status(error.status).json({ error:error.message });
            return;
          }
          throw error;
        } finally {
          client.release();
        }
        await db.pool.query(`
          INSERT INTO learning_events
            (learner_id,organisation_id,course_id,assessment_attempt_id,event_type,dedupe_key,payload_json)
          VALUES ($1,$2,$3,NULL,'practical_evaluation',$4,$5::jsonb)
          ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
        `, [
          submission.rows[0].learner_id,
          submission.rows[0].organisation_id,
          submission.rows[0].course_id,
          `practical-evaluated:${submission.rows[0].id}`,
          JSON.stringify({ submissionId:submission.rows[0].id,score,competenceOutcome:request.body?.competenceOutcome||"partially_achieved" }),
        ]);
        await notifications.notifyUser({
          userId: submission.rows[0].learner_id,
          organisationId: submission.rows[0].organisation_id || null,
          title: "Instructor feedback is ready",
          body: `${submission.rows[0].assessment_title}: ${String(result.rows[0].competence_outcome || "reviewed").replaceAll("_", " ")}. Score: ${score}%. ${result.rows[0].comments || ""}`.trim(),
          eventType: "instructor_feedback",
          destination: "/pages/learner/assessment.html",
          dedupeKey: `practical-review:${submission.rows[0].id}:${result.rows[0].id}`,
        });
        const certificate = attemptResult?.passed
          ? await issueDueCertificate(submission.rows[0].learner_id, submission.rows[0].course_id)
          : null;
        response.json({
          review:result.rows[0],
          competencyIds:recordedCompetencies,
          result:attemptResult,
          certificateIssued:Boolean(certificate),
        });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/attempts/:attemptId/result", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const result = await db.pool.query(`
          SELECT ar.*,aa.learner_id,aa.status AS attempt_status,
                 av.assessment_id,a.organisation_id,a.course_id
          FROM assessment_results ar
          JOIN assessment_attempts aa ON aa.id=ar.attempt_id
          JOIN assessment_versions av ON av.id=aa.assessment_version_id
          JOIN assessments a ON a.id=av.assessment_id
          WHERE ar.attempt_id=$1
            AND (
              aa.learner_id=$2
              OR EXISTS (
                SELECT 1 FROM organisation_memberships om
                JOIN roles r ON r.id=om.role_id
                WHERE om.user_id=$2
                  AND r.name='platform_admin'
              )
              OR EXISTS (
                SELECT 1 FROM organisation_memberships om
                JOIN roles r ON r.id=om.role_id
                JOIN cohort_instructors ci ON ci.user_id=om.user_id
                JOIN cohorts ch ON ch.id=ci.cohort_id
                JOIN enrolments e ON e.cohort_id=ch.id AND e.learner_id=aa.learner_id
                WHERE om.user_id=$2
                  AND r.name='instructor'
                  AND om.organisation_id=a.organisation_id
                  AND ch.organisation_id=a.organisation_id
                  AND e.status='active'
              )
              OR EXISTS (
                SELECT 1 FROM organisation_memberships om
                JOIN roles r ON r.id=om.role_id
                WHERE om.user_id=$2
                  AND r.name='organisation_admin'
                  AND om.organisation_id=a.organisation_id
                  AND om.status='active'
              )
            )
        `, [request.params.attemptId,session.user_id]);
        if (!result.rows.length) {
          response.status(404).json({ error:"Assessment result not found or access is not permitted." });
          return;
        }
        response.json({ result:result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/learning-events", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const eventType = cleanText(request.body?.eventType, 100);
        const allowedTypes = new Set([
          "course_enrolled","course_started","lesson_opened","lesson_started",
          "video_completed","exercise_completed","assessment_attempted",
          "assessment_passed","lesson_completed","course_completed",
        ]);
        if (!eventType || !allowedTypes.has(eventType)) {
          response.status(400).json({ error:"Unsupported learning event type." });
          return;
        }
        const dedupeKey = cleanText(request.body?.dedupeKey, 200);
        if (dedupeKey) {
          const existing = await db.pool.query(
            "SELECT id FROM learning_events WHERE dedupe_key=$1",
            [dedupeKey],
          );
          if (existing.rows.length) {
            response.status(200).json({ duplicate:true });
            return;
          }
        }
        const result = await db.pool.query(`
          INSERT INTO learning_events
            (learner_id,organisation_id,course_id,module_id,lesson_id,
             lesson_version_id,assessment_attempt_id,event_type,dedupe_key,payload_json)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb)
          RETURNING *
        `, [
          session.user_id,
          request.body?.organisationId || null,
          request.body?.courseId || null,
          request.body?.moduleId || null,
          request.body?.lessonId || null,
          request.body?.lessonVersionId || null,
          request.body?.assessmentAttemptId || null,
          eventType,
          dedupeKey,
          JSON.stringify(request.body?.payload || {}),
        ]);
        if (!result.rows.length) {
          response.status(200).json({ duplicate:true });
          return;
        }
        response.status(201).json({ event:result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/analytics/learner/me", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const [courseProgress, lessonProgress, assessmentResults, competencies, activity, outstandingLessons] =
          await Promise.all([
            db.pool.query(`
              SELECT c.id,c.title,cp.progress,cp.status,cp.completed_at
              FROM course_progress cp
              JOIN courses c ON c.id=cp.course_id
              WHERE cp.learner_id=$1
              ORDER BY cp.last_activity_at DESC NULLS LAST
            `, [session.user_id]),
            db.pool.query(`
              SELECT l.id,l.title,lp.progress,lp.status,lp.completed_at,lp.last_activity_at
              FROM lesson_progress lp
              JOIN lessons l ON l.id=lp.lesson_id
              WHERE lp.learner_id=$1
              ORDER BY lp.last_activity_at DESC NULLS LAST
            `, [session.user_id]),
            db.pool.query(`
              SELECT ar.percentage,ar.passed,ar.calculated_at
              FROM assessment_results ar
              JOIN assessment_attempts aa ON aa.id=ar.attempt_id
              WHERE aa.learner_id=$1
              ORDER BY ar.calculated_at DESC
              LIMIT 20
            `, [session.user_id]),
            db.pool.query(`
              SELECT lc.status,lc.level,lc.verified_at,co.title,co.code
              FROM learner_competencies lc
              JOIN competencies co ON co.id=lc.competency_id
              WHERE lc.learner_id=$1
              ORDER BY lc.updated_at DESC
            `, [session.user_id]),
            db.pool.query(`
              SELECT event_type,payload_json,occurred_at
              FROM learning_events
              WHERE learner_id=$1
              ORDER BY occurred_at DESC
              LIMIT 50
            `, [session.user_id]),
            db.pool.query(`
              SELECT l.id,l.title,m.course_id,l.position
              FROM lessons l
              JOIN modules m ON m.id=l.module_id
              JOIN enrolments e ON e.learner_id=$1 AND e.status='active'
                AND (e.course_id=m.course_id OR e.cohort_id IS NOT NULL)
              LEFT JOIN lesson_progress lp ON lp.learner_id=$1 AND lp.lesson_id=l.id
              WHERE l.status='published'
                AND l.published_lesson_version_id IS NOT NULL
                AND COALESCE(lp.status,'not_started')<> 'completed'
              ORDER BY m.course_id,m.position,l.position
            `, [session.user_id]),
          ]);
        response.json({
          courseProgress:courseProgress.rows,
          lessonProgress:lessonProgress.rows,
          assessmentResults:assessmentResults.rows,
          competencies:competencies.rows,
          recentActivity:activity.rows,
          outstandingLessons:outstandingLessons.rows,
        });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/analytics/instructor/cohorts", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const result = await db.pool.query(`
          SELECT c.id,c.title,c.status,c.organisation_id,
                 p.title AS programme_title,
                 count(DISTINCT e.learner_id) FILTER (WHERE e.status='active')::int AS learner_count,
                 round(avg(cp.progress),2) AS average_progress,
                 count(DISTINCT lp.learner_id) FILTER (
                   WHERE lp.status IS NULL OR lp.status<> 'completed'
                 )::int AS learners_with_incomplete_lessons,
                 count(DISTINCT ps.id) FILTER (
                   WHERE ps.status='submitted'
                 )::int AS practical_submissions_pending
          FROM cohorts c
          JOIN cohort_instructors ci ON ci.cohort_id=c.id
          JOIN programmes p ON p.id=c.programme_id
          LEFT JOIN enrolments e ON e.cohort_id=c.id
          LEFT JOIN course_progress cp
            ON cp.learner_id=e.learner_id
           AND cp.course_id IN (
             SELECT pc.course_id FROM programme_courses pc
             WHERE pc.programme_id=p.id
           )
          LEFT JOIN lesson_progress lp
            ON lp.learner_id=e.learner_id
           AND lp.lesson_id IN (
             SELECT l.id FROM lessons l
             JOIN modules m ON m.id=l.module_id
             JOIN programme_courses pc ON pc.course_id=m.course_id
             WHERE pc.programme_id=p.id
           )
          LEFT JOIN assessment_attempts aa ON aa.learner_id=e.learner_id
          LEFT JOIN practical_submissions ps ON ps.attempt_id=aa.id
          WHERE ci.user_id=$1
          GROUP BY c.id,c.title,c.status,c.organisation_id,p.title
          ORDER BY c.created_at DESC
        `, [session.user_id]);
        response.json({ cohorts:result.rows });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/analytics/organisation/:organisationId", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId = request.params.organisationId;
        if (!canManageOrg(session,organisationId) &&
            !session.memberships.some((membership)=>membership.organisation_id===organisationId &&
              membership.role==="instructor")) {
          response.status(403).json({ error:"Organisation analytics access is required." });
          return;
        }
        const [learners, activeLearners, completions, passRate, cohorts, programmes, competencies, coursePerformance] = await Promise.all([
          db.pool.query(`
            SELECT count(DISTINCT learner_id)::int AS total
            FROM enrolments WHERE organisation_id=$1
          `, [organisationId]),
          db.pool.query(`
            SELECT count(DISTINCT learner_id)::int AS total
            FROM enrolments
            WHERE organisation_id=$1 AND status='active'
          `, [organisationId]),
          db.pool.query(`
            SELECT count(DISTINCT e.learner_id)::int AS total
            FROM enrolments e
            JOIN course_progress cp ON cp.learner_id=e.learner_id
              AND (
                cp.course_id=e.course_id
                OR cp.course_id IN (
                  SELECT pc.course_id FROM programme_courses pc
                  WHERE pc.programme_id=e.programme_id
                )
              )
            WHERE e.organisation_id=$1
              AND e.status='active'
              AND cp.status='completed'
          `, [organisationId]),
          db.pool.query(`
            SELECT coalesce(round(avg(CASE WHEN ar.passed THEN 100 ELSE 0 END),2),0) AS pass_rate
            FROM assessment_results ar
            JOIN assessment_attempts aa ON aa.id=ar.attempt_id
            JOIN enrolments e ON e.learner_id=aa.learner_id
              AND e.organisation_id=$1
            WHERE e.status='active'
          `, [organisationId]),
          db.pool.query(`
            SELECT c.id,c.title,
                   count(DISTINCT e.learner_id) FILTER (WHERE e.status='active')::int AS learner_count,
                   round(avg(cp.progress),2) AS average_progress
            FROM cohorts c
            LEFT JOIN enrolments e ON e.cohort_id=c.id
            LEFT JOIN course_progress cp ON cp.learner_id=e.learner_id
            WHERE c.organisation_id=$1
            GROUP BY c.id,c.title
            ORDER BY c.title
          `, [organisationId]),
          db.pool.query(
            "SELECT count(*)::int AS total FROM programmes WHERE organisation_id=$1",
            [organisationId],
          ),
          db.pool.query(`
            SELECT count(DISTINCT lc.learner_id)::int AS learners,
                   count(*) FILTER (WHERE lc.status='demonstrated')::int AS achieved_records
            FROM learner_competencies lc
            JOIN competencies co ON co.id=lc.competency_id
            JOIN competency_frameworks cf ON cf.id=co.framework_id
            WHERE (cf.organisation_id=$1 OR cf.organisation_id IS NULL)
              AND EXISTS (
                SELECT 1 FROM enrolments e
                WHERE e.learner_id=lc.learner_id
                  AND e.organisation_id=$1
                  AND e.status='active'
              )
          `, [organisationId]),
          db.pool.query(`
            SELECT c.id,c.title,
                   count(DISTINCT e.learner_id)::int AS enrolled_learners,
                   count(DISTINCT e.learner_id) FILTER (
                     WHERE cp.status='completed'
                   )::int AS completed_learners,
                   round(
                     100.0*count(DISTINCT e.learner_id) FILTER (
                       WHERE cp.status='completed'
                     )/NULLIF(count(DISTINCT e.learner_id),0),
                     2
                   ) AS completion_rate
            FROM courses c
            JOIN enrolments e
              ON e.status='active'
             AND (
               e.course_id=c.id
               OR EXISTS (
                 SELECT 1 FROM cohort_courses cc
                 WHERE cc.cohort_id=e.cohort_id AND cc.course_id=c.id
               )
               OR EXISTS (
                 SELECT 1 FROM programme_courses pc
                 WHERE pc.programme_id=e.programme_id AND pc.course_id=c.id
               )
             )
            LEFT JOIN course_progress cp
              ON cp.course_id=c.id AND cp.learner_id=e.learner_id
            WHERE e.organisation_id=$1
            GROUP BY c.id,c.title
            ORDER BY c.title
          `, [organisationId]),
        ]);
        response.json({
          metrics:{
            totalEnrolledLearners:learners.rows[0].total,
            activeLearners:activeLearners.rows[0].total,
            completedLearners:completions.rows[0].total,
            assessmentPassRate:Number(passRate.rows[0].pass_rate),
            programmes:programmes.rows[0].total,
            competencyLearners:competencies.rows[0].learners,
            achievedCompetencyRecords:competencies.rows[0].achieved_records,
          },
          cohorts:cohorts.rows,
          coursePerformance:coursePerformance.rows,
          definitions:{
            completionRate:"Distinct eligible active-enrolled learners with completed course_progress divided by distinct eligible active-enrolled learners for that course.",
            activeLearner:"Distinct learner with enrolment status active.",
            assessmentPassRate:"Average passed=100, failed=0 across recorded assessment attempts.",
            competencyLearners:"Distinct active-enrolled learners with at least one competency record.",
          },
        });
      } catch (error) {
        next(error);
      }
    });

    app.post("/api/v1/competencies/:competencyId/learner/:learnerId/evidence", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const authorised = session.memberships.some((membership)=>
          ["instructor","organisation_admin","platform_admin"].includes(membership.role),
        );
        if (!authorised) {
          response.status(403).json({ error:"Competency evidence authority is required." });
          return;
        }
        const competency = await db.pool.query("SELECT * FROM competencies WHERE id=$1",[request.params.competencyId]);
        if (!competency.rows.length) {
          response.status(404).json({ error:"Competency not found." });
          return;
        }
        const framework = await db.pool.query(
          "SELECT organisation_id FROM competency_frameworks WHERE id=$1",
          [competency.rows[0].framework_id],
        );
        const organisationId = framework.rows[0]?.organisation_id;
        if (!await canAssessLearner(db.pool, session, request.params.learnerId, { organisationId })) {
          response.status(403).json({ error:"Only the learner's lecturers or organisation admin can record this skill." });
          return;
        }
        const status = ["demonstrated","partially_demonstrated","not_demonstrated"].includes(request.body?.status)
          ? request.body.status
          : "not_demonstrated";
        const level = Number(request.body?.level);
        if (!Number.isInteger(level)||level<0||level>5) {
          response.status(400).json({ error:"Competency level must be an integer from 0 to 5." });
          return;
        }
        const result = await db.pool.query(`
          INSERT INTO learner_competencies
            (learner_id,competency_id,level,evidence_json,evidence_type,
             evidence_reference,demonstrated_at,status,verified_at)
          VALUES ($1,$2,$3,$4::jsonb,$5,$6,
                  CASE WHEN $7='demonstrated' THEN now() ELSE NULL END,$7,
                  CASE WHEN $7='demonstrated' THEN now() ELSE NULL END)
          ON CONFLICT (learner_id,competency_id) DO UPDATE SET
            level=EXCLUDED.level,
            evidence_json=EXCLUDED.evidence_json,
            evidence_type=EXCLUDED.evidence_type,
            evidence_reference=EXCLUDED.evidence_reference,
            demonstrated_at=EXCLUDED.demonstrated_at,
            status=EXCLUDED.status,
            verified_at=EXCLUDED.verified_at,
            updated_at=now()
          RETURNING *
        `, [
          request.params.learnerId,
          request.params.competencyId,
          level,
          JSON.stringify({
            ...(request.body?.evidence && typeof request.body.evidence==="object" ? request.body.evidence : {}),
            ...(typeof request.body?.evidence?.note==="string" ? { note:cleanText(request.body.evidence.note,1000) } : {}),
          }),
          cleanText(request.body?.evidenceType,100) || "practical",
          request.body?.evidenceReference || null,
          status,
        ]);
        await db.pool.query(`
          INSERT INTO learning_events
            (learner_id,organisation_id,course_id,event_type,dedupe_key,payload_json)
          VALUES ($1,$2,NULL,'competency_achievement',$3,$4::jsonb)
          ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING
        `, [
          request.params.learnerId,
          organisationId,
          `competency-achieved:${request.params.learnerId}:${request.params.competencyId}:${status}:${level}`,
          JSON.stringify({ competencyId:request.params.competencyId,status,level }),
        ]);
        response.status(201).json({ competency:result.rows[0] });
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/reports/organisation/:organisationId/learners.csv", async (request, response, next) => {
      try {
        const session = await requireSession(request, response);
        if (!session) return;
        const organisationId=request.params.organisationId;
        if (!canManageOrg(session,organisationId)) {
          response.status(403).json({ error:"Organisation report access is required." });
          return;
        }
        const result=await db.pool.query(`
          SELECT u.display_name,u.email,e.status AS enrolment_status,
                 c.title AS course_title,coalesce(cp.progress,0) AS progress
          FROM enrolments e
          JOIN users u ON u.id=e.learner_id
          LEFT JOIN courses c ON c.id=COALESCE(e.course_id,(
            SELECT pc.course_id FROM programme_courses pc
            WHERE pc.programme_id=e.programme_id ORDER BY pc.position LIMIT 1
          ))
          LEFT JOIN course_progress cp ON cp.learner_id=e.learner_id AND cp.course_id=c.id
          WHERE e.organisation_id=$1
          ORDER BY u.display_name,c.title
        `,[organisationId]);
        const escape=(value)=>`"${String(value??"").replace(/"/g,'""')}"`;
        const lines=[
          ["Name","Email","Enrolment Status","Course","Progress"].map(escape).join(","),
          ...result.rows.map((row)=>[
            row.display_name,row.email,row.enrolment_status,
            row.course_title,row.progress,
          ].map(escape).join(",")),
        ];
        response.setHeader("Content-Type","text/csv; charset=utf-8");
        response.setHeader("Content-Disposition",`attachment; filename="organisation-${organisationId}-learners.csv"`);
        response.send(lines.join("\n"));
      } catch (error) {
        next(error);
      }
    });

    app.get("/api/v1/reports/organisation/:organisationId/learners.pdf", async (request, response, next) => {
      try {
        const session = await requireSession(request,response);
        if (!session) return;
        const organisationId=request.params.organisationId;
        if (!canManageOrg(session,organisationId)) {
          response.status(403).json({error:"Organisation report access is required."});
          return;
        }
        const result=await db.pool.query(`
          SELECT u.display_name,u.email,e.status AS enrolment_status,
                 c.title AS course_title,coalesce(cp.progress,0) AS progress
          FROM enrolments e
          JOIN users u ON u.id=e.learner_id
          LEFT JOIN LATERAL (
            SELECT pc.course_id FROM programme_courses pc
            WHERE pc.programme_id=e.programme_id ORDER BY pc.position LIMIT 1
          ) pc ON true
          LEFT JOIN courses c ON c.id=COALESCE(e.course_id,pc.course_id)
          LEFT JOIN course_progress cp ON cp.learner_id=e.learner_id AND cp.course_id=c.id
          WHERE e.organisation_id=$1
          ORDER BY u.display_name,c.title
        `,[organisationId]);
        const lines=[
          "Organisation learner progress report",
          `Organisation ID: ${organisationId}`,
          "",
          "Name | Email | Enrolment | Course | Progress",
          ...result.rows.map((row)=>[
            row.display_name,row.email,row.enrolment_status,
            row.course_title||"",`${row.progress}%`,
          ].join(" | ")),
          "",
          "Generated by EdTech server analytics",
        ];
        const pdf=buildSimplePdf(lines);
        response.setHeader("Content-Type","application/pdf");
        response.setHeader("Content-Disposition",`attachment; filename="organisation-${organisationId}-learners.pdf"`);
        response.send(pdf);
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/certificate-templates", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const organisationId=request.body?.organisationId||null;
        const platformAdmin=session.memberships.some((membership)=>membership.role==="platform_admin");
        if(!platformAdmin&&!canManageOrg(session,organisationId)) {
          response.status(403).json({error:"Certificate template authority is required."});
          return;
        }
        const title=cleanText(request.body?.title,200);
        if(!title) {
          response.status(400).json({error:"Certificate template title is required."});
          return;
        }
        const achievementType=["completion","assessed_competency"].includes(request.body?.achievementType)
          ? request.body.achievementType
          : "completion";
        const result=await db.pool.query(`
          INSERT INTO certificate_templates
            (organisation_id,title,achievement_type,description,template_json,
             eligible_rules_json,status)
          VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,'active')
          RETURNING *
        `,[
          organisationId,
          title,
          achievementType,
          cleanText(request.body?.description,2000)||"",
          JSON.stringify(request.body?.template||{}),
          JSON.stringify(request.body?.eligibility||{}),
        ]);
        response.status(201).json({template:result.rows[0]});
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/certificates/issuances", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const organisationId=request.body?.organisationId;
        const courseId=request.body?.courseId;
        const learnerId=request.body?.learnerId;
        const achievementType=["completion","assessed_competency"].includes(request.body?.achievementType)
          ? request.body.achievementType
          : "completion";
        const platformAdmin=session.memberships.some((membership)=>membership.role==="platform_admin");
        if(!platformAdmin&&!canManageOrg(session,organisationId)) {
          response.status(403).json({error:"Certificate issuance authority is required."});
          return;
        }
        if(!organisationId||!courseId||!learnerId) {
          response.status(400).json({error:"Organisation, course, and learner are required."});
          return;
        }

        const template = request.body?.templateId
          ? await db.pool.query(
              "SELECT eligible_rules_json,achievement_type FROM certificate_templates WHERE id=$1",
              [request.body.templateId],
            )
          : { rows: [] };
        const templateRules = template.rows[0]?.eligible_rules_json;
        const rules = typeof templateRules === "string"
          ? JSON.parse(templateRules)
          : templateRules && typeof templateRules === "object" ? templateRules : {};
        const eligibility = await checkEligibility(db.pool, { learnerId, organisationId, courseId, achievementType, rules });
        if(!eligibility.enrolled) {
          response.status(403).json({error:"Learner is not actively enrolled in the course."});
          return;
        }
        if(!eligibility.eligible) {
          response.status(409).json({error:"Learner does not meet configured certificate eligibility.",achievementType});
          return;
        }
        const certificate = await issueCertificate(db.pool, notifications, {
          organisationId,
          templateId: request.body?.templateId || null,
          learnerId,
          courseId,
          programmeId: request.body?.programmeId || null,
          issuedBy: session.user_id,
          achievementType,
          applicableContentVersion: request.body?.applicableContentVersion || null,
          progress: eligibility.progress,
          snapshot: eligibility.snapshot,
        });
        response.status(201).json({ certificate });
      } catch(error) {
        next(error);
      }
    });

    app.get("/api/v1/public/certificates/:verificationCode", async (request, response, next) => {
      try {
        const code=cleanText(request.params.verificationCode,100);
        if(!code) {
          response.status(404).json({error:"Certificate not found."});
          return;
        }
        const result=await db.pool.query(`
          SELECT ci.id,ci.verification_code,ci.certificate_number,
                 ci.achievement_type,ci.issued_at,ci.status,ci.revoked_at,
                 ci.evidence_json,
                 o.name AS issuer_name,
                 c.title AS course_title
          FROM certificate_issuances ci
          LEFT JOIN organisations o ON o.id=ci.organisation_id
          LEFT JOIN courses c ON c.id=ci.course_id
          WHERE ci.verification_code=$1
        `,[code]);
        if(!result.rows.length) {
          response.status(404).json({error:"Certificate not found."});
          return;
        }
        const row=result.rows[0];
        await db.pool.query(`
          INSERT INTO certificate_verification_events
            (issuance_id,verification_code,outcome)
          VALUES ($1,$2,$3)
        `,[row.id,code,row.status==="valid"?"valid":"revoked"]);
        response.json({
          certificate:{
            verificationCode:row.verification_code,
            certificateNumber:row.certificate_number,
            issuer:row.issuer_name,
            course:row.course_title,
            achievementType:row.achievement_type,
            issuedAt:row.issued_at,
            status:row.status==="valid"?"valid":"revoked",
            revokedAt:row.revoked_at,
          },
        });
      } catch(error) {
        next(error);
      }
    });

    app.get("/verify-certificate/:verificationCode", async (request, response, next) => {
      const code=cleanText(request.params.verificationCode,100);
      if(!code) {
        response.status(404).json({error:"Certificate not found."});
        return;
      }
      try {
        const result=await db.pool.query(`
          SELECT ci.id,ci.verification_code,ci.certificate_number,
                 ci.achievement_type,ci.issued_at,ci.status,ci.revoked_at,
                 o.name AS issuer_name,c.title AS course_title
          FROM certificate_issuances ci
          LEFT JOIN organisations o ON o.id=ci.organisation_id
          LEFT JOIN courses c ON c.id=ci.course_id
          WHERE ci.verification_code=$1
        `,[code]);
        if(!result.rows.length) {
          response.status(404).json({error:"Certificate not found."});
          return;
        }
        const row=result.rows[0];
        await db.pool.query(`
          INSERT INTO certificate_verification_events
            (issuance_id,verification_code,outcome)
          VALUES ($1,$2,$3)
        `,[row.id,code,row.status==="valid"?"valid":"revoked"]);
        response.json({
          certificate:{
            verificationCode:row.verification_code,
            certificateNumber:row.certificate_number,
            issuer:row.issuer_name,
            course:row.course_title,
            achievementType:row.achievement_type,
            issuedAt:row.issued_at,
            status:row.status==="valid"?"valid":"revoked",
            revokedAt:row.revoked_at,
          },
        });
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/certificates/:certificateId/revoke", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const certificate=await db.pool.query(
          "SELECT * FROM certificate_issuances WHERE id=$1",
          [request.params.certificateId],
        );
        if(!certificate.rows.length) {
          response.status(404).json({error:"Certificate not found."});
          return;
        }
        const row=certificate.rows[0];
        const platformAdmin=session.memberships.some((membership)=>membership.role==="platform_admin");
        if(!platformAdmin&&!canManageOrg(session,row.organisation_id)) {
          response.status(403).json({error:"Certificate revocation authority is required."});
          return;
        }
        const reason=cleanText(request.body?.reason,2000);
        if(!reason) {
          response.status(400).json({error:"Revocation reason is required."});
          return;
        }
        const result=await db.pool.query(`
          UPDATE certificate_issuances
          SET status='revoked',revoked_at=now(),updated_at=now()
          WHERE id=$1
          RETURNING *
        `,[row.id]);
        await db.pool.query(`
          INSERT INTO certificate_revocations
            (issuance_id,reason,revoked_by)
          VALUES ($1,$2,$3)
        `,[row.id,reason,session.user_id]);
        await db.pool.query(`
          INSERT INTO audit_logs
            (organisation_id,actor_id,action,resource_type,resource_id,metadata_json)
          VALUES ($1,$2,'certificate.revoked','certificate_issuance',$3,$4::jsonb)
        `,[row.organisation_id,session.user_id,row.id,JSON.stringify({reason})]);
        response.json({certificate:result.rows[0],reason});
      } catch(error) {
        next(error);
      }
    });

    app.get("/api/v1/certificates/me", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const result=await db.pool.query(`
          SELECT ci.*,c.title AS course_title,o.name AS issuer_name,u.display_name AS learner_name
          FROM certificate_issuances ci
          LEFT JOIN courses c ON c.id=ci.course_id
          LEFT JOIN organisations o ON o.id=ci.organisation_id
          LEFT JOIN users u ON u.id=ci.learner_id
          WHERE ci.learner_id=$1
          ORDER BY ci.issued_at DESC
        `,[session.user_id]);
        response.json({certificates:result.rows});
      } catch(error) {
        next(error);
      }
    });

    app.get("/api/v1/certificates/:certificateId/print", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const result=await db.pool.query(`
          SELECT ci.*,u.display_name AS learner_name,c.title AS course_title,o.name AS issuer_name
          FROM certificate_issuances ci
          JOIN users u ON u.id=ci.learner_id
          LEFT JOIN courses c ON c.id=ci.course_id
          LEFT JOIN organisations o ON o.id=ci.organisation_id
          WHERE ci.id=$1 AND ci.learner_id=$2
        `,[request.params.certificateId,session.user_id]);
        if(!result.rows.length) {
          response.status(404).json({error:"Certificate not found or access is not permitted."});
          return;
        }
        const row=result.rows[0];
        if(row.status==="revoked") {
          response.status(409).json({error:"A revoked certificate cannot be downloaded."});
          return;
        }
        const pdf=buildSimplePdf([
          `EdTech Certificate of ${row.achievement_type==="completion"?"Completion":"Assessed Competency"}`,
          "This recognises that",
          row.learner_name,
          row.achievement_type==="completion"?"completed":"demonstrated assessed competency in",
          row.course_title||"EdTech Learning Programme",
          `Issued by ${row.issuer_name||"EdTech"} on ${new Date(row.issued_at).toLocaleDateString("en-UG")}`,
          `Certificate ID: ${row.certificate_number||row.id}`,
          `Verification code: ${row.verification_code}`,
          `Status: Valid`,
          "Completion or assessed competency record only. Not a nationally accredited qualification unless separately authorised.",
        ]);
        response.setHeader("Content-Type","application/pdf");
        response.setHeader("Content-Disposition",`attachment; filename="certificate-${row.certificate_number||row.id}.pdf"`);
        response.send(pdf);
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/offline-sync/changes", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const clientId=cleanText(request.body?.deviceId||request.body?.clientId,100);
        const baseRevision=request.body?.baseRevision;
        const changes=Array.isArray(request.body?.changes)?request.body.changes:[];
        if(!clientId||!Number.isSafeInteger(baseRevision)||baseRevision<0) {
          response.status(400).json({error:"A device ID and non-negative base revision are required."});
          return;
        }
        if(changes.length>100) {
          response.status(400).json({error:"A synchronisation batch cannot exceed 100 changes."});
          return;
        }
        const batchHash=crypto.createHash("sha256")
          .update(JSON.stringify(changes))
          .digest("hex");
        const dedupeKey=`offline:${session.user_id}:${clientId}:${baseRevision}:${batchHash}`;
        const parseResult=(value) => {
          if(typeof value!=="string") return value||{};
          try { return JSON.parse(value); } catch { return {}; }
        };
        const existing=await db.pool.query(
          "SELECT result_json FROM offline_sync_records WHERE dedupe_key=$1",
          [dedupeKey],
        );
        if(existing.rows.length) {
          response.status(200).json({...parseResult(existing.rows[0].result_json),duplicate:true});
          return;
        }

        const learner=session.memberships.some((membership)=>membership.role==="learner");
        if(!learner&&changes.some((change)=>["lesson_progress","quiz_attempt"].includes(change?.type))) {
          response.status(403).json({error:"Only learners can synchronise learning activity."});
          return;
        }

        const results=[];
        const conflicts=[];
        const client=await db.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query(`
            INSERT INTO offline_sync_devices (user_id,device_id,revision)
            VALUES ($1,$2,0)
            ON CONFLICT (user_id,device_id) DO NOTHING
          `,[session.user_id,clientId]);
          const currentDevice=await client.query(
            "SELECT revision FROM offline_sync_devices WHERE user_id=$1 AND device_id=$2",
            [session.user_id,clientId],
          );
          if(Number(currentDevice.rows[0]?.revision||0)!==baseRevision) {
            await client.query("ROLLBACK");
            response.status(409).json({
              error:"This device has newer synchronisation state.",
              code:"STALE_BASE_REVISION",
              revision:Number(currentDevice.rows[0]?.revision||0),
            });
            return;
          }
          for(const change of changes) {
            if(typeof change?.activityId!=="string"||!change.activityId.trim()
                ||change.activityId.length>128||!change?.type) {
              conflicts.push({activityId:change?.activityId||null,code:"INVALID_CHANGE"});
              continue;
            }
            if(change.type==="lesson_progress") {
              const lessonId=cleanText(change.lessonId,100);
              if(!lessonId) {
                conflicts.push({activityId:change.activityId,code:"MISSING_LESSON"});
                continue;
              }
              if(!Number.isInteger(change.progress)||change.progress<0||change.progress>100) {
                conflicts.push({activityId:change.activityId,code:"INVALID_PROGRESS"});
                continue;
              }
              const lesson=await client.query(`
                SELECT l.id,l.status,l.published_lesson_version_id,l.organisation_id,
                       l.created_by,lv.version
                FROM lessons l
                LEFT JOIN lesson_versions lv ON lv.id=l.published_lesson_version_id
                WHERE l.id=$1
              `,[lessonId]);
              if(!lesson.rows.length||lesson.rows[0].status!=="published"
                  ||!lesson.rows[0].published_lesson_version_id) {
                conflicts.push({activityId:change.activityId,code:"CONTENT_REVOKED_OR_UPDATED"});
                continue;
              }
              if(String(lesson.rows[0].version)!==String(change.contentVersion||"")) {
                conflicts.push({activityId:change.activityId,code:"CONTENT_VERSION_UPDATED"});
                continue;
              }
              if(!await canOpenLesson(client,session,lesson.rows[0])) {
                conflicts.push({activityId:change.activityId,code:"NOT_ENROLLED"});
                continue;
              }
              const progress=change.progress;
              await client.query(`
                INSERT INTO lesson_progress
                  (learner_id,lesson_id,progress,status,completed_at,last_activity_at,
                   first_access_at,applicable_content_version)
                VALUES ($1,$2,$3,
                        CASE WHEN $3>=100 THEN 'completed' ELSE 'in_progress' END,
                        CASE WHEN $3>=100 THEN now() ELSE NULL END,now(),
                        COALESCE(NULLIF($4,'')::timestamptz,now()),$5)
                ON CONFLICT (learner_id,lesson_id) DO UPDATE SET
                  progress=CASE WHEN lesson_progress.progress>EXCLUDED.progress
                    THEN lesson_progress.progress ELSE EXCLUDED.progress END,
                  status=CASE WHEN EXCLUDED.status='completed' THEN 'completed' ELSE lesson_progress.status END,
                  completed_at=COALESCE(EXCLUDED.completed_at,lesson_progress.completed_at),
                  last_activity_at=now(),
                  applicable_content_version=COALESCE(EXCLUDED.applicable_content_version,lesson_progress.applicable_content_version),
                  updated_at=now()
              `,[session.user_id,lessonId,progress,change.firstAccessAt||"",String(lesson.rows[0].version)]);
              const offlineEventKey=`offline-activity:${change.activityId}`;
              const eventExisting=await client.query(
                "SELECT id FROM learning_events WHERE dedupe_key=$1",
                [offlineEventKey],
              );
              if(!eventExisting.rows.length) await client.query(`
                INSERT INTO learning_events
                  (learner_id,organisation_id,lesson_id,event_type,dedupe_key,payload_json)
                VALUES ($1,$2,$3,$4,$5,$6::jsonb)
              `,[session.user_id,lesson.rows[0].organisation_id||null,lessonId,
                progress>=100?"lesson_completed":"lesson_started",
                offlineEventKey,
                JSON.stringify({progress,contentVersion:String(lesson.rows[0].version)})]);
              results.push({activityId:change.activityId,status:"synchronised"});
            } else if(change.type==="quiz_attempt") {
              const lessonId=cleanText(change.lessonId,100);
              const lesson=lessonId?await client.query(`
                SELECT l.id,l.status,l.published_lesson_version_id,l.created_by,
                       lv.version,lv.content_json
                FROM lessons l
                LEFT JOIN lesson_versions lv ON lv.id=l.published_lesson_version_id
                WHERE l.id=$1
              `,[lessonId]):{rows:[]};
              if(!lesson.rows.length||lesson.rows[0].status!=="published"
                  ||!lesson.rows[0].published_lesson_version_id) {
                conflicts.push({activityId:change.activityId,code:"CONTENT_REVOKED_OR_UPDATED"});
                continue;
              }
              if(String(lesson.rows[0].version)!==String(change.contentVersion||"")) {
                conflicts.push({activityId:change.activityId,code:"CONTENT_VERSION_UPDATED"});
                continue;
              }
              if(!await canOpenLesson(client,session,lesson.rows[0])) {
                conflicts.push({activityId:change.activityId,code:"NOT_ENROLLED"});
                continue;
              }
              const responses=change.responses&&typeof change.responses==="object"
                ? change.responses
                : {};
              let lessonContent=lesson.rows[0].content_json;
              if(typeof lessonContent==="string") {
                try { lessonContent=JSON.parse(lessonContent); } catch { lessonContent={}; }
              }
              const quiz=lessonContent?.[responses.language]?.quiz;
              if(!Array.isArray(quiz)||!Array.isArray(responses.answers)
                  ||responses.answers.length!==quiz.length
                  ||responses.answers.some((answer,index)=>answer!==null
                    &&(!Number.isInteger(answer)||answer<0||answer>=quiz[index].options.length))) {
                conflicts.push({activityId:change.activityId,code:"INVALID_RESPONSES"});
                continue;
              }
              const payloadHash=crypto.createHash("sha256")
                .update(JSON.stringify({lessonId,contentVersion:change.contentVersion,responses}))
                .digest("hex");
              const savedAttempt=await client.query(`
                INSERT INTO offline_quiz_attempts
                  (learner_id,assessment_attempt_id,client_activity_id,
                   assessment_version_id,responses_json,provisional,sync_status,
                   lesson_id,content_version,device_id,payload_hash)
                VALUES ($1,NULL,$2,NULL,$3::jsonb,true,'pending',$4,$5,$6,$7)
                ON CONFLICT (learner_id,client_activity_id) DO NOTHING
                RETURNING payload_hash
              `,[session.user_id,change.activityId,JSON.stringify(responses),lessonId,
                String(lesson.rows[0].version),clientId,payloadHash]);
              if(!savedAttempt.rows.length) {
                const priorAttempt=await client.query(`
                  SELECT payload_hash FROM offline_quiz_attempts
                  WHERE learner_id=$1 AND client_activity_id=$2
                `,[session.user_id,change.activityId]);
                if(priorAttempt.rows[0]?.payload_hash!==payloadHash) {
                  conflicts.push({activityId:change.activityId,code:"IDEMPOTENCY_KEY_REUSED"});
                  continue;
                }
              }
              results.push({activityId:change.activityId,status:"provisional_pending_validation"});
            } else {
              conflicts.push({activityId:change.activityId,code:"UNKNOWN_CHANGE_TYPE"});
            }
          }
          const revisionUpdate=await client.query(`
            UPDATE offline_sync_devices
            SET revision=revision+1,updated_at=now()
            WHERE user_id=$1 AND device_id=$2 AND revision=$3
            RETURNING revision
          `,[session.user_id,clientId,baseRevision]);
          if(!revisionUpdate.rows.length) {
            await client.query("ROLLBACK");
            const latest=await db.pool.query(
              "SELECT revision FROM offline_sync_devices WHERE user_id=$1 AND device_id=$2",
              [session.user_id,clientId],
            );
            response.status(409).json({
              error:"This device has newer synchronisation state.",
              code:"STALE_BASE_REVISION",
              revision:Number(latest.rows[0]?.revision||0),
            });
            return;
          }
          const syncResult={
            synchronised:conflicts.length===0,
            changes:results.length,
            results,
            conflicts,
            revision:Number(revisionUpdate.rows[0].revision),
            processedAt:new Date().toISOString(),
          };
          await client.query(`
            INSERT INTO offline_sync_records
              (user_id,client_id,base_revision,changes_json,conflict_json,
               dedupe_key,status,processed_at,result_json)
            VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,'processed',now(),$7::jsonb)
          `,[session.user_id,clientId,baseRevision,JSON.stringify(changes),
            JSON.stringify(conflicts),dedupeKey,JSON.stringify(syncResult)]);
          await client.query("COMMIT");
          response.status(200).json(syncResult);
        } catch(error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      } catch(error) {
        next(error);
      }
    });

    app.get("/api/v1/offline-sync/status", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const result=await db.pool.query(`
          SELECT id,client_id,base_revision,status,processed_at,result_json,synced_at
          FROM offline_sync_records
          WHERE user_id=$1
          ORDER BY synced_at DESC
          LIMIT 20
        `,[session.user_id]);
        response.json({synchronisations:result.rows});
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/offline-content/download", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const lessonId=request.body?.lessonId;
        if(!lessonId) {
          response.status(400).json({error:"lessonId is required."});
          return;
        }
        const published=await db.getPublishedLesson(lessonId);
        if(!published || !await canOpenLesson(db.pool,session,published)) {
          response.status(404).json({error:"Approved published lesson not found."});
          return;
        }
        const version=await db.pool.query(
          "SELECT version FROM lesson_versions WHERE id=$1",
          [published.published_lesson_version_id],
        );
        const row={
          ...published,
          version:version.rows[0]?.version,
          content:hideQuizAnswers(published.content),
        };
        const contentVersion=String(row.version||"0");
        const media=await db.pool.query(`
          SELECT id,role,language,content_type,size_bytes
          FROM lesson_media
          WHERE lesson_id=$1 AND approved_at IS NOT NULL
            AND role IN ('image','audio','subtitles','download')
          ORDER BY created_at,id
        `,[lessonId]);
        const videoKey = row.video_path || row.video_storage_key;
        const videoExists = Boolean(videoKey);
        const videoBytes = videoKey
          ? (await mediaStorage.getProperties(videoKey)).sizeBytes
          : 0;
        const packageSize=Buffer.byteLength(JSON.stringify({
          content:row.content,
          transcript:row.transcript,
          subtitles:row.subtitles,
        }))+(media.rows.reduce((total,asset)=>total+Number(asset.size_bytes||0),0))+videoBytes;
        const result=await db.pool.query(`
          INSERT INTO offline_content_packages
            (lesson_id,learner_id,content_version,status,size_bytes,downloaded_at)
          VALUES ($1,$2,$3,'available',$4,now())
          ON CONFLICT (learner_id,lesson_id,content_version) DO UPDATE SET
            status='available',size_bytes=EXCLUDED.size_bytes,
            downloaded_at=now(),revoked_at=NULL
          RETURNING *
        `,[lessonId,session.user_id,contentVersion,packageSize]);
        response.status(201).json({
          package:{
            id:result.rows[0].id,
            lessonId,
            contentVersion,
            sizeBytes:packageSize,
            assets:media.rows.map((asset)=>({
              id:asset.id,
              role:asset.role,
              language:asset.language,
              contentType:asset.content_type||"application/octet-stream",
              sizeBytes:Number(asset.size_bytes||0),
              url:`/api/learner/lessons/${encodeURIComponent(lessonId)}/media/${encodeURIComponent(asset.id)}`,
            })),
            lesson:{
              id:row.id,
              title:row.title,
              description:row.description,
              content:row.content,
              transcript:row.transcript,
              subtitles:row.subtitles,
              contentVersion,
              videoUrl:videoExists?`/api/learner/lessons/${encodeURIComponent(lessonId)}/video`:null,
              videoBytes,
            },
          },
        });
      } catch(error) {
        next(error);
      }
    });

    app.get("/api/v1/notifications", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const result=await db.pool.query(`
          SELECT id,title,body,channel,event_type,destination,status,
                 read_at,delivered_at,created_at
          FROM notifications
          WHERE user_id=$1
          ORDER BY created_at DESC
          LIMIT 100
        `,[session.user_id]);
        const unread=await db.pool.query(
          "SELECT count(*)::int AS count FROM notifications WHERE user_id=$1 AND read_at IS NULL",
          [session.user_id],
        );
        response.json({notifications:result.rows,unreadCount:unread.rows[0].count});
      } catch(error) {
        next(error);
      }
    });

    app.patch("/api/v1/notifications/:notificationId/read", async (request, response, next) => {
      try {
        if(!auth.csrfSafe(request)) {
          response.status(403).json({error:"CSRF validation failed."});
          return;
        }
        const session=await requireSession(request,response);
        if(!session) return;
        const result=await db.pool.query(`
          UPDATE notifications
          SET read_at=COALESCE(read_at,now()),updated_at=now()
          WHERE id=$1 AND user_id=$2
          RETURNING *
        `,[request.params.notificationId,session.user_id]);
        if(!result.rows.length) {
          response.status(404).json({error:"Notification not found."});
          return;
        }
        response.json({notification:result.rows[0]});
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/notifications/read-all", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        await db.pool.query(
          "UPDATE notifications SET read_at=COALESCE(read_at,now()),updated_at=now() WHERE user_id=$1",
          [session.user_id],
        );
        response.json({status:"read"});
      } catch(error) {
        next(error);
      }
    });

    app.get("/api/v1/notification-preferences", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const result=await db.pool.query(
          "SELECT * FROM notification_preferences WHERE user_id=$1",
          [session.user_id],
        );
        if(!result.rows.length) {
          response.json({
            preferences:{
              inAppEnabled:true,emailEnabled:true,smsEnabled:false,preferencesJson:{},
            },
          });
          return;
        }
        response.json({preferences:result.rows[0]});
      } catch(error) {
        next(error);
      }
    });

    app.put("/api/v1/notification-preferences", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const inAppEnabled=request.body?.inAppEnabled!==false;
        const emailEnabled=request.body?.emailEnabled!==false;
        const smsEnabled=request.body?.smsEnabled===true;
        const result=await db.pool.query(`
          INSERT INTO notification_preferences
            (user_id,in_app_enabled,email_enabled,sms_enabled,preferences_json)
          VALUES ($1,$2,$3,$4,$5::jsonb)
          ON CONFLICT (user_id) DO UPDATE SET
            in_app_enabled=EXCLUDED.in_app_enabled,
            email_enabled=EXCLUDED.email_enabled,
            sms_enabled=EXCLUDED.sms_enabled,
            preferences_json=EXCLUDED.preferences_json,
            updated_at=now()
          RETURNING *
        `,[session.user_id,inAppEnabled,emailEnabled,smsEnabled,
          JSON.stringify(request.body?.eventPreferences||{})]);
        response.json({preferences:result.rows[0]});
      } catch(error) {
        next(error);
      }
    });

    app.post("/api/v1/notifications", async (request, response, next) => {
      try {
        const session=await requireSession(request,response);
        if(!session) return;
        const platformAdmin = session.memberships.some((membership) => membership.role === "platform_admin");
        const organisationId = request.body?.organisationId || null;
        if (!platformAdmin && (!organisationId || !canManageOrg(session, organisationId))) {
          response.status(403).json({error:"Notification sender authority is required."});
          return;
        }
        const userId=request.body?.userId;
        const title=cleanText(request.body?.title,200);
        const body=cleanText(request.body?.body,4000);
        const channel=request.body?.channel || "in_app";
        const destination=cleanText(request.body?.destination,500) || "/";
        if (!["in_app","email"].includes(channel)) {
          response.status(400).json({error:"Notification channel must be in_app or email."});
          return;
        }
        if (!destination.startsWith("/") || destination.startsWith("//")) {
          response.status(400).json({error:"Notification destination must be a same-site path."});
          return;
        }
        if(!userId||!title||!body) {
          response.status(400).json({error:"Recipient, title, and body are required."});
          return;
        }
        const recipient=await db.pool.query(`
          SELECT u.id FROM users u
          WHERE u.id=$1 AND u.deleted_at IS NULL AND u.status='active'
            AND ($2::uuid IS NULL OR EXISTS (
              SELECT 1 FROM organisation_memberships om
              WHERE om.user_id=u.id AND om.organisation_id=$2 AND om.status='active'
            ))
        `,[userId,organisationId]);
        if(!recipient.rows.length) {
          response.status(404).json({error:"Recipient not found."});
          return;
        }
        const result = await notifications.notifyUser({
          userId,
          organisationId,
          title,
          body,
          channel,
          eventType: cleanText(request.body?.eventType,100) || "general",
          destination,
          dedupeKey: cleanText(request.body?.dedupeKey,180) || undefined,
          channels: [channel],
        });
        const notification = result.notifications[0];
        if (!notification) {
          response.status(202).json({suppressed:true,status:"suppressed"});
          return;
        }
        if (notification.duplicate) {
          response.status(200).json({notificationId:notification.id,duplicate:true});
          return;
        }
        if (notification.status === "failed") {
          response.status(502).json({
            notificationId:notification.id,
            status:"failed",
            error:"Email delivery failed.",
          });
          return;
        }
        response.status(201).json({notification});
      } catch(error) {
        next(error);
      }
    });

  app.post("/api/instructor/lessons", requireInstructor, (request, response, next) => {
    parseUpload(request, response, async (uploadError) => {
      if (uploadError) {
        const status = uploadError instanceof multer.MulterError && uploadError.code === "LIMIT_FILE_SIZE"
          ? 413
          : 400;
        response.status(status).json({ error: uploadError.message });
        return;
      }

      const metadata = validateMetadata(request.body || {});
      const discardUpload = () => {
        if (request.file) fs.rmSync(request.file.path, { force: true });
      };
      if (metadata.error || !request.file) {
        discardUpload();
        response.status(400).json({ error: metadata.error || "A video file is required." });
        return;
      }
      if (!config.sunbirdApiKey && metadata.targetLanguages.some((language) => language !== "lg")) {
        discardUpload();
        response.status(400).json({
          error: "Set SUNBIRD_AI_TRANSLATION in the backend environment to translate into the selected local languages.",
        });
        return;
      }
      if (!hasSupportedVideoSignature(request.file.path)) {
        discardUpload();
        response.status(400).json({ error: "The uploaded file signature is not a supported video format." });
        return;
      }

      try {
        const moduleId = metadata.moduleId;
        if (!moduleId) {
          discardUpload();
          response.status(400).json({ error: "Choose the module this lesson belongs to." });
          return;
        }
        let moduleRow = null;
        if (auth) {
          const moduleResult = await db.pool.query(`
            SELECT m.id,m.course_id,c.ownership_type,c.organisation_id
            FROM modules m
            JOIN courses c ON c.id=m.course_id
            WHERE m.id=$1
          `, [moduleId]);
          if (!moduleResult.rows.length) {
            discardUpload();
            response.status(400).json({ error: "A valid course module is required." });
            return;
          }
          moduleRow = moduleResult.rows[0];
          if (metadata.courseId && metadata.courseId !== moduleRow.course_id) {
            discardUpload();
            response.status(400).json({ error: "The course does not match the selected module." });
            return;
          }
          const platformAdmin = request.auth.memberships.some((membership) =>
            membership.role === "platform_admin");
          const organisationAdmin = request.auth.memberships.some((membership) =>
            membership.role === "organisation_admin"
            && membership.organisation_id === moduleRow.organisation_id);
          const organisationInstructor = request.auth.memberships.some((membership) =>
            membership.role === "instructor"
            && membership.organisation_id === moduleRow.organisation_id);
          if (moduleRow.ownership_type !== "platform"
              && !organisationAdmin && !organisationInstructor) {
            discardUpload();
            response.status(403).json({ error: "The organisation cannot upload to this course." });
            return;
          }
          if (moduleRow.ownership_type === "platform" && !platformAdmin) {
            discardUpload();
            response.status(403).json({ error: "Platform content upload access is required." });
            return;
          }
        }
        const now = new Date().toISOString();
        const lessonId = crypto.randomUUID();
        const tenantPrefix = moduleRow?.organisation_id
          ? `organisations/${moduleRow.organisation_id}`
          : "platform";
        const extension = path.extname(request.file.originalname).toLowerCase();
        const contentType = {
          ".mp4": "video/mp4",
          ".mov": "video/quicktime",
          ".webm": "video/webm",
        }[extension];
        let storedVideo = null;
        let lesson;
        try {
          storedVideo = await mediaStorage.uploadFromPath({
            sourcePath: request.file.path,
            storageKey: `${tenantPrefix}/lessons/${lessonId}/source-video`,
            contentType,
          });
          lesson = await db.createLesson({
            id: lessonId,
            title: metadata.title,
            description: metadata.description,
            targetLanguages: metadata.targetLanguages,
            courseId: metadata.courseId,
            moduleId,
            createdBy: request.auth.user_id,
            videoPath: storedVideo.originalPath,
            videoStorageKey: storedVideo.storageKey,
            videoContentType: storedVideo.contentType,
            videoSizeBytes: storedVideo.sizeBytes,
            videoChecksumSha256: storedVideo.checksumSha256,
            status: "queued",
            createdAt: now,
            updatedAt: now,
          });
        } catch (error) {
          discardUpload();
          if (storedVideo) {
            try {
              await mediaStorage.delete(storedVideo.originalPath || storedVideo.storageKey);
            } catch (cleanupError) {
              const code = typeof cleanupError?.code === "string"
                && /^[A-Za-z0-9_-]{1,60}$/.test(cleanupError.code)
                ? cleanupError.code
                : "MEDIA_CLEANUP_FAILED";
              console.error("Uploaded media cleanup failed.", { code });
            }
          }
          next(error);
          return;
        }
        if (mediaStorage.isRemote) discardUpload();
        queue.enqueue(lesson.id);
        response.status(202).json({ lesson: safeLesson(lesson) });
      } catch (error) {
        discardUpload();
        next(error);
      }
    });
  });

  app.get("/api/instructor/modules", requireInstructor, async (request, response, next) => {
    try {
      response.json({ modules: await listTeachingModules(db.pool, request.auth) });
    } catch (error) {
      next(error);
    }
  });

  // Published lessons from the platform courses, which instructors can assign to classes.
  app.get("/api/instructor/library", requireInstructor, async (_request, response, next) => {
    try {
      const result = await db.pool.query(`
        SELECT l.id, l.title, l.description, c.title AS course_title, m.title AS module_title
        FROM lessons l
        JOIN modules m ON m.id=l.module_id
        JOIN courses c ON c.id=m.course_id
        WHERE c.ownership_type='platform' AND l.status='published' AND l.published_lesson_version_id IS NOT NULL
        ORDER BY c.title, m.position, l.position
      `);
      response.json({
        lessons: result.rows.map((row) => ({
          id: row.id,
          title: row.title,
          description: row.description,
          courseTitle: row.course_title,
          moduleTitle: row.module_title,
        })),
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/instructor/lessons", requireInstructor, async (request, response, next) => {
    try {
      const lessons = await db.listLessons(isPlatformAdminSession(request.auth)
        ? {}
        : { organisationIds: teachingOrganisationIds(request.auth) });
      response.json({ lessons: lessons.map(safeLesson) });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/instructor/lessons/:id", requireInstructor, async (request, response, next) => {
    try {
    const lesson = await db.getLesson(request.params.id);
    if (!lesson || !canTeachLesson(request.auth, lesson)) {
      response.status(404).json({ error: "Lesson not found." });
      return;
    }
    response.json({ lesson: safeLesson(lesson) });
    } catch (error) {
      next(error);
    }
  });

  function lessonHasVideo(lesson) {
    return Boolean(lesson.video_storage_key || lesson.video_path);
  }

  const EDITABLE_STATUSES = ["processing_complete", "published", "unpublished"];

  async function loadTeachableLesson(request, response) {
    const lesson = await db.getLesson(request.params.id);
    if (!lesson || !canTeachLesson(request.auth, lesson)) {
      response.status(404).json({ error: "Lesson not found." });
      return null;
    }
    return lesson;
  }

  app.post("/api/instructor/lessons/:id/translate-field", requireInstructor, async (request, response, next) => {
    try {
      const lesson = await loadTeachableLesson(request, response);
      if (!lesson) return;
      if (!EDITABLE_STATUSES.includes(lesson.status)) {
        response.status(409).json({ error: "Lesson content can only be translated after processing completes." });
        return;
      }

      const { language, sectionIndex, field } = request.body || {};
      if (typeof language !== "string"
          || language === "en"
          || !Object.hasOwn(SUNBIRD_TARGET_LANGUAGES, language)
          || !lesson.target_languages.includes(language)) {
        response.status(400).json({ error: "Choose a selected local-language target." });
        return;
      }
      if (!Number.isInteger(sectionIndex) || sectionIndex < 0
          || !["heading", "content"].includes(field)) {
        response.status(400).json({ error: "Choose a valid section heading or content field." });
        return;
      }

      const englishSection = lesson.content?.en?.sections?.[sectionIndex];
      const translatedSection = lesson.content?.[language]?.sections?.[sectionIndex];
      const sourceText = englishSection?.[field];
      const currentText = translatedSection?.[field];
      if (typeof sourceText !== "string" || !sourceText.trim()
          || !translatedSection) {
        response.status(400).json({ error: "The requested English lesson section does not exist." });
        return;
      }
      if (typeof currentText === "string" && currentText.trim()
          && currentText !== sourceText) {
        response.status(409).json({ error: "This field is already translated." });
        return;
      }
      if (typeof translator?.translateMany !== "function") {
        response.status(503).json({ error: "No translation provider is configured." });
        return;
      }

      let translations;
      try {
        translations = await translator.translateMany([sourceText], { targetLanguage: language });
      } catch (error) {
        if (error?.httpStatus === 429) {
          response.status(429).json({ error: "The translation rate limit was reached. Retry this field later." });
          return;
        }
        response.status(502).json({ error: "The translation service could not translate this field." });
        return;
      }
      if (!Array.isArray(translations) || translations.length !== 1
          || typeof translations[0] !== "string" || !translations[0].trim()) {
        response.status(502).json({ error: "The translation service returned no translated text." });
        return;
      }
      response.json({ translation: translations[0] });
    } catch (error) {
      if (error.status) {
        response.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  app.patch("/api/instructor/lessons/:id", requireInstructor, async (request, response, next) => {
    try {
      const lesson = await loadTeachableLesson(request, response);
      if (!lesson) return;
      const body = request.body || {};
      const title = body.title === undefined
        ? lesson.title
        : typeof body.title === "string" ? body.title.trim() : null;
      const description = body.description === undefined
        ? lesson.description
        : typeof body.description === "string" ? body.description.trim() : null;
      if (typeof title !== "string" || !title || title.length > 200
          || typeof description !== "string" || description.length > 2000) {
        response.status(400).json({ error: "Invalid title or description." });
        return;
      }
      if (body.status !== undefined) {
        response.status(400).json({
          error: "Lessons are published by an organisation admin after review. Submit the lesson for review instead.",
        });
        return;
      }
      if (!EDITABLE_STATUSES.includes(lesson.status)) {
        response.status(409).json({ error: "Lesson content can only be edited after processing completes." });
        return;
      }
      if (body.content !== undefined) {
        const contentError = validateLessonLanguages(body.content, lesson.target_languages, {
          requireTimes: lessonHasVideo(lesson),
        });
        if (contentError) {
          response.status(400).json({ error: contentError });
          return;
        }
      }

      const updated = await db.saveDraft(lesson.id, {
        title,
        description,
        content: body.content,
        userId: request.auth.user_id,
      });
      response.json({ lesson: safeLesson(updated) });
    } catch (error) {
      if (error.status) {
        response.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  app.post("/api/instructor/lessons/:id/submit", requireInstructor, async (request, response, next) => {
    try {
      const lesson = await loadTeachableLesson(request, response);
      if (!lesson) return;
      if (!EDITABLE_STATUSES.includes(lesson.status)) {
        response.status(409).json({ error: "A lesson cannot be reviewed before processing completes." });
        return;
      }
      const contentError = validateLessonLanguages(lesson.content, lesson.target_languages, {
        requireTimes: lessonHasVideo(lesson),
      });
      if (contentError) {
        response.status(409).json({ error: `The lesson is not ready for review: ${contentError}` });
        return;
      }
      const submitted = await db.submitForReview(lesson.id);
      const notification = {
        title: "Lesson submitted for content review",
        body: `"${lesson.title}" is ready for editorial review.`,
        eventType: "content_review_requested",
        destination: "/pages/admin/lesson-editor.html",
        dedupeKey: `content-review-request:${lesson.id}:${submitted.updated_at || "latest"}`,
      };
      if (lesson.organisation_id) {
        await notifications.notifyOrganisationRoles({
          ...notification,
          organisationId: lesson.organisation_id,
          roles: ["organisation_admin"],
        });
      } else {
        await notifications.notifyPlatformAdmins(notification);
      }
      response.json({ lesson: safeLesson(submitted) });
    } catch (error) {
      if (error.status) {
        response.status(error.status).json({ error: error.message });
        return;
      }
      next(error);
    }
  });

  app.post("/api/instructor/lessons/:id/retry", requireInstructor, async (request, response, next) => {
    try {
    const lesson = await db.getLesson(request.params.id);
    if (!lesson || !canTeachLesson(request.auth, lesson)) {
      response.status(404).json({ error: "Lesson not found." });
      return;
    }
    if (lesson.status !== "failed") {
      response.status(409).json({ error: "Only failed lessons can be retried." });
      return;
    }

    await db.setStatus(lesson.id, "queued");
    await queue.enqueue(lesson.id);
    response.status(202).json({ lesson: safeLesson(await db.getLesson(lesson.id)) });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/instructor/lessons/:id/regenerate", requireInstructor, async (request, response, next) => {
    try {
    const lesson = await db.getLesson(request.params.id);
    if (!lesson || !canTeachLesson(request.auth, lesson)) {
      response.status(404).json({ error: "Lesson not found." });
      return;
    }
    if (lesson.status !== "published") {
      response.status(409).json({ error: "Only published lessons can have their sections regenerated." });
      return;
    }
    if (!Array.isArray(lesson.transcript?.en) || lesson.transcript.en.length === 0) {
      response.status(409).json({ error: "This lesson has no saved transcript. Upload the video again to generate timed sections." });
      return;
    }
    if (lesson.content?.en?.sections?.every((section) =>
      Number.isFinite(section.startTime) && Number.isFinite(section.endTime)
    )) {
      response.status(409).json({ error: "This lesson already has timed sections." });
      return;
    }

    await db.setStatus(lesson.id, "queued");
    await queue.enqueue(lesson.id);
    response.status(202).json({ lesson: safeLesson(await db.getLesson(lesson.id)) });
    } catch (error) {
      next(error);
    }
  });

  app.use((error, _request, response, _next) => {
    if (response.headersSent) {
      return;
    }
    const requestId=crypto.randomUUID();
    const code = typeof error?.code === "string" && /^[A-Za-z0-9_-]{1,60}$/.test(error.code)
      ? error.code
      : "INTERNAL_ERROR";
    console.error("unhandled_request_error",{requestId,code});
    response.status(500).json({
      error:"The backend could not complete the request.",
      requestId,
    });
  });

  return app;
}

function validateLessonLanguages(content, expectedTargetLanguages = [], options = {}) {
  if (!content || typeof content !== "object" || Array.isArray(content) || !content.en) {
    return "Content must include an English (en) lesson.";
  }
  const targetLanguages = Object.keys(content).filter((language) => language !== "en");
  if (targetLanguages.length === 0
      || targetLanguages.some((language) =>
        !Object.hasOwn(SUNBIRD_TARGET_LANGUAGES, language))) {
    return "Content must include at least one supported local-language lesson.";
  }
  if (expectedTargetLanguages.length > 0
      && (targetLanguages.length !== expectedTargetLanguages.length
        || expectedTargetLanguages.some((language) => !targetLanguages.includes(language)))) {
    return "Content must include every local language selected for this lesson.";
  }
  for (const language of ["en", ...targetLanguages]) {
    const languageError = validateLessonContent(content[language], undefined, options);
    if (languageError) return `${language} lesson: ${languageError}`;
    if (content.en.sections.length !== content[language].sections.length) {
      return `English and ${language} must have the same number of sections.`;
    }
    if (content.en.quiz.length !== content[language].quiz.length) {
      return `English and ${language} must have the same number of quiz questions.`;
    }
    const mismatch = content.en.quiz.findIndex((question, index) =>
      question.correctAnswerIndex !== content[language].quiz[index].correctAnswerIndex
      || question.options.length !== content[language].quiz[index].options.length);
    if (mismatch >= 0) {
      return `Quiz question ${mismatch + 1} must have the same answer and number of options in English and ${language}.`;
    }
  }
}
