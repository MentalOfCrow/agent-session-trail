-- Synthetic Crush sessions. No real transcript, path, name or key.
-- Rows are inserted in the order Crush writes them (rowid order). Several
-- share one created_at second with ids that sort the other way, as Crush's
-- whole-second timestamps and random UUIDs make common.
-- 11111111: root session, compacted (prompt_tokens is the post-compaction
--   estimate, completion_tokens 0), cost 0.15 including its subagent's 0.012.
-- 22222222: subagent of 11111111; its cost is already in its parent's.
-- 33333333: root session written by an older release (ToolCall.type,
--   finish reason permission_denied), on a flat-rate model (cost 0).
INSERT INTO sessions (id, parent_session_id, title, message_count, prompt_tokens, completion_tokens, cost, updated_at, created_at, summary_message_id, todos, channel, summary_cut_message_id, prev_summary_message_id, prev_summary_cut_message_id)
VALUES
  ('11111111-1111-4111-8111-111111111111', NULL, 'Add a health check', 15, 640, 0, 0.15, 1795000100, 1795000000, 'msg-summary', NULL, NULL, 'msg-report', NULL, NULL),
  ('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 'Explore routes', 4, 3000, 400, 0.012, 1795000200, 1795000010, NULL, NULL, NULL, NULL, NULL, NULL),
  ('33333333-3333-4333-8333-333333333333', NULL, 'List files', 3, 900, 50, 0, 1794000100, 1794000000, NULL, NULL, NULL, NULL, NULL, NULL);

INSERT INTO messages (id, session_id, role, parts, model, created_at, updated_at, finished_at, provider, is_summary_message, model_name)
VALUES
  ('msg-z-u1', '11111111-1111-4111-8111-111111111111', 'user', '[{"type":"text","data":{"text":"Add a health check route."}},{"type":"image_url","data":{"url":"https://example.test/diagram.png","detail":"high"}}]', NULL, 1795000000, 1795000000, NULL, NULL, 0, NULL),
  ('msg-y-a1', '11111111-1111-4111-8111-111111111111', 'assistant', '[{"type":"reasoning","data":{"thinking":"Check the tests first.","signature":"sig"}},{"type":"text","data":{"text":"Running the tests."}},{"type":"tool_call","data":{"id":"call_1","name":"bash","input":"{\"cmd\":\"npm test\"}","provider_executed":false,"finished":true,"started_at_ms":1795000002000}},{"type":"finish","data":{"reason":"tool_use","time":1795000003}}]', 'claude-sonnet-4-5', 1795000000, 1795000003, 1795000003, 'anthropic', 0, 'Claude Sonnet 4.5'),
  ('msg-x-t1', '11111111-1111-4111-8111-111111111111', 'tool', '[{"type":"tool_result","data":{"tool_call_id":"call_1","name":"bash","content":"12 passing","metadata":"{\"ok\":true}","is_error":false,"finished_at_ms":1795000004000}}]', NULL, 1795000004, 1795000004, 1795000004, NULL, 0, NULL),
  ('msg-w-a2', '11111111-1111-4111-8111-111111111111', 'assistant', '[{"type":"text","data":{"text":"Added GET /health."}},{"type":"finish","data":{"reason":"end_turn","time":1795000006}}]', 'claude-sonnet-4-5-20250929', 1795000004, 1795000006, 1795000006, 'anthropic', 0, 'Claude Sonnet 4.5'),
  ('msg-u2', '11111111-1111-4111-8111-111111111111', 'user', '[{"type":"text","data":{"text":"Now add readiness.","hidden":true,"context":"host context"}},{"type":"binary","data":{"Path":"/work/demo/spec.txt","MIMEType":"text/plain","Data":"aGVsbG8="}}]', NULL, 1795000010, 1795000010, NULL, NULL, 0, NULL),
  ('msg-shell', '11111111-1111-4111-8111-111111111111', 'user', '[{"type":"shell_command","data":{"command":"ls","output":"total 0","exit_code":0}}]', NULL, 1795000012, 1795000012, NULL, NULL, 0, NULL),
  ('msg-error', '11111111-1111-4111-8111-111111111111', 'assistant', '[{"type":"finish","data":{"reason":"error","time":1795000020,"message":"Out of credits"}}]', 'claude-sonnet-4-5', 1795000019, 1795000020, 1795000020, 'anthropic', 0, 'Claude Sonnet 4.5'),
  ('msg-summary', '11111111-1111-4111-8111-111111111111', 'assistant', '[{"type":"text","data":{"text":"Summary: added a health route."}},{"type":"finish","data":{"reason":"end_turn","time":1795000031}}]', 'claude-sonnet-4-5', 1795000030, 1795000031, 1795000031, 'anthropic', 1, 'Claude Sonnet 4.5'),
  ('msg-report', '11111111-1111-4111-8111-111111111111', 'user', '[{"type":"sub_agent_report","data":{"label":"explore","output":"Found the route table.","failed":false}}]', NULL, 1795000040, 1795000040, NULL, NULL, 0, NULL),
  ('msg-a3', '11111111-1111-4111-8111-111111111111', 'assistant', '[{"type":"tool_call","data":{"id":"call_2","name":"bash","input":"{\"cmd\":\"rm build\"}","provider_executed":false,"finished":true}},{"type":"finish","data":{"reason":"end_turn","time":1795000042}}]', 'claude-sonnet-4-5', 1795000040, 1795000042, 1795000042, 'anthropic', 0, 'Claude Sonnet 4.5'),
  ('msg-t2', '11111111-1111-4111-8111-111111111111', 'tool', '[{"type":"tool_result","data":{"tool_call_id":"call_2","name":"bash","content":"User denied permission","is_error":true,"outcome":"denied","finished_at_ms":1795000041000}}]', NULL, 1795000041, 1795000041, 1795000041, NULL, 0, NULL),
  ('msg-shell2', '11111111-1111-4111-8111-111111111111', 'user', '[{"type":"shell_command","data":{"command":"git status","output":"clean","exit_code":0}}]', NULL, 1795000050, 1795000050, NULL, NULL, 0, NULL),
  ('msg-u3', '11111111-1111-4111-8111-111111111111', 'user', '[{"type":"text","data":{"text":"Ship it."}}]', NULL, 1795000060, 1795000060, NULL, NULL, 0, NULL),
  ('msg-a4', '11111111-1111-4111-8111-111111111111', 'assistant', '[{"type":"finish","data":{"reason":"canceled","time":1795000061,"message":"User canceled request"}}]', 'claude-sonnet-4-5', 1795000060, 1795000061, 1795000061, NULL, 0, 'Claude Sonnet 4.5'),
  ('msg-s2-u1', '22222222-2222-4222-8222-222222222222', 'user', '[{"type":"text","data":{"text":"Find where routes are registered."}}]', NULL, 1795000010, 1795000010, NULL, NULL, 0, NULL),
  ('msg-s2-a1', '22222222-2222-4222-8222-222222222222', 'assistant', '[{"type":"text","data":{"text":"In server.ts."}},{"type":"tool_call","data":{"id":"s2_call","name":"grep_search","input":"{\"q\":\"routes\"}","provider_executed":false,"finished":true}},{"type":"finish","data":{"reason":"tool_use","time":1795000014}}]', 'gpt-5.1', 1795000012, 1795000014, 1795000014, 'openai', 0, 'GPT-5.1'),
  ('msg-s2-t1', '22222222-2222-4222-8222-222222222222', 'tool', '[{"type":"tool_result","data":{"tool_call_id":"s2_call","content":"server.ts:12","is_error":false}}]', NULL, 1795000015, 1795000015, 1795000015, NULL, 0, NULL),
  ('msg-s2-a2', '22222222-2222-4222-8222-222222222222', 'assistant', '[{"type":"finish","data":{"reason":"canceled","time":1795000020}}]', 'gpt-5.1', 1795000019, 1795000020, 1795000020, 'openai', 0, 'GPT-5.1'),
  ('old-u1', '33333333-3333-4333-8333-333333333333', 'user', '[{"type":"text","data":{"text":"List the files."}}]', NULL, 1794000000, 1794000000, NULL, NULL, 0, NULL),
  ('old-a1', '33333333-3333-4333-8333-333333333333', 'assistant', '[{"type":"tool_call","data":{"id":"old_call","name":"ls","input":"{}","type":"function","finished":true}},{"type":"finish","data":{"reason":"permission_denied","time":1794000005}}]', 'gpt-4.1', 1794000002, 1794000005, 1794000005, 'openai', 0, NULL),
  ('old-t1', '33333333-3333-4333-8333-333333333333', 'tool', '[{"type":"tool_result","data":{"tool_call_id":"old_call","name":"ls","content":"User denied permission","metadata":"","is_error":true}}]', NULL, 1794000004, 1794000004, 1794000004, NULL, 0, NULL);

INSERT INTO files (id, session_id, path, content, version, created_at, updated_at)
VALUES ('f1', '11111111-1111-4111-8111-111111111111', '/work/demo/server.ts', 'export const app = 1;', 1, 1795000000, 1795000000);
INSERT INTO read_files (session_id, path, read_at) VALUES ('11111111-1111-4111-8111-111111111111', '/work/demo/server.ts', 1795000002);
INSERT INTO disabled_skills (name) VALUES ('demo-skill');
INSERT INTO enabled_skills (name) VALUES ('health-skill');
INSERT INTO mcp_disabled_servers (name) VALUES ('demo-mcp');
INSERT INTO mcp_enabled_servers (name) VALUES ('health-mcp');
INSERT INTO compaction_ledger (id, session_id, seq, kind, text, relevance, sources, retires, created_at)
VALUES ('led-1', '11111111-1111-4111-8111-111111111111', 0, 'decision', 'Health route lives in server.ts.', 1, '["msg-w-a2"]', '[]', 1795000030);
