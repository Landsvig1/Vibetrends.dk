-- Accept 'mcp_call' in record_analytics_event.
--
-- /api/mcp records one 'mcp_call' event per JSON-RPC request (see
-- src/lib/mcpCallEvents.ts). Column mapping for event_name = 'mcp_call':
--   item_type  method bucket: initialize | tools/list | tools/call | other
--   item_slug  tool name for tools/call ('unknown' if not a known tool), else null
--   host_slug  client family: initialize clientInfo.name, else the first
--              User-Agent product token; [a-z0-9._-], max 40 chars
--   snippet    outcome: ok | error | rate_limited
--   path       access for tools/call: read | write, else null
--   session_id HMAC of the client IP salted with the UTC day
--   user_id    always null
-- Raw IPs, tool arguments, search text and tokens are never passed.
--
-- Only the allowlist changes. Signature, security definer, the pinned
-- search_path and the service_role-only EXECUTE grant are unchanged from
-- 20261023100000_analytics_rpc_server_only.sql and are re-asserted here.
--
-- ORDERING: apply AFTER the /api/mcp recording code is deployed. The code is
-- tolerant of the old function: it ignores 'mcp_call' (returns without
-- inserting), so events are simply dropped until this runs. Applying this
-- first is also harmless, since nothing else sends 'mcp_call'.
--
-- Idempotent (create or replace, repeatable revoke/grant) and reversible
-- (down path in the trailing comment).

begin;

create or replace function public.record_analytics_event(
  p_event_name text,
  p_item_type  text default null,
  p_item_slug  text default null,
  p_host_slug  text default null,
  p_snippet    text default null,
  p_path       text default null,
  p_session_id text default null,
  p_user_id    uuid default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_event_name is null or p_event_name not in (
    'copy_install',
    'connect_view',
    'mcp_call'
  ) then
    return;
  end if;

  insert into public.analytics_events (
    event_name, item_type, item_slug, host_slug, snippet, path, session_id, user_id
  ) values (
    p_event_name,
    nullif(pg_catalog.left(p_item_type, 40), ''),
    nullif(pg_catalog.left(p_item_slug, 200), ''),
    nullif(pg_catalog.left(p_host_slug, 60), ''),
    nullif(pg_catalog.left(p_snippet, 40), ''),
    nullif(pg_catalog.left(p_path, 300), ''),
    nullif(pg_catalog.left(p_session_id, 64), ''),
    p_user_id
  );
end;
$$;

revoke execute on function public.record_analytics_event(text, text, text, text, text, text, text, uuid)
  from public, anon, authenticated;
grant execute on function public.record_analytics_event(text, text, text, text, text, text, text, uuid)
  to service_role;

commit;

-- Down migration (run manually to reverse). Restores the allowlist from
-- 20261023100000_analytics_rpc_server_only.sql. Existing 'mcp_call' rows are
-- kept; delete them separately if wanted.
--
-- begin;
-- create or replace function public.record_analytics_event(
--   p_event_name text,
--   p_item_type  text default null,
--   p_item_slug  text default null,
--   p_host_slug  text default null,
--   p_snippet    text default null,
--   p_path       text default null,
--   p_session_id text default null,
--   p_user_id    uuid default null
-- )
-- returns void
-- language plpgsql
-- security definer
-- set search_path = ''
-- as $$
-- begin
--   if p_event_name is null or p_event_name not in (
--     'copy_install',
--     'connect_view'
--   ) then
--     return;
--   end if;
--
--   insert into public.analytics_events (
--     event_name, item_type, item_slug, host_slug, snippet, path, session_id, user_id
--   ) values (
--     p_event_name,
--     nullif(pg_catalog.left(p_item_type, 40), ''),
--     nullif(pg_catalog.left(p_item_slug, 200), ''),
--     nullif(pg_catalog.left(p_host_slug, 60), ''),
--     nullif(pg_catalog.left(p_snippet, 40), ''),
--     nullif(pg_catalog.left(p_path, 300), ''),
--     nullif(pg_catalog.left(p_session_id, 64), ''),
--     p_user_id
--   );
-- end;
-- $$;
-- revoke execute on function public.record_analytics_event(text, text, text, text, text, text, text, uuid)
--   from public, anon, authenticated;
-- grant execute on function public.record_analytics_event(text, text, text, text, text, text, text, uuid)
--   to service_role;
-- commit;
