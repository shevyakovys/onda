begin;

alter table public.workspaces
  add column intake_topics jsonb not null default '[]'::jsonb check (jsonb_typeof(intake_topics) = 'array'),
  add column intake_revision integer not null default 0 check (intake_revision >= 0);

-- Preserve the collected labels on the lead when a workspace later edits a topic or question.
alter table public.leads
  add column intake_topic_id uuid,
  add column intake_topic text,
  add column intake_answers jsonb not null default '[]'::jsonb check (jsonb_typeof(intake_answers) = 'array');

alter table public.automation_rules
  add column intake_topic_id uuid,
  add constraint automation_rules_topic_source_check
    check (intake_topic_id is null or source is null or source = 'Сайт');

grant insert (intake_topic_id), update (intake_topic_id) on public.automation_rules to authenticated;

create function ondo_private.update_intake_topics(p_workspace_id uuid, p_topics jsonb, p_revision integer)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  topic jsonb;
  question jsonb;
  topic_id uuid;
  topic_label text;
  question_label text;
  confirmation text;
  ids uuid[] := '{}';
  labels text[] := '{}';
  question_labels text[];
  questions jsonb;
  topics jsonb := '[]'::jsonb;
  saved jsonb;
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  if jsonb_typeof(p_topics) is distinct from 'array' or p_revision is null then
    raise exception using errcode = '22023', message = 'invalid_intake_topics';
  end if;
  if jsonb_array_length(p_topics) > 8 then
    raise exception using errcode = '22023', message = 'invalid_intake_topics';
  end if;

  for topic in select value from jsonb_array_elements(p_topics) loop
    if jsonb_typeof(topic) is distinct from 'object'
      or coalesce(topic->>'id', '') !~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      or jsonb_typeof(topic->'label') is distinct from 'string'
      or jsonb_typeof(topic->'questions') is distinct from 'array'
      or coalesce(jsonb_typeof(topic->'confirmation'), 'null') not in ('string', 'null') then
      raise exception using errcode = '22023', message = 'invalid_intake_topics';
    end if;
    topic_id := (topic->>'id')::uuid;
    topic_label := btrim(topic->>'label', E' \t\n\r');
    confirmation := nullif(btrim(topic->>'confirmation', E' \t\n\r'), '');
    if char_length(topic_label) not between 1 and 80 or char_length(confirmation) > 280
      or jsonb_array_length(topic->'questions') > 6 or topic_id = any (ids) or lower(topic_label) = any (labels) then
      raise exception using errcode = '22023', message = 'invalid_intake_topics';
    end if;
    ids := array_append(ids, topic_id);
    labels := array_append(labels, lower(topic_label));
    questions := '[]'::jsonb;
    question_labels := '{}';
    for question in select value from jsonb_array_elements(topic->'questions') loop
      if jsonb_typeof(question->'label') is distinct from 'string'
        or jsonb_typeof(question->'required') is distinct from 'boolean' then
        raise exception using errcode = '22023', message = 'invalid_intake_topics';
      end if;
      question_label := btrim(question->>'label', E' \t\n\r');
      if char_length(question_label) not between 1 and 120 or lower(question_label) = any (question_labels) then
        raise exception using errcode = '22023', message = 'invalid_intake_topics';
      end if;
      question_labels := array_append(question_labels, lower(question_label));
      questions := questions || jsonb_build_array(jsonb_build_object('label', question_label, 'required', question->'required'));
    end loop;
    topics := topics || jsonb_build_array(jsonb_build_object(
      'id', topic_id, 'label', topic_label, 'questions', questions, 'confirmation', confirmation
    ));
  end loop;

  update public.workspaces as workspace
  set intake_topics = topics, intake_revision = workspace.intake_revision + 1
  where workspace.id = p_workspace_id and workspace.owner_id = auth.uid() and workspace.intake_revision = p_revision
  returning jsonb_build_object('intake_topics', intake_topics, 'intake_revision', intake_revision) into saved;
  if not found then
    raise exception using errcode = '40001', message = 'form_changed';
  end if;
  return saved;
end;
$$;

create or replace function ondo_private.get_public_form(p_token uuid)
returns jsonb
language sql stable security definer
set search_path = ''
as $$
  select jsonb_build_object('name', workspace.name) || case
    when jsonb_array_length(workspace.intake_topics) = 0 then '{}'::jsonb
    else jsonb_build_object('intake', jsonb_build_object('revision', workspace.intake_revision, 'topics', workspace.intake_topics))
  end
  from public.workspaces as workspace
  where workspace.form_token = p_token and workspace.form_enabled
