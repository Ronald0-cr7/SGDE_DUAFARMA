let PRODUCTOS_CACHE = [];
let KARDEX_ACTUAL = [];
let LOTES_SALIDA = [];
let CARGA_LOTES = 0;
let GUARDANDO_SALIDA = false;
let SOLICITUD_SALIDA = null;
let SALIDAS_PENDIENTES = [];
let FILTRO_KARDEX = { desde:'', hasta:'', texto:'' };
let ELIMINANDO_KARDEX = false;

function normalizarBusquedaKardex(valor) {
    return String(valor ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]/g,'');
}

let versionFiltro = 0;
async function buscarSalidasKardex({desde,hasta,texto}) {
    const lotes = new Map();
    if (!desde && !hasta && !texto) return lotes;
    for (let inicio=0;;inicio+=500) {
        const {data,error} = await supabaseClient.from('kardex_movimientos')
            .select('kardex_lote_id,fecha,fecha_doc,guia_numero,num_doc')
            .gt('salida',0).order('id').range(inicio,inicio+499);
        if (error) throw error;
        for (const m of data) {
            if (![m.fecha,m.fecha_doc].some(f=>f && (!desde || f>=desde) && (!hasta || f<=hasta))) continue;
            const coincide = [m.guia_numero,m.num_doc].some(v=>normalizarBusquedaKardex(v).includes(texto));
            lotes.set(m.kardex_lote_id, coincide || lotes.get(m.kardex_lote_id) || false);
        }
        if (data.length<500) return lotes;
    }
}

function kardexVisibles() {
    const { desde, hasta, texto, salidas } = FILTRO_KARDEX;
    return PRODUCTOS_CACHE.filter(k => {
        const coincideProducto = [k.nombre, k.codigo, k.lote].some(valor => normalizarBusquedaKardex(valor).includes(texto));
        if (salidas?.has(k.id) && (coincideProducto || salidas.get(k.id))) return true;
        return k.actas.some(acta => (!desde || acta.fecha >= desde) && (!hasta || acta.fecha <= hasta)
            && (coincideProducto || [acta.guia, acta.id].some(valor => normalizarBusquedaKardex(valor).includes(texto))));
    });
}

async function aplicarFiltroFechas(e) {
    e?.preventDefault();
    const desde=document.getElementById('kx-desde').value;
    const hasta=document.getElementById('kx-hasta').value;
    if(desde && hasta && desde>hasta) return alert('La fecha desde no puede ser posterior a la fecha hasta.');
    const filtro={desde,hasta,texto:normalizarBusquedaKardex(document.getElementById('kx-buscar').value)};
    const version=++versionFiltro;
    try { filtro.salidas=await buscarSalidasKardex(filtro); }
    catch(error) { if (version===versionFiltro) manejarErrorSupabase(error); return; }
    if (version!==versionFiltro) return;
    FILTRO_KARDEX=filtro;
    await renderSeleccionKardex();
}

async function renderSeleccionKardex() {
    const selector=document.getElementById('kx-producto');
    const anterior=selector.value;
    const visibles=kardexVisibles();
    selector.innerHTML=visibles.map(p=>`<option value="${p.id}">${escaparKardex(etiquetaKardex(p))}</option>`).join('');
    selector.value=visibles.some(k=>k.id===anterior)?anterior:(visibles[0]?.id||'');
    document.getElementById('kx-filtro-estado').textContent=visibles.length
        ? `${visibles.length} Kardex encontrados.` : 'No hay Kardex que coincidan con los filtros.';
    renderListaKardex();
    await cargarKardex();
}

async function eliminarKardexSeleccionado() {
    const sesion=sesionPuedeRegistrarSalida();
    const kardex=PRODUCTOS_CACHE.find(k=>k.id===document.getElementById('kx-producto').value);
    if(!sesion || !kardex || ELIMINANDO_KARDEX) return;
    if(SOLICITUD_SALIDA) return alert('Confirma primero la salida pendiente.');
    if(Number(kardex.salidas_pendientes)>0) return alert('Asigna primero las salidas anteriores de este producto.');
    if(!confirm(`¿Eliminar el Kardex de ${kardex.nombre}, lote ${kardex.lote || 'sin lote'}? Se quitarán sus ingresos de las ${kardex.actas.length} actas vinculadas. Las actas vacías también se eliminarán y se recalculará el stock. Solo se permite si este Kardex no tiene salidas.`)) return;
    ELIMINANDO_KARDEX=true;
    document.getElementById('kx-eliminar').disabled=true;
    try {
        const {error}=await supabaseClient.rpc('eliminar_kardex_lote',{
            p_kardex_id:kardex.id,p_usuario:sesion.usuario
        });
        if(error) throw error;
        try { await refrescarKardex(); }
        catch(error) { alert('El Kardex se eliminó. Recarga la página para actualizar la lista.'); return; }
        const aviso=document.getElementById('kx-resultado');
        aviso.textContent='Kardex eliminado y stock actualizado.';
        aviso.classList.remove('d-none');
    } catch(error) {
        manejarErrorSupabase(error,error.code==='PGRST202'?'Ejecuta sql/migracion_kardex_por_lote.sql en Supabase.':error.message);
    } finally {
        ELIMINANDO_KARDEX=false;
        document.getElementById('kx-eliminar').disabled=!document.getElementById('kx-producto').value;
    }
}

