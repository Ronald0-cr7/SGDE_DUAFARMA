-- Ejecutar después de las migraciones actuales del SGDE.
-- Solo la Edge Function (service_role) puede ejecutar estas operaciones.
create table if not exists public.sgde_backup_jobs (
    id uuid primary key,
    token_hash text not null,
    actor text not null,
    revision text not null,
    estado text not null default 'preparando' check (estado in ('preparando','completado')),
    created_at timestamptz not null default now(),
    expires_at timestamptz not null default now() + interval '4 hours'
);
create table if not exists public.sgde_backup_files (
    job_id uuid not null references public.sgde_backup_jobs(id),
    bucket text not null check (bucket in ('repositorios','documentos')),
    path text not null,
    sha256 text not null,
    object_revision text not null,
    bytes bigint not null check (bytes >= 0),
    primary key(job_id,bucket,path)
);
alter table public.sgde_backup_jobs enable row level security;
alter table public.sgde_backup_files enable row level security;
revoke all on public.sgde_backup_jobs, public.sgde_backup_files from public, anon, authenticated;
grant all on public.sgde_backup_jobs, public.sgde_backup_files to service_role;

-- Las filas anteriores conservan su formato para permitir actualizar la migración.
alter table public.sgde_backup_jobs add column if not exists data_revision text;
alter table public.sgde_backup_jobs add column if not exists actor_id uuid;
alter table public.sgde_backup_jobs add column if not exists lease_until timestamptz;
alter table public.sgde_backup_jobs add column if not exists backup_receipt uuid;
alter table public.sgde_backup_jobs drop constraint if exists sgde_backup_jobs_estado_check;
alter table public.sgde_backup_jobs add constraint sgde_backup_jobs_estado_check
    check (estado in ('preparando','revirtiendo','revertido','completado'));
create unique index if not exists sgde_backup_one_restore on public.sgde_backup_jobs ((1))
    where data_revision is not null and estado in ('preparando','revirtiendo');
alter table public.sgde_backup_files add column if not exists rollback_path text;
alter table public.sgde_backup_files add column if not exists rollback_metadata jsonb;

create or replace function public.sgde_backup_lease(p_job uuid, p_recover boolean)
returns boolean language sql security definer set search_path = public, pg_temp as $$
    with acquired as (
        update sgde_backup_jobs set lease_until=clock_timestamp()+interval '10 minutes',
            estado=case when p_recover then 'revirtiendo' else estado end
        where id=p_job and data_revision is not null
          and (lease_until is null or lease_until < clock_timestamp())
          and (case when p_recover then estado in ('preparando','revirtiendo')
                    else estado='preparando' and expires_at > now() end)
        returning 1
    ) select exists(select 1 from acquired)
$$;

create or replace function public.sgde_backup_check_auth(p_users jsonb,p_actor uuid)
returns boolean language sql security definer set search_path = public, pg_temp as $$
    select exists(select 1 from jsonb_array_elements(p_users) u
        where u->>'auth_user_id'=p_actor::text and u->>'rol'='admin' and u->>'activo'='true')
    and not exists(select 1 from jsonb_array_elements(p_users) u
        where u->>'auth_user_id' is not null
          and not exists(select 1 from auth.users a where a.id::text=u->>'auth_user_id'))
$$;

revoke all on function public.sgde_backup_lease(uuid,boolean), public.sgde_backup_check_auth(jsonb,uuid)
    from public, anon, authenticated;
grant execute on function public.sgde_backup_lease(uuid,boolean), public.sgde_backup_check_auth(jsonb,uuid)
    to service_role;

create or replace function public.sgde_backup_object_revision(p_bucket text,p_path text)
returns text language sql security invoker set search_path = public as $$
    select md5(o.updated_at::text || (to_jsonb(o)-'last_accessed_at')::text) from storage.objects o
    where o.bucket_id=p_bucket and o.name=p_path and to_jsonb(o)->>'archived_at' is null;
$$;
revoke all on function public.sgde_backup_object_revision(text,text) from public,anon,authenticated;
grant execute on function public.sgde_backup_object_revision(text,text) to service_role;