$$;

create function ondo_private.match_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid)
returns public.automation_rules
language sql stable security invoker
set search_path = ''
as $$
  select rule from public.automation_rules as rule
  where rule.workspace_id = p_workspace_id and rule.enabled
    and (rule.source is null or rule.source = p_source)
    and (rule.intake_topic_id is null or rule.intake_topic_id = p_topic_id)
    and (rule.keyword is null or strpos(lower(p_request), lower(btrim(rule.keyword, E' \t\n\r'))) > 0)
  order by rule.priority, rule.created_at, rule.id
  limit 1
$$;

create or replace function ondo_private.apply_intake_rule()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  matching_rule public.automation_rules;
begin
  matching_rule := ondo_private.match_intake_rule(new.workspace_id, new.source, new.request, new.intake_topic_id);
  if matching_rule.id is not null then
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

create function ondo_private.preview_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid)
returns jsonb
language plpgsql stable security invoker
set search_path = ''
as $$
declare
  matching_rule public.automation_rules;
begin
  if not exists (select 1 from public.workspaces where id = p_workspace_id) then
    raise exception using errcode = '42501', message = 'workspace_access_denied';
  end if;
  if p_source is null or p_source not in ('Сайт', 'Телефон', 'Telegram', 'Почта', 'Другое')
    or char_length(p_request) > 4000 or (p_topic_id is not null and p_source <> 'Сайт') then
    raise exception using errcode = '22023', message = 'invalid_preview';
  end if;

  matching_rule := ondo_private.match_intake_rule(p_workspace_id, p_source, coalesce(p_request, ''), p_topic_id);
  if matching_rule.id is null then return null; end if;
  return jsonb_build_object(
    'name', matching_rule.name, 'priority', matching_rule.priority, 'source', matching_rule.source,
    'intake_topic_id', matching_rule.intake_topic_id, 'keyword', matching_rule.keyword,
    'assign_owner', matching_rule.assign_owner, 'assign_status', coalesce(matching_rule.assign_status, 'new'),
    'due_hours', matching_rule.due_hours, 'next_step', matching_rule.next_step
  );
end;
$$;

create function ondo_private.submit_site_lead(
  p_token uuid, p_name text, p_contact text, p_request text, p_website text, p_submission_id uuid,
  p_revision integer, p_topic_id uuid, p_answers jsonb
)
returns boolean
language plpgsql security definer
set search_path = ''
as $$
declare
  target public.workspaces;
  new_lead_id uuid;
  normalized_name text := btrim(p_name, E' \t\n\r');
  normalized_contact text := btrim(p_contact, E' \t\n\r');
  normalized_request text := btrim(p_request, E' \t\n\r');
  submitted_at timestamptz;
  topic jsonb;
  question jsonb;
  answer_json jsonb;
  answer text;
  position integer := 0;
  answers jsonb := '[]'::jsonb;
