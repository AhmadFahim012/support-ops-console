ALTER TABLE "tickets" DROP CONSTRAINT "tickets_status_valid";--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "escalation_reason" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_status_valid" CHECK ("tickets"."status" in ('queued','processing','auto_resolved','pending_review','approved','rejected','failed','closed'));