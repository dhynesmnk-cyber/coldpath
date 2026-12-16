ALTER TYPE "public"."audit_action" ADD VALUE 'crm.sync';--> statement-breakpoint
CREATE TABLE "crm_sync_value" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"account_id" uuid NOT NULL,
	"crm_id" text NOT NULL,
	"property" text NOT NULL,
	"value" text NOT NULL,
	"written_by" uuid,
	"written_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uq_crm_sync_value" UNIQUE("tenant_id","account_id","property")
);
--> statement-breakpoint
ALTER TABLE "crm_sync_value" ADD CONSTRAINT "crm_sync_value_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_sync_value" ADD CONSTRAINT "crm_sync_value_account_id_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."account"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crm_sync_value" ADD CONSTRAINT "crm_sync_value_written_by_app_user_id_fk" FOREIGN KEY ("written_by") REFERENCES "public"."app_user"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ix_crm_sync_value_account" ON "crm_sync_value" USING btree ("account_id");