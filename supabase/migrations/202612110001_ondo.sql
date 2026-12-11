-- The browser uses the publishable key. Privileged implementations live outside the Data API schema.
begin;

create schema ondo_private;
revoke all on schema ondo_private from public, anon, authenticated;
grant usage on schema ondo_private to anon, authenticated;

create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(btrim(name, E' \t\n\r')) between 1 and 100),
  owner_id uuid not null references auth.users (id) on delete cascade,
  form_token uuid not null unique default gen_random_uuid(),
  form_enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create index workspaces_owner_id_idx on public.workspaces (owner_id);

create table ondo_private.workspace_members (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create index workspace_members_user_id_idx
  on ondo_private.workspace_members (user_id, workspace_id);

create table public.leads (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (
    char_length(name) <= 120 and btrim(name, E' \t\n\r') <> ''
  ),
  company text check (char_length(company) <= 160),
  contact text check (char_length(contact) <= 240),
  request text not null check (
    char_length(request) <= 4000 and btrim(request, E' \t\n\r') <> ''
  ),
  source text not null default 'Другое'
    check (source in ('Сайт', 'Телефон', 'Telegram', 'Почта', 'Другое')),
  owner text check (char_length(owner) <= 120),
  status text not null default 'new' check (status in ('new', 'work', 'won', 'lost')),
  amount numeric(14, 2) not null default 0
    check (amount between 0 and 999999999999.99),
  next_step text check (char_length(next_step) <= 500),
  due_at timestamptz check (due_at is null or isfinite(due_at)),
  created_by uuid default auth.uid() references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id)
);

create index leads_workspace_created_idx on public.leads (workspace_id, created_at desc, id);
create index leads_created_by_idx on public.leads (created_by);

create table public.lead_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  lead_id uuid not null,
  kind text not null check (kind in ('created', 'status_changed', 'note')),
  old_status text check (old_status in ('new', 'work', 'won', 'lost')),
  new_status text check (new_status in ('new', 'work', 'won', 'lost')),
  note text check (char_length(note) <= 2000 and btrim(note, E' \t\n\r') <> ''),
  actor_id uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, lead_id)
    references public.leads (workspace_id, id) on delete cascade,
  check (
    (kind = 'created' and old_status is null and new_status is not null and note is null)
    or (kind = 'status_changed' and old_status is not null and new_status is not null
      and old_status <> new_status and note is null)
    or (kind = 'note' and old_status is null and new_status is null and note is not null)
  )
);

create index lead_events_lead_created_idx
  on public.lead_events (workspace_id, lead_id, created_at desc);
create index lead_events_actor_id_idx on public.lead_events (actor_id);

create table ondo_private.intake_limits (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  minute_started timestamptz not null,
  minute_count integer not null check (minute_count > 0),
  hour_started timestamptz not null,
  hour_count integer not null check (hour_count > 0)
);

create table ondo_private.intake_receipts (
  workspace_id uuid not null,
  submission_id uuid not null,
  lead_id uuid not null,
  primary key (workspace_id, submission_id),
  foreign key (workspace_id, lead_id)
    references public.leads (workspace_id, id) on delete cascade
);

create index intake_receipts_lead_idx on ondo_private.intake_receipts (workspace_id, lead_id);

alter table public.workspaces enable row level security;
alter table public.leads enable row level security;
alter table public.lead_events enable row level security;
alter table ondo_private.workspace_members enable row level security;
alter table ondo_private.intake_limits enable row level security;
alter table ondo_private.intake_receipts enable row level security;

revoke all on table public.workspaces, public.leads, public.lead_events
  from public, anon, authenticated;
revoke all on table ondo_private.workspace_members, ondo_private.intake_limits, ondo_private.intake_receipts
  from public, anon, authenticated;

grant select on table public.workspaces, public.leads, public.lead_events to authenticated;
grant insert (workspace_id, name, company, contact, request, source, owner, status, amount, next_step, due_at)
  on public.leads to authenticated;
grant update (name, company, contact, request, source, owner, status, amount, next_step, due_at)
  on public.leads to authenticated;

create function ondo_private.current_workspace_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  select membership.workspace_id
  from ondo_private.workspace_members as membership
  where membership.user_id = (select auth.uid())
$$;

create policy workspace_members_can_read on public.workspaces
  for select to authenticated
  using (id in (select ondo_private.current_workspace_ids()));

