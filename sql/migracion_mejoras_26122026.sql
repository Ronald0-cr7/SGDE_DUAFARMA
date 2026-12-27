-- Aplicar después de migracion_kardex_por_lote.sql y migracion_seguridad_auth.sql
begin;
set local search_path = public;
update documentos set categoria='MAN' where categoria='MOF';

create or replace function registrar_recepcion_completa(p_cabecera jsonb, p_detalles jsonb)
returns uuid
language plpgsql
as $$
declare
    v_recepcion_id uuid;
    v_detalle jsonb;
    v_producto productos%rowtype;
begin
    if jsonb_array_length(coalesce(p_detalles, '[]'::jsonb)) = 0 then
        raise exception 'El acta debe contener al menos un producto';
    end if;

    insert into recepciones (
        fecha, guia_numero, proveedor, tipo_ingreso, usuario_registro,
        transportista_nombre, entrega_inicio, entrega_termino,
        recibido_por, recepcion_inicio, recepcion_termino, director_tecnico
    ) values (
        coalesce(nullif(p_cabecera->>'fecha', '')::date, current_date),
        nullif(p_cabecera->>'guia_numero', ''),
        nullif(p_cabecera->>'proveedor', ''),
        nullif(p_cabecera->>'tipo_ingreso', ''),
        p_cabecera->>'usuario_registro',
        nullif(p_cabecera->>'transportista_nombre', ''),
        nullif(p_cabecera->>'entrega_inicio', '')::timestamptz,
        nullif(p_cabecera->>'entrega_termino', '')::timestamptz,
        nullif(p_cabecera->>'recibido_por', ''),
        nullif(p_cabecera->>'recepcion_inicio', '')::timestamptz,
        nullif(p_cabecera->>'recepcion_termino', '')::timestamptz,
        nullif(p_cabecera->>'director_tecnico', '')
    ) returning id into v_recepcion_id;

    for v_detalle in select value from jsonb_array_elements(p_detalles)
    loop
        select * into strict v_producto
        from productos
        where id = (v_detalle->>'producto_id')::uuid;

        if coalesce((v_detalle->>'cant_recibida')::numeric, 0) <= 0 then
            raise exception 'La cantidad recibida debe ser mayor que cero';
        end if;

        insert into recepcion_detalle (
            recepcion_id, producto_id, lote, fecha_venc,
            cant_solicitada, cant_recibida, estado_embalaje, producto_snapshot
        ) values (
            v_recepcion_id,
            v_producto.id,
            nullif(v_detalle->>'lote', ''),
            nullif(v_detalle->>'fecha_venc', '')::date,
            coalesce((v_detalle->>'cant_solicitada')::numeric, 0),
            (v_detalle->>'cant_recibida')::numeric,
            coalesce(nullif(v_detalle->>'estado_embalaje', ''), 'CONFORME'),
            jsonb_build_object(
                'codigo', v_producto.codigo,
                'nombre', v_producto.nombre,
                'presentacion', v_producto.presentacion,
                'concentracion_forma', v_producto.concentracion_forma,
                'fabricante', coalesce(v_detalle->>'fabricante', v_producto.fabricante),
                'procedencia', coalesce(v_detalle->>'procedencia', v_producto.procedencia),
                'reg_sanitario', v_producto.reg_sanitario,
                'condicion_almacen', v_producto.condicion_almacen,
                'dam', v_producto.dam
            )
        );

        insert into kardex_movimientos (
            recepcion_id, producto_id, fecha, guia_numero, proveedor_cliente,
            lote, fecha_venc, ingreso, salida, realizado_por, verificado_por, observaciones
        ) values (
            v_recepcion_id,
            v_producto.id,
            coalesce(nullif(p_cabecera->>'fecha', '')::date, current_date),
            nullif(p_cabecera->>'guia_numero', ''),
            nullif(p_cabecera->>'proveedor', ''),
            nullif(v_detalle->>'lote', ''),
            nullif(v_detalle->>'fecha_venc', '')::date,
            (v_detalle->>'cant_recibida')::numeric,
            0,
            nullif(p_cabecera->>'recibido_por', ''),
            nullif(p_cabecera->>'director_tecnico', ''),
            coalesce(nullif(v_detalle->>'estado_embalaje', ''), 'CONFORME')
        );
    end loop;

    return v_recepcion_id;
