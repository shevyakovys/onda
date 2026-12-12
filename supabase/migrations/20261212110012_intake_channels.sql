begin;

create table ondo_private.intake_channels (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  channel text not null check (channel in ('telegram', 'email')),
  bot_id text unique,
  username text,
  secret_hash text check (secret_hash ~ '^[0-9a-f]{64}$'),
  pending_hash text check (pending_hash ~ '^[0-9a-f]{64}$'),
  pending_until timestamptz,
  enabled boolean not null default false,
  last_received_at timestamptz,
  received_count bigint not null default 0,
  primary key (workspace_id, channel),
  check ((channel = 'telegram') = (bot_id is not null and username is not null)),
  check ((pending_hash is null) = (pending_until is null)),
  check (not enabled or secret_hash is not null)
);

create table ondo_private.channel_receipts (
  workspace_id uuid not null,
  channel text not null,
  external_id text not null check (char_length(external_id) between 1 and 200),
  lead_id uuid not null,
  primary key (workspace_id, channel, external_id),
  foreign key (workspace_id, channel) references ondo_private.intake_channels (workspace_id, channel) on delete cascade,
  foreign key (workspace_id, lead_id) references public.leads (workspace_id, id) on delete cascade
);

create index channel_receipts_lead_idx on ondo_private.channel_receipts (workspace_id, lead_id);

alter table ondo_private.intake_channels enable row level security;
alter table ondo_private.channel_receipts enable row level security;
revoke all on ondo_private.intake_channels, ondo_private.channel_receipts from public, anon, authenticated;
grant usage on schema ondo_private to service_role;
grant select, insert, update on ondo_private.intake_channels to service_role;
grant select, insert on ondo_private.channel_receipts to service_role;
grant select on ondo_private.workspace_members, public.workspaces to service_role;
grant select (id), insert (workspace_id, name, contact, request, source, created_by) on public.leads to service_role;

-- The Edge Function validates the user's token with Supabase Auth. Its RPCs use only that verified user ID.
create function ondo_private.require_channel_access(p_workspace_id uuid, p_user_id uuid, p_owner boolean)
returns void
language plpgsql stable security invoker
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from public.workspaces as workspace
    join ondo_private.workspace_members as member on member.workspace_id = workspace.id
    where workspace.id = p_workspace_id and member.user_id = p_user_id
      and (not p_owner or workspace.owner_id = p_user_id)
  ) then
    raise exception using errcode = '42501', message = 'forbidden';
  end if;
end;
$$;

revoke all on function ondo_private.require_channel_access(uuid, uuid, boolean) from public, anon, authenticated;
grant execute on function ondo_private.require_channel_access(uuid, uuid, boolean) to service_role;

create function public.ondo_channel_status(p_workspace_id uuid, p_user_id uuid, p_owner boolean default false)
returns jsonb
language plpgsql stable security invoker
set search_path = ''
as $$
declare
  statuses jsonb;
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, p_owner);

  select jsonb_object_agg(channel, jsonb_build_object(
    'enabled', enabled, 'username', username, 'last_received_at', last_received_at, 'received_count', received_count
  )) into statuses
  from ondo_private.intake_channels
  where workspace_id = p_workspace_id and secret_hash is not null;

  return jsonb_build_object('telegram', null, 'email', null) || coalesce(statuses, '{}'::jsonb);
end;
$$;

create function public.ondo_channel_configure(
  p_workspace_id uuid, p_user_id uuid, p_channel text, p_key_hash text,
  p_bot_id text default null, p_username text default null
)
returns text
language plpgsql security invoker
set search_path = ''
as $$
declare
  current_channel ondo_private.intake_channels;
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, true);
  if p_key_hash is null or p_key_hash !~ '^[0-9a-f]{64}$' then
    raise exception using errcode = '22023', message = 'invalid_key';
  end if;

  if p_channel = 'email' then
    insert into ondo_private.intake_channels (workspace_id, channel, secret_hash, enabled)
    values (p_workspace_id, 'email', p_key_hash, true)
    on conflict (workspace_id, channel) do update set secret_hash = excluded.secret_hash, enabled = true;
    return 'configured';
  end if;

  if p_channel is distinct from 'telegram' or p_bot_id is null or p_username is null
    or p_bot_id !~ '^[0-9]{1,20}$' or p_username !~ '^[a-zA-Z0-9_]{5,64}$' then
    raise exception using errcode = '22023', message = 'invalid_channel';
  end if;

  -- The row is reserved before calling Telegram. An active bot keeps accepting its existing secret until activation.
  insert into ondo_private.intake_channels (workspace_id, channel, bot_id, username)
  values (p_workspace_id, 'telegram', p_bot_id, p_username)
  on conflict (workspace_id, channel) do nothing;

  select * into current_channel from ondo_private.intake_channels
  where workspace_id = p_workspace_id and channel = 'telegram' for update;

  if current_channel.pending_until > clock_timestamp() then
    return 'connection_busy';
  end if;
  if current_channel.secret_hash is not null and current_channel.bot_id <> p_bot_id then
    return 'telegram_bot_in_use';
  end if;

  update ondo_private.intake_channels
  set bot_id = p_bot_id, username = p_username, pending_hash = p_key_hash,
      pending_until = clock_timestamp() + interval '45 seconds'
  where workspace_id = p_workspace_id and channel = 'telegram';
  return 'reserved';
