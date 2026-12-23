-- Agrega la fecha de inicio de vigencia sin modificar los documentos existentes.
begin;

alter table public.documentos
    add column if not exists fecha_vigencia_desde date;

do $$
begin
    if not exists (
        select 1
        from pg_constraint
        where conname = 'documentos_vigencia_rango_check'
          and conrelid = 'public.documentos'::regclass
    ) then
        alter table public.documentos
            add constraint documentos_vigencia_rango_check
            check (
                fecha_vigencia_desde is null
                or fecha_vigencia is null
                or fecha_vigencia_desde <= fecha_vigencia
            );
    end if;
end;
$$;

notify pgrst, 'reload schema';
commit;
