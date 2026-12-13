begin;

create table ondo_private.channel_launch_tests (
  workspace_id uuid not null,
  channel text not null,
  code uuid not null default gen_random_uuid(),
  expires_at timestamptz not null default (clock_timestamp() + interval '30 minutes'),
  completed_at timestamptz,
  lead_id uuid,
  primary key (workspace_id, channel),
  foreign key (workspace_id, channel)
    references ondo_private.intake_channels (workspace_id, channel) on delete cascade,
  foreign key (workspace_id, lead_id)
    references public.leads (workspace_id, id) on delete cascade,
  check ((completed_at is null) = (lead_id is null))
);
create index channel_launch_tests_lead_idx on ondo_private.channel_launch_tests (workspace_id, lead_id)
  where lead_id is not null;

alter table ondo_private.channel_launch_tests enable row level security;
revoke all on ondo_private.channel_launch_tests from public, anon, authenticated;
grant select, update (completed_at, lead_id) on ondo_private.channel_launch_tests to service_role;
grant insert (is_test) on public.leads to service_role;

create function ondo_private.get_channel_launch_tests(p_workspace_id uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
declare
  tests jsonb;
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  select jsonb_object_agg(test.channel, jsonb_build_object(
    'code', 'ONDO-TEST-' || replace(test.code::text, '-', ''),
    'expires_at', test.expires_at,
    'completed_at', test.completed_at,
    'lead_id', lead.id,
    'rule_name', lead.automation_rule_name,
    'recipient_name', coalesce(notification.recipient_name, lead.owner),
    'assignee_id', lead.assignee_id,
    'delivered_at', notification.created_at,
    'read_at', notification.read_at,
    'status', lead.status,
    'due_at', lead.due_at,
    'next_step', lead.next_step
  )) into tests
  from ondo_private.channel_launch_tests as test
  left join public.leads as lead on lead.workspace_id = test.workspace_id and lead.id = test.lead_id
  left join public.lead_notifications as notification on notification.workspace_id = lead.workspace_id and notification.lead_id = lead.id
  where test.workspace_id = p_workspace_id;

  return jsonb_build_object('telegram', null, 'email', null) || coalesce(tests, '{}'::jsonb);
end;
$$;

create function ondo_private.prepare_channel_launch_test(p_workspace_id uuid, p_channel text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  if p_channel is null or p_channel not in ('telegram', 'email') then
    raise exception using errcode = '22023', message = 'invalid_channel';
  end if;

  -- The ingress routine locks the channel before the test row as well.
  perform 1 from ondo_private.intake_channels
    where workspace_id = p_workspace_id and channel = p_channel and enabled for update;
  if not found then
    raise exception using errcode = 'P0002', message = 'channel_not_enabled';
  end if;

  insert into ondo_private.channel_launch_tests as test (workspace_id, channel)
  values (p_workspace_id, p_channel)
  on conflict (workspace_id, channel) do update
  set code = excluded.code, expires_at = excluded.expires_at, completed_at = null, lead_id = null
  where test.completed_at is not null or test.expires_at <= clock_timestamp();

  return ondo_private.get_channel_launch_tests(p_workspace_id)->p_channel;
end;
$$;

create function public.get_channel_launch_tests(p_workspace_id uuid)
returns jsonb language sql stable security invoker set search_path = ''
as $$ select ondo_private.get_channel_launch_tests(p_workspace_id) $$;

create function public.prepare_channel_launch_test(p_workspace_id uuid, p_channel text)
returns jsonb language sql security invoker set search_path = ''
as $$ select ondo_private.prepare_channel_launch_test(p_workspace_id, p_channel) $$;

revoke all on function
  ondo_private.get_channel_launch_tests(uuid), ondo_private.prepare_channel_launch_test(uuid, text),
  public.get_channel_launch_tests(uuid), public.prepare_channel_launch_test(uuid, text)
from public, anon, authenticated;
grant execute on function
  ondo_private.get_channel_launch_tests(uuid), ondo_private.prepare_channel_launch_test(uuid, text),
  public.get_channel_launch_tests(uuid), public.prepare_channel_launch_test(uuid, text)
to authenticated;

create function public.ondo_email_channel_create(p_workspace_id uuid, p_user_id uuid, p_key_hash text)
returns boolean
language plpgsql security invoker
set search_path = ''
as $$
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, true);
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid_key';
  end if;
  insert into ondo_private.intake_channels (workspace_id, channel, secret_hash, enabled)
  values (p_workspace_id, 'email', p_key_hash, true)
  on conflict (workspace_id, channel) do nothing;
  return found;
end;
$$;
revoke all on function public.ondo_email_channel_create(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.ondo_email_channel_create(uuid, uuid, text) to service_role;

create or replace function public.ondo_receive_channel_payload(
  p_workspace_id uuid, p_channel text, p_key_hash text,
  p_external_id text, p_name text, p_contact text, p_request text
)
returns text
language plpgsql security invoker
set search_path = ''
as $$
declare
  integration ondo_private.intake_channels;
  new_lead_id uuid;
  test_code text;
  delivery_request text := p_request;
begin
  -- Serializes retries with receipt creation and configuration changes.
  select * into integration from ondo_private.intake_channels
  where workspace_id = p_workspace_id and channel = p_channel for update;

  if not found or p_key_hash is null then return 'invalid_secret'; end if;
  if integration.pending_hash = p_key_hash then return 'retry'; end if;
  if integration.secret_hash is distinct from p_key_hash then return 'invalid_secret'; end if;
  if p_external_id is null then return 'ignored'; end if;

  if exists (
    select 1 from ondo_private.channel_receipts
    where workspace_id = p_workspace_id and channel = p_channel and external_id = p_external_id
  ) then
    return 'duplicate';
  end if;
  if not integration.enabled then return 'paused'; end if;

  if upper(left(ltrim(p_request, E' \t\n\r'), 10)) = 'ONDO-TEST-' then
    delivery_request := ltrim(p_request, E' \t\n\r');
    test_code := substring(delivery_request from '(?i)^ONDO-TEST-([a-f0-9]{32})(?:[[:space:]]|$)');
    delivery_request := btrim(substr(delivery_request, 43), E' \t\n\r');
    -- Expired, malformed and cross-channel test messages stay out of the working queue.
    if test_code is null or delivery_request = '' then return 'ignored'; end if;
    perform 1 from ondo_private.channel_launch_tests
      where workspace_id = p_workspace_id and channel = p_channel and code = test_code::uuid
        and completed_at is null and expires_at > clock_timestamp()
      for update;
    if not found then return 'ignored'; end if;
  end if;

  insert into public.leads (workspace_id, name, contact, request, source, created_by, is_test)
  values (p_workspace_id, p_name, p_contact, delivery_request,
    case when p_channel = 'telegram' then 'Telegram' else 'Почта' end, null, test_code is not null)
  returning id into new_lead_id;

  insert into ondo_private.channel_receipts (workspace_id, channel, external_id, lead_id)
  values (p_workspace_id, p_channel, p_external_id, new_lead_id);

  if test_code is not null then
    update ondo_private.channel_launch_tests
    set completed_at = clock_timestamp(), lead_id = new_lead_id
    where workspace_id = p_workspace_id and channel = p_channel and code = test_code::uuid;
  else
    update ondo_private.intake_channels
    set last_received_at = clock_timestamp(), received_count = received_count + 1
    where workspace_id = p_workspace_id and channel = p_channel;
  end if;
  return 'accepted';
end;
$$;

create or replace function ondo_private.apply_intake_rule()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  matching_rule public.automation_rules;
begin
  -- The quote wizard sets its own sample fields. Channel tests use the same rules as live messages.
  if new.is_test and new.quote_test_request_id is not null then return new; end if;
  matching_rule := ondo_private.match_intake_rule(new.workspace_id, new.source, new.request, new.intake_topic_id,
    new.intake_answers);
  if matching_rule.id is not null then
    new.automation_rule_name := btrim(matching_rule.name, E' \t\n\r');
    if nullif(btrim(new.owner, E' \t\n\r'), '') is null then
      new.owner := coalesce(matching_rule.assign_owner, new.owner);
      new.assignee_id := matching_rule.assignee_id;
    end if;
    if new.status = 'new' then new.status := coalesce(matching_rule.assign_status, new.status); end if;
    new.next_step := coalesce(nullif(btrim(new.next_step, E' \t\n\r'), ''), matching_rule.next_step, new.next_step);
    new.due_at := coalesce(new.due_at, new.created_at + make_interval(hours => matching_rule.due_hours));
  end if;
  return new;
end;
$$;

commit;