create policy workspace_members_can_read_leads on public.leads
  for select to authenticated
  using (workspace_id in (select ondo_private.current_workspace_ids()));

create policy workspace_members_can_create_leads on public.leads
  for insert to authenticated
  with check (workspace_id in (select ondo_private.current_workspace_ids()));

create policy workspace_members_can_update_leads on public.leads
  for update to authenticated
  using (workspace_id in (select ondo_private.current_workspace_ids()))
  with check (workspace_id in (select ondo_private.current_workspace_ids()));

create policy workspace_members_can_read_lead_events on public.lead_events
  for select to authenticated
  using (workspace_id in (select ondo_private.current_workspace_ids()));

create function ondo_private.touch_lead()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := pg_catalog.clock_timestamp();
  return new;
end;
$$;

create trigger touch_lead before update on public.leads
  for each row execute function ondo_private.touch_lead();

create function ondo_private.record_lead_event()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.lead_events (workspace_id, lead_id, kind, new_status, actor_id)
    values (new.workspace_id, new.id, 'created', new.status, new.created_by);
  elsif new.status is distinct from old.status then
    insert into public.lead_events (workspace_id, lead_id, kind, old_status, new_status, actor_id)
    values (new.workspace_id, new.id, 'status_changed', old.status, new.status, auth.uid());
  end if;
  return new;
end;
$$;

create trigger record_lead_event after insert or update of status on public.leads
  for each row execute function ondo_private.record_lead_event();

create function ondo_private.require_workspace_owner(p_workspace_id uuid)
returns void
language plpgsql stable security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.workspaces as workspace
    where workspace.id = p_workspace_id and workspace.owner_id = auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'workspace_access_denied';
  end if;
end;
$$;

create function ondo_private.create_workspace(p_name text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  current_user_id uuid := auth.uid();
  workspace public.workspaces;
  normalized_name text := btrim(p_name, E' \t\n\r');
begin
  if not exists (
    select 1 from auth.users as account
    where account.id = current_user_id
      and account.email_confirmed_at is not null
      and account.deleted_at is null
  ) then
    raise exception using errcode = '42501', message = 'confirmed_account_required';
  end if;
  if coalesce(char_length(normalized_name), 0) not between 1 and 100 then
    raise exception using errcode = '22023', message = 'invalid_workspace_name';
  end if;

  insert into public.workspaces (name, owner_id)
  values (normalized_name, current_user_id)
  returning * into workspace;

  insert into ondo_private.workspace_members (workspace_id, user_id)
  values (workspace.id, current_user_id);

  return to_jsonb(workspace);
end;
$$;

create function ondo_private.update_workspace(
  p_workspace_id uuid,
  p_name text,
  p_form_enabled boolean
)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  workspace public.workspaces;
  normalized_name text := btrim(p_name, E' \t\n\r');
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  if normalized_name is not null and char_length(normalized_name) not between 1 and 100 then
    raise exception using errcode = '22023', message = 'invalid_workspace_settings';
  end if;

  update public.workspaces
  set name = coalesce(normalized_name, name), form_enabled = coalesce(p_form_enabled, form_enabled)
  where id = p_workspace_id
  returning * into workspace;

  return to_jsonb(workspace);
end;
$$;

create function ondo_private.rotate_form_token(p_workspace_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  workspace public.workspaces;
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);

  update public.workspaces
  set form_token = gen_random_uuid()
  where id = p_workspace_id
  returning * into workspace;

  return to_jsonb(workspace);
end;
$$;

create function ondo_private.list_workspace_members(p_workspace_id uuid)
returns table (user_id uuid, email text, role text, created_at timestamptz)
language sql stable security definer
set search_path = ''
as $$
  select membership.user_id, account.email::text,
    case when workspace.owner_id = membership.user_id then 'owner' else 'member' end,
    membership.created_at
  from ondo_private.workspace_members as membership
  join auth.users as account on account.id = membership.user_id
  join public.workspaces as workspace on workspace.id = membership.workspace_id
  where membership.workspace_id = p_workspace_id
    and p_workspace_id in (select ondo_private.current_workspace_ids())
  order by (workspace.owner_id = membership.user_id) desc, membership.created_at
$$;

create function ondo_private.add_workspace_member(p_workspace_id uuid, p_email text)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  member_user_id uuid;
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);

  select account.id into member_user_id
  from auth.users as account
  where account.email = lower(btrim(p_email))
    and account.email_confirmed_at is not null
    and account.deleted_at is null
  order by account.created_at
  limit 1;

  if member_user_id is null then
    raise exception using errcode = 'P0002', message = 'workspace_member_not_found';
  end if;

  insert into ondo_private.workspace_members (workspace_id, user_id)
  values (p_workspace_id, member_user_id)
  on conflict do nothing;

  return true;
