begin;

create table public.automation_rules (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(btrim(name, E' \t\n\r')) between 1 and 100),
  enabled boolean not null default true,
  priority integer not null default 100 check (priority between 1 and 1000),
  source text check (source in ('Сайт', 'Телефон', 'Telegram', 'Почта', 'Другое')),
  keyword text check (char_length(btrim(keyword, E' \t\n\r')) between 1 and 120),
  assign_owner text check (char_length(btrim(assign_owner, E' \t\n\r')) between 1 and 120),
  assign_status text check (assign_status in ('new', 'work')),
  due_hours integer check (due_hours between 1 and 720),
  next_step text check (char_length(btrim(next_step, E' \t\n\r')) between 1 and 300),
  created_at timestamptz not null default now(),
  check (num_nonnulls(assign_owner, assign_status, due_hours, next_step) > 0)
);

create index automation_rules_workspace_order_idx
  on public.automation_rules (workspace_id, priority, created_at, id);

alter table public.automation_rules enable row level security;
revoke all on public.automation_rules from public, anon, authenticated;
grant select on public.automation_rules to authenticated;
grant insert (workspace_id, name, enabled, priority, source, keyword, assign_owner, assign_status, due_hours, next_step)
  on public.automation_rules to authenticated;
grant update (name, enabled, priority, source, keyword, assign_owner, assign_status, due_hours, next_step)
  on public.automation_rules to authenticated;

create policy automation_rules_read on public.automation_rules for select to authenticated
  using (workspace_id in (select ondo_private.current_workspace_ids()));

create policy automation_rules_insert on public.automation_rules for insert to authenticated
  with check (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())));

create policy automation_rules_update on public.automation_rules for update to authenticated
  using (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())))
  with check (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())));

-- Keep the applied name on the lead even when the owner edits the rule later.
alter table public.leads add column automation_rule_name text;

alter table public.lead_events
  drop constraint lead_events_kind_check,
  drop constraint lead_events_check,
  add constraint lead_events_kind_check check (kind in ('created', 'status_changed', 'note', 'automation_applied')),
  add constraint lead_events_check check (
    (kind = 'created' and old_status is null and new_status is not null and note is null)
    or (kind = 'status_changed' and old_status is not null and new_status is not null
      and old_status <> new_status and note is null)
    or (kind in ('note', 'automation_applied') and old_status is null and new_status is null and note is not null)
  );

-- Both the form and manual entries insert into leads. Defaults and the history commit together.
create function ondo_private.apply_intake_rule()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  matching_rule public.automation_rules;
begin
  select rule.* into matching_rule
  from public.automation_rules as rule
  where rule.workspace_id = new.workspace_id and rule.enabled
    and (rule.source is null or rule.source = new.source)
    and (rule.keyword is null or strpos(lower(new.request), lower(btrim(rule.keyword, E' \t\n\r'))) > 0)
  order by rule.priority, rule.created_at, rule.id
  limit 1;

  if found then
    new.automation_rule_name := btrim(matching_rule.name, E' \t\n\r');
    new.owner := coalesce(nullif(btrim(new.owner, E' \t\n\r'), ''), matching_rule.assign_owner, new.owner);
    if new.status = 'new' then
      new.status := coalesce(matching_rule.assign_status, new.status);
    end if;
    new.next_step := coalesce(nullif(btrim(new.next_step, E' \t\n\r'), ''), matching_rule.next_step, new.next_step);
    new.due_at := coalesce(new.due_at, new.created_at + make_interval(hours => matching_rule.due_hours));
  end if;

  return new;
end;
$$;

revoke all on function ondo_private.apply_intake_rule() from public, anon, authenticated;

create trigger apply_intake_rule before insert on public.leads
  for each row execute function ondo_private.apply_intake_rule();

create or replace function ondo_private.record_lead_event()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    insert into public.lead_events (workspace_id, lead_id, kind, new_status, actor_id)
    values (new.workspace_id, new.id, 'created', new.status, new.created_by);

    if new.automation_rule_name is not null then
      insert into public.lead_events (workspace_id, lead_id, kind, note, created_at)
      values (new.workspace_id, new.id, 'automation_applied', new.automation_rule_name, clock_timestamp());
    end if;
  elsif new.status is distinct from old.status then
    insert into public.lead_events (workspace_id, lead_id, kind, old_status, new_status, actor_id)
    values (new.workspace_id, new.id, 'status_changed', old.status, new.status, auth.uid());
  end if;
  return new;
end;
$$;

commit;
