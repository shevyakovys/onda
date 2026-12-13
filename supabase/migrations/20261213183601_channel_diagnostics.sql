begin;

alter table ondo_private.intake_channels
  add column last_webhook_at timestamptz,
  add column last_webhook_result text check (last_webhook_result in ('accepted', 'duplicate', 'ignored', 'paused')),
  add column last_test_at timestamptz,
  add column last_gmail_sync_at timestamptz,
  add column last_gmail_sync_result text check (last_gmail_sync_result in ('ok', 'gmail_error', 'delivery_error'));

create or replace function public.ondo_channel_status(p_workspace_id uuid, p_user_id uuid, p_owner boolean default false)
returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare statuses jsonb;
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, p_owner);

  select jsonb_object_agg(channel, jsonb_build_object(
    'enabled', enabled, 'username', username, 'last_received_at', last_received_at, 'received_count', received_count,
    'last_webhook_at', last_webhook_at, 'last_webhook_result', last_webhook_result, 'last_test_at', last_test_at,
    'last_gmail_sync_at', last_gmail_sync_at, 'last_gmail_sync_result', last_gmail_sync_result
  )) into statuses
  from ondo_private.intake_channels
  where workspace_id = p_workspace_id and secret_hash is not null;

  return jsonb_build_object('telegram', null, 'email', null) || coalesce(statuses, '{}'::jsonb);
end;
$$;

create function public.ondo_telegram_bot_matches(p_workspace_id uuid, p_user_id uuid, p_bot_id text)
returns boolean language plpgsql stable security invoker set search_path = ''
as $$
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, true);
  return exists (
    select 1 from ondo_private.intake_channels where workspace_id = p_workspace_id
      and channel = 'telegram' and bot_id = p_bot_id and secret_hash is not null
  );
end;
$$;

create function public.ondo_record_gmail_sync(p_workspace_id uuid, p_key_hash text, p_result text)
returns boolean language plpgsql security invoker set search_path = ''
as $$
begin
  if p_result is null or p_result not in ('ok', 'gmail_error', 'delivery_error') then
    raise exception using errcode = '22023', message = 'invalid_sync_result';
  end if;
  update ondo_private.intake_channels set last_gmail_sync_at = clock_timestamp(), last_gmail_sync_result = p_result
  where workspace_id = p_workspace_id and channel = 'email' and secret_hash = p_key_hash;
  return found;
end;
$$;

create function ondo_private.clear_gmail_sync_on_key_change()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  new.last_gmail_sync_at := null;
  new.last_gmail_sync_result := null;
  return new;
end;
$$;
create trigger clear_gmail_sync_on_key_change before update of secret_hash on ondo_private.intake_channels
  for each row when (new.channel = 'email' and new.secret_hash is distinct from old.secret_hash)
  execute function ondo_private.clear_gmail_sync_on_key_change();

revoke all on function public.ondo_telegram_bot_matches(uuid, uuid, text),
  public.ondo_record_gmail_sync(uuid, text, text), ondo_private.clear_gmail_sync_on_key_change()
from public, anon, authenticated;
grant execute on function public.ondo_telegram_bot_matches(uuid, uuid, text),
  public.ondo_record_gmail_sync(uuid, text, text) to service_role;

create or replace function public.ondo_receive_channel_payload(
  p_workspace_id uuid, p_channel text, p_key_hash text,
  p_external_id text, p_name text, p_contact text, p_request text
)
returns text language plpgsql security invoker set search_path = ''
as $$
declare
  integration ondo_private.intake_channels;
  new_lead_id uuid;
  test_code text;
  delivery_request text := p_request;
  result text := 'accepted';
  received_at timestamptz;
begin
  -- The channel lock serializes retries, configuration changes and diagnostic timestamps.
  select * into integration from ondo_private.intake_channels
  where workspace_id = p_workspace_id and channel = p_channel for update;

  if not found or p_key_hash is null then return 'invalid_secret'; end if;
  if integration.pending_hash = p_key_hash then return 'retry'; end if;
  if integration.secret_hash is distinct from p_key_hash then return 'invalid_secret'; end if;

  if p_external_id is null then
    result := 'ignored';
  elsif exists (
    select 1 from ondo_private.channel_receipts
    where workspace_id = p_workspace_id and channel = p_channel and external_id = p_external_id
  ) then
    result := 'duplicate';
  elsif not integration.enabled then
    result := 'paused';
  elsif upper(left(ltrim(p_request, E' \t\n\r'), 10)) = 'ONDO-TEST-' then
    delivery_request := ltrim(p_request, E' \t\n\r');
    test_code := substring(delivery_request from '(?i)^ONDO-TEST-([a-f0-9]{32})(?:[[:space:]]|$)');
    delivery_request := btrim(substr(delivery_request, 43), E' \t\n\r');
    if test_code is null or delivery_request = '' then
      result := 'ignored';
    else
      perform 1 from ondo_private.channel_launch_tests
      where workspace_id = p_workspace_id and channel = p_channel and code = test_code::uuid
        and completed_at is null and expires_at > clock_timestamp()
      for update;
      if not found then result := 'ignored'; end if;
    end if;
  end if;

  if result = 'accepted' then
    insert into public.leads (workspace_id, name, contact, request, source, created_by, is_test)
    values (p_workspace_id, p_name, p_contact, delivery_request,
      case when p_channel = 'telegram' then 'Telegram' else 'Почта' end, null, test_code is not null)
    returning id into new_lead_id;

    insert into ondo_private.channel_receipts (workspace_id, channel, external_id, lead_id)
    values (p_workspace_id, p_channel, p_external_id, new_lead_id);

    if test_code is not null then
      update ondo_private.channel_launch_tests set completed_at = clock_timestamp(), lead_id = new_lead_id
      where workspace_id = p_workspace_id and channel = p_channel and code = test_code::uuid;
    end if;
  end if;

  received_at := clock_timestamp();
  update ondo_private.intake_channels set
    last_webhook_at = received_at,
    last_webhook_result = result,
    last_test_at = case when result = 'accepted' and test_code is not null then received_at else last_test_at end,
    last_received_at = case when result = 'accepted' and test_code is null then received_at else last_received_at end,
    received_count = received_count + case when result = 'accepted' and test_code is null then 1 else 0 end
  where workspace_id = p_workspace_id and channel = p_channel;
  return result;
end;
$$;

commit;
