-- AI chat history page: pinned chats, the CRM areas each answer used, and
-- deleting chats (one or several at once). Company admins (sales_admin) can
-- use the chat too; every chat stays private to the person who started it.
ALTER TABLE tenant.ai_chat_conversations ADD COLUMN pinned boolean NOT NULL DEFAULT false;
ALTER TABLE tenant.ai_chat_messages ADD COLUMN areas text[] NOT NULL DEFAULT '{}';
GRANT DELETE ON tenant.ai_chat_conversations TO mujez_tenant;
GRANT DELETE ON tenant.ai_chat_messages TO mujez_tenant;