function etiquetaKardex(k) {
    return `${k.codigo} - ${k.nombre} | Lote: ${k.lote || 'Sin lote'} | Vence: ${k.fecha_venc || 'Sin fecha'} | ${k.fabricante || 'Sin fabricante'} | ${k.procedencia || 'Sin procedencia'} | R.S. ${k.reg_sanitario || 'Sin registro'}`;
}

async function leerCatalogoKardex() {
    const filas = [];
    for (let desde=0;;desde+=1000) {
        const {data,error}=await supabaseClient.from('kardex_por_lote').select('*').order('id').range(desde,desde+999);
        if(error) throw error;
        filas.push(...(data || []).map(k=>({...k.producto,...k})));
        if(!data || data.length<1000) break;
    }
    // La vista usa datos hist?ricos para identificar el lote. Solo actualizar la presentaci?n.
    const ids = [...new Set(filas.map(k => k.producto_id).filter(Boolean))];
    const actuales = new Map();
    for (let i = 0; i < ids.length; i += 50) {
        const {data,error} = await supabaseClient.from('productos')
            .select('id,fabricante,procedencia,reg_sanitario').in('id', ids.slice(i,i+50));
        if (error) throw error;
        for (const {id, fabricante, procedencia, reg_sanitario} of data || []) {
            actuales.set(id, {fabricante, procedencia, reg_sanitario});
        }
    }
    return filas.map(k => {
        const p = actuales.get(k.producto_id);
        return p ? {...k, ...p, producto:{...k.producto, ...p}} : k;
    });
}

async function cargarSalidasPendientes() {
    await cargarIngresosAnteriores().catch(error => manejarErrorSupabase(error));
    SALIDAS_PENDIENTES = [];
    for(let desde=0;;desde+=1000) {
        const {data,error}=await supabaseClient.from('kardex_movimientos').select('*')
            .is('recepcion_id',null).gt('salida',0).order('created_at').order('id').range(desde,desde+999);
        if(error) throw error;
        SALIDAS_PENDIENTES.push(...(data||[]));
        if(!data || data.length<1000) break;
    }
    document.getElementById('salidas-pendientes').classList.toggle('d-none',!SALIDAS_PENDIENTES.length);
    document.querySelector('#tabla-salidas-pendientes tbody').innerHTML = SALIDAS_PENDIENTES.map(m=>{
        const actas=PRODUCTOS_CACHE.filter(k=>k.producto_id===m.producto_id
            && (k.lote || '') === (m.lote?.trim() || '') && k.fecha_venc===m.fecha_venc);
        return `<tr><td>${escaparKardex(actas[0]?.nombre || m.producto_id)}</td><td>${escaparKardex(m.fecha)}</td><td>${escaparKardex(m.lote)}</td><td>${escaparKardex(m.proveedor_cliente)}</td><td>${Number(m.salida)}</td>
        <td><select class="form-control" id="asignar-${m.id}"><option value="">Selecciona el acta de origen</option>${actas.flatMap(k=>k.actas.map(acta=>`<option value="${acta.id}">${escaparKardex(acta.guia || acta.id)} · ${escaparKardex(acta.fecha)} · ${escaparKardex(etiquetaKardex(k))}</option>`)).join('')}</select></td>
        <td>${sesionPuedeRegistrarSalida()?`<button type="button" class="btn btn-warning asignar-salida" data-id="${m.id}">Asignar acta</button>`:'Solo lectura'}</td></tr>`;
    }).join('');
}

async function asignarSalidaPendiente(e) {
    const boton=e.target.closest('.asignar-salida');
    const sesion=sesionPuedeRegistrarSalida();
    if(!boton || !sesion) return;
    const acta=document.getElementById(`asignar-${boton.dataset.id}`).value;
    if(!acta) return alert('Selecciona el acta a la que realmente corresponde esta salida.');
    if(!confirm('¿Asignar esta salida anterior al acta seleccionada? Se descontará de su Kardex.')) return;
    boton.disabled=true;
    try {
        const {error}=await supabaseClient.rpc('asignar_salida_acta',{
            p_movimiento_id:boton.dataset.id,p_recepcion_id:acta,p_usuario:sesion.usuario
        });
        if(error) throw error;
        await refrescarKardex();
    } catch(error) { manejarErrorSupabase(error); }
    finally { boton.disabled=false; }
}