end;
$$;

create function ondo_private.remove_workspace_member(p_workspace_id uuid, p_user_id uuid)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  if p_user_id = auth.uid() then
    raise exception using errcode = '22023', message = 'workspace_owner_cannot_be_removed';
  end if;

  delete from ondo_private.workspace_members
  where workspace_id = p_workspace_id and user_id = p_user_id;

  return true;
end;
$$;

create function ondo_private.add_lead_note(p_lead_id uuid, p_note text)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  target_workspace_id uuid;
  note_event public.lead_events;
  normalized_note text := btrim(p_note, E' \t\n\r');
begin
  select lead.workspace_id into target_workspace_id
  from public.leads as lead
  where lead.id = p_lead_id
    and lead.workspace_id in (select ondo_private.current_workspace_ids());

  if target_workspace_id is null then
    raise exception using errcode = 'P0002', message = 'lead_not_found';
  end if;
  if coalesce(char_length(normalized_note), 0) not between 1 and 2000 then
    raise exception using errcode = '22023', message = 'invalid_note';
  end if;

  insert into public.lead_events (workspace_id, lead_id, kind, note, actor_id)
  values (target_workspace_id, p_lead_id, 'note', normalized_note, auth.uid())
  returning * into note_event;

  return to_jsonb(note_event);
end;
$$;

create function ondo_private.get_public_form(p_token uuid)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object('name', workspace.name)
  from public.workspaces as workspace
  where workspace.form_token = p_token and workspace.form_enabled
$$;

create function ondo_private.submit_public_lead(
  p_token uuid,
  p_name text,
  p_contact text,
  p_request text,
  p_website text default '',
  p_submission_id uuid default null
)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  target_workspace_id uuid;
  new_lead_id uuid;
  normalized_name text := btrim(p_name, E' \t\n\r');
  normalized_contact text := btrim(p_contact, E' \t\n\r');
  normalized_request text := btrim(p_request, E' \t\n\r');
  submitted_at timestamptz;
begin
  if coalesce(p_website, '') <> '' then
    return true;
  end if;
  if coalesce(char_length(normalized_name), 0) not between 1 and 120
    or coalesce(char_length(normalized_contact), 0) not between 1 and 240
    or coalesce(char_length(normalized_request), 0) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_submission';
  end if;

  -- Serialize form submissions, toggles, and token rotation for this workspace.
  select workspace.id into target_workspace_id
  from public.workspaces as workspace
  where workspace.form_token = p_token and workspace.form_enabled
  for update;

  if target_workspace_id is null then
    raise exception using errcode = 'P0002', message = 'form_unavailable';
  end if;

  if p_submission_id is not null and exists (
    select 1 from ondo_private.intake_receipts as receipt
    where receipt.workspace_id = target_workspace_id and receipt.submission_id = p_submission_id
  ) then
    return true;
  end if;

  submitted_at := clock_timestamp();
  insert into ondo_private.intake_limits as limits
    (workspace_id, minute_started, minute_count, hour_started, hour_count)
  values (target_workspace_id, submitted_at, 1, submitted_at, 1)
  on conflict (workspace_id) do update
  set minute_started = case
        when limits.minute_started <= submitted_at - interval '1 minute' then submitted_at
        else limits.minute_started
      end,
      minute_count = case
        when limits.minute_started <= submitted_at - interval '1 minute' then 1
        else limits.minute_count + 1
      end,
      hour_started = case
        when limits.hour_started <= submitted_at - interval '1 hour' then submitted_at
        else limits.hour_started
      end,
      hour_count = case
        when limits.hour_started <= submitted_at - interval '1 hour' then 1
        else limits.hour_count + 1
      end
  where (limits.minute_started <= submitted_at - interval '1 minute' or limits.minute_count < 20)
    and (limits.hour_started <= submitted_at - interval '1 hour' or limits.hour_count < 120);

  if not found then
    raise exception using errcode = 'P0001', message = 'submission_rate_limit';
  end if;

  insert into public.leads (workspace_id, name, contact, request, source, created_by)
  values (target_workspace_id, normalized_name, normalized_contact, normalized_request, 'Сайт', null)
  returning id into new_lead_id;

  if p_submission_id is not null then
    insert into ondo_private.intake_receipts (workspace_id, submission_id, lead_id)
    values (target_workspace_id, p_submission_id, new_lead_id);
  end if;

  return true;