end;
$$;

create or replace function actualizar_acta_completa(p_recepcion_id uuid, p_cabecera jsonb, p_detalles jsonb)
returns void language plpgsql as $$
declare v_detalle jsonb; v_producto productos%rowtype; v_id uuid; v_productos uuid[];
begin
    if jsonb_array_length(coalesce(p_detalles, '[]'::jsonb)) = 0 then
        raise exception 'El acta debe contener al menos un producto';
    end if;
    perform 1 from recepciones where id = p_recepcion_id for update;
    if not found then raise exception 'El acta ya no existe'; end if;
    perform set_config('sgde.edicion_acta', 'on', true);
    select array_agg(distinct producto_id) into v_productos from (
        select producto_id from kardex_movimientos where recepcion_id = p_recepcion_id
        union select producto_id from recepcion_detalle where recepcion_id = p_recepcion_id
    ) afectados where producto_id is not null;
    delete from kardex_movimientos where recepcion_id = p_recepcion_id;
    delete from recepcion_detalle where recepcion_id = p_recepcion_id;
    update recepciones set
        fecha = (p_cabecera->>'fecha')::date,
        guia_numero = nullif(p_cabecera->>'guia_numero', ''),
        proveedor = nullif(p_cabecera->>'proveedor', ''),
        tipo_ingreso = nullif(p_cabecera->>'tipo_ingreso', ''),
        transportista_nombre = nullif(p_cabecera->>'transportista_nombre', ''),
        entrega_inicio = nullif(p_cabecera->>'entrega_inicio', '')::timestamptz,
        entrega_termino = nullif(p_cabecera->>'entrega_termino', '')::timestamptz,
        recibido_por = nullif(p_cabecera->>'recibido_por', ''),
        recepcion_inicio = nullif(p_cabecera->>'recepcion_inicio', '')::timestamptz,
        recepcion_termino = nullif(p_cabecera->>'recepcion_termino', '')::timestamptz,
        director_tecnico = nullif(p_cabecera->>'director_tecnico', '')
    where id = p_recepcion_id;
    for v_detalle in select value from jsonb_array_elements(p_detalles) loop
        select * into strict v_producto from productos
        where id = (v_detalle->>'producto_id')::uuid for update;
        if coalesce((v_detalle->>'cant_recibida')::numeric, 0) <= 0 then
            raise exception 'La cantidad recibida debe ser mayor que cero';
        end if;
        if v_productos is null or not v_producto.id = any(v_productos) then
            v_productos := array_append(v_productos, v_producto.id);
        end if;
        insert into recepcion_detalle (recepcion_id, producto_id, lote, fecha_venc,
            cant_solicitada, cant_recibida, estado_embalaje, producto_snapshot)
        values (p_recepcion_id, v_producto.id, nullif(v_detalle->>'lote', ''),
            nullif(v_detalle->>'fecha_venc', '')::date,
            coalesce((v_detalle->>'cant_solicitada')::numeric, 0),
            (v_detalle->>'cant_recibida')::numeric,
            coalesce(nullif(v_detalle->>'estado_embalaje', ''), 'CONFORME'),
            jsonb_build_object('codigo', v_producto.codigo, 'nombre', v_producto.nombre,
                'presentacion', v_producto.presentacion, 'concentracion_forma', v_producto.concentracion_forma,
                'fabricante', coalesce(v_detalle->>'fabricante', v_producto.fabricante), 'procedencia', coalesce(v_detalle->>'procedencia', v_producto.procedencia),
                'reg_sanitario', v_producto.reg_sanitario, 'condicion_almacen', v_producto.condicion_almacen,
                'dam', v_producto.dam));
        insert into kardex_movimientos (recepcion_id, producto_id, fecha, guia_numero,
            proveedor_cliente, lote, fecha_venc, ingreso, salida, realizado_por,
            verificado_por, observaciones)
        values (p_recepcion_id, v_producto.id, (p_cabecera->>'fecha')::date,
            nullif(p_cabecera->>'guia_numero', ''), nullif(p_cabecera->>'proveedor', ''),
            nullif(v_detalle->>'lote', ''), nullif(v_detalle->>'fecha_venc', '')::date,
            (v_detalle->>'cant_recibida')::numeric, 0,
            nullif(p_cabecera->>'recibido_por', ''), nullif(p_cabecera->>'director_tecnico', ''),
            coalesce(nullif(v_detalle->>'estado_embalaje', ''), 'CONFORME'));
    end loop;
    foreach v_id in array coalesce(v_productos, '{}'::uuid[]) loop
        perform fn_recalcular_kardex_producto(v_id);
        perform fn_sincronizar_catalogo_acta(v_id);
        if (select stock from productos where id = v_id) < 0 then
            raise exception 'La edición dejaría stock negativo para un producto';
        end if;
    end loop;