// Supabase limita las respuestas: recorrer páginas conserva todo el historial en el Excel.
async function leerMovimientosKardex(kardexId) {
    const kardex = PRODUCTOS_CACHE.find(k => k.id === kardexId);
    if (!kardex) throw new Error('Selecciona un Kardex por lote.');
    const movimientos = [];
    for (let desde = 0; ; desde += 1000) {
        const { data, error } = await supabaseClient.from('kardex_movimientos').select('*')
            .eq('kardex_lote_id', kardex.id).order('created_at', { ascending:true })
            .order('id', { ascending:true }).range(desde, desde + 999);
        if (error) throw error;
        movimientos.push(...(data || []));
        if (!data || data.length < 1000) return window.prepararKardex(movimientos);
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    if (!await window.perfilSGDEListo) return;
    const sel = document.getElementById('kx-producto');
    try { PRODUCTOS_CACHE = await leerCatalogoKardex(); }
    catch (error) { manejarErrorSupabase(error, 'No se pudieron cargar los Kardex por lote. Verifica que se haya ejecutado sql/migracion_kardex_por_lote.sql.'); return; }
    sel.innerHTML = PRODUCTOS_CACHE.map(p => `<option value="${p.id}">${escaparKardex(etiquetaKardex(p))}</option>`).join('');
    renderListaKardex();
    const acta = new URLSearchParams(window.location.search).get('acta');
    const destino = acta && PRODUCTOS_CACHE.find(k=>k.actas.some(a=>a.id===acta));
    if (destino) sel.value=destino.id;
    document.getElementById('kx-ingreso').onclick = () => {
        if (!sesionPuedeRegistrarSalida()) return;
        const k = PRODUCTOS_CACHE.find(item => item.id === sel.value);
        const params = new URLSearchParams();
        if (k) {
            params.set('kardex', k.id);
            params.set('producto', k.producto_id);
            for (const campo of ['lote','fecha_venc','fabricante','procedencia'])
                params.set(campo, k[campo] ?? '');
        }
        location.href = 'recepcion.html?' + params;
    };
    sel.addEventListener('change', cargarKardex);
    document.querySelector('#tabla-lista-kardex tbody').addEventListener('click', descargarKardexDeLista);
    document.querySelector('#tabla-kardex tbody').addEventListener('click', manejarAccionKardex);
    document.getElementById('form-movimiento').addEventListener('submit', guardarMovimientoKardex);
    document.getElementById('kx-registrar-salida').addEventListener('click', abrirSalidaKardex);
    document.getElementById('kx-eliminar').addEventListener('click', eliminarKardexSeleccionado);
    document.getElementById('kx-filtro-fechas').addEventListener('submit', aplicarFiltroFechas);
    document.getElementById('kx-limpiar-fechas').addEventListener('click', async()=>{
        document.getElementById('kx-filtro-fechas').reset();
        await aplicarFiltroFechas();
    });
    document.getElementById('tabla-salidas-pendientes').addEventListener('click', asignarSalidaPendiente);
    document.getElementById('ks-tipo-doc').addEventListener('change', actualizarDocumentoSalida);
    document.getElementById('ks-observacion-opcion').addEventListener('change', actualizarObservacionSalida);
    document.getElementById('ks-lote').addEventListener('change', mostrarLoteSalida);
    document.getElementById('form-salida').addEventListener('submit', guardarSalidaKardex);
    $('#modal-salida').on('hide.bs.modal', e => { if (GUARDANDO_SALIDA) e.preventDefault(); });
    await renderSeleccionKardex();
    await cargarSalidasPendientes();
});

function escaparKardex(texto) {
    return String(texto ?? '').replace(/[&<>'"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;' })[c]);
}

function actasKardex(kardex) {
    return kardex.actas.map(acta => `${acta.guia || acta.id} · ${acta.fecha}`).join(', ');
}

function datosLoteKardex(kardex) {
    return [kardex.fabricante, kardex.procedencia, kardex.reg_sanitario && `R.S. ${kardex.reg_sanitario}`]
        .filter(Boolean).join(' · ');
}

