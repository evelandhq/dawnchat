DROP INDEX "events_chat_id_session_id_stream_index_unique";--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "stream_line_index" integer;--> statement-breakpoint
CREATE UNIQUE INDEX "events_chat_id_session_id_stream_position_unique" ON "events" USING btree ("chat_id","session_id","stream_index",coalesce("stream_line_index", -1));--> statement-breakpoint
ALTER TABLE "chats" DROP COLUMN "pending_input_json";