end;
$$;


create or replace function public.fn_validar_edicion_kardex()
returns trigger language plpgsql set search_path = public as $$
declare
    v_eliminar_lote boolean := tg_op = 'DELETE' and
        current_setting('sgde.eliminar_lote',true) = old.kardex_lote_id;
    v_edicion_acta boolean := current_setting('sgde.edicion_acta',true) = 'on';
    v_eliminar_acta boolean := tg_op = 'DELETE' and current_setting('sgde.eliminar_kardex',true)
        = old.recepcion_id::text || ':' || old.producto_id::text;
begin
    if old.ingreso > 0 and current_setting('sgde.corregir_ingreso',true) = old.id::text then
        if tg_op='DELETE' then return old; end if;
        if new.ingreso>0 and coalesce(new.salida,0)=0 then return new; end if;
        raise exception 'Cantidad de ingreso inválida';
    end if;
    if v_eliminar_lote or v_edicion_acta or v_eliminar_acta then
        if exists (select 1 from kardex_movimientos where salida > 0 and
            (kardex_lote_id = old.kardex_lote_id or (v_edicion_acta and recepcion_id = old.recepcion_id))) then
            raise exception 'El Kardex tiene salidas registradas: no se puede reconstruir ni eliminar su ingreso';
        end if;
        if tg_op = 'DELETE' then return old; end if;
    end if;
    if old.recepcion_id is not null and old.ingreso > 0 then
        raise exception 'El ingreso pertenece a un acta: edítalo desde Recepción';
    end if;
    if tg_op = 'UPDATE' then
        if new.producto_id is distinct from old.producto_id or new.lote is distinct from old.lote
            or new.fecha_venc is distinct from old.fecha_venc then
            raise exception 'No se puede cambiar el producto, el lote ni el vencimiento de un movimiento';
        end if;
        if old.salida>0 and current_setting('sgde.reasignar_salida_acta',true)=old.id::text
           and new.kardex_lote_id is not distinct from old.kardex_lote_id
           and new.kardex_identidad is not distinct from old.kardex_identidad
           and exists(select 1 from kardex_movimientos k where k.recepcion_id=new.recepcion_id
               and k.kardex_lote_id=old.kardex_lote_id and k.ingreso>0) then
            return new;
        elsif old.recepcion_id is null and new.recepcion_id is not null
           and current_setting('sgde.asignar_salida',true) = 'on' then
            select k.kardex_identidad, k.kardex_lote_id into new.kardex_identidad, new.kardex_lote_id
            from kardex_movimientos k where k.recepcion_id = new.recepcion_id and k.producto_id = new.producto_id
                and k.ingreso > 0 and k.lote is not distinct from new.lote and k.fecha_venc is not distinct from new.fecha_venc
            order by k.created_at,k.id limit 1;
            if new.kardex_lote_id is null then raise exception 'El lote no pertenece al acta seleccionada'; end if;
        elsif new.recepcion_id is distinct from old.recepcion_id or new.kardex_lote_id is distinct from old.kardex_lote_id
            or new.kardex_identidad is distinct from old.kardex_identidad then
            raise exception 'No se puede cambiar el Kardex de un movimiento';
        end if;
        if old.salida>0 and new.salida>old.salida and exists (
            select 1 from kardex_movimientos k where k.kardex_lote_id=old.kardex_lote_id
            and (k.created_at,k.id)>=(old.created_at,old.id) and k.saldo<new.salida-old.salida
        ) then
            raise exception 'La salida dejaría saldo negativo en el historial del lote';
        end if;
        if old.salida > 0 and (coalesce(new.ingreso,0) <> 0 or coalesce(new.salida,0) <= 0) then
            raise exception 'Una salida debe conservar ingreso cero y cantidad positiva';
        end if;
    end if;
    return case when tg_op = 'DELETE' then old else new end;
