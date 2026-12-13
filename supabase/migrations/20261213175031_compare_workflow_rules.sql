begin;

create function ondo_private.workflow_rule_matches(
  p_rule public.automation_rules, p_source text, p_request text, p_topic_id uuid, p_answers jsonb
)
returns boolean language sql immutable security invoker set search_path = ''
as $$
  select p_rule.enabled
    and (p_rule.source is null or p_rule.source = p_source)
    and (p_rule.intake_topic_id is null or p_rule.intake_topic_id = p_topic_id)
    and (p_rule.keyword is null or strpos(lower(p_request), lower(btrim(p_rule.keyword, E' \t\n\r'))) > 0)
    and (p_rule.answer_keyword is null or ondo_private.match_answer_position(p_answers, p_rule.answer_keyword, p_rule.answer_question) is not null)
$$;

create or replace function ondo_private.match_intake_rule(p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers jsonb)
returns public.automation_rules language sql stable security invoker set search_path = ''
as $$
  select rule from public.automation_rules as rule
  where rule.workspace_id = p_workspace_id and rule.enabled
    and ondo_private.workflow_rule_matches(rule, p_source, p_request, p_topic_id, p_answers)
  order by rule.priority, rule.created_at, rule.id limit 1
$$;

create function ondo_private.workflow_preview_answers(
  p_source text, p_request text, p_topic_id uuid, p_answers jsonb, p_topics jsonb
)
returns jsonb language plpgsql immutable security invoker set search_path = ''
as $$
declare
  selected_topic jsonb;
  answers jsonb;
begin
  if p_source is null or p_source not in ('Сайт', 'Телефон', 'Telegram', 'Почта', 'Другое')
    or char_length(p_request) > 4000 or jsonb_typeof(p_answers) is distinct from 'array' then
    raise exception using errcode = '22023', message = 'invalid_preview';
  end if;

  if p_topic_id is not null then
    select value into selected_topic from jsonb_array_elements(p_topics) where value->>'id' = p_topic_id::text;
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
  return answers;
end;
$$;

create function ondo_private.workflow_preview_result(p_rule public.automation_rules, p_answers jsonb, p_is_draft boolean)
returns jsonb language sql immutable security invoker set search_path = ''
as $$
  select jsonb_build_object(
    'id', p_rule.id, 'is_draft', p_is_draft,
    'name', p_rule.name, 'priority', p_rule.priority, 'source', p_rule.source,
    'intake_topic_id', p_rule.intake_topic_id, 'keyword', p_rule.keyword,
    'answer_keyword', p_rule.answer_keyword, 'answer_question', p_rule.answer_question,
    'assign_owner', p_rule.assign_owner, 'assignee_id', p_rule.assignee_id,
    'assign_status', coalesce(p_rule.assign_status, 'new'), 'due_hours', p_rule.due_hours, 'next_step', p_rule.next_step,
    'matched_answer_index', matched.index - 1, 'matched_answer', p_answers->(matched.index - 1)->>'value'
  )
  from (select ondo_private.match_answer_position(p_answers, p_rule.answer_keyword, p_rule.answer_question) as index) as matched
$$;

create or replace function public.preview_workflow_rule(
  p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers jsonb
)
returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare
  topics jsonb;
  answers jsonb;
  matching_rule public.automation_rules;
begin
  select workspace.intake_topics into topics from public.workspaces as workspace where id = p_workspace_id;
  if not found then raise exception using errcode = '42501', message = 'workspace_access_denied'; end if;
  answers := ondo_private.workflow_preview_answers(p_source, p_request, p_topic_id, p_answers, topics);
  matching_rule := ondo_private.match_intake_rule(p_workspace_id, p_source, coalesce(p_request, ''), p_topic_id, answers);
  if matching_rule.id is null then return null; end if;
  return ondo_private.workflow_preview_result(matching_rule, answers, false) - array['id', 'is_draft'];
end;
$$;

create function public.compare_workflow_rules(
  p_workspace_id uuid, p_source text, p_request text, p_topic_id uuid, p_answers jsonb,
  p_draft jsonb default null, p_rule_id uuid default null
)
returns jsonb language plpgsql stable security invoker set search_path = ''
as $$
declare
  workspace public.workspaces;
  existing_rule public.automation_rules;
  draft public.automation_rules;
  answers jsonb;
  address text;
  comparison jsonb;
  request_text text := coalesce(p_request, '');
