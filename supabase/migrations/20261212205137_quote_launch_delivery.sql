begin;

alter table public.workspaces add column intake_launch_at timestamptz;
alter table public.leads
  add column is_test boolean not null default false,
  add column assignee_id uuid references auth.users (id) on delete set null,
  add column quote_test_request_id uuid;

create index leads_assignee_id_idx on public.leads (assignee_id) where assignee_id is not null;
create unique index leads_quote_test_request_idx on public.leads (workspace_id, quote_test_request_id)
  where quote_test_request_id is not null;

alter table public.automation_rules add column assignee_id uuid,
  add column answer_question text,
  add constraint automation_rules_exact_choice_check check (answer_question is null or (intake_topic_id is not null
    and answer_keyword is not null and char_length(btrim(answer_question)) between 1 and 120)),
  add constraint automation_rules_member_fk foreign key (workspace_id, assignee_id)
    references ondo_private.workspace_members (workspace_id, user_id) on delete set null (assignee_id);
create index automation_rules_assignee_idx on public.automation_rules (workspace_id, assignee_id) where assignee_id is not null;
grant insert (assignee_id, answer_question), update (assignee_id, answer_question) on public.automation_rules to authenticated;

create table public.lead_notifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  lead_id uuid not null,
  recipient_id uuid not null references auth.users (id) on delete cascade,
  recipient_name text not null,
  title text not null,
  is_test boolean not null,
  created_at timestamptz not null default clock_timestamp(),
  read_at timestamptz,
  unique (workspace_id, lead_id),
  foreign key (workspace_id, lead_id) references public.leads (workspace_id, id) on delete cascade
);

create index lead_notifications_inbox_idx on public.lead_notifications (recipient_id, workspace_id, created_at desc);
alter table public.lead_notifications enable row level security;
revoke all on public.lead_notifications from public, anon, authenticated;
grant select on public.lead_notifications to authenticated;

create policy lead_notifications_inbox_or_owner on public.lead_notifications
  for select to authenticated using (
    workspace_id in (select ondo_private.current_workspace_ids())
    and (recipient_id = (select auth.uid()) or workspace_id in (
      select workspace.id from public.workspaces as workspace where workspace.owner_id = (select auth.uid())
    ))
  );

create table ondo_private.quote_intake_launches (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  topic_id uuid not null default gen_random_uuid(),
  request_id uuid not null,
  test_lead_id uuid not null,
  published_at timestamptz,
  foreign key (workspace_id, test_lead_id) references public.leads (workspace_id, id) on delete cascade
);
create index quote_intake_launches_test_lead_idx on ondo_private.quote_intake_launches (workspace_id, test_lead_id);
alter table ondo_private.quote_intake_launches enable row level security;
revoke all on ondo_private.quote_intake_launches from public, anon, authenticated;

create function ondo_private.recipient_address(p_workspace_id uuid, p_recipient_id uuid)
returns text
language sql stable security invoker
set search_path = ''
as $$
  select account.email from ondo_private.workspace_members as member
  join auth.users as account on account.id = member.user_id
  where member.workspace_id = p_workspace_id and member.user_id = p_recipient_id
    and account.email_confirmed_at is not null and account.deleted_at is null and account.email is not null
$$;

create function ondo_private.prepare_rule_assignee()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare address text;
begin
  if new.assignee_id is null then return new; end if;
  address := ondo_private.recipient_address(new.workspace_id, new.assignee_id);
  if address is null then raise exception using errcode = '22023', message = 'launch_recipient_unavailable'; end if;
  if nullif(btrim(new.assign_owner, E' \t\n\r'), '') is null then new.assign_owner := left(address, 120); end if;
  return new;
end;
$$;

create trigger prepare_rule_assignee before insert or update of assignee_id, assign_owner on public.automation_rules
  for each row execute function ondo_private.prepare_rule_assignee();