end;
$$;

-- Una misma validación para editar o eliminar un ingreso y su detalle de acta.
create or replace function public.corregir_ingreso_kardex(p_id uuid, p_cantidad numeric, p_acta uuid, p_nueva numeric)
returns void language plpgsql security invoker set search_path = public as $$
declare
    m kardex_movimientos%rowtype;
    d recepcion_detalle%rowtype;
    usuario_actual text;
begin
    select username into strict usuario_actual from usuarios
    where auth_user_id=auth.uid() and activo and rol in ('admin','asistente');

    perform 1 from recepciones where id=p_acta for update;
    select * into strict m from kardex_movimientos where id=p_id for update;
    if m.recepcion_id is distinct from p_acta or m.ingreso is distinct from p_cantidad
        or coalesce(m.ingreso,0)<=0 or coalesce(m.salida,0)<>0 then
        raise exception 'El ingreso cambió. Actualiza el Kardex.';
    end if;
    perform 1 from productos where id=m.producto_id for update;
    if not found then raise exception 'Producto no disponible'; end if;
    -- Una salida pendiente solo afecta a los lotes que puedan corresponderle.
    if (p_nueva is null or p_nueva<m.ingreso) and exists (
        select 1 from kardex_movimientos k
        where k.producto_id=m.producto_id and k.salida>0 and k.recepcion_id is null
          and (nullif(btrim(k.lote),'') is null or nullif(btrim(m.lote),'') is null
               or upper(btrim(k.lote))=upper(btrim(m.lote)))
          and (k.fecha_venc is null or m.fecha_venc is null or k.fecha_venc=m.fecha_venc)
    ) then
        raise exception 'Hay una salida sin acta que podría corresponder al lote %. Asígnala antes de reducir el ingreso.',coalesce(m.lote,'sin identificar');
    end if;
    if p_nueva is null and p_acta is not null
       and exists(select 1 from kardex_movimientos where recepcion_id=p_acta
                  and kardex_lote_id=m.kardex_lote_id and salida>0)
       and not exists(select 1 from kardex_movimientos where recepcion_id=p_acta
                      and kardex_lote_id=m.kardex_lote_id and ingreso>0 and id<>m.id) then
        raise exception 'La guía % tiene salidas vinculadas al lote %. No se puede quitar su último ingreso.',m.guia_numero,m.lote;
    end if;
    if p_acta is not null then
        begin
            select * into strict d from recepcion_detalle
            where recepcion_id=p_acta and producto_id=m.producto_id and cant_recibida=m.ingreso
                and lote is not distinct from m.lote and fecha_venc is not distinct from m.fecha_venc
                and fn_clave_kardex_lote(fn_identidad_kardex_lote(
                    recepcion_id,producto_id,lote,fecha_venc,producto_snapshot))=m.kardex_lote_id
            for update;
        exception when no_data_found or too_many_rows then
            raise exception 'No se identifica una línea única. Revisa el acta en Recepción.';
        end;
    end if;
    perform set_config('sgde.corregir_ingreso',m.id::text,true);
    if p_nueva is null then
        delete from kardex_movimientos where id=m.id;
        if not found then raise exception 'No se pudo eliminar el ingreso'; end if;
        if p_acta is not null then
            delete from recepcion_detalle where id=d.id;
            if not found then raise exception 'No se pudo actualizar el acta'; end if;
            delete from recepciones where id=p_acta
                and not exists(select 1 from recepcion_detalle where recepcion_id=p_acta)
                and not exists(select 1 from kardex_movimientos where recepcion_id=p_acta);
            perform fn_sincronizar_catalogo_acta(m.producto_id);
        end if;
    else
        if p_nueva<=0 or p_nueva<>trunc(p_nueva) or p_nueva>9007199254740991 then
            raise exception 'El ingreso debe ser un entero positivo';
        end if;
        if p_acta is not null then
            update recepcion_detalle set cant_recibida=p_nueva where id=d.id;
            if not found then raise exception 'No se pudo actualizar el acta'; end if;
        end if;
        update kardex_movimientos set ingreso=p_nueva where id=m.id;
        if not found then raise exception 'No se pudo actualizar el ingreso'; end if;
    end if;
    perform set_config('sgde.corregir_ingreso','',true);
    perform fn_recalcular_kardex_producto(m.producto_id);
    if (select stock from productos where id=m.producto_id)<0 then
        raise exception 'El cambio dejaría el stock total del producto en negativo';
    end if;
    if exists(select 1 from kardex_movimientos where kardex_lote_id=m.kardex_lote_id and saldo<0) then
        raise exception 'El cambio dejaría un saldo negativo en el historial del lote';
    end if;
    insert into log_auditoria(usuario,accion,tabla,registro_id,detalle)
    values(usuario_actual,case when p_nueva is null then 'DELETE' else 'UPDATE' end,'kardex_movimientos',m.id::text,
        jsonb_build_object('nueva_cantidad',p_nueva,'ingreso',to_jsonb(m),'detalle',to_jsonb(d))::text);