function renderListaKardex() {
    document.querySelector('#tabla-lista-kardex tbody').innerHTML = kardexVisibles().map(producto => `<tr>
        <td><strong>${escaparKardex(producto.codigo)}</strong></td>
        <td>${escaparKardex(producto.nombre)}</td>
        <td><strong>${escaparKardex(producto.lote || 'Sin lote')}</strong> · ${escaparKardex(producto.fecha_venc || 'Sin vencimiento')}<br>
            <small>${escaparKardex(datosLoteKardex(producto))}</small></td>
        <td>${escaparKardex(actasKardex(producto))}</td>
        <td><strong>${Number(producto.stock || 0)}</strong>${Number(producto.salidas_pendientes)>0 ? ' <span class="text-danger">Pendiente de asignación</span>' : ''}</td>
        <td><button type="button" class="btn btn-outline-primary btn-sm ver-kardex" data-id="${producto.id}">Ver movimientos</button>
        <button type="button" class="btn btn-success btn-sm descargar-kardex-producto" data-id="${producto.id}">
            <i class="fas fa-file-excel"></i> Descargar Kardex
        </button></td></tr>`).join('');
}

async function descargarKardexDeLista(e) {
    const ver = e.target.closest('.ver-kardex');
    if (ver) {
        document.getElementById('kx-producto').value = ver.dataset.id;
        await cargarKardex();
        document.getElementById('kx-producto').scrollIntoView?.({block:'center'});
        return;
    }
    const boton = e.target.closest('.descargar-kardex-producto');
    if (!boton) return;
    const producto = PRODUCTOS_CACHE.find(p => p.id === boton.dataset.id);
    if (!producto) return;
    if (Number(producto.salidas_pendientes)>0) return alert('Asigna primero las salidas anteriores de este producto.');
    boton.disabled = true;
    try {
        await SGDEExcel.exportarKardexPlantilla(producto, await leerMovimientosKardex(producto.id));
    } catch (error) {
        console.error('[Kardex Excel]', error);
        alert(`No se pudo generar el Kardex: ${error?.message || 'error desconocido'}`);
    } finally {
        boton.disabled = false;
    }
}

async function cargarKardex() {
    document.getElementById('kx-resultado').classList.add('d-none');
    document.getElementById('kx-resultado').textContent = '';
    const productoId = document.getElementById('kx-producto').value;
    const producto = PRODUCTOS_CACHE.find(p => p.id === productoId);
    document.getElementById('kx-cabecera').innerHTML = producto ? `<div class="row">
        <div class="col-md-3"><strong>Código:</strong> ${escaparKardex(producto.codigo)}</div>
        <div class="col-md-3"><strong>Presentación:</strong> ${escaparKardex(producto.presentacion)}</div>
        <div class="col-md-3"><strong>Lote:</strong> ${escaparKardex(producto.lote)} · ${escaparKardex(producto.fecha_venc)}<br>
            <small>${escaparKardex(datosLoteKardex(producto))}</small></div>
        <div class="col-md-3"><strong>Saldo del lote:</strong> <span class="font-weight-bold">${producto.stock || 0}</span><br>
            <strong>Stock total del producto:</strong> ${producto.stock_producto || 0}</div>
        <div class="col-12 mt-2"><strong>Actas de origen:</strong> ${escaparKardex(actasKardex(producto))}</div></div>` : '';
    document.getElementById('kx-registrar-salida').disabled = !producto || Number(producto.salidas_pendientes)>0;
    document.getElementById('kx-eliminar').disabled = !producto || ELIMINANDO_KARDEX;
    KARDEX_ACTUAL = [];
    document.querySelector('#tabla-kardex tbody').innerHTML = '';
    if (!productoId) return;
    try {
        const movimientos = await leerMovimientosKardex(productoId);
        if (document.getElementById('kx-producto').value !== productoId) return;
        KARDEX_ACTUAL = movimientos;
    } catch (error) { manejarErrorSupabase(error); throw error; }
    const puedeEditar = JSON.parse(localStorage.getItem('sesion_usuario') || 'null')?.rol !== 'auxiliar';
    document.querySelector('#tabla-kardex tbody').innerHTML = KARDEX_ACTUAL.map(m => `<tr>
        <td>${escaparKardex(m.fecha)}</td><td>${escaparKardex(m.guia_numero)}</td><td>${escaparKardex([m.tipo_doc, m.num_doc].filter(Boolean).join(' · '))}</td><td>${escaparKardex(m.proveedor_cliente)}</td>
        <td>${escaparKardex(m.lote)}</td><td>${escaparKardex(m.fecha_venc)}</td><td>${m.ingreso || 0}</td><td>${m.salida || 0}</td>
        <td><strong>${m.saldo || 0}</strong></td><td>${escaparKardex(m.realizado_por)}</td><td>${escaparKardex(m.verificado_por)}</td><td>${escaparKardex(m.observaciones)}</td>
        <td class="text-nowrap">${!puedeEditar ? '<span class="text-muted">Solo lectura</span>' : Number(m.ingreso)>0 ? botonIngreso(m) : `
            <button type="button" class="btn btn-sm btn-outline-primary editar-movimiento" data-id="${m.id}" >Editar salida</button>
            <button type="button" class="btn btn-sm btn-outline-danger eliminar-movimiento" data-id="${m.id}" >Eliminar salida</button>`}</td></tr>`).join('');
}