create or replace function ondo_private.update_intake_topics(p_workspace_id uuid, p_topics jsonb, p_revision integer)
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
  options jsonb;
  choice jsonb;
  choice_label text;
  choices jsonb;
  choice_labels text[];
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
      options := question->'options';
      choices := null;
      if options is not null then
        if jsonb_typeof(options) is distinct from 'array' then
          raise exception using errcode = '22023', message = 'invalid_intake_options';
        end if;
        if jsonb_array_length(options) not between 2 and 8 then
          raise exception using errcode = '22023', message = 'invalid_intake_options';
        end if;
        choices := '[]'::jsonb;
        choice_labels := '{}';
        for choice in select value from jsonb_array_elements(options) loop
          choice_label := btrim(choice #>> '{}', E' \t\n\r');
          if jsonb_typeof(choice) is distinct from 'string' or char_length(choice_label) not between 1 and 120
            or lower(choice_label) = any (choice_labels) then
            raise exception using errcode = '22023', message = 'invalid_intake_options';
          end if;
          choice_labels := array_append(choice_labels, lower(choice_label));
          choices := choices || jsonb_build_array(choice_label);
        end loop;
      end if;
      questions := questions || jsonb_build_array(jsonb_build_object('label', question_label, 'required', question->'required')
        || case when choices is null then '{}'::jsonb else jsonb_build_object('options', choices) end);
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

create or replace function ondo_private.submit_site_lead(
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
        or ((question->>'required')::boolean and answer = '')
        or (answer <> '' and question ? 'options' and not ((question->'options') ? answer)) then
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

create or replace function public.install_intake_workflow(p_workspace_id uuid, p_revision integer, p_topics jsonb, p_rules jsonb)
returns jsonb
language plpgsql security invoker
set search_path = ''
as $$
declare
  existing_topics jsonb;
  existing_revision integer;
  saved jsonb;
  added_topic_ids uuid[];
  template_rule record;
  rules_created integer := 0;
begin
  select workspace.intake_topics, workspace.intake_revision into existing_topics, existing_revision
  from public.workspaces as workspace
  where id = p_workspace_id and owner_id = (select auth.uid());
  if not found then raise exception using errcode = '42501', message = 'workspace_access_denied'; end if;
  if existing_revision is distinct from p_revision then
    raise exception using errcode = '40001', message = 'form_changed';
  end if;

  if jsonb_typeof(p_topics) is distinct from 'array' or jsonb_typeof(p_rules) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_workflow';
  end if;
  if jsonb_array_length(p_topics) not between 1 and 8 or jsonb_array_length(p_rules) not between 1 and 16 then
    raise exception using errcode = '22023', message = 'invalid_workflow';
  end if;

  -- The scenario update checks the revision and validates the merged topics. Rule creation joins the same transaction.
  saved := ondo_private.update_intake_topics(p_workspace_id, existing_topics || p_topics, p_revision);
  added_topic_ids := array(select (value->>'id')::uuid from jsonb_array_elements(p_topics));

  for template_rule in select * from rows from (jsonb_to_recordset(p_rules) as (
    name text, topic_id uuid, assign_owner text, assign_status text, due_hours integer,
    next_step text, answer_keyword text, answer_question text
  )) with ordinality order by ordinality loop
    if template_rule.topic_id is null or not (template_rule.topic_id = any (added_topic_ids)) then
      raise exception using errcode = '22023', message = 'invalid_workflow_topic';
    end if;

    if template_rule.answer_question is not null and not exists (
      select 1 from jsonb_array_elements(saved->'intake_topics') as topic(item)
      cross join lateral jsonb_array_elements(item->'questions') as question(field)
      where item->>'id' = template_rule.topic_id::text and field->>'label' = template_rule.answer_question
        and (field->'options') ? template_rule.answer_keyword
    ) then raise exception using errcode = '22023', message = 'invalid_workflow_answer'; end if;

    insert into public.automation_rules (
      workspace_id, name, priority, source, intake_topic_id, assign_owner, assign_status, due_hours, next_step, answer_keyword, answer_question
    ) values (
      p_workspace_id, btrim(template_rule.name, E' \t\n\r'), template_rule.ordinality::integer, 'Сайт', template_rule.topic_id,
      nullif(btrim(template_rule.assign_owner, E' \t\n\r'), ''), template_rule.assign_status, template_rule.due_hours,
      nullif(btrim(template_rule.next_step, E' \t\n\r'), ''), nullif(btrim(template_rule.answer_keyword, E' \t\n\r'), ''), template_rule.answer_question
    );
    rules_created := rules_created + 1;
  end loop;
  return saved || jsonb_build_object('rules_created', rules_created);
end;
$$;

create function ondo_private.match_answer_position(p_answers jsonb, p_keyword text, p_question text)
returns integer
language sql immutable security invoker
set search_path = ''
as $$
  select answer.ordinality::integer
  from jsonb_array_elements(p_answers) with ordinality as answer(item, ordinality)
  where (p_question is null and strpos(lower(item->>'value'), lower(btrim(p_keyword, E' \t\n\r'))) > 0)
    or (p_question is not null and item->>'label' = p_question and item->>'value' = p_keyword)
  order by answer.ordinality limit 1
$$;

create function ondo_private.match_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers jsonb)
returns public.automation_rules
language sql stable security invoker
set search_path = ''
as $$
  select rule from public.automation_rules as rule
  where rule.workspace_id = p_workspace_id and rule.enabled
    and (rule.source is null or rule.source = p_source)
    and (rule.intake_topic_id is null or rule.intake_topic_id = p_topic_id)
    and (rule.keyword is null or strpos(lower(p_request), lower(btrim(rule.keyword, E' \t\n\r'))) > 0)
    and (rule.answer_keyword is null or ondo_private.match_answer_position(p_answers, rule.answer_keyword, rule.answer_question) is not null)
  order by rule.priority, rule.created_at, rule.id limit 1
$$;

create or replace function ondo_private.match_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers text[])
returns public.automation_rules
language sql stable security invoker
set search_path = ''
as $$
  select ondo_private.match_intake_rule(p_workspace_id, p_source, p_request, p_topic_id,
    coalesce((select jsonb_agg(jsonb_build_object('value', value)) from unnest(p_answers) as answer(value)), '[]'::jsonb))