end;
$$;
revoke all on function public.corregir_ingreso_kardex(uuid,numeric,uuid,numeric) from public;
grant execute on function public.corregir_ingreso_kardex(uuid,numeric,uuid,numeric) to authenticated;

create or replace function public.eliminar_ingreso_kardex(p_id uuid, p_cantidad numeric, p_acta uuid)
returns void language sql security invoker set search_path = public as $$
    select public.corregir_ingreso_kardex(p_id,p_cantidad,p_acta,null);
$$;
revoke all on function public.eliminar_ingreso_kardex(uuid,numeric,uuid) from public;
grant execute on function public.eliminar_ingreso_kardex(uuid,numeric,uuid) to authenticated;
-- Eliminar únicamente los ingresos del acta. Conservar el historial de salidas.
create or replace function public.eliminar_acta_completa(p_recepcion_id uuid)
returns void language plpgsql security invoker set search_path = public as $$
declare
    usuario_actual text;
    guia text;
    mov kardex_movimientos%rowtype;
    destino uuid;
    producto uuid;
    afectados uuid[];
    faltante record;
begin
    select username into strict usuario_actual from usuarios
    where auth_user_id=auth.uid() and activo and rol in ('admin','asistente');
    select guia_numero into guia from recepciones where id=p_recepcion_id for update;
    if not found then raise exception 'El acta ya no existe'; end if;
    select array_agg(distinct producto_id) into afectados from (
        select producto_id from kardex_movimientos where recepcion_id=p_recepcion_id
        union select producto_id from recepcion_detalle where recepcion_id=p_recepcion_id
    ) productos_acta where producto_id is not null;
    perform 1 from productos where id=any(afectados) order by id for update;
    perform 1 from kardex_movimientos where producto_id=any(afectados) order by id for update;

    if exists(select 1 from kardex_movimientos i join kardex_movimientos s
        on s.producto_id=i.producto_id and s.recepcion_id is null and s.salida>0
        and (nullif(btrim(s.lote),'') is null or nullif(btrim(i.lote),'') is null
             or upper(btrim(s.lote))=upper(btrim(i.lote)))
        and (s.fecha_venc is null or i.fecha_venc is null or s.fecha_venc=i.fecha_venc)
        where i.recepcion_id=p_recepcion_id and i.ingreso>0) then
        raise exception 'Hay salidas sin acta que podrían corresponder a la guía %. Asígnalas en Kardex antes de eliminar.',guia;
    end if;

    -- Simular el saldo después de retirar todos los ingresos, incluso en actas multiproducto.
    select * into faltante from (
        select k.lote,k.fecha,coalesce(k.num_doc,k.guia_numero,k.id::text) documento,
            sum(case when k.recepcion_id=p_recepcion_id then 0 else coalesce(k.ingreso,0) end
                -coalesce(k.salida,0)) over(partition by k.kardex_lote_id order by k.created_at,k.id) disponible
        from kardex_movimientos k where k.kardex_lote_id in (
            select kardex_lote_id from kardex_movimientos where recepcion_id=p_recepcion_id)
    ) saldos where disponible<0 order by fecha limit 1;
    if found then
        raise exception 'Al quitar la guía % faltarían % unidades en el lote % para la salida % del %.',
            guia,-faltante.disponible,faltante.lote,faltante.documento,faltante.fecha;
    end if;

    for mov in select * from kardex_movimientos where recepcion_id=p_recepcion_id and salida>0 loop
        select k.recepcion_id into destino from kardex_movimientos k
        where k.recepcion_id<>p_recepcion_id and k.producto_id=mov.producto_id
            and k.kardex_lote_id=mov.kardex_lote_id and k.ingreso>0
            and (k.created_at,k.id)<(mov.created_at,mov.id)
        order by k.created_at,k.id limit 1;
        if destino is null then
            raise exception 'La salida % del lote % quedaría sin un ingreso anterior que la respalde.',
                coalesce(mov.num_doc,mov.guia_numero,mov.id::text),mov.lote;
        end if;
        perform set_config('sgde.reasignar_salida_acta',mov.id::text,true);
        update kardex_movimientos set recepcion_id=destino where id=mov.id;
        perform set_config('sgde.reasignar_salida_acta','',true);
        insert into log_auditoria(usuario,accion,tabla,registro_id,detalle)
        values(usuario_actual,'UPDATE','kardex_movimientos',mov.id::text,
            format('Salida conservada al eliminar guía %s. Acta anterior %s, nueva %s',guia,p_recepcion_id,destino));
    end loop;
    for mov in select * from kardex_movimientos where recepcion_id=p_recepcion_id and ingreso>0 loop
        perform set_config('sgde.corregir_ingreso',mov.id::text,true);
        delete from kardex_movimientos where id=mov.id;
    end loop;
    perform set_config('sgde.corregir_ingreso','',true);
    if exists(select 1 from kardex_movimientos where recepcion_id=p_recepcion_id) then
        raise exception 'Quedan movimientos sin resolver en la guía %',guia;
    end if;
    delete from recepcion_detalle where recepcion_id=p_recepcion_id;
    delete from recepciones where id=p_recepcion_id;
    if not found then raise exception 'No se pudo eliminar la guía %',guia; end if;
    foreach producto in array coalesce(afectados,'{}'::uuid[]) loop
        perform fn_recalcular_kardex_producto(producto);
        perform fn_sincronizar_catalogo_acta(producto);
        if (select stock from productos where id=producto)<0 then
            raise exception 'La guía % dejaría el stock del producto en negativo',guia;
        end if;
    end loop;
    insert into log_auditoria(usuario,accion,tabla,registro_id,detalle)
    values(usuario_actual,'DELETE','recepciones',p_recepcion_id::text,
        format('Acta %s eliminada. Se conservaron las salidas y se recalculó el stock.',guia));
end;
$$;
revoke all on function public.eliminar_acta_completa(uuid) from public;
grant execute on function public.eliminar_acta_completa(uuid) to authenticated;
commit;
