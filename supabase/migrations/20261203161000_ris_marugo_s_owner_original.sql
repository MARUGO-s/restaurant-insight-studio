-- Extend the existing owner-only lineage overlay without replacing its policy,
-- accepted URL rules, OID or grants. Some baseline installs lack that overlay.
do $migration$
declare
  fn oid := to_regprocedure('ris_share_gate.owner_document_branch(text,text,text)');
  definition text;
  anchor constant text := $row$      ('sushi-koruri','鮨こるり / SUSHI KORURI','ris-jp:13285110')$row$;
  added constant text := $row$      ('marugo-s','マルゴエス / MARUGO S','ris-jp:13316863')$row$;
  prior_acl aclitem[];
  prior_owner oid;
begin
  if fn is null then
    raise notice 'Owner lineage overlay absent; no branch mapping was changed';
    return;
  end if;
  select pg_get_functiondef(p.oid), p.proacl, p.proowner
    into strict definition, prior_acl, prior_owner
    from pg_proc p where p.oid=fn;
  if strpos(definition, added) = 0 then
    if (length(definition)-length(replace(definition, anchor, ''))) <> length(anchor)
       or strpos(definition, $marker$if hermes_slug is not null then$marker$) = 0 then
      raise exception 'Unexpected owner lineage mapping; skip deployment until reviewed';
    end if;
    execute replace(definition, anchor, anchor || E',\n' || added);
  end if;
  if to_regprocedure('ris_share_gate.owner_document_branch(text,text,text)') <> fn
     or not exists (select 1 from pg_proc p where p.oid=fn and p.proacl is not distinct from prior_acl and p.proowner=prior_owner)
     or ris_share_gate.owner_document_branch(null, 'マルゴエス / MARUGO S', 'marugo-s') is distinct from 'registry:ris-jp:13316863'
     or ris_share_gate.owner_document_branch('https://marugo-s.com/s/', 'マルゴエス / MARUGO S', null) is distinct from 'registry:ris-jp:13316863'
     or ris_share_gate.owner_document_branch(null, 'マルゴ四谷 / MARUGO YOTSUYA', 'marugo-s') is not null
     or ris_share_gate.owner_document_branch(null, '鮨こるり / SUSHI KORURI', 'sushi-koruri') is distinct from 'registry:ris-jp:13285110' then
    raise exception 'Owner lineage branch mapping did not verify';
  end if;
end
$migration$;
