#!/bin/sh
# Start command for a single Render web service: prepares the database, adds
# course/video lessons and, when DEMO_PASSWORD is set, demo learner accounts.
set -e
npm run db:migrate
npm run seed:content
if [ -n "$DEMO_PASSWORD" ]; then
  node scripts/seed-demo.js --allow-production
fi
npm run seed:video-lessons
exec node src/server.js
