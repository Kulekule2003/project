import fs from "node:fs";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/database.js";
import { runMigrations } from "../src/migrations.js";
import { createPostgresDatabase } from "../src/postgres-database.js";
import { seedVideoLessons } from "../src/video-course-seed.js";

const config = loadConfig();
if (!config.databaseUrl) fs.mkdirSync(config.dataDir, { recursive: true });
const db = config.databaseUrl
  ? createPostgresDatabase(config.databaseUrl)
  : createDatabase(config.databasePath);
try {
  await runMigrations(db.pool);
  const counts = await seedVideoLessons(db);
  console.log(`Video lessons: ${counts.lessons} added, ${counts.videos} language videos linked, `
    + `${counts.published} published, ${counts.demoClasses} Digital Foundations demo classes added.`);
} finally {
  await db.pool.end();
}