exception
  when unique_violation then return 'telegram_bot_in_use';
end;
$$;

create function public.ondo_telegram_finish(
  p_workspace_id uuid, p_user_id uuid, p_key_hash text, p_success boolean
)
returns boolean
language plpgsql security invoker
set search_path = ''
as $$
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, true);
  update ondo_private.intake_channels
  set secret_hash = case when p_success then p_key_hash else secret_hash end,
      enabled = case when p_success then true else enabled end,
      pending_hash = null, pending_until = null
  where workspace_id = p_workspace_id and channel = 'telegram' and pending_hash = p_key_hash;
  return found;
end;
$$;

create function public.ondo_channel_toggle(p_workspace_id uuid, p_user_id uuid, p_channel text, p_enabled boolean)
returns boolean
language plpgsql security invoker
set search_path = ''
as $$
begin
  perform ondo_private.require_channel_access(p_workspace_id, p_user_id, true);
  update ondo_private.intake_channels set enabled = p_enabled
  where workspace_id = p_workspace_id and channel = p_channel and secret_hash is not null
    and (pending_until is null or pending_until <= clock_timestamp());
  return found;
end;
$$;

create function public.ondo_receive_channel_payload(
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
begin
  -- Serializes retried deliveries with receipt creation and with configuration changes for this channel.
  select * into integration from ondo_private.intake_channels
  where workspace_id = p_workspace_id and channel = p_channel for update;

  if not found or p_key_hash is null then
    return 'invalid_secret';
  end if;
  if integration.pending_hash = p_key_hash then
    return 'retry';
  end if;
  if integration.secret_hash is distinct from p_key_hash then
    return 'invalid_secret';
  end if;
  if p_external_id is null then
    return 'ignored';
  end if;
  if exists (
    select 1 from ondo_private.channel_receipts
    where workspace_id = p_workspace_id and channel = p_channel and external_id = p_external_id
  ) then
    return 'duplicate';
  end if;
  if not integration.enabled then
    return 'paused';
  end if;

  insert into public.leads (workspace_id, name, contact, request, source, created_by)
  values (p_workspace_id, p_name, p_contact, p_request,
    case when p_channel = 'telegram' then 'Telegram' else 'Почта' end, null)
  returning id into new_lead_id;

  insert into ondo_private.channel_receipts (workspace_id, channel, external_id, lead_id)
  values (p_workspace_id, p_channel, p_external_id, new_lead_id);

  update ondo_private.intake_channels
  set last_received_at = clock_timestamp(), received_count = received_count + 1
  where workspace_id = p_workspace_id and channel = p_channel;
  return 'accepted';
end;
$$;

revoke all on function
  public.ondo_channel_status(uuid, uuid, boolean),
  public.ondo_channel_configure(uuid, uuid, text, text, text, text),
  public.ondo_telegram_finish(uuid, uuid, text, boolean),
  public.ondo_channel_toggle(uuid, uuid, text, boolean),
  public.ondo_receive_channel_payload(uuid, text, text, text, text, text, text)
from public, anon, authenticated;

grant execute on function
  public.ondo_channel_status(uuid, uuid, boolean),
  public.ondo_channel_configure(uuid, uuid, text, text, text, text),
  public.ondo_telegram_finish(uuid, uuid, text, boolean),
  public.ondo_channel_toggle(uuid, uuid, text, boolean),
  public.ondo_receive_channel_payload(uuid, text, text, text, text, text, text)
to service_role;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'leads'
    ) then
    alter publication supabase_realtime add table public.leads;
  end if;
end;
$$;

commit;