function botonIngreso(m) {
    return `<button type="button" class="btn btn-sm btn-outline-primary editar-movimiento" data-id="${m.id}">Editar ingreso</button>
        <button type="button" class="btn btn-sm btn-outline-danger eliminar-ingreso" data-id="${m.id}">Eliminar ingreso</button>`;
}

async function cargarIngresosAnteriores() {
    const panel = document.getElementById('ingresos-anteriores');
    panel.classList.add('d-none');
    if (JSON.parse(localStorage.getItem('sesion_usuario') || 'null')?.rol === 'auxiliar') return;
    const filas = [];
    for (let desde=0;;desde+=1000) {
        const {data,error} = await supabaseClient.from('kardex_movimientos')
            .select('id,producto_id,fecha,guia_numero,lote,ingreso,productos(codigo,nombre)')
            .is('recepcion_id',null).gt('ingreso',0).order('id').range(desde,desde+999);
        if (error) throw error;
        filas.push(...data);
        if (data.length < 1000) break;
    }
    panel.querySelector('tbody').innerHTML = filas.map(m => {
        const nombre = m.productos ? m.productos.codigo + ' · ' + m.productos.nombre : m.producto_id;
        return '<tr>' + [nombre,m.fecha,m.guia_numero,m.lote,m.ingreso].map(v =>
            `<td>${escaparKardex(v)}</td>`).join('') + `<td>${botonIngreso(m)}</td></tr>`;
    }).join('');
    panel.onclick = e => manejarAccionKardex(e, filas);
    panel.classList.toggle('d-none', !filas.length);
}

let movimientoEnEdicion;
async function manejarAccionKardex(e, filas = KARDEX_ACTUAL) {
    const ingreso = e.target.closest('.eliminar-ingreso');
    if (ingreso) {
        const m = filas.find(f => f.id === ingreso.dataset.id);
        if (!m || ELIMINANDO_KARDEX) return;
        const aviso = m.recepcion_id ? 'Se quitará la línea del acta y se eliminará el acta si queda vacía.' : 'Este ingreso no tiene acta vinculada.';
        if (!confirm(`¿Eliminar el ingreso de ${m.ingreso} unidades del lote ${m.lote || 'sin lote'}, guía ${m.guia_numero || 'sin guía'}, fecha ${m.fecha}? ${aviso} Se recalculará el stock.`)) return;
        ingreso.disabled = ELIMINANDO_KARDEX = true;
        try {
            const {error} = await supabaseClient.rpc('eliminar_ingreso_kardex', {
                p_id:m.id, p_cantidad:m.ingreso, p_acta:m.recepcion_id ?? null
            });
            if (error) throw error;
            try { await refrescarKardex(); }
            catch { alert('Ingreso eliminado. Recarga la página para actualizar los saldos.'); }
        } catch (error) {
            manejarErrorSupabase(error, error.code === 'PGRST202' ? 'Aplica sql/migracion_mejoras_26122026.sql en Supabase.' : error.message);
        } finally {
            ingreso.disabled = ELIMINANDO_KARDEX = false;
            document.getElementById('kx-eliminar').disabled = !document.getElementById('kx-producto').value;
        }
        return;
    }
    if (JSON.parse(localStorage.getItem('sesion_usuario') || 'null')?.rol === 'auxiliar') return;
    const boton = e.target.closest('.editar-movimiento, .eliminar-movimiento');
    if (!boton) return;
    const movimiento = filas.find(m => m.id === boton.dataset.id);
    if (!movimiento || !sesionPuedeRegistrarSalida()) return;
    if (boton.classList.contains('editar-movimiento')) {
        movimientoEnEdicion = movimiento;
        const entrada = Number(movimiento.ingreso)>0;
        document.querySelector('#modal-movimiento .modal-title').textContent = entrada ? 'Editar ingreso' : 'Editar salida';
        document.getElementById('km-aviso').textContent = entrada
            ? 'Puedes corregir la cantidad recibida. Los datos de la guía se editan desde Recepción.'
            : 'Corrige la cantidad y los datos de la salida.';
        document.querySelector('label[for="km-guia"]').textContent = movimiento.tipo_doc || 'Guía';
        for (const [campo, valor] of Object.entries({
            id: movimiento.id, fecha: movimiento.fecha, guia: movimiento.num_doc || movimiento.guia_numero,
            proveedor: movimiento.proveedor_cliente, lote: movimiento.lote,
            vencimiento: movimiento.fecha_venc, ingreso: movimiento.ingreso ?? 0,
            salida: movimiento.salida ?? 0, observaciones: movimiento.observaciones
        })) document.getElementById(`km-${campo}`).value = valor ?? '';
        for (const campo of ['fecha','guia','proveedor','observaciones','salida'])
            document.getElementById('km-'+campo).readOnly = entrada;
        document.getElementById('km-ingreso').readOnly = !entrada;
        $('#modal-movimiento').modal('show');
        return;
    }
    if (!confirm('¿Eliminar este movimiento de Kardex? Los saldos y el stock se recalcularán.')) return;
    boton.disabled = true;
    try {
        const { data, error } = await supabaseClient.from('kardex_movimientos').delete()
            .eq('id', movimiento.id).eq('recepcion_id', movimiento.recepcion_id).select('id');
        if (error) throw error;
        if (!data?.length) throw new Error('No se eliminó el movimiento. Actualiza la página e inténtalo de nuevo.');
        await registrarAuditoria('DELETE', 'kardex_movimientos', movimiento.id, `Movimiento eliminado del producto ${movimiento.producto_id}`);
        await refrescarKardex();
    } catch (error) {
        manejarErrorSupabase(error, `No se pudo eliminar el movimiento: ${error.message}`);
    } finally { boton.disabled = false; }
}

