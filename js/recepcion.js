let PRODUCTOS_RECEPCION = [];
let ACTAS_CACHE = [];

document.addEventListener('DOMContentLoaded', async () => {
    if (!await window.perfilSGDEListo) return;
    const sesion = JSON.parse(localStorage.getItem('sesion_usuario') || 'null');
    document.getElementById('rc-fecha').value = fechaActualLima();
    document.getElementById('rc-recibido-por').value = sesion?.nombre || '';
    await cargarProductos();
    agregarFilaProducto();
    const origen = new URLSearchParams(window.location.search);
    if (origen.has('kardex')) {
        const fila = document.querySelector('#tabla-detalle-editor tbody tr');
        const producto = fila.querySelector('.producto-select');
        producto.value = origen.get('producto');
        if (producto.value) {
            manejarCambioDetalle({target:producto});
            for (const [campo,selector] of Object.entries({lote:'.lote',fecha_venc:'.fecha-venc',
                fabricante:'.dato-fabricante',procedencia:'.dato-procedencia'})) {
                fila.querySelector(selector).value = origen.get(campo) ?? '';
            }
        }
    }
    document.getElementById('btn-agregar-producto').addEventListener('click', agregarFilaProducto);
    document.querySelector('#tabla-detalle-editor tbody').addEventListener('change', manejarCambioDetalle);
    document.querySelector('#tabla-detalle-editor tbody').addEventListener('click', manejarClickDetalle);
    document.querySelector('#tabla-recepciones tbody').addEventListener('click', manejarAccionActa);
    document.getElementById('form-recepcion').addEventListener('submit', guardarActa);
    document.getElementById('form-buscar-actas').addEventListener('submit', e => {
        e.preventDefault();
        cargarRecepciones();
    });
    document.getElementById('btn-cancelar-edicion-acta').addEventListener('click', reiniciarFormularioActa);
    document.getElementById('limpiar-actas').onclick = () => {
        document.getElementById('form-buscar-actas').reset();
        cargarRecepciones();
    };
    document.getElementById('mas-actas').onclick = () => pintarActas(limiteActas + 25);
    await cargarRecepciones();
});