create or replace function public.sgde_backup_snapshot()
returns jsonb language plpgsql security invoker set search_path = public as $$
declare
    v_tablas jsonb := '{}'::jsonb;
    v_esquema jsonb;
    v_filas jsonb;
    v_archivos jsonb;
    v_storage_revision text;
    v_tabla text;
begin
    -- El bloqueo evita mezclar registros de operaciones concurrentes.
    lock table usuarios, productos, recepciones, recepcion_detalle,
        kardex_movimientos, documentos, log_auditoria, repositorios,
        carpetas, archivos_repositorio in share mode;
    foreach v_tabla in array array['usuarios','productos','recepciones',
        'recepcion_detalle','kardex_movimientos','documentos','log_auditoria',
        'repositorios','carpetas','archivos_repositorio'] loop
        -- Guardar cantidades como texto evita redondeos de NUMERIC/bigint
        -- al pasar por JSON.parse en JavaScript. PostgreSQL recupera sus tipos.
        execute format('select coalesce(jsonb_agg((select jsonb_object_agg(e.key,
            case when jsonb_typeof(e.value) = ''number'' then to_jsonb(e.value #>> ''{}'')
            else e.value end) from jsonb_each(to_jsonb(t)) e) order by t.id), ''[]''::jsonb)
            from public.%I t',v_tabla) into v_filas;
        v_tablas := v_tablas || jsonb_build_object(v_tabla,v_filas);
    end loop;
    select jsonb_agg(jsonb_build_object('tabla',table_name,'columna',column_name,
        'tipo',udt_name,'nullable',is_nullable) order by table_name,ordinal_position)
    into v_esquema from information_schema.columns
    where table_schema='public' and table_name = any(array['usuarios','productos',
        'recepciones','recepcion_detalle','kardex_movimientos','documentos',
        'log_auditoria','repositorios','carpetas','archivos_repositorio']);
    select coalesce(jsonb_agg(jsonb_build_object('bucket',f.bucket,'path',f.path,
        'updated_at',o.updated_at,'metadata',o.metadata,'user_metadata',to_jsonb(o)->'user_metadata',
        'storage_record',to_jsonb(o)) order by f.bucket,f.path),'[]'::jsonb)
    into v_archivos from (
        select bucket_id bucket,name path from storage.objects
        where bucket_id in ('repositorios','documentos') and name not like 'sgde-backup-interno/%'
            and to_jsonb(objects)->>'archived_at' is null
        union select 'repositorios', storage_path from archivos_repositorio
        union select 'documentos', archivo_path from documentos where archivo_path is not null
    ) f left join storage.objects o on o.bucket_id=f.bucket and o.name=f.path
        and to_jsonb(o)->>'archived_at' is null;
    select md5(coalesce(string_agg((f - 'storage_record')::text ||
        (case when jsonb_typeof(f->'storage_record')='object' then (f->'storage_record')-'last_accessed_at' else 'null'::jsonb end)::text, E'\n' order by n),''))
    into v_storage_revision from jsonb_array_elements(v_archivos) with ordinality x(f,n);
    return jsonb_build_object('tablas',v_tablas,'esquema',v_esquema,'archivos',v_archivos,
        'data_revision',md5(v_tablas::text || v_esquema::text),
        'revision',md5(v_tablas::text || v_esquema::text || v_storage_revision));
end;
$$;

create or replace function public.sgde_backup_restore(p_job uuid, p_tablas jsonb,
    p_esquema jsonb, p_archivos jsonb)
returns jsonb language plpgsql security definer set search_path = public, pg_temp as $$
declare
    v_job public.sgde_backup_jobs%rowtype;
    v_preventivo public.log_auditoria%rowtype;
    v_actual jsonb;
    v_tabla text;
    v_trigger record;
    v_triggers jsonb;
    v_carpeta jsonb;
    v_pendientes jsonb;
    v_restantes jsonb;
    v_progreso boolean;
    v_total integer := 0;
    v_esperadas text[] := array['usuarios','productos','recepciones','recepcion_detalle',
        'kardex_movimientos','documentos','log_auditoria','repositorios','carpetas','archivos_repositorio'];