$$;

revoke all on function ondo_private.match_answer_position(jsonb, text, text),
  ondo_private.match_intake_rule(uuid, text, text, uuid, jsonb) from public, anon, authenticated;
grant execute on function ondo_private.match_answer_position(jsonb, text, text),
  ondo_private.match_intake_rule(uuid, text, text, uuid, jsonb) to authenticated;

create or replace function ondo_private.apply_intake_rule()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  matching_rule public.automation_rules;
begin
  -- The wizard sets its own sample fields. Live rules and intake limits stay untouched by the test.
  if new.is_test then return new; end if;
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

create or replace function public.preview_workflow_rule(
  p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers jsonb
)
returns jsonb
language plpgsql stable security invoker
set search_path = ''
as $$
declare
  topics jsonb;
  selected_topic jsonb;
  answers jsonb;
  matched_index integer;
  matching_rule public.automation_rules;
begin
  select workspace.intake_topics into topics from public.workspaces as workspace where id = p_workspace_id;
  if not found then raise exception using errcode = '42501', message = 'workspace_access_denied'; end if;

  if p_source is null or p_source not in ('Сайт', 'Телефон', 'Telegram', 'Почта', 'Другое')
    or char_length(p_request) > 4000 or jsonb_typeof(p_answers) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_preview';
  end if;

  if p_topic_id is not null then
    select value into selected_topic from jsonb_array_elements(topics) where value->>'id' = p_topic_id::text;
    if p_source <> 'Сайт' or selected_topic is null then
      raise exception using errcode = '22023', message = 'invalid_preview_topic';
    end if;
  end if;
  if jsonb_array_length(p_answers) > coalesce(jsonb_array_length(selected_topic->'questions'), 0)
    or exists (
      select 1 from jsonb_array_elements(p_answers) where jsonb_typeof(value) <> 'string' or char_length(value #>> '{}') > 600
    ) then
    raise exception using errcode = '22023', message = 'invalid_preview_answers';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('label', selected_topic->'questions'->(ordinality::integer - 1)->>'label',
    'value', btrim(value #>> '{}', E' \t\n\r')) order by ordinality), '[]'::jsonb) into answers
  from jsonb_array_elements(p_answers) with ordinality as answer(value, ordinality);
  matching_rule := ondo_private.match_intake_rule(p_workspace_id, p_source, coalesce(p_request, ''), p_topic_id, answers);
  if matching_rule.id is null then return null; end if;

  matched_index := ondo_private.match_answer_position(answers, matching_rule.answer_keyword, matching_rule.answer_question);
  return jsonb_build_object(
    'name', matching_rule.name, 'priority', matching_rule.priority, 'source', matching_rule.source,
    'intake_topic_id', matching_rule.intake_topic_id, 'keyword', matching_rule.keyword, 'answer_keyword', matching_rule.answer_keyword, 'answer_question', matching_rule.answer_question,
    'assign_owner', matching_rule.assign_owner, 'assignee_id', matching_rule.assignee_id, 'assign_status', coalesce(matching_rule.assign_status, 'new'),
    'due_hours', matching_rule.due_hours, 'next_step', matching_rule.next_step,
    'matched_answer_index', matched_index - 1, 'matched_answer', answers->(matched_index - 1)->>'value'
  );
end;
$$;

create function ondo_private.deliver_lead_notification()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare address text;
begin
  if new.assignee_id is null then return new; end if;
  perform 1 from ondo_private.workspace_members
    where workspace_id = new.workspace_id and user_id = new.assignee_id for key share;
  if not found then return new; end if;
  address := ondo_private.recipient_address(new.workspace_id, new.assignee_id);
  if address is not null then
    insert into public.lead_notifications (workspace_id, lead_id, recipient_id, recipient_name, title, is_test)
    values (new.workspace_id, new.id, new.assignee_id, address, new.name, new.is_test);
  end if;
  return new;
end;
$$;

create trigger deliver_lead_notification after insert on public.leads
  for each row execute function ondo_private.deliver_lead_notification();

create function ondo_private.mark_lead_notification_read(p_notification_id uuid)
returns timestamptz
language plpgsql security definer
set search_path = ''
as $$
declare opened_at timestamptz;
begin
  update public.lead_notifications as item set read_at = coalesce(item.read_at, clock_timestamp())
  where item.id = p_notification_id and item.recipient_id = auth.uid()
    and item.workspace_id in (select ondo_private.current_workspace_ids())
  returning read_at into opened_at;
  if not found then raise exception using errcode = 'P0002', message = 'notification_unavailable'; end if;
  return opened_at;
end;
$$;

create function ondo_private.quote_launch_snapshot(p_workspace_id uuid)
returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'test_lead_id', launch.test_lead_id, 'notification_id', item.id, 'recipient_id', item.recipient_id,
    'recipient_name', item.recipient_name, 'delivered_at', item.created_at, 'due_at', lead.due_at,
    'read_at', item.read_at, 'published_at', launch.published_at,
    'form_token', case when launch.published_at is not null then workspace.form_token end,
    'form_enabled', workspace.form_enabled
  )
  from ondo_private.quote_intake_launches as launch
  join public.workspaces as workspace on workspace.id = launch.workspace_id
  join public.leads as lead on lead.workspace_id = launch.workspace_id and lead.id = launch.test_lead_id
  left join public.lead_notifications as item on item.workspace_id = launch.workspace_id and item.lead_id = lead.id
  where launch.workspace_id = p_workspace_id
$$;

create function ondo_private.get_quote_intake_status(p_workspace_id uuid)
returns jsonb
language plpgsql stable security definer
set search_path = ''
as $$
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  return ondo_private.quote_launch_snapshot(p_workspace_id);
end;
$$;

create function ondo_private.test_quote_intake(p_workspace_id uuid, p_recipient_id uuid, p_request_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  launch ondo_private.quote_intake_launches;
  address text;
  new_lead_id uuid;
  started_at timestamptz := clock_timestamp();
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  if p_request_id is null then raise exception using errcode = '22023', message = 'launch_test_changed'; end if;
  perform 1 from public.workspaces where id = p_workspace_id for no key update;
  select * into launch from ondo_private.quote_intake_launches where workspace_id = p_workspace_id;
  if launch.published_at is not null or launch.request_id = p_request_id then
    return ondo_private.quote_launch_snapshot(p_workspace_id);
  end if;
  if exists (select 1 from public.leads where workspace_id = p_workspace_id and quote_test_request_id = p_request_id) then
    raise exception using errcode = '40001', message = 'launch_test_changed';
  end if;

  perform 1 from ondo_private.workspace_members
    where workspace_id = p_workspace_id and user_id = p_recipient_id for key share;
  address := ondo_private.recipient_address(p_workspace_id, p_recipient_id);
  if address is null then raise exception using errcode = 'P0002', message = 'launch_recipient_unavailable'; end if;

  insert into public.leads (workspace_id, name, request, source, owner, assignee_id,
    status, next_step, due_at, created_at, is_test, quote_test_request_id, intake_topic, intake_answers, automation_rule_name)
  values (p_workspace_id, 'Пробный запрос на смету', 'Тест мастера запуска Ondo', 'Сайт', left(address, 120), p_recipient_id,
    'work', 'Подготовить предварительную смету', started_at + interval '4 hours', started_at, true, p_request_id, 'Заявка на смету',
    '[{"label":"Что нужно рассчитать?","value":"Монтаж оборудования"},{"label":"Какой объём работ?","value":"Два филиала"}]'::jsonb,
    'Смета — передача заявки') returning id into new_lead_id;

  insert into ondo_private.quote_intake_launches (workspace_id, request_id, test_lead_id)
  values (p_workspace_id, p_request_id, new_lead_id)
  on conflict (workspace_id) do update set request_id = excluded.request_id, test_lead_id = excluded.test_lead_id;

  return ondo_private.quote_launch_snapshot(p_workspace_id);
end;
$$;

create function ondo_private.publish_quote_intake(p_workspace_id uuid, p_test_lead_id uuid)
returns jsonb
language plpgsql security definer
set search_path = ''
as $$
declare
  workspace public.workspaces;
  launch ondo_private.quote_intake_launches;
  recipient uuid;
  new_rule_id uuid;
  matched public.automation_rules;
  published timestamptz := clock_timestamp();
begin
  perform ondo_private.require_workspace_owner(p_workspace_id);
  select * into workspace from public.workspaces where id = p_workspace_id for no key update;
  select * into launch from ondo_private.quote_intake_launches where workspace_id = p_workspace_id;
  if launch.test_lead_id is null or launch.test_lead_id is distinct from p_test_lead_id then
    raise exception using errcode = '40001', message = 'launch_test_changed';
  end if;
  if launch.published_at is not null then return ondo_private.quote_launch_snapshot(p_workspace_id); end if;

  select assignee_id into recipient from public.leads where id = p_test_lead_id and workspace_id = p_workspace_id and is_test;
  perform 1 from ondo_private.workspace_members where workspace_id = p_workspace_id and user_id = recipient for key share;
  if not found or ondo_private.recipient_address(p_workspace_id, recipient) is null then
    raise exception using errcode = 'P0002', message = 'launch_recipient_unavailable';
  end if;
  if exists (select 1 from jsonb_array_elements(workspace.intake_topics) where lower(value->>'label') = 'заявка на смету') then
    raise exception using errcode = '22023', message = 'launch_topic_conflict';
  end if;

  perform ondo_private.update_intake_topics(p_workspace_id, workspace.intake_topics || jsonb_build_array(jsonb_build_object(
    'id', launch.topic_id, 'label', 'Заявка на смету',
    'questions', '[{"label":"Что нужно рассчитать?","required":true},{"label":"Какой объём работ?","required":true}]'::jsonb,
    'confirmation', 'Спасибо! Мы получили детали запроса и свяжемся с вами по поводу расчёта.'
  )), workspace.intake_revision);

  insert into public.automation_rules (workspace_id, name, priority, source, intake_topic_id,
    assignee_id, assign_status, due_hours, next_step)
  values (p_workspace_id, 'Смета — передача заявки', 1, 'Сайт', launch.topic_id,
    recipient, 'work', 4, 'Подготовить предварительную смету') returning id into new_rule_id;

  matched := ondo_private.match_intake_rule(p_workspace_id, 'Сайт', 'Запрос на смету', launch.topic_id,
    array['Монтаж оборудования', 'Два филиала']);
  if matched.id is distinct from new_rule_id then
    raise exception using errcode = '22023', message = 'launch_conflicting_rule';
  end if;

  update public.workspaces set intake_launch_at = published, form_enabled = true where id = p_workspace_id;
  update ondo_private.quote_intake_launches set published_at = published where workspace_id = p_workspace_id;
  return ondo_private.quote_launch_snapshot(p_workspace_id);
end;
$$;

create function public.mark_lead_notification_read(p_notification_id uuid) returns timestamptz
language sql security invoker set search_path = ''
as $$ select ondo_private.mark_lead_notification_read(p_notification_id) $$;

create function public.get_quote_intake_status(p_workspace_id uuid) returns jsonb
language sql stable security invoker set search_path = ''
as $$ select ondo_private.get_quote_intake_status(p_workspace_id) $$;

create function public.test_quote_intake(p_workspace_id uuid, p_recipient_id uuid, p_request_id uuid) returns jsonb
language sql security invoker set search_path = ''
as $$ select ondo_private.test_quote_intake(p_workspace_id, p_recipient_id, p_request_id) $$;

create function public.publish_quote_intake(p_workspace_id uuid, p_test_lead_id uuid) returns jsonb
language sql security invoker set search_path = ''
as $$ select ondo_private.publish_quote_intake(p_workspace_id, p_test_lead_id) $$;

revoke all on function
  ondo_private.recipient_address(uuid, uuid), ondo_private.prepare_rule_assignee(),
  ondo_private.deliver_lead_notification(), ondo_private.quote_launch_snapshot(uuid),
  ondo_private.mark_lead_notification_read(uuid), ondo_private.get_quote_intake_status(uuid),
  ondo_private.test_quote_intake(uuid, uuid, uuid), ondo_private.publish_quote_intake(uuid, uuid),
  public.mark_lead_notification_read(uuid), public.get_quote_intake_status(uuid),
  public.test_quote_intake(uuid, uuid, uuid), public.publish_quote_intake(uuid, uuid)
from public, anon, authenticated;

grant execute on function
  ondo_private.mark_lead_notification_read(uuid), ondo_private.get_quote_intake_status(uuid),
  ondo_private.test_quote_intake(uuid, uuid, uuid), ondo_private.publish_quote_intake(uuid, uuid),
  public.mark_lead_notification_read(uuid), public.get_quote_intake_status(uuid),
  public.test_quote_intake(uuid, uuid, uuid), public.publish_quote_intake(uuid, uuid)
to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
    and not exists (select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'lead_notifications') then
    alter publication supabase_realtime add table public.lead_notifications;
  end if;
end;
$$;

commit;
