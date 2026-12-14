CREATE TABLE "tenant_owner_email_verifications" (
    "id" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "owner_password_hash" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "verified_at" TIMESTAMP(3),
    "activated_at" TIMESTAMP(3),
    "resend_window_started_at" TIMESTAMP(3),
    "resend_last_sent_at" TIMESTAMP(3),
    "resend_count" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tenant_owner_email_verifications_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "tenant_owner_email_verifications_tenant_id_key" ON "tenant_owner_email_verifications"("tenant_id");
CREATE UNIQUE INDEX "tenant_owner_email_verifications_token_hash_key" ON "tenant_owner_email_verifications"("token_hash");
CREATE INDEX "tenant_owner_email_verifications_expires_at_idx" ON "tenant_owner_email_verifications"("expires_at");

ALTER TABLE "tenant_owner_email_verifications"
ADD CONSTRAINT "tenant_owner_email_verifications_tenant_id_fkey"
FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
