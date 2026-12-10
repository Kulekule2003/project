import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(here, "..");

function positiveInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return parsed;
}

function nonNegativeInteger(value, name) {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return parsed;
}

function publicHttpsBaseUrl(value, name) {
  if (!value) return "";
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid HTTPS URL.`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`${name} must be a clean HTTPS URL without credentials, query, or fragment.`);
  }
  return parsed.href.replace(/\/+$/, "");
}

// Local Whisper needs Python and a few GB of memory, so on a hosted server
// with a Gemini key we send the video to Gemini instead.
function transcriptionProvider(env, nodeEnv) {
  const chosen = (env.TRANSCRIPTION_PROVIDER || "").trim().toLowerCase();
  if (chosen) {
    if (chosen !== "whisper" && chosen !== "gemini") {
      throw new Error("TRANSCRIPTION_PROVIDER must be whisper or gemini.");
    }
    return chosen;
  }
  return nodeEnv === "production" && env.GEMINI_API_KEY ? "gemini" : "whisper";
}

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(backendRoot, env.DATA_DIR || "data");
  const nodeEnv = env.NODE_ENV || "development";
  return {
    host: env.HOST || "127.0.0.1",
    port: positiveInteger(env.PORT || "3001", "PORT"),
    frontendOrigin: env.FRONTEND_ORIGIN || env.RENDER_EXTERNAL_URL || "http://localhost:5173",
    dataDir,
    uploadsDir: path.join(dataDir, "uploads"),
    databasePath: path.join(dataDir, "edtech.sqlite"),
    databaseUrl: env.DATABASE_URL || "",
    nodeEnv,
    mediaStorageProvider: env.MEDIA_STORAGE_PROVIDER
      || (nodeEnv === "production" ? "azure" : "local"),
    azureStorageAccountUrl: env.AZURE_STORAGE_ACCOUNT_URL || "",
    azureStorageAccountName: env.AZURE_STORAGE_ACCOUNT_NAME || "",
    azureStorageContainer: env.AZURE_STORAGE_CONTAINER || "",
    cloudflareR2PublicBaseUrl: publicHttpsBaseUrl(
      (env.CLOUDFLARE_R2_PUBLIC_BASE_URL || "").trim(),
      "CLOUDFLARE_R2_PUBLIC_BASE_URL",
    ),
    trustProxyHops: nonNegativeInteger(env.TRUST_PROXY_HOPS || "0", "TRUST_PROXY_HOPS"),
    emailDeliveryMode: env.EMAIL_DELIVERY_MODE || (nodeEnv === "production" ? "smtp" : "local"),
    smtpHost: env.SMTP_EMAIL_HOST || "",
    smtpPort: positiveInteger(env.SMTP_EMAIL_PORT || "587", "SMTP_EMAIL_PORT"),
    smtpSecure: env.SMTP_EMAIL_SECURE === "true",
    smtpUser: env.SMTP_EMAIL_USER || "",
    smtpPass: env.SMTP_EMAIL_PASS || "",
    emailFrom: env.EMAIL_FROM || "no-reply@localhost",
    emailFromName: env.EMAIL_FROM_NAME || "EdTech",
    brevoApiKey: env.BREVO_API_KEY || "",
    frontendDist: env.FRONTEND_DIST || "",
    allowLocalMediaInProduction: env.ALLOW_LOCAL_MEDIA_IN_PRODUCTION === "true",
    platformBootstrapToken: env.PLATFORM_BOOTSTRAP_TOKEN || "",
    maxVideoBytes: positiveInteger(env.MAX_VIDEO_BYTES || "524288000", "MAX_VIDEO_BYTES"),
    maxProcessingChars: positiveInteger(env.MAX_PROCESSING_CHARS || "100000", "MAX_PROCESSING_CHARS"),
    geminiApiKey: env.GEMINI_API_KEY || "",
    geminiModel: env.GEMINI_MODEL || "gemini-3.5-flash-lite",
    googleTranslateApiKey: env.GOOGLE_TRANSLATE_API_KEY || "",
    sunbirdApiKey: env.SUNBIRD_AI_TRANSLATION || env.SUNBIRD_API_KEY || "",
    billingMode: env.BILLING_MODE === "none" ? "none" : "manual",
    transcriptionProvider: transcriptionProvider(env, nodeEnv),
    geminiTranscriptionModel: env.GEMINI_TRANSCRIPTION_MODEL || "",
    pythonBin: env.PYTHON_BIN || "python",
    whisperModel: env.WHISPER_MODEL || "small.en",
    whisperDevice: env.WHISPER_DEVICE || "cpu",
    whisperComputeType: env.WHISPER_COMPUTE_TYPE || "int8",
  };
}
