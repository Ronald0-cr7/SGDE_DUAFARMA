begin;
alter table public.recepciones add column if not exists codigo_recepcion text;
-- Desactivar la version anterior antes de retirar los codigos fuera del periodo.
drop trigger if exists codigo_acta on public.recepciones;
alter table public.recepciones alter column codigo_recepcion drop not null;
update public.recepciones set codigo_recepcion = null
where (created_at is null or created_at < timestamptz '2026-12-23 00:00:00-05')
  and codigo_recepcion is not null;

-- Conservar los codigos ya asignados desde el corte, incluidos los editados.
with orden as (
    select id, to_char(fecha,'MM') mes,
           coalesce(max(split_part(codigo_recepcion,' - ',2)::bigint) over (partition by date_trunc('month',fecha::timestamp)),0)
           + count(*) filter (where codigo_recepcion is null) over
             (partition by date_trunc('month',fecha::timestamp) order by created_at,id) n
    from public.recepciones
    where created_at >= timestamptz '2026-12-23 00:00:00-05'
)
update public.recepciones r
set codigo_recepcion = mes || ' - ' || case when n < 10 then '0' else '' end || n
from orden where r.id=orden.id and r.codigo_recepcion is null;

create unique index if not exists recepcion_codigo_anual
on public.recepciones ((extract(year from fecha)), codigo_recepcion);

create or replace function public.asignar_codigo_recepcion()
returns trigger language plpgsql set search_path = public as $$
declare
    mes text := to_char(new.fecha,'MM');
    inicio date := date_trunc('month',new.fecha::timestamp)::date;
    n bigint;
begin
    if new.created_at is null or new.created_at < timestamptz '2026-12-23 00:00:00-05' then
        new.codigo_recepcion := null;
        return new;
    end if;
    if tg_op='UPDATE' and new.codigo_recepcion=old.codigo_recepcion
       and date_trunc('month',old.fecha::timestamp) <> inicio then
        new.codigo_recepcion := null;
    end if;
    if nullif(trim(new.codigo_recepcion),'') is null then
        perform pg_advisory_xact_lock(7214, inicio - date '2000-01-01');
        select coalesce(max(split_part(codigo_recepcion,' - ',2)::bigint),0)+1 into n
        from public.recepciones where fecha >= inicio and fecha < inicio + interval '1 month';
        new.codigo_recepcion := mes || ' - ' || case when n < 10 then '0' else '' end || n;
    end if;
    if new.codigo_recepcion !~ ('^' || mes || ' - (0[1-9]|[1-9][0-9]{1,8})$') then
        raise exception 'Codigo de recepcion invalido para el mes %', mes;
    end if;
    return new;
end;
$$;
create trigger codigo_acta before insert or update of fecha,codigo_recepcion,created_at on public.recepciones
for each row execute function public.asignar_codigo_recepcion();

-- Mantener la operacion de Kardex y el codigo en la misma transaccion.
create or replace function public.guardar_acta_con_codigo(p_recepcion_id uuid,p_cabecera jsonb,p_detalles jsonb)
returns uuid language plpgsql security invoker set search_path = public as $$
declare
    destino uuid := p_recepcion_id;
    codigo text := nullif(trim(p_cabecera->>'codigo_recepcion'),'');
begin
    if destino is null then
        destino := public.registrar_recepcion_completa(p_cabecera,p_detalles);
    else
        perform public.actualizar_acta_completa(destino,p_cabecera,p_detalles);
    end if;
    if codigo is not null then
        update public.recepciones set codigo_recepcion=codigo where id=destino;
        if not found then raise exception 'No se pudo guardar el codigo'; end if;
    end if;
    return destino;
end;
$$;
revoke execute on function public.guardar_acta_con_codigo(uuid,jsonb,jsonb) from public;
grant execute on function public.guardar_acta_con_codigo(uuid,jsonb,jsonb) to authenticated;
commit;