async function guardarMovimientoKardex(e) {
    e.preventDefault();
    if (JSON.parse(localStorage.getItem('sesion_usuario') || 'null')?.rol === 'auxiliar') return;
    const form = e.currentTarget;
    const boton = form.querySelector('[type="submit"]');
    const id = document.getElementById('km-id').value;
    const anterior = movimientoEnEdicion;
    if (!anterior || anterior.id !== id) return;
    const ingreso = Number(document.getElementById('km-ingreso').value);
    const salida = Number(document.getElementById('km-salida').value);
    if (Number(anterior.ingreso)>0) {
        if (!Number.isSafeInteger(ingreso) || ingreso<1) return alert('Ingresa una cantidad entera positiva.');
        boton.disabled=true;
        try {
            const {error}=await supabaseClient.rpc('corregir_ingreso_kardex',{
                p_id:id, p_cantidad:anterior.ingreso, p_acta:anterior.recepcion_id ?? null, p_nueva:ingreso
            });
            if (error) throw error;
            $('#modal-movimiento').modal('hide');
            await refrescarKardex();
        } catch(error) {
            manejarErrorSupabase(error,error.code==='PGRST202' ? 'Actualiza la migración de mejoras del 26/12/2026 en Supabase.' : error.message);
        } finally { boton.disabled=false; }
        return;
    }
    if (ingreso !== 0 || !Number.isSafeInteger(salida) || salida < 1) {
        alert('La cantidad retirada debe ser un número entero mayor que cero.'); return;
    }
    const registro = {
        fecha: document.getElementById('km-fecha').value,
        guia_numero: document.getElementById('km-guia').value.trim(),
        proveedor_cliente: document.getElementById('km-proveedor').value.trim(),
        ingreso, salida,
        observaciones: document.getElementById('km-observaciones').value.trim()
    };
    if (anterior.tipo_doc) {
        registro.num_doc = registro.guia_numero;
        registro.guia_numero = null;
        registro.fecha_doc = registro.fecha;
    }
    boton.disabled = true;
    try {
        const { data, error } = await supabaseClient.from('kardex_movimientos').update(registro)
            .eq('id', id).eq('recepcion_id', anterior.recepcion_id).select('id');
        if (error) throw error;
        if (!data?.length) throw new Error('No se actualizó el movimiento. Actualiza la página e inténtalo de nuevo.');
        await registrarAuditoria('UPDATE', 'kardex_movimientos', id, `Movimiento actualizado del producto ${anterior.producto_id}`);
        $('#modal-movimiento').modal('hide');
        await refrescarKardex();
    } catch (error) {
        manejarErrorSupabase(error, `No se pudo actualizar el movimiento: ${error.message}`);
    } finally { boton.disabled = false; }
}

async function refrescarKardex() {
    PRODUCTOS_CACHE = await leerCatalogoKardex();
    const filtro=FILTRO_KARDEX;
    filtro.salidas=await buscarSalidasKardex(filtro);
    await renderSeleccionKardex();
    await cargarSalidasPendientes();
}