begin
    select * into strict v_job from sgde_backup_jobs where id=p_job for update;
    if v_job.estado <> 'preparando' or v_job.expires_at <= now() then
        raise exception 'La restauración venció o ya fue completada';
    end if;
    lock table usuarios, productos, recepciones, recepcion_detalle, kardex_movimientos,
        documentos, log_auditoria, repositorios, carpetas, archivos_repositorio in access exclusive mode;
    v_actual := sgde_backup_snapshot();
    if (v_job.data_revision is null and v_actual->>'revision' <> v_job.revision)
        or (v_job.data_revision is not null and v_actual->>'data_revision' <> v_job.data_revision) then
        raise exception 'La información cambió mientras se preparaba la restauración. Reinicia sin otros usuarios trabajando';
    end if;
    if p_esquema is distinct from v_actual->'esquema' then
        raise exception 'La copia pertenece a una versión distinta de la base de datos';
    end if;
    if jsonb_typeof(p_tablas) is distinct from 'object' or
       (select count(*) from jsonb_object_keys(p_tablas)) <> cardinality(v_esperadas) then
        raise exception 'La copia no contiene las diez tablas requeridas';
    end if;
    foreach v_tabla in array v_esperadas loop
        if jsonb_typeof(p_tablas->v_tabla) is distinct from 'array' then
            raise exception 'Tabla ausente o inválida: %',v_tabla;
        end if;
        v_total := v_total + jsonb_array_length(p_tablas->v_tabla);
    end loop;
    if not exists(
        select 1 from jsonb_array_elements(p_tablas->'usuarios') u
        join public.usuarios actor on actor.username = v_job.actor
        where u->>'rol' = 'admin' and u->>'activo' = 'true'
          and u->>'auth_user_id' = actor.auth_user_id::text
          and actor.activo and actor.rol = 'admin'
    ) then
        raise exception 'La copia debe conservar como administrador activo a la cuenta que restaura';
    end if;
    if v_job.actor_id is not null and not sgde_backup_check_auth(p_tablas->'usuarios',v_job.actor_id) then
        raise exception 'Faltan cuentas de Supabase Auth requeridas por la copia';
    end if;
    -- Cada archivo debe haber sido recibido y verificado por el servidor.
    if jsonb_typeof(p_archivos) is distinct from 'array' then raise exception 'Lista de archivos inválida'; end if;
    if v_job.data_revision is not null and (
        (select count(*) from sgde_backup_files where job_id=p_job) <> jsonb_array_length(p_archivos)
        or exists(select 1 from jsonb_array_elements(p_archivos) a group by a->>'bucket',a->>'path' having count(*)>1)
    ) then raise exception 'El inventario no coincide con el diario de restauración'; end if;
    if exists(select 1 from jsonb_array_elements(p_archivos) a where not exists(
        select 1 from sgde_backup_files f where f.job_id=p_job and f.bucket=a->>'bucket'
        and f.path=a->>'path' and f.sha256=a->>'sha256' and f.bytes=(a->>'bytes')::bigint
        and f.object_revision=sgde_backup_object_revision(f.bucket,f.path))) then
        raise exception 'Hay archivos sin verificar en el servidor';
    end if;
    if exists(select 1 from (
        select 'repositorios' bucket, a->>'storage_path' path from jsonb_array_elements(p_tablas->'archivos_repositorio') a
        union all select 'documentos', d->>'archivo_path' from jsonb_array_elements(p_tablas->'documentos') d
            where d->>'archivo_path' is not null
    ) refs where not exists(select 1 from jsonb_array_elements(p_archivos) a
        where a->>'bucket'=refs.bucket and a->>'path'=refs.path)) then
        raise exception 'Un registro apunta a un archivo que no fue restaurado';
    end if;
    -- Guardar el estado de los triggers y suspender solo los de negocio.
    -- Las claves foráneas y restricciones de PostgreSQL siguen activas.
    select coalesce(jsonb_agg(jsonb_build_object('tabla',c.relname,'nombre',t.tgname,
        'estado',t.tgenabled)),'[]'::jsonb) into v_triggers
    from pg_trigger t join pg_class c on c.oid=t.tgrelid
    join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relname=any(v_esperadas) and not t.tgisinternal;
    foreach v_tabla in array v_esperadas loop
        execute format('alter table public.%I disable trigger user',v_tabla);
    end loop;
    if v_job.backup_receipt is not null then
        select * into strict v_preventivo from log_auditoria
        where registro_id=v_job.backup_receipt::text and accion='BACKUP' and usuario=v_job.actor;
    end if;
    -- TRUNCATE e inserciones forman una sola transacción: un error revierte todo.
    truncate table recepcion_detalle, kardex_movimientos, recepciones, productos,
        archivos_repositorio, carpetas, repositorios, documentos, log_auditoria, usuarios;
    foreach v_tabla in array array['usuarios','productos','recepciones','recepcion_detalle',
        'repositorios','documentos','kardex_movimientos','log_auditoria'] loop
        execute format('insert into public.%I select * from jsonb_populate_recordset(null::public.%I,$1)',v_tabla,v_tabla)
            using p_tablas->v_tabla;
    end loop;
    -- Las carpetas se insertan de padres a hijos, sin desactivar sus relaciones.
    v_pendientes := p_tablas->'carpetas';
    while jsonb_array_length(v_pendientes)>0 loop
        v_restantes := '[]'::jsonb; v_progreso := false;
        for v_carpeta in select value from jsonb_array_elements(v_pendientes) loop
            if v_carpeta->>'carpeta_padre_id' is null or exists(
                select 1 from carpetas where id=(v_carpeta->>'carpeta_padre_id')::uuid) then
                insert into carpetas select * from jsonb_populate_record(null::carpetas,v_carpeta);
                v_progreso := true;
            else v_restantes := v_restantes || jsonb_build_array(v_carpeta);
            end if;
        end loop;
        if not v_progreso then raise exception 'La jerarquía de carpetas no es válida'; end if;
        v_pendientes := v_restantes;
    end loop;
    insert into archivos_repositorio select * from jsonb_populate_recordset(null::archivos_repositorio,p_tablas->'archivos_repositorio');
    if exists(select 1 from carpetas c join carpetas padre on padre.id=c.carpeta_padre_id
        where c.repositorio_id<>padre.repositorio_id) or exists(
        select 1 from archivos_repositorio a join carpetas c on c.id=a.carpeta_id
        where a.repositorio_id<>c.repositorio_id) then
        raise exception 'Hay carpetas o archivos vinculados a otro repositorio';
    end if;
    if exists(select 1 from kardex_movimientos k where
        coalesce(k.ingreso,0)<0 or coalesce(k.salida,0)<0 or
        coalesce(k.ingreso,0)::text in ('NaN','Infinity','-Infinity') or
        coalesce(k.salida,0)::text in ('NaN','Infinity','-Infinity') or
        (coalesce(k.ingreso,0)>0 and coalesce(k.salida,0)>0) or
        (k.recepcion_id is not null and not exists(select 1 from recepcion_detalle d
            where d.recepcion_id=k.recepcion_id and d.producto_id=k.producto_id))) then
        raise exception 'La copia contiene movimientos inválidos o ajenos a su acta';
    end if;
    -- No se inventan saldos ni se ejecutan triggers que alteren las versiones.
    if exists(select 1 from productos p where coalesce(p.stock,0) is distinct from
        (select coalesce(sum(coalesce(k.ingreso,0)-coalesce(k.salida,0)),0) from kardex_movimientos k where k.producto_id=p.id)) then
        raise exception 'La copia tiene diferencias entre stock y movimientos de Kardex';
    end if;
    if exists(select 1 from (select saldo,sum(coalesce(ingreso,0)-coalesce(salida,0)) over
        (partition by producto_id, coalesce(to_jsonb(m)->>'kardex_lote_id',recepcion_id::text)
         order by created_at,id rows unbounded preceding) esperado
        from kardex_movimientos m) k where k.saldo is distinct from k.esperado) then
        raise exception 'La copia contiene saldos de Kardex inconsistentes';
    end if;
    for v_trigger in select * from jsonb_to_recordset(v_triggers) as x(tabla text,nombre text,estado text) loop
        execute format('alter table public.%I %s trigger %I',v_trigger.tabla,
            case v_trigger.estado when 'D' then 'disable' when 'R' then 'enable replica'
            when 'A' then 'enable always' else 'enable' end,v_trigger.nombre);
    end loop;
    if v_preventivo.id is not null then
        insert into log_auditoria select (v_preventivo).* on conflict (id) do nothing;
    end if;
    insert into log_auditoria(usuario,accion,tabla,registro_id,detalle)
    values(v_job.actor,'RESTORE','sistema',p_job::text,
        format('Restauración completa: %s registros y %s archivos. Se conservaron las cuentas de Supabase Auth.',
            v_total,jsonb_array_length(p_archivos)));
    update sgde_backup_jobs set estado='completado' where id=p_job;
    return jsonb_build_object('registros',v_total,'archivos',jsonb_array_length(p_archivos));
