begin;

alter table public.automation_rules
  add column answer_keyword text check (char_length(btrim(answer_keyword, E' \t\n\r')) between 1 and 120),
  add constraint automation_rules_answer_source_check
    check (answer_keyword is null or source is null or source = 'Сайт');

grant insert (answer_keyword), update (answer_keyword) on public.automation_rules to authenticated;

create function ondo_private.first_matching_answer(p_answers text[], p_keyword text)
returns integer
language sql immutable security invoker
set search_path = ''
as $$
  select answer.ordinality::integer
  from unnest(p_answers) with ordinality as answer(value, ordinality)
  where strpos(lower(answer.value), lower(btrim(p_keyword, E' \t\n\r'))) > 0
  order by answer.ordinality
  limit 1
$$;

create function ondo_private.match_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers text[])
returns public.automation_rules
language sql stable security invoker
set search_path = ''
as $$
  select rule from public.automation_rules as rule
  where rule.workspace_id = p_workspace_id and rule.enabled
    and (rule.source is null or rule.source = p_source)
    and (rule.intake_topic_id is null or rule.intake_topic_id = p_topic_id)
    and (rule.keyword is null or strpos(lower(p_request), lower(btrim(rule.keyword, E' \t\n\r'))) > 0)
    and (rule.answer_keyword is null or ondo_private.first_matching_answer(p_answers, rule.answer_keyword) is not null)
  order by rule.priority, rule.created_at, rule.id
  limit 1
$$;

-- Preserve the existing preview API for clients that only simulate channel, topic, and request text.
create or replace function ondo_private.match_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid)
returns public.automation_rules
language sql stable security invoker
set search_path = ''
as $$ select ondo_private.match_intake_rule(p_workspace_id, p_source, p_request, p_topic_id, '{}'::text[]) $$;

create or replace function ondo_private.apply_intake_rule()
returns trigger
language plpgsql security definer
set search_path = ''
as $$
declare
  matching_rule public.automation_rules;
begin
  matching_rule := ondo_private.match_intake_rule(new.workspace_id, new.source, new.request, new.intake_topic_id,
    array(select answer->>'value' from jsonb_array_elements(new.intake_answers) as answers(answer)));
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

create function public.preview_workflow_rule(
  p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers jsonb
)
returns jsonb
language plpgsql stable security invoker
set search_path = ''
as $$
declare
  topics jsonb;
  selected_topic jsonb;
  answers text[];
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

  answers := array(select btrim(value #>> '{}', E' \t\n\r')
    from jsonb_array_elements(p_answers) with ordinality as answer(value, ordinality) order by ordinality);
  matching_rule := ondo_private.match_intake_rule(p_workspace_id, p_source, coalesce(p_request, ''), p_topic_id, answers);
  if matching_rule.id is null then return null; end if;

  matched_index := ondo_private.first_matching_answer(answers, matching_rule.answer_keyword);
  return jsonb_build_object(
    'name', matching_rule.name, 'priority', matching_rule.priority, 'source', matching_rule.source,
    'intake_topic_id', matching_rule.intake_topic_id, 'keyword', matching_rule.keyword, 'answer_keyword', matching_rule.answer_keyword,
    'assign_owner', matching_rule.assign_owner, 'assign_status', coalesce(matching_rule.assign_status, 'new'),
    'due_hours', matching_rule.due_hours, 'next_step', matching_rule.next_step,
    'matched_answer_index', matched_index - 1, 'matched_answer', answers[matched_index]
  );
end;
$$;

create function public.install_intake_workflow(p_workspace_id uuid, p_revision integer, p_topics jsonb, p_rules jsonb)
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
    next_step text, answer_keyword text
  )) with ordinality order by ordinality loop
    if template_rule.topic_id is null or not (template_rule.topic_id = any (added_topic_ids)) then
      raise exception using errcode = '22023', message = 'invalid_workflow_topic';
    end if;

    insert into public.automation_rules (
      workspace_id, name, priority, source, intake_topic_id, assign_owner, assign_status, due_hours, next_step, answer_keyword
    ) values (
      p_workspace_id, btrim(template_rule.name, E' \t\n\r'), template_rule.ordinality::integer, 'Сайт', template_rule.topic_id,
      nullif(btrim(template_rule.assign_owner, E' \t\n\r'), ''), template_rule.assign_status, template_rule.due_hours,
      nullif(btrim(template_rule.next_step, E' \t\n\r'), ''), nullif(btrim(template_rule.answer_keyword, E' \t\n\r'), '')
    );
    rules_created := rules_created + 1;
  end loop;
  return saved || jsonb_build_object('rules_created', rules_created);
end;
$$;

revoke all on function
  ondo_private.first_matching_answer(text[], text),
  ondo_private.match_intake_rule(uuid, text, text, uuid, text[]),
  public.preview_workflow_rule(uuid, text, text, uuid, jsonb),
  public.install_intake_workflow(uuid, integer, jsonb, jsonb)
from public, anon, authenticated;

grant execute on function
  ondo_private.first_matching_answer(text[], text),
  ondo_private.match_intake_rule(uuid, text, text, uuid, text[]),
  public.preview_workflow_rule(uuid, text, text, uuid, jsonb),
  public.install_intake_workflow(uuid, integer, jsonb, jsonb)
to authenticated;

commit;
