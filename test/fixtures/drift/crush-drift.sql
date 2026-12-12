-- Crush drift fixture, applied on top of test/fixtures/crush/schema.sql: a
-- table, columns, a role, a part type, a part field, a finish reason and a
-- tool outcome the adapter does not know.
ALTER TABLE sessions ADD COLUMN warp_factor TEXT;
ALTER TABLE messages ADD COLUMN mood TEXT;
CREATE TABLE telemetry (id TEXT);

INSERT INTO sessions (id, parent_session_id, title, message_count, prompt_tokens, completion_tokens, cost, updated_at, created_at, summary_message_id, todos, channel, warp_factor)
VALUES ('drift-session', NULL, 'Drift check', 2, 100, 20, 0.01, 1795000000, 1795000000, NULL, NULL, NULL, 'yes');

INSERT INTO messages (id, session_id, role, parts, model, created_at, updated_at, finished_at, provider, is_summary_message, mood)
VALUES
  ('d1', 'drift-session', 'narrator', '[{"type":"text","data":{"text":"An alien voice."}}]', NULL, 1795000000, 1795000000, NULL, NULL, 0, NULL),
  ('d2', 'drift-session', 'user', '[{"type":"text","data":{"text":"Try it.","emotion":"happy"}},{"type":"hologram","data":{}},{"type":"finish","data":{"reason":"teleport","time":1795000001}}]', NULL, 1795000001, 1795000001, NULL, NULL, 0, NULL),
  ('d3', 'drift-session', 'tool', '[{"type":"tool_result","data":{"tool_call_id":"c1","name":"bash","content":"gone","is_error":true,"outcome":"vanished"}}]', NULL, 1795000002, 1795000002, NULL, NULL, 0, NULL);