async function exportarKardexExcel() {
    if (!KARDEX_ACTUAL.length) return alert('No hay movimientos para exportar.');
    const producto = PRODUCTOS_CACHE.find(p => p.id === document.getElementById('kx-producto').value);
    if (Number(producto?.salidas_pendientes)>0) return alert('Asigna primero las salidas anteriores de este producto.');
    try { await SGDEExcel.exportarKardexPlantilla(producto, KARDEX_ACTUAL); }
    catch (error) { console.error(error); alert('No se pudo generar el archivo Excel. Verifica tu conexión e inténtalo nuevamente.'); }
}

function sesionPuedeRegistrarSalida() {
    const sesion = JSON.parse(localStorage.getItem('sesion_usuario') || 'null');
    return sesion && ['admin', 'asistente'].includes(sesion.rol) ? sesion : null;
}

function errorSalida(mensaje = '') {
    const el = document.getElementById('ks-error');
    el.textContent = mensaje;
    el.classList.toggle('d-none', !mensaje);
}

function actualizarDocumentoSalida() {
    const guia = document.getElementById('ks-tipo-doc').value === 'Guía de remisión';
    document.getElementById('ks-num-label').textContent = guia ? 'Número de guía de remisión *' : 'Número de documento *';
    document.querySelector('label[for="ks-fecha"]').textContent = guia ? 'Fecha de guía de remisión *' : 'Fecha del documento *';
}

function actualizarObservacionSalida() {
    const escribir = document.getElementById('ks-observacion-opcion').value === 'texto';
    document.getElementById('ks-observacion-texto').classList.toggle('d-none', !escribir);
    document.getElementById('ks-observaciones').disabled = !escribir;
}

async function abrirSalidaKardex() {
    if (!sesionPuedeRegistrarSalida()) return;
    if (SOLICITUD_SALIDA) {
        $('#modal-salida').modal('show');
        errorSalida('Hay una salida pendiente de confirmar. Pulsa Registrar salida para reintentar la misma operación.');
        return;
    }
    const seleccionado = PRODUCTOS_CACHE.find(k=>k.id===document.getElementById('kx-producto').value);
    if (!seleccionado) return alert('Selecciona un Kardex por lote.');
    if (Number(seleccionado.salidas_pendientes)>0) return alert('Asigna primero las salidas anteriores de este producto.');
    document.getElementById('form-salida').reset();
    actualizarDocumentoSalida();
    actualizarObservacionSalida();
    SOLICITUD_SALIDA = null;
    document.getElementById('ks-campos').disabled = false;
    errorSalida();
    const selector = document.getElementById('ks-producto');
    selector.innerHTML = `<option value="${seleccionado.id}">${escaparKardex(etiquetaKardex(seleccionado))}</option>`;
    selector.value = seleccionado.id;
    const ahora = new Date();
    document.getElementById('ks-fecha').value = `${ahora.getFullYear()}-${String(ahora.getMonth()+1).padStart(2,'0')}-${String(ahora.getDate()).padStart(2,'0')}`;
    $('#modal-salida').modal('show');
    await cargarLotesSalida();
}

async function cargarLotesSalida() {
    const carga = ++CARGA_LOTES;
    LOTES_SALIDA = [];
    const selector = document.getElementById('ks-lote');
    selector.innerHTML = '<option value="">Cargando lotes…</option>';
    document.getElementById('ks-guardar').disabled = true;
    document.getElementById('ks-vencimiento').value = '';
    document.getElementById('ks-disponible').textContent = '';
    errorSalida();
    try {
        const kardex = PRODUCTOS_CACHE.find(k=>k.id===document.getElementById('ks-producto').value);
        const { data, error } = await supabaseClient.rpc('consultar_lote_kardex', {
            p_kardex_id: kardex.id
        });
        if (carga !== CARGA_LOTES) return;
        if (error) throw error;
        LOTES_SALIDA = data || [];
        selector.innerHTML = LOTES_SALIDA.length ? LOTES_SALIDA.map((l, i) =>
            `<option value="${i}">${escaparKardex(l.lote || 'Sin lote')} · Vence: ${escaparKardex(l.fecha_venc || 'Sin fecha')} · Disponible: ${Number(l.disponible)}</option>`).join('') : '<option value="">Sin existencias disponibles</option>';
        mostrarLoteSalida();
    } catch (error) {
        if (carga !== CARGA_LOTES) return;
        selector.innerHTML = '<option value="">No se pudieron consultar los lotes</option>';
        errorSalida(error.code === 'PGRST202' ? 'Falta instalar la migración de registro de salidas en Supabase.' : error.message);
    }
}

