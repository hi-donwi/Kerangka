CREATE TABLE IF NOT EXISTS "request" (
  "id" TEXT NOT NULL,
  "employee_id" TEXT NOT NULL,
  "title" TEXT NOT NULL,
  "days" INTEGER NOT NULL CHECK ("days" >= 1) CHECK ("days" <= 30),
  "status" VARCHAR(64) CHECK ("status" IN ('draft', 'submitted', 'approved', 'rejected')) DEFAULT 'draft',
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "created_by" VARCHAR(64),
  "updated_by" VARCHAR(64),
  CONSTRAINT "pk_request" PRIMARY KEY ("id")
);
