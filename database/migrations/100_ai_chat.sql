-- Real-time AI chat assistant for company owners: a conversation is a simple
-- thread of user questions and assistant answers. Only the final visible text
-- of each turn is persisted (not the model's intermediate tool calls, which
-- are re-run fresh on every new question); an assistant turn may also carry a
-- small structured "visual" (table or bar chart) alongside its text.
CREATE TABLE tenant.ai_chat_conversations (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id uuid NOT NULL,user_id uuid NOT NULL,title text,version integer NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(company_id,id),FOREIGN KEY(company_id,user_id) REFERENCES tenant.users(company_id,id)
);
CREATE TABLE tenant.ai_chat_messages (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),company_id uuid NOT NULL,conversation_id uuid NOT NULL,role text NOT NULL CHECK (role IN ('user','assistant')),content text NOT NULL,visual jsonb,request_id uuid,created_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(company_id,id),FOREIGN KEY(company_id,conversation_id) REFERENCES tenant.ai_chat_conversations(company_id,id),
 CHECK ((role='user')=(request_id IS NOT NULL))
);
CREATE INDEX ai_chat_conversations_user ON tenant.ai_chat_conversations(company_id,user_id,updated_at DESC);
CREATE INDEX ai_chat_messages_conversation ON tenant.ai_chat_messages(company_id,conversation_id,created_at);
-- A retried send (same requestId) must land on the same user turn, so the
-- reply can be replayed instead of asking the model again.
CREATE UNIQUE INDEX ai_chat_messages_request ON tenant.ai_chat_messages(company_id,conversation_id,request_id) WHERE role='user';
ALTER TABLE tenant.ai_chat_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.ai_chat_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.ai_chat_conversations TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT,UPDATE ON tenant.ai_chat_conversations TO mujez_tenant;
ALTER TABLE tenant.ai_chat_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenant.ai_chat_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY company_isolation ON tenant.ai_chat_messages TO mujez_tenant USING(company_id=nullif(current_setting('app.company_id',true),'')::uuid) WITH CHECK(company_id=nullif(current_setting('app.company_id',true),'')::uuid);
GRANT SELECT,INSERT ON tenant.ai_chat_messages TO mujez_tenant;
