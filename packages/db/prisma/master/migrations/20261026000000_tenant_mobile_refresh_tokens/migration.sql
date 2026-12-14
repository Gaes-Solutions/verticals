CREATE TABLE "tenant_mobile_refresh_tokens" (
    "id" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "tenant_id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "tenant_mobile_refresh_tokens_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "tenant_mobile_refresh_tokens_token_hash_key"
    ON "tenant_mobile_refresh_tokens"("token_hash");
CREATE INDEX "tenant_mobile_refresh_tokens_tenant_id_user_id_idx"
    ON "tenant_mobile_refresh_tokens"("tenant_id", "user_id");
CREATE INDEX "tenant_mobile_refresh_tokens_expires_at_idx"
    ON "tenant_mobile_refresh_tokens"("expires_at");

ALTER TABLE "tenant_mobile_refresh_tokens"
    ADD CONSTRAINT "tenant_mobile_refresh_tokens_tenant_id_fkey"
    FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;