begin
  if coalesce(p_website, '') <> '' then return true; end if;
  if coalesce(char_length(normalized_name), 0) not between 1 and 120
    or coalesce(char_length(normalized_contact), 0) not between 1 and 240
    or coalesce(char_length(normalized_request), 0) not between 1 and 4000 then
    raise exception using errcode = '22023', message = 'invalid_submission';
  end if;

  -- Serialize submissions, form edits, toggles, and token rotation for this workspace.
  select workspace.* into target from public.workspaces as workspace
  where workspace.form_token = p_token and workspace.form_enabled for update;
  if not found then raise exception using errcode = 'P0002', message = 'form_unavailable'; end if;

  if p_submission_id is not null and exists (
    select 1 from ondo_private.intake_receipts as receipt
    where receipt.workspace_id = target.id and receipt.submission_id = p_submission_id
  ) then return true; end if;

  if jsonb_array_length(target.intake_topics) > 0 then
    if target.intake_revision is distinct from p_revision then
      raise exception using errcode = '40001', message = 'form_changed';
    end if;
    select value into topic from jsonb_array_elements(target.intake_topics) where value->>'id' = p_topic_id::text;
    if topic is null or jsonb_typeof(p_answers) is distinct from 'array' then
      raise exception using errcode = '22023', message = 'invalid_intake_answers';
    end if;
    if jsonb_array_length(p_answers) <> jsonb_array_length(topic->'questions') then
      raise exception using errcode = '22023', message = 'invalid_intake_answers';
    end if;
    for question in select value from jsonb_array_elements(topic->'questions') loop
      answer_json := p_answers->position;
      answer := btrim(p_answers->>position, E' \t\n\r');
      if jsonb_typeof(answer_json) is distinct from 'string' or char_length(answer) > 600
        or ((question->>'required')::boolean and answer = '') then
        raise exception using errcode = '22023', message = 'invalid_intake_answers';
      end if;
      if answer <> '' then
        answers := answers || jsonb_build_array(jsonb_build_object('label', question->>'label', 'value', answer));
      end if;
      position := position + 1;
    end loop;
  elsif p_revision is not null or p_topic_id is not null or p_answers is not null then
    raise exception using errcode = '40001', message = 'form_changed';
  end if;

  submitted_at := clock_timestamp();
  insert into ondo_private.intake_limits as limits
    (workspace_id, minute_started, minute_count, hour_started, hour_count)
  values (target.id, submitted_at, 1, submitted_at, 1)
  on conflict (workspace_id) do update
  set minute_started = case when limits.minute_started <= submitted_at - interval '1 minute' then submitted_at else limits.minute_started end,
      minute_count = case when limits.minute_started <= submitted_at - interval '1 minute' then 1 else limits.minute_count + 1 end,
      hour_started = case when limits.hour_started <= submitted_at - interval '1 hour' then submitted_at else limits.hour_started end,
      hour_count = case when limits.hour_started <= submitted_at - interval '1 hour' then 1 else limits.hour_count + 1 end
  where (limits.minute_started <= submitted_at - interval '1 minute' or limits.minute_count < 20)
    and (limits.hour_started <= submitted_at - interval '1 hour' or limits.hour_count < 120);
  if not found then raise exception using errcode = 'P0001', message = 'submission_rate_limit'; end if;

  insert into public.leads (workspace_id, name, contact, request, source, created_by, intake_topic_id, intake_topic, intake_answers)
  values (target.id, normalized_name, normalized_contact, normalized_request, 'Сайт', null, p_topic_id, topic->>'label', answers)
  returning id into new_lead_id;

  if p_submission_id is not null then
    insert into ondo_private.intake_receipts (workspace_id, submission_id, lead_id)
    values (target.id, p_submission_id, new_lead_id);
  end if;
  return true;
end;
$$;

create or replace function ondo_private.submit_public_lead(
  p_token uuid, p_name text, p_contact text, p_request text, p_website text default '', p_submission_id uuid default null
)
returns boolean
language sql security definer
set search_path = ''
as $$
  select ondo_private.submit_site_lead(p_token, p_name, p_contact, p_request, p_website, p_submission_id, null, null, null)
$$;

create function public.update_intake_topics(p_workspace_id uuid, p_topics jsonb, p_revision integer)
returns jsonb
language sql security invoker
set search_path = ''
as $$ select ondo_private.update_intake_topics(p_workspace_id, p_topics, p_revision) $$;

create function public.preview_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid default null)
returns jsonb
language sql stable security invoker
set search_path = ''
as $$ select ondo_private.preview_intake_rule(p_workspace_id, p_source, p_request, p_topic_id) $$;

create function public.submit_guided_lead(
  p_token uuid, p_name text, p_contact text, p_request text, p_website text, p_submission_id uuid,
  p_revision integer, p_topic_id uuid, p_answers jsonb
)
returns boolean
language sql security invoker
set search_path = ''
as $$
  select ondo_private.submit_site_lead(p_token, p_name, p_contact, p_request, p_website, p_submission_id, p_revision, p_topic_id, p_answers)
$$;

revoke all on function
  ondo_private.update_intake_topics(uuid, jsonb, integer),
  ondo_private.match_intake_rule(uuid, text, text, uuid),
  ondo_private.preview_intake_rule(uuid, text, text, uuid),
  ondo_private.submit_site_lead(uuid, text, text, text, text, uuid, integer, uuid, jsonb),
  public.update_intake_topics(uuid, jsonb, integer),
  public.preview_intake_rule(uuid, text, text, uuid),
  public.submit_guided_lead(uuid, text, text, text, text, uuid, integer, uuid, jsonb)
from public, anon, authenticated;

grant execute on function
  ondo_private.update_intake_topics(uuid, jsonb, integer),
  ondo_private.match_intake_rule(uuid, text, text, uuid),
  ondo_private.preview_intake_rule(uuid, text, text, uuid),
  public.update_intake_topics(uuid, jsonb, integer),
  public.preview_intake_rule(uuid, text, text, uuid)
to authenticated;

grant execute on function
  ondo_private.submit_site_lead(uuid, text, text, text, text, uuid, integer, uuid, jsonb),
  public.submit_guided_lead(uuid, text, text, text, text, uuid, integer, uuid, jsonb)
to anon, authenticated;

commit;
