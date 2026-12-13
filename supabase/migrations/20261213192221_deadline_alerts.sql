begin;

alter table public.workspaces
  add column deadline_alert_started_at timestamptz,
  add column deadline_warning_minutes integer not null default 60 check (deadline_warning_minutes in (0, 15, 30, 60, 120, 240));

alter table public.leads add column deadline_revision integer not null default 0;
create index leads_open_deadline_idx on public.leads (due_at, workspace_id, id)
  where not is_test and status in ('new', 'work') and due_at is not null;

alter table public.lead_notifications
  add column notice_kind text not null default 'assignment' check (notice_kind in ('assignment', 'deadline_soon', 'deadline_overdue')),
  add column deadline_at timestamptz,
  add column deadline_revision integer,
  add constraint lead_notifications_deadline_check check (
    (notice_kind = 'assignment' and deadline_at is null and deadline_revision is null)
    or (notice_kind <> 'assignment' and deadline_at is not null and deadline_revision is not null and not is_test)
  );
alter table public.lead_notifications drop constraint lead_notifications_workspace_id_lead_id_assignment_revision_key;
drop index public.lead_notifications_current_idx;
create unique index lead_notifications_assignment_revision_idx on public.lead_notifications (workspace_id, lead_id, assignment_revision)
  where notice_kind = 'assignment';
create unique index lead_notifications_current_idx on public.lead_notifications (workspace_id, lead_id)
  where superseded_at is null and notice_kind = 'assignment';
create unique index lead_notifications_deadline_idx
  on public.lead_notifications (workspace_id, lead_id, assignment_revision, deadline_revision, notice_kind)
  where notice_kind <> 'assignment';

create function ondo_private.set_workspace_deadline_alerts(p_workspace_id uuid, p_enabled boolean, p_warning_minutes integer)
returns jsonb language plpgsql security definer set search_path = ''
as $$
declare saved public.workspaces;
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  if p_enabled is null or p_warning_minutes is null or p_warning_minutes not in (0, 15, 30, 60, 120, 240) then
    raise exception using errcode = '22023', message = 'invalid_deadline_alerts';
  end if;
  update public.workspaces
  set deadline_alert_started_at = case when p_enabled then coalesce(deadline_alert_started_at, clock_timestamp()) end,
      deadline_warning_minutes = p_warning_minutes
  where id = p_workspace_id returning * into saved;

  if not p_enabled then
    update public.lead_notifications set superseded_at = clock_timestamp()
    where workspace_id = p_workspace_id and superseded_at is null and notice_kind <> 'assignment';
  end if;

  return jsonb_build_object('deadline_alert_started_at', saved.deadline_alert_started_at,
    'deadline_warning_minutes', saved.deadline_warning_minutes);
end;
$$;

create function public.set_workspace_deadline_alerts(p_workspace_id uuid, p_enabled boolean, p_warning_minutes integer)
returns jsonb language sql security invoker set search_path = ''
as $$ select ondo_private.set_workspace_deadline_alerts(p_workspace_id, p_enabled, p_warning_minutes) $$;

create function ondo_private.revise_lead_deadline()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  new.deadline_revision := old.deadline_revision + 1;
  return new;
end;
$$;

create function ondo_private.retire_lead_deadline_notices()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
  update public.lead_notifications set superseded_at = clock_timestamp()
  where workspace_id = new.workspace_id and lead_id = new.id
    and superseded_at is null and notice_kind <> 'assignment';
  return new;
end;
$$;

create trigger revise_lead_deadline before update of due_at, status on public.leads
  for each row when (old.due_at is distinct from new.due_at or (old.status in ('new','work')) <> (new.status in ('new','work')))
  execute function ondo_private.revise_lead_deadline();
create trigger retire_lead_deadline_notices after update of due_at, status on public.leads
  for each row when (old.deadline_revision <> new.deadline_revision)
  execute function ondo_private.retire_lead_deadline_notices();

create function ondo_private.deliver_due_notices(p_now timestamptz default clock_timestamp(), p_workspace_id uuid default null)
returns integer language plpgsql security invoker set search_path = ''
as $$
declare
  candidate record;
  recipient uuid;
  address text;
  delivered integer := 0;
begin
  for candidate in
    select lead.id, lead.workspace_id, lead.name, lead.assignee_id, lead.due_at, lead.assignment_revision,
      lead.deadline_revision, workspace.owner_id,
      case when lead.due_at <= p_now then 'deadline_overdue' else 'deadline_soon' end as kind
    from public.leads as lead
    join public.workspaces as workspace on workspace.id = lead.workspace_id
    where not lead.is_test and lead.status in ('new','work') and lead.due_at is not null
      and (p_workspace_id is null or lead.workspace_id = p_workspace_id)
      and lead.due_at >= workspace.deadline_alert_started_at
      and lead.due_at <= p_now + interval '4 hours'
      and lead.due_at <= p_now + make_interval(mins => workspace.deadline_warning_minutes)
      and not exists (
        select 1 from public.lead_notifications as item
        where item.workspace_id = lead.workspace_id and item.lead_id = lead.id
          and item.assignment_revision = lead.assignment_revision and item.deadline_revision = lead.deadline_revision
          and item.notice_kind <> 'assignment'
          and item.notice_kind = case when lead.due_at <= p_now then 'deadline_overdue' else 'deadline_soon' end
      )
    order by lead.due_at, lead.id
    limit 250 for no key update of lead skip locked for share of workspace skip locked
  loop
    recipient := coalesce(candidate.assignee_id, candidate.owner_id);
    address := ondo_private.recipient_address(candidate.workspace_id, recipient);
    if address is null and recipient <> candidate.owner_id then
      recipient := candidate.owner_id;
      address := ondo_private.recipient_address(candidate.workspace_id, recipient);
    end if;
    if address is null then continue; end if;

    insert into public.lead_notifications (workspace_id, lead_id, recipient_id, recipient_name, title, is_test,
      assignment_revision, notice_kind, deadline_at, deadline_revision)
    values (candidate.workspace_id, candidate.id, recipient, address, candidate.name, false,
      candidate.assignment_revision, candidate.kind, candidate.due_at, candidate.deadline_revision)
    on conflict do nothing;
    if found then delivered := delivered + 1; end if;

    if candidate.kind = 'deadline_overdue' then
      update public.lead_notifications set superseded_at = clock_timestamp()
      where workspace_id = candidate.workspace_id and lead_id = candidate.id
        and notice_kind = 'deadline_soon' and superseded_at is null;
    end if;
  end loop;
  return delivered;
end;
$$;

revoke all on function
  ondo_private.set_workspace_deadline_alerts(uuid, boolean, integer), public.set_workspace_deadline_alerts(uuid, boolean, integer),
  ondo_private.revise_lead_deadline(), ondo_private.retire_lead_deadline_notices(), ondo_private.deliver_due_notices(timestamptz, uuid)
from public, anon, authenticated;
grant execute on function
  ondo_private.set_workspace_deadline_alerts(uuid, boolean, integer), public.set_workspace_deadline_alerts(uuid, boolean, integer)
to authenticated;

commit;