end;
$$;
revoke all on function public.sgde_backup_snapshot() from public, anon, authenticated;
revoke all on function public.sgde_backup_restore(uuid,jsonb,jsonb,jsonb) from public, anon, authenticated;
grant execute on function public.sgde_backup_snapshot() to service_role;
grant execute on function public.sgde_backup_restore(uuid,jsonb,jsonb,jsonb) to service_role;


create or replace function public.sgde_backup_audit(p_revision text,p_actor text,p_receipt uuid)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare v_snapshot jsonb;
begin
    lock table usuarios, productos, recepciones, recepcion_detalle, kardex_movimientos,
        documentos, log_auditoria, repositorios, carpetas, archivos_repositorio in share row exclusive mode;
    v_snapshot := sgde_backup_snapshot();
    if v_snapshot->>'revision' <> p_revision then
        raise exception 'Hubo cambios durante la copia; vuelve a descargarla';
    end if;
    insert into log_auditoria(usuario,accion,tabla,registro_id,detalle)
    values(p_actor,'BACKUP','sistema',p_receipt::text,'Copia completa ZIP generada');
    return sgde_backup_snapshot()->>'revision';
end;
$$;
revoke all on function public.sgde_backup_audit(text,text,uuid) from public,anon,authenticated;
grant execute on function public.sgde_backup_audit(text,text,uuid) to service_role;