function fechaActualLima() {
    const partes = new Intl.DateTimeFormat('en', {
        timeZone: 'America/Lima', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const valor = tipo => partes.find(parte => parte.type === tipo).value;
    return `${valor('year')}-${valor('month')}-${valor('day')}`;
}

function mostrarAlertaActa(mensaje = '') {
    const alerta = document.getElementById('rc-alerta');
    alerta.textContent = mensaje;
    alerta.classList.toggle('d-none', !mensaje);
}

function validarHorarioActa(cabecera) {
    const { fecha, entrega_inicio, entrega_termino, recepcion_inicio, recepcion_termino } = cabecera;
    if (new Date(`${fecha}T00:00:00Z`).getUTCDay() === 0) {
        return 'Fecha no permitida. Registra el acta de lunes a sábado.';
    }
    if ([recepcion_inicio, recepcion_termino].some(valor => valor.slice(0, 10) !== fecha)) {
        return 'La fecha del acta, el inicio y el término de recepción deben coincidir.';
    }
    if ([recepcion_inicio, recepcion_termino].some(valor => valor.slice(11) < '08:00' || valor.slice(11) > '13:00')) {
        return 'El inicio y el término de recepción deben estar entre las 08:00 a. m. y la 1:00 p. m.';
    }
    if (recepcion_termino < recepcion_inicio || entrega_termino < entrega_inicio) {
        return 'Revisa las fechas y horas. El término de entrega o recepción no puede ser anterior a su inicio.';
    }
    return '';
}

function escapar(texto) {
    return String(texto ?? '').replace(/[&<>'"]/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;' })[c]);
}

async function cargarProductos() {
    const { data, error } = await supabaseClient.from('productos')
        .select('id,codigo,nombre,presentacion,concentracion_forma,fabricante,procedencia,reg_sanitario,condicion_almacen,dam,lote,fecha_venc,estado_embalaje').order('nombre');
    if (error) {
        manejarErrorSupabase(error, 'No se pudo cargar el catálogo. Ejecuta primero sql/migracion_actas_kardex_excel.sql en Supabase.');
        return;
    }
    PRODUCTOS_RECEPCION = data || [];
}

function opcionesProductos() {
    return '<option value="">Seleccionar...</option>' + PRODUCTOS_RECEPCION.map(p =>
        `<option value="${p.id}">${escapar(p.codigo)} - ${escapar(p.nombre)}</option>`).join('');
}

function agregarFilaProducto() {
    const tr = document.createElement('tr');
    tr.innerHTML = `
        <td><input type="number" min="1" step="1" class="form-control form-control-sm campo-manual cant-solicitada" required></td>
        <td><input type="number" min="1" step="1" class="form-control form-control-sm campo-manual cant-recibida" required></td>
        <td><select class="form-control form-control-sm campo-manual producto-select" required>${opcionesProductos()}</select></td>
        <td><span class="dato-producto dato-nombre"></span></td><td><span class="dato-producto dato-presentacion"></span></td>
        <td><span class="dato-producto dato-concentracion"></span></td><td><input class="form-control form-control-sm campo-manual dato-fabricante" aria-label="Fabricante"></td>
        <td><input class="form-control form-control-sm campo-manual dato-procedencia" aria-label="Procedencia"></td>
        <td><input type="text" class="form-control form-control-sm campo-manual lote" required></td>
        <td><input type="date" class="form-control form-control-sm campo-manual fecha-venc" required></td>
        <td><span class="dato-producto dato-registro"></span></td><td><span class="dato-producto dato-condicion"></span></td>
        <td><select class="form-control form-control-sm campo-manual estado" required><option>CONFORME</option><option>NO CONFORME</option></select></td>
        <td><button type="button" class="btn btn-outline-danger btn-sm quitar-fila" title="Quitar"><i class="fas fa-times"></i></button></td>`;
    document.querySelector('#tabla-detalle-editor tbody').appendChild(tr);
    actualizarContadorProductos();
}

function actualizarContadorProductos() {
    const total = document.querySelectorAll('#tabla-detalle-editor tbody tr').length;
    const contador = document.getElementById('contador-productos-acta');
    if (contador) contador.textContent = `${total} ${total === 1 ? 'producto' : 'productos'}`;
}

function manejarCambioDetalle(e) {
    if (!e.target.classList.contains('producto-select')) return;
    const tr = e.target.closest('tr');
    const p = PRODUCTOS_RECEPCION.find(item => item.id === e.target.value);
    const valores = { '.dato-nombre':p?.nombre, '.dato-presentacion':p?.presentacion, '.dato-concentracion':p?.concentracion_forma,
        '.dato-registro':p?.reg_sanitario,
        '.dato-condicion':p?.condicion_almacen };
    Object.entries(valores).forEach(([selector, valor]) => { tr.querySelector(selector).textContent = valor || ''; });
    tr.querySelector('.dato-fabricante').value = p?.fabricante || '';
    tr.querySelector('.dato-procedencia').value = p?.procedencia || '';
    tr.querySelector('.lote').value = p?.lote || '';
    tr.querySelector('.fecha-venc').value = p?.fecha_venc || '';
    tr.querySelector('.estado').value = p?.estado_embalaje || 'CONFORME';
}

function manejarClickDetalle(e) {
    const boton = e.target.closest('.quitar-fila');
    if (!boton) return;
    if (document.querySelectorAll('#tabla-detalle-editor tbody tr').length === 1) return alert('El acta debe tener al menos un producto.');
    boton.closest('tr').remove();
    actualizarContadorProductos();
}

function leerDetalles() {
    return [...document.querySelectorAll('#tabla-detalle-editor tbody tr')].map(tr => ({
        producto_id: tr.querySelector('.producto-select').value,
        cant_solicitada: Number(tr.querySelector('.cant-solicitada').value || 0),
        cant_recibida: Number(tr.querySelector('.cant-recibida').value || 0),
        fabricante: tr.querySelector('.dato-fabricante').value.trim(),
        procedencia: tr.querySelector('.dato-procedencia').value.trim(),
        lote: tr.querySelector('.lote').value.trim(), fecha_venc: tr.querySelector('.fecha-venc').value || null,
        estado_embalaje: tr.querySelector('.estado').value
    }));
}

async function guardarActa(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const btn = form.querySelector('button[type="submit"]');
    mostrarAlertaActa();
    if (!form.checkValidity()) {
        mostrarAlertaActa('Acta incompleta o con campos inválidos. Completa los campos obligatorios y corrige los valores marcados.');
        document.getElementById('datos-recepcion-complementarios').classList.add('show');
        form.reportValidity();
        return;
    }
    const detalles = leerDetalles();
    const actaId = document.getElementById('rc-id').value;
    if (!detalles.length || detalles.some(d => !d.producto_id || !d.lote || !d.fecha_venc || !d.estado_embalaje ||
        !Number.isSafeInteger(d.cant_solicitada) || d.cant_solicitada < 1 ||
        !Number.isSafeInteger(d.cant_recibida) || d.cant_recibida < 1)) {
        return mostrarAlertaActa('Acta incompleta. Revisa el producto, el lote, el vencimiento, el embalaje y las cantidades enteras mayores que cero.');
    }
    const sesion = JSON.parse(localStorage.getItem('sesion_usuario') || 'null');
    const cabecera = {
        fecha: document.getElementById('rc-fecha').value, guia_numero: document.getElementById('rc-guia').value.trim(),
        proveedor: document.getElementById('rc-proveedor').value.trim(), tipo_ingreso: document.getElementById('rc-tipo').value,
        usuario_registro: sesion.usuario, transportista_nombre: document.getElementById('rc-transportista').value.trim(),
        entrega_inicio: document.getElementById('rc-entrega-inicio').value || null,
        entrega_termino: document.getElementById('rc-entrega-termino').value || null,
        recibido_por: document.getElementById('rc-recibido-por').value.trim(),
        recepcion_inicio: document.getElementById('rc-recepcion-inicio').value || null,
        recepcion_termino: document.getElementById('rc-recepcion-termino').value || null
    };
    if (![cabecera.guia_numero, cabecera.proveedor, cabecera.transportista_nombre, cabecera.recibido_por].every(Boolean)) {
        return mostrarAlertaActa('Acta incompleta. Ingresa la guía o factura, el proveedor, el transportista y quién recibió los productos.');
    }
    const codigo = document.getElementById('rc-codigo').value.trim().replace(/\s*-\s*/, ' - ');
    const mes = cabecera.fecha.slice(5, 7);
    if (codigo && (!/^\d{2} - (0[1-9]|[1-9]\d{1,8})$/.test(codigo) || !codigo.startsWith(mes))) {
        return alert('Usa el mes de recepción y un correlativo, por ejemplo ' + mes + ' - 01.');
    }
    cabecera.codigo_recepcion = codigo;
    const errorHorario = validarHorarioActa(cabecera);
    if (errorHorario) return mostrarAlertaActa(errorHorario);
    // El acta conserva las horas de calendario escritas, almacenadas con sufijo UTC.
    for (const campo of ['entrega_inicio', 'entrega_termino', 'recepcion_inicio', 'recepcion_termino']) {
        cabecera[campo] += 'Z';
    }
    btn.disabled = true;
    try {
        const { data: recepcionId, error } = await supabaseClient.rpc('guardar_acta_con_codigo', {
            p_recepcion_id: actaId || null, p_cabecera: cabecera, p_detalles: detalles
        });
        if (error) throw error;
        await registrarAuditoria(actaId ? 'UPDATE' : 'INSERT', 'recepciones', actaId || recepcionId,
            `Acta ${cabecera.guia_numero} con ${detalles.length} producto(s); Kardex actualizado`);
        alert(actaId ? 'Acta y Kardex actualizados.' : 'Acta registrada y Kardex actualizado.');
        if (!actaId && new URLSearchParams(window.location.search).has('kardex')) {
            window.location.href = 'kardex.html?acta=' + encodeURIComponent(recepcionId);
            return;
        }
        reiniciarFormularioActa();
        await cargarRecepciones();
    } catch (err) {
        if (err?.code === '23505' && err.message.includes('recepcion_codigo_anual')) {
            return alert('Ya existe un acta con ese código en el año de recepción.');
        }
        manejarErrorSupabase(err, err?.code === 'PGRST202'
            ? 'Falta ejecutar sql/migracion_codigo_recepcion.sql en Supabase.'
            : `No se pudo ${actaId ? 'actualizar' : 'registrar'} el acta: ${err?.message || 'error desconocido'}`);
    } finally { btn.disabled = false; }
}

function reiniciarFormularioActa() {
    const form = document.getElementById('form-recepcion');
    form.reset();
    document.getElementById('rc-codigo').parentElement.hidden = false;
    document.getElementById('rc-id').value = '';
    document.getElementById('rc-fecha').value = fechaActualLima();
    mostrarAlertaActa();
    document.getElementById('rc-recibido-por').value = JSON.parse(localStorage.getItem('sesion_usuario') || 'null')?.nombre || '';
    document.querySelector('#tabla-detalle-editor tbody').innerHTML = '';
    agregarFilaProducto();
    document.getElementById('btn-guardar-acta').innerHTML = '<i class="fas fa-save"></i> Registrar acta y generar Kardex';
    document.getElementById('btn-cancelar-edicion-acta').classList.add('d-none');
}

let consultaActas = 0;
let limiteActas = 25;
const formatoRegistro = new Intl.DateTimeFormat('es-PE', {
    timeZone:'America/Lima', day:'2-digit', month:'2-digit', year:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23'
});

function codigoActa(valor) {
    return String(valor ?? '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g,'');
}

async function cargarRecepciones() {
    const solicitud = ++consultaActas;
    const texto = document.getElementById('buscar-acta-guia').value.trim();
    const guia = codigoActa(texto);
    const desde = document.getElementById('buscar-acta-fecha').value;
    const hasta = document.getElementById('buscar-acta-hasta').value || desde;
    const registro = document.getElementById('buscar-acta-tipo').value === 'created_at';
    const estado = document.getElementById('estado-actas');
    const cuerpo = document.querySelector('#tabla-recepciones tbody');
    cuerpo.innerHTML = '';
    ACTAS_CACHE = [];
    document.getElementById('mas-actas').hidden = true;
    if (texto && !guia) {
        estado.textContent = 'Escribe letras o números de la guía o factura.';
        return;
    }
    if (desde && hasta < desde) {
        estado.textContent = 'La fecha final debe ser igual o posterior al inicio.';
        return;
    }
    estado.textContent = 'Buscando actas…';
    const resultados = [];
    try {
        // Comparar el código sin separadores en todas las páginas del periodo solicitado.
        for (let inicio=0;;) {
            let consulta = supabaseClient.from('recepciones')
                .select('id,fecha,created_at,codigo_recepcion,guia_numero,proveedor,tipo_ingreso,usuario_registro,recepcion_detalle(count)');
            if (registro) {
                if (desde) consulta = consulta.gte('created_at', desde+'T00:00:00-05:00');
                if (hasta) {
                    const siguiente = new Date(hasta+'T00:00:00-05:00');
                    siguiente.setUTCDate(siguiente.getUTCDate()+1);
                    consulta = consulta.lt('created_at', siguiente.toISOString());
                }
            } else {
                if (desde) consulta = consulta.gte('fecha',desde);
                if (hasta) consulta = consulta.lte('fecha',hasta);
            }
            const {data,error} = await consulta.order('created_at',{ascending:false})
                .order('id',{ascending:false}).range(inicio,inicio+499);
            if (solicitud !== consultaActas) return;
            if (error) throw error;
            for (const acta of data || []) {
                if (!guia || codigoActa(acta.guia_numero).includes(guia)) resultados.push(acta);
            }
            if (!data || data.length<500) break;
            inicio += data.length;
        }
        ACTAS_CACHE = resultados;
        pintarActas(25);
    } catch(error) {
        if (solicitud !== consultaActas) return;
        estado.textContent = 'No se pudo consultar el historial. Vuelve a intentar la búsqueda.';
        manejarErrorSupabase(error);
    }
}

function pintarActas(limite) {
    limiteActas = limite;
    const total = ACTAS_CACHE.length;
    document.getElementById('mas-actas').hidden = total <= limite;
    document.getElementById('estado-actas').textContent = total
        ? `Mostrando ${Math.min(limite,total)} de ${total} actas.`
        : 'Sin coincidencias. Revisa el número, el tipo de fecha o limpia los filtros.';
    document.querySelector('#tabla-recepciones tbody').innerHTML = ACTAS_CACHE.length ? ACTAS_CACHE.slice(0,limite).map(r => `<tr>
        <td>${r.codigo_recepcion ? `${escapar(r.codigo_recepcion)}<button type="button" class="btn btn-link btn-sm editar-codigo solo-escritura" data-id="${r.id}" aria-label="Editar código de recepción"><i class="fas fa-pen"></i></button>` : '—'}</td><td>${escapar(r.fecha?.split('-').reverse().join('/'))}</td><td>${r.created_at ? formatoRegistro.format(new Date(r.created_at)) : '—'}</td><td>${escapar(r.guia_numero)}</td><td>${escapar(r.proveedor)}</td><td>${escapar(r.tipo_ingreso)}</td>
        <td>${r.recepcion_detalle?.[0]?.count ?? r.recepcion_detalle?.length ?? 0}</td><td>${escapar(r.usuario_registro)}</td><td class="text-nowrap">
        <button class="btn btn-info btn-sm ver-acta" data-id="${r.id}"><i class="fas fa-eye"></i> Ver</button>
        <button class="btn btn-success btn-sm descargar-acta" data-id="${r.id}"><i class="fas fa-file-excel"></i> Excel</button>
        <button class="btn btn-outline-primary btn-sm editar-acta solo-escritura" data-id="${r.id}"><i class="fas fa-pen"></i> Editar</button>
        <button class="btn btn-outline-danger btn-sm eliminar-acta solo-escritura" data-id="${r.id}"><i class="fas fa-trash"></i> Eliminar</button></td></tr>`).join('') :
        '<tr><td colspan="9">No se encontraron actas.</td></tr>';
    if (JSON.parse(localStorage.getItem('sesion_usuario') || 'null')?.rol === 'auxiliar') {
        document.querySelectorAll('#tabla-recepciones .solo-escritura').forEach(boton => boton.style.display = 'none');
    }
}

async function obtenerActaCompleta(id) {
    // Se consulta por partes para no depender de la relación embebida de
    // PostgREST, que puede no estar disponible hasta refrescar su caché.
    const { data: acta, error: errorActa } = await supabaseClient
        .from('recepciones').select('*').eq('id', id).single();
    if (errorActa) throw errorActa;

    const { data: detalles, error: errorDetalles } = await supabaseClient
        .from('recepcion_detalle').select('*').eq('recepcion_id', id).order('created_at', { ascending: true });
    if (errorDetalles) {
        // Algunas instalaciones antiguas no tienen created_at en el detalle.
        const { data: detallesSinOrden, error: errorAlternativo } = await supabaseClient
            .from('recepcion_detalle').select('*').eq('recepcion_id', id);
        if (errorAlternativo) throw errorAlternativo;
        return completarProductosActa(acta, detallesSinOrden || []);
    }

    return completarProductosActa(acta, detalles || []);
}

async function completarProductosActa(acta, detalles) {
    const idsProductos = [...new Set(detalles.map(d => d.producto_id).filter(Boolean))];
    let productos = [];
    if (idsProductos.length) {
        const { data, error } = await supabaseClient.from('productos')
            .select('id,codigo,nombre,presentacion,concentracion_forma,fabricante,procedencia,reg_sanitario,condicion_almacen,dam')
            .in('id', idsProductos);
        if (error) throw error;
        productos = data || [];
    }
    const productosPorId = new Map(productos.map(p => [String(p.id), p]));
    return {
        ...acta,
        recepcion_detalle: detalles.map(detalle => ({
            ...detalle,
            productos: productosPorId.get(String(detalle.producto_id)) || null
        }))
    };
}

async function manejarAccionActa(e) {
    const boton = e.target.closest('.editar-codigo, .ver-acta, .descargar-acta, .editar-acta, .eliminar-acta');
    if (!boton) return;
    const sesion = JSON.parse(localStorage.getItem('sesion_usuario') || 'null');
    if ((boton.classList.contains('editar-acta') || boton.classList.contains('eliminar-acta')) && sesion?.rol === 'auxiliar') return;
    if (boton.classList.contains('editar-codigo')) {
        if (!sesion || sesion.rol === 'auxiliar') return;
        const acta = ACTAS_CACHE.find(item => item.id === boton.dataset.id);
        if (!acta) return;
        const valor = prompt('Código de recepción (mes - correlativo)', acta.codigo_recepcion);
        if (valor === null) return;
        const codigo = valor.trim().replace(/\s*-\s*/, ' - ');
        if (codigo === acta.codigo_recepcion) return;
        if (!codigo) return alert('Ingresa un código de recepción.');
        try {
            const { error } = await supabaseClient.from('recepciones')
                .update({codigo_recepcion:codigo}).eq('id',acta.id)
                .eq('codigo_recepcion',acta.codigo_recepcion).select('id').single();
            if (error) throw error;
            await registrarAuditoria('UPDATE','recepciones',acta.id,
                'Código de recepción de ' + acta.codigo_recepcion + ' a ' + codigo);
            await cargarRecepciones();
        } catch (err) {
            if (err.code === '23505') return alert('Ese código ya existe en el año de recepción.');
            manejarErrorSupabase(err, 'No se pudo cambiar el código. Usa el formato ' + acta.fecha.slice(5,7) + ' - 01.');
        }
        return;
    }
    if (boton.classList.contains('eliminar-acta')) {
        const acta = ACTAS_CACHE.find(item => item.id === boton.dataset.id);
        if (!confirm(`¿Eliminar el acta ${acta?.guia_numero || ''}? Se quitarán sus ingresos y se recalculará el stock. Las salidas se conservarán y, si están vinculadas a esta acta, pasarán a otra acta anterior del mismo producto y lote con saldo suficiente.`)) return;
        boton.disabled = true;
        try {
            const { error } = await supabaseClient.rpc('eliminar_acta_completa', { p_recepcion_id:boton.dataset.id });
            if (error) throw error;
            if (document.getElementById('rc-id').value === boton.dataset.id) reiniciarFormularioActa();
            await cargarRecepciones();
        } catch (err) { manejarErrorSupabase(err, `No se pudo eliminar el acta: ${err?.message || 'error desconocido'}`); }
        finally { boton.disabled = false; }
        return;
    }
    boton.disabled = true;
    try {
        const acta = await obtenerActaCompleta(boton.dataset.id);
        if (boton.classList.contains('descargar-acta')) await SGDEExcel.exportarActaExcel(acta);
        else if (boton.classList.contains('editar-acta')) cargarActaEnFormulario(acta);
        else mostrarDetalleActa(acta);
    } catch (err) {
        console.error('[Acta/Excel] No se pudo preparar el acta:', err);
        manejarErrorSupabase(err, `No se pudo preparar el acta para descargar: ${err?.message || 'error desconocido'}`);
    }
    finally { boton.disabled = false; }
}

function cargarActaEnFormulario(acta) {
    document.getElementById('rc-codigo').parentElement.hidden = !acta.codigo_recepcion;
    const campos = {
        'rc-codigo':acta.codigo_recepcion, 'rc-guia':acta.guia_numero, 'rc-proveedor':acta.proveedor, 'rc-fecha':acta.fecha,
        'rc-tipo':acta.tipo_ingreso, 'rc-transportista':acta.transportista_nombre,
        'rc-entrega-inicio':acta.entrega_inicio?.slice(0, 16), 'rc-entrega-termino':acta.entrega_termino?.slice(0, 16),
        'rc-recibido-por':acta.recibido_por, 'rc-recepcion-inicio':acta.recepcion_inicio?.slice(0, 16),
        'rc-recepcion-termino':acta.recepcion_termino?.slice(0, 16)
    };
    Object.entries(campos).forEach(([id, valor]) => { document.getElementById(id).value = valor || ''; });
    const tbody = document.querySelector('#tabla-detalle-editor tbody');
    tbody.innerHTML = '';
    for (const detalle of acta.recepcion_detalle || []) {
        agregarFilaProducto();
        const fila = tbody.lastElementChild;
        fila.querySelector('.producto-select').value = detalle.producto_id || '';
        fila.querySelector('.producto-select').dispatchEvent(new Event('change', { bubbles:true }));
        fila.querySelector('.cant-solicitada').value = detalle.cant_solicitada ?? 0;
        fila.querySelector('.cant-recibida').value = detalle.cant_recibida ?? 0;
        for (const campo of ['fabricante', 'procedencia']) {
            const input = fila.querySelector('.dato-' + campo);
            input.value = detalle.productos ? (detalle.productos[campo] ?? "") : (detalle.producto_snapshot?.[campo] ?? input.value);
        }
        fila.querySelector('.lote').value = detalle.lote || '';
        fila.querySelector('.fecha-venc').value = detalle.fecha_venc || '';
        fila.querySelector('.estado').value = detalle.estado_embalaje || 'CONFORME';
    }
    document.getElementById('rc-id').value = acta.id;
    document.getElementById('btn-guardar-acta').innerHTML = '<i class="fas fa-save"></i> Guardar cambios del acta';
    document.getElementById('btn-cancelar-edicion-acta').classList.remove('d-none');
    document.getElementById('form-recepcion').scrollIntoView({ behavior:'smooth', block:'start' });
}

function mostrarDetalleActa(acta) {
    document.getElementById('modal-detalle-acta')?.remove();
    const filas = (acta.recepcion_detalle || []).map(d => {
        const p = { ...(d.producto_snapshot || {}), ...(d.productos || {}) };
        return `<tr><td>${escapar(p.codigo)}</td><td>${escapar(p.nombre)}</td><td>${escapar(p.fabricante)}</td><td>${escapar(p.procedencia)}</td><td>${escapar(p.reg_sanitario)}</td><td>${escapar(d.lote)}</td><td>${escapar(d.fecha_venc)}</td>
            <td>${d.cant_solicitada || 0}</td><td>${d.cant_recibida || 0}</td><td>${escapar(d.estado_embalaje)}</td></tr>`;
    }).join('');
    document.body.insertAdjacentHTML('beforeend', `<div class="modal fade" id="modal-detalle-acta" tabindex="-1"><div class="modal-dialog modal-xl"><div class="modal-content">
      <div class="modal-header"><h5 class="modal-title">Acta ${escapar(acta.guia_numero)}</h5><button class="close" data-dismiss="modal">&times;</button></div>
      <div class="modal-body"><p><strong>Fecha:</strong> ${escapar(acta.fecha)} &nbsp; <strong>Proveedor:</strong> ${escapar(acta.proveedor)} &nbsp; <strong>Tipo:</strong> ${escapar(acta.tipo_ingreso)}</p>
      <div class="table-responsive"><table class="table table-bordered table-sm"><thead><tr><th>Código</th><th>Producto</th><th>Fabricante</th><th>Procedencia</th><th>R.S.</th><th>Lote</th><th>Vencimiento</th><th>Solicitada</th><th>Recibida</th><th>Embalaje</th></tr></thead><tbody>${filas}</tbody></table></div></div>
      <div class="modal-footer"><button class="btn btn-secondary" data-dismiss="modal">Cerrar</button></div></div></div></div>`);
    $('#modal-detalle-acta').modal('show').on('hidden.bs.modal', function () { this.remove(); });
}