begin
  select * into workspace from public.workspaces where id = p_workspace_id;
  if not found then raise exception using errcode = '42501', message = 'workspace_access_denied'; end if;
  answers := ondo_private.workflow_preview_answers(p_source, p_request, p_topic_id, p_answers, workspace.intake_topics);

  if p_draft is not null then
    if workspace.owner_id is distinct from auth.uid() then
      raise exception using errcode = '42501', message = 'workspace_access_denied';
    end if;
    if jsonb_typeof(p_draft) <> 'object' or octet_length(p_draft::text) > 8192 then
      raise exception using errcode = '22023', message = 'invalid_rule_draft';
    end if;
    if p_rule_id is not null then
      select * into existing_rule from public.automation_rules
      where workspace_id = p_workspace_id and id = p_rule_id;
      if not found then raise exception using errcode = 'P0002', message = 'draft_rule_unavailable'; end if;
    end if;

    draft := jsonb_populate_record(existing_rule, p_draft - array['id','workspace_id','enabled','created_at']);
    draft.id := coalesce(existing_rule.id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid);
    draft.workspace_id := p_workspace_id;
    draft.enabled := coalesce(existing_rule.enabled, true);
    draft.created_at := coalesce(existing_rule.created_at, transaction_timestamp());

    if draft.assignee_id is not null then
      select member.email into address from public.list_workspace_members(p_workspace_id) as member
      where member.user_id = draft.assignee_id;
      if address is null then raise exception using errcode = '22023', message = 'launch_recipient_unavailable'; end if;
      draft.assign_owner := coalesce(nullif(btrim(draft.assign_owner, E' \t\n\r'), ''), left(address, 120));
    end if;

    if draft.name is null or char_length(btrim(draft.name, E' \t\n\r')) not between 1 and 100
      or draft.priority is null or draft.priority not between 1 and 1000
      or (draft.source is not null and draft.source not in ('Сайт', 'Телефон', 'Telegram', 'Почта', 'Другое'))
      or (draft.source not in ('Сайт') and coalesce(draft.intake_topic_id::text, draft.answer_keyword) is not null)
      or (draft.answer_question is not null and (draft.intake_topic_id is null or draft.answer_keyword is null
        or char_length(btrim(draft.answer_question, E' \t\n\r')) not between 1 and 120))
      or char_length(btrim(draft.keyword, E' \t\n\r')) not between 1 and 120
      or char_length(btrim(draft.answer_keyword, E' \t\n\r')) not between 1 and 120
      or char_length(btrim(draft.assign_owner, E' \t\n\r')) not between 1 and 120
      or draft.assign_status not in ('new', 'work') or draft.due_hours not between 1 and 720
      or char_length(btrim(draft.next_step, E' \t\n\r')) not between 1 and 300
      or num_nonnulls(draft.assign_owner, draft.assign_status, draft.due_hours, draft.next_step) = 0 then
      raise exception using errcode = '22023', message = 'invalid_rule_draft';
    end if;
  elsif p_rule_id is not null then
    raise exception using errcode = '22023', message = 'invalid_rule_draft';
  end if;

  -- Keep one extra match for the overflow flag and another in case an edited rule is removed.
  with saved as materialized (
    select rule as candidate, rule.priority, rule.created_at, rule.id
    from public.automation_rules as rule
    where rule.workspace_id = p_workspace_id and rule.enabled
      and ondo_private.workflow_rule_matches(rule, p_source, request_text, p_topic_id, answers)
    order by rule.priority, rule.created_at, rule.id limit 12
  ), candidates as (
    select * from saved order by priority, created_at, id limit 11
  ), proposed as (
    select * from (
      select saved.*, false as is_draft from saved where p_draft is not null and id is distinct from p_rule_id
      union all
      select draft, draft.priority, draft.created_at, draft.id, true
      where p_draft is not null and ondo_private.workflow_rule_matches(draft, p_source, request_text, p_topic_id, answers)
    ) as changed order by priority, created_at, id limit 11
  ), ranked_current as (
    select *, row_number() over (order by priority, created_at, id) as rank from candidates
  ), ranked_proposed as (
    select *, row_number() over (order by priority, created_at, id) as rank from proposed
  )
  select jsonb_build_object(
    'current', coalesce(current_results.items, '[]'::jsonb),
    'current_has_more', current_results.has_more,
    'proposed', case when p_draft is not null then coalesce(proposed_results.items, '[]'::jsonb) end,
    'proposed_has_more', proposed_results.has_more
  ) into comparison
  from (
    select jsonb_agg(ondo_private.workflow_preview_result(candidate, answers, false) order by rank)
      filter (where rank <= 10) as items, count(*) > 10 as has_more from ranked_current
  ) as current_results
  cross join (
    select jsonb_agg(ondo_private.workflow_preview_result(candidate, answers, is_draft) order by rank)
      filter (where rank <= 10) as items, count(*) > 10 as has_more from ranked_proposed
  ) as proposed_results;
  return comparison;
end;
$$;

revoke all on function
  ondo_private.workflow_rule_matches(public.automation_rules, text, text, uuid, jsonb),
  ondo_private.workflow_preview_answers(text, text, uuid, jsonb, jsonb),
  ondo_private.workflow_preview_result(public.automation_rules, jsonb, boolean),
  public.compare_workflow_rules(uuid, text, text, uuid, jsonb, jsonb, uuid)
from public, anon, authenticated;
grant execute on function
  ondo_private.workflow_rule_matches(public.automation_rules, text, text, uuid, jsonb),
  ondo_private.workflow_preview_answers(text, text, uuid, jsonb, jsonb),
  ondo_private.workflow_preview_result(public.automation_rules, jsonb, boolean),
  public.compare_workflow_rules(uuid, text, text, uuid, jsonb, jsonb, uuid)
to authenticated;

commit;
