-- AI chat actions: an answer may carry a prepared CRM action (create a lead,
-- assign a lead, create a task). The AI never writes CRM data itself: the
-- person reviews the form and the dashboard saves it through the normal CRM
-- endpoints with their own permissions; only the action's status is updated here.
ALTER TABLE tenant.ai_chat_messages ADD COLUMN action jsonb;
GRANT UPDATE (action) ON tenant.ai_chat_messages TO mujez_tenant;