end;
$$;

-- Invoker wrappers supply the REST contract without exposing definer functions directly.
create function public.create_workspace(p_name text)
returns jsonb
language sql security invoker
set search_path = ''
as $$ select ondo_private.create_workspace(p_name) $$;

create function public.update_workspace(
  p_workspace_id uuid,
  p_name text,
  p_form_enabled boolean
)
returns jsonb
language sql security invoker
set search_path = ''
as $$ select ondo_private.update_workspace(p_workspace_id, p_name, p_form_enabled) $$;

create function public.rotate_form_token(p_workspace_id uuid)
returns jsonb
language sql security invoker
set search_path = ''
as $$ select ondo_private.rotate_form_token(p_workspace_id) $$;

create function public.list_workspace_members(p_workspace_id uuid)
returns table (user_id uuid, email text, role text, created_at timestamptz)
language sql stable security invoker
set search_path = ''
as $$ select * from ondo_private.list_workspace_members(p_workspace_id) $$;

create function public.add_workspace_member(p_workspace_id uuid, p_email text)
returns boolean
language sql security invoker
set search_path = ''
as $$ select ondo_private.add_workspace_member(p_workspace_id, p_email) $$;

create function public.remove_workspace_member(p_workspace_id uuid, p_user_id uuid)
returns boolean
language sql security invoker
set search_path = ''
as $$ select ondo_private.remove_workspace_member(p_workspace_id, p_user_id) $$;

create function public.add_lead_note(p_lead_id uuid, p_note text)
returns jsonb
language sql security invoker
set search_path = ''
as $$ select ondo_private.add_lead_note(p_lead_id, p_note) $$;

create function public.get_public_form(p_token uuid)
returns jsonb
language sql stable security invoker
set search_path = ''
as $$ select ondo_private.get_public_form(p_token) $$;

create function public.submit_public_lead(
  p_token uuid,
  p_name text,
  p_contact text,
  p_request text,
  p_website text default '',
  p_submission_id uuid default null
)
returns boolean
language sql security invoker
set search_path = ''
as $$
  select ondo_private.submit_public_lead(p_token, p_name, p_contact, p_request, p_website, p_submission_id)
$$;

revoke all on all functions in schema ondo_private from public, anon, authenticated;
revoke all on function
  public.create_workspace(text),
  public.update_workspace(uuid, text, boolean),
  public.rotate_form_token(uuid),
  public.list_workspace_members(uuid),
  public.add_workspace_member(uuid, text),
  public.remove_workspace_member(uuid, uuid),
  public.add_lead_note(uuid, text),
  public.get_public_form(uuid),
  public.submit_public_lead(uuid, text, text, text, text, uuid)
from public, anon, authenticated;

grant execute on function
  ondo_private.current_workspace_ids(),
  ondo_private.create_workspace(text),
  ondo_private.update_workspace(uuid, text, boolean),
  ondo_private.rotate_form_token(uuid),
  ondo_private.list_workspace_members(uuid),
  ondo_private.add_workspace_member(uuid, text),
  ondo_private.remove_workspace_member(uuid, uuid),
  ondo_private.add_lead_note(uuid, text),
  public.create_workspace(text),
  public.update_workspace(uuid, text, boolean),
  public.rotate_form_token(uuid),
  public.list_workspace_members(uuid),
  public.add_workspace_member(uuid, text),
  public.remove_workspace_member(uuid, uuid),
  public.add_lead_note(uuid, text)
to authenticated;

grant execute on function
  ondo_private.get_public_form(uuid),
  ondo_private.submit_public_lead(uuid, text, text, text, text, uuid),
  public.get_public_form(uuid),
  public.submit_public_lead(uuid, text, text, text, text, uuid)
to anon, authenticated;

commit;