function mostrarLoteSalida() {
    const valor = document.getElementById('ks-lote').value;
    const lote = valor === '' ? null : LOTES_SALIDA[Number(valor)];
    document.getElementById('ks-vencimiento').value = lote?.fecha_venc || '';
    document.getElementById('ks-disponible').textContent = lote ? `Disponible en este lote: ${Number(lote.disponible)} unidades.` : 'El producto no tiene stock disponible.';
    document.getElementById('ks-guardar').disabled = !lote || GUARDANDO_SALIDA;
}

async function guardarSalidaKardex(e) {
    e.preventDefault();
    const sesion = sesionPuedeRegistrarSalida();
    if (!sesion || GUARDANDO_SALIDA) return;
    const valor = document.getElementById('ks-lote').value;
    const lote = valor === '' ? null : LOTES_SALIDA[Number(valor)];
    const cantidad = Number(document.getElementById('ks-cantidad').value);
    const texto = id => document.getElementById(id).value.trim();
    if (!SOLICITUD_SALIDA) {
        if (!lote) return errorSalida('Selecciona un lote disponible.');
        if (!Number.isSafeInteger(cantidad) || cantidad < 1) return errorSalida('La cantidad retirada debe ser un número entero mayor que cero.');
        if (cantidad > Number(lote.disponible)) return errorSalida(`Stock insuficiente. Disponible: ${Number(lote.disponible)} unidades.`);
        if (!texto('ks-cliente') || !texto('ks-tipo-doc') || !texto('ks-num-doc') || !texto('ks-fecha')) return errorSalida('Completa fecha, cliente y documento.');
        if (!texto('ks-realizado') || !texto('ks-verificado')) return errorSalida('Completa Realizado por y Verificado por.');
        const kardex = PRODUCTOS_CACHE.find(k=>k.id===texto('ks-producto'));
        if (!kardex) return errorSalida('Selecciona un Kardex por lote.');
        SOLICITUD_SALIDA = {
            p_id: crypto.randomUUID(), p_usuario: sesion.usuario,
            p_registro: {
                producto_id: kardex.producto_id, recepcion_id: lote.recepcion_id, fecha: texto('ks-fecha'),
                proveedor_cliente: texto('ks-cliente'), tipo_doc: texto('ks-tipo-doc'),
                num_doc: texto('ks-num-doc'), guia_numero: texto('ks-tipo-doc') === 'Guía de remisión' ? texto('ks-num-doc') : '',
                lote: lote.lote, fecha_venc: lote.fecha_venc, salida: cantidad,
                realizado_por: texto('ks-realizado'), verificado_por: texto('ks-verificado'),
                observaciones: texto('ks-observacion-opcion') === 'CONFORME' ? 'CONFORME' : texto('ks-observaciones')
            }
        };
    }
    GUARDANDO_SALIDA = true;
    document.getElementById('ks-campos').disabled = true;
    document.getElementById('ks-guardar').disabled = true;
    errorSalida();
    let resultado;
    try {
        const { data, error } = await supabaseClient.rpc('registrar_salida_kardex', SOLICITUD_SALIDA);
        if (error) throw error;
        resultado = data;
    } catch (error) {
        // Un fallo de transporte puede ocurrir después del COMMIT. Reintentar el mismo
        // identificador evita registrar dos veces la salida y su auditoría.
        const rechazo = error.code && !String(error.code).startsWith('08');
        if (rechazo) {
            SOLICITUD_SALIDA = null;
            document.getElementById('ks-campos').disabled = false;
        }
        errorSalida(error.code === 'PGRST202' ? 'Falta instalar la migración de registro de salidas en Supabase.' : `${error.message || 'No se pudo confirmar la salida.'}${rechazo ? '' : ' Pulsa Registrar salida para reintentar la misma operación.'}`);
        return;
    } finally {
        GUARDANDO_SALIDA = false;
        document.getElementById('ks-guardar').disabled = false;
    }
    const productoId = texto('ks-producto');
    SOLICITUD_SALIDA = null;
    $('#modal-salida').modal('hide');
    document.getElementById('kx-producto').value = productoId;
    let falloActualizacion = false;
    try { await refrescarKardex(); } catch (error) { falloActualizacion = true; }
    const aviso = document.getElementById('kx-resultado');
    aviso.textContent = `Salida registrada en este Kardex. Saldo: ${resultado.saldo} unidades.`;
    aviso.classList.remove('d-none');
    if (falloActualizacion) aviso.textContent += ' No se pudo actualizar la vista. Recarga para consultar el movimiento guardado.';
}