create or replace function public.sgde_backup_start(p_id uuid,p_actor text,p_actor_id uuid,
    p_token_hash text,p_revision text,p_receipt uuid,p_schema jsonb,p_users jsonb)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
declare v_snapshot jsonb;
begin
    v_snapshot := sgde_backup_snapshot();
    if v_snapshot->>'revision' is distinct from p_revision or not exists (
        select 1 from log_auditoria where usuario=p_actor and accion='BACKUP' and tabla='sistema'
        and registro_id=p_receipt::text and detalle='Copia completa ZIP generada'
    ) then raise exception 'El respaldo preventivo falta o el estado cambió después de guardarlo'; end if;
    if v_snapshot->'esquema' is distinct from p_schema then
        raise exception 'La copia pertenece a otra versión de la base de datos';
    end if;
    if jsonb_typeof(p_users) is distinct from 'array' or not sgde_backup_check_auth(p_users,p_actor_id) then
        raise exception 'Faltan cuentas de Supabase Auth o la copia no conserva al administrador activo';
    end if;
    insert into sgde_backup_jobs(id,actor,actor_id,revision,data_revision,token_hash,backup_receipt)
    values(p_id,p_actor,p_actor_id,p_revision,v_snapshot->>'data_revision',p_token_hash,p_receipt);
