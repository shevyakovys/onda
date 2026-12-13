begin;

alter table public.leads add column assignment_revision integer not null default 0;
alter table public.lead_notifications
  add column assignment_revision integer not null default 0,
  add column superseded_at timestamptz;

alter table public.lead_notifications drop constraint lead_notifications_workspace_id_lead_id_key;
alter table public.lead_notifications add unique (workspace_id, lead_id, assignment_revision);
create unique index lead_notifications_current_idx on public.lead_notifications (workspace_id, lead_id)
  where superseded_at is null;

-- A removed workspace member may still have an auth account and earlier delivery history.
update public.lead_notifications as item set superseded_at = clock_timestamp()
where not exists (
  select 1 from ondo_private.workspace_members as member
  where member.workspace_id = item.workspace_id and member.user_id = item.recipient_id
);
update public.leads as lead set assignee_id = null
where assignee_id is not null and not exists (
  select 1 from ondo_private.workspace_members as member
  where member.workspace_id = lead.workspace_id and member.user_id = lead.assignee_id
);

alter table public.leads add constraint leads_workspace_assignee_fk foreign key (workspace_id, assignee_id)
  references ondo_private.workspace_members (workspace_id, user_id) on delete set null (assignee_id);

alter table public.lead_events
  drop constraint lead_events_kind_check,
  drop constraint lead_events_check,
  add constraint lead_events_kind_check check (kind in ('created', 'status_changed', 'note', 'automation_applied', 'assignment_changed')),
  add constraint lead_events_check check (
    (kind = 'created' and old_status is null and new_status is not null and note is null)
    or (kind = 'status_changed' and old_status is not null and new_status is not null
      and old_status <> new_status and note is null)
    or (kind in ('note', 'automation_applied', 'assignment_changed') and old_status is null and new_status is null and note is not null)
  );

create function ondo_private.revise_lead_assignment()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  new.assignment_revision := old.assignment_revision + 1;
  if new.assignee_id is null then new.owner := null; end if;
  return new;
end;
$$;
create trigger revise_lead_assignment before update of assignee_id on public.leads
  for each row when (old.assignee_id is distinct from new.assignee_id)
  execute function ondo_private.revise_lead_assignment();

create or replace function ondo_private.deliver_lead_notification()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare address text;
begin
  if tg_op = 'UPDATE' then
    update public.lead_notifications set superseded_at = clock_timestamp()
    where workspace_id = new.workspace_id and lead_id = new.id and superseded_at is null;

    insert into public.lead_events (workspace_id, lead_id, kind, note, actor_id, created_at)
    values (new.workspace_id, new.id, 'assignment_changed',
      coalesce(nullif(btrim(old.owner), ''), 'Без ответственного') || ' → ' ||
      coalesce(nullif(btrim(new.owner), ''), 'Без ответственного'), auth.uid(), clock_timestamp());
  end if;

  if new.assignee_id is null then return new; end if;
  perform 1 from ondo_private.workspace_members
    where workspace_id = new.workspace_id and user_id = new.assignee_id for key share;
  if not found then return new; end if;
  address := ondo_private.recipient_address(new.workspace_id, new.assignee_id);
  if address is not null then
    insert into public.lead_notifications (workspace_id, lead_id, recipient_id, recipient_name, title, is_test, assignment_revision)
    values (new.workspace_id, new.id, new.assignee_id, address, new.name, new.is_test, new.assignment_revision);
  end if;
  return new;
end;
$$;
create trigger deliver_reassigned_lead after update of assignee_id on public.leads
  for each row when (old.assignee_id is distinct from new.assignee_id)
  execute function ondo_private.deliver_lead_notification();

create function ondo_private.assign_lead(
  p_workspace_id uuid, p_lead_id uuid, p_recipient_id uuid, p_expected_revision integer
)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  workspace_owner uuid;
  current_lead public.leads;
  address text;
begin
  -- Lock memberships before the lead so team removal and assignment use a consistent order.
  perform 1 from ondo_private.workspace_members
    where workspace_id = p_workspace_id and user_id = actor for key share;
  if not found then raise exception using errcode = '42501', message = 'workspace_access_denied'; end if;
  select owner_id into workspace_owner from public.workspaces where id = p_workspace_id;

  if p_recipient_id is not null and p_recipient_id <> actor then
    perform 1 from ondo_private.workspace_members
      where workspace_id = p_workspace_id and user_id = p_recipient_id for key share;
  end if;

  select * into current_lead from public.leads
    where workspace_id = p_workspace_id and id = p_lead_id and not is_test for no key update;
  if not found then raise exception using errcode = 'P0002', message = 'assignment_lead_unavailable'; end if;
  if p_expected_revision is null then raise exception using errcode = '22023', message = 'invalid_assignment_revision'; end if;
  if current_lead.assignee_id is not distinct from p_recipient_id
    and p_expected_revision between current_lead.assignment_revision - 1 and current_lead.assignment_revision then
    return to_jsonb(current_lead);
  end if;
  if p_expected_revision <> current_lead.assignment_revision then
    raise exception using errcode = '40001', message = 'assignment_changed';
  end if;
  if workspace_owner is distinct from actor and current_lead.assignee_id is distinct from actor
    and not (current_lead.assignee_id is null and p_recipient_id is not distinct from actor) then
    raise exception using errcode = '42501', message = 'assignment_forbidden';
  end if;

  if p_recipient_id is not null then
    address := ondo_private.recipient_address(p_workspace_id, p_recipient_id);
    if address is null then raise exception using errcode = '22023', message = 'assignment_recipient_unavailable'; end if;
  end if;

  update public.leads set assignee_id = p_recipient_id, owner = left(address, 120)
  where workspace_id = p_workspace_id and id = p_lead_id returning * into current_lead;
  return to_jsonb(current_lead);
end;
$$;

create function public.assign_lead(
  p_workspace_id uuid, p_lead_id uuid, p_recipient_id uuid, p_expected_revision integer
)
returns jsonb language sql security invoker set search_path = ''
as $$ select ondo_private.assign_lead(p_workspace_id, p_lead_id, p_recipient_id, p_expected_revision) $$;

revoke all on function ondo_private.revise_lead_assignment(),
  ondo_private.assign_lead(uuid, uuid, uuid, integer), public.assign_lead(uuid, uuid, uuid, integer)
from public, anon, authenticated;
grant execute on function ondo_private.assign_lead(uuid, uuid, uuid, integer),
  public.assign_lead(uuid, uuid, uuid, integer) to authenticated;

commit;