end;
$$;
revoke all on function public.sgde_backup_start(uuid,text,uuid,text,text,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.sgde_backup_start(uuid,text,uuid,text,text,uuid,jsonb,jsonb) to service_role;

create or replace function public.sgde_backup_storage_metadata(p_bucket text,p_path text)
returns jsonb language sql security definer set search_path = public, pg_temp as $$
    select jsonb_build_object('metadata',o.metadata,'user_metadata',to_jsonb(o)->'user_metadata')
    from storage.objects o where o.bucket_id=p_bucket and o.name=p_path and to_jsonb(o)->>'archived_at' is null
$$;
create or replace function public.sgde_backup_aborted(p_job uuid,p_actor text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
    update sgde_backup_jobs set estado='revertido' where id=p_job and estado='revirtiendo'
        and not exists(select 1 from sgde_backup_files where job_id=p_job);
    if not found then raise exception 'La reversión sigue pendiente'; end if;
    insert into log_auditoria(usuario,accion,tabla,registro_id,detalle)
    values(p_actor,'RESTORE','sistema',p_job::text,'Restauración revertida');
end;
$$;
revoke all on function public.sgde_backup_storage_metadata(text,text),public.sgde_backup_aborted(uuid,text)
    from public,anon,authenticated;
grant execute on function public.sgde_backup_storage_metadata(text,text),public.sgde_backup_aborted(uuid,text)
    to service_role;

-- El rol de servicio utiliza el diario. Los clientes de la aplicación no pueden
-- escribir sobre los objetos en preparación ni acceder a las copias temporales.
create or replace function public.sgde_backup_write_allowed()
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
    select not exists(select 1 from sgde_backup_jobs where data_revision is not null
        and estado in ('preparando','revirtiendo'))
$$;
revoke all on function public.sgde_backup_write_allowed() from public;
grant execute on function public.sgde_backup_write_allowed() to anon,authenticated,service_role;
drop policy if exists sgde_backup_internal on storage.objects;
create policy sgde_backup_internal on storage.objects as restrictive for all to anon,authenticated
    using (bucket_id not in ('repositorios','documentos') or name not like 'sgde-backup-interno/%')
    with check (bucket_id not in ('repositorios','documentos') or name not like 'sgde-backup-interno/%');
drop policy if exists sgde_backup_storage_read on storage.objects;
create policy sgde_backup_storage_read on storage.objects as restrictive for select to anon,authenticated
    using (bucket_id not in ('repositorios','documentos') or (select public.sgde_backup_write_allowed()));
do $$
declare t text; op text;
begin
    foreach t in array array['usuarios','productos','recepciones','recepcion_detalle','kardex_movimientos',
        'documentos','log_auditoria','repositorios','carpetas','archivos_repositorio'] loop
        foreach op in array array['insert','update','delete'] loop
            execute format('drop policy if exists sgde_backup_%s on public.%I',op,t);
            execute format('create policy sgde_backup_%s on public.%I as restrictive for %s to anon,authenticated %s',
                op,t,op,
                case when op='insert' then 'with check ((select public.sgde_backup_write_allowed()))'
                     when op='delete' then 'using ((select public.sgde_backup_write_allowed()))'
                     else 'using ((select public.sgde_backup_write_allowed())) with check ((select public.sgde_backup_write_allowed()))' end);
        end loop;
    end loop;
    foreach op in array array['insert','update','delete'] loop
        execute format('drop policy if exists sgde_backup_%s on storage.objects',op);
        execute format('create policy sgde_backup_%s on storage.objects as restrictive for %s to anon,authenticated %s',
            op,op,
            case when op='insert' then 'with check (bucket_id not in (''repositorios'',''documentos'') or (select public.sgde_backup_write_allowed()))'
                 when op='delete' then 'using (bucket_id not in (''repositorios'',''documentos'') or (select public.sgde_backup_write_allowed()))'
                 else 'using (bucket_id not in (''repositorios'',''documentos'') or (select public.sgde_backup_write_allowed())) with check (bucket_id not in (''repositorios'',''documentos'') or (select public.sgde_backup_write_allowed()))' end);
    end loop;
end
$$;
