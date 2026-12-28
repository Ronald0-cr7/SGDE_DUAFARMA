// La fecha de registro (created_at) puede corresponder a una carga retroactiva.
window.prepararKardex = function prepararKardex(movimientos) {
    const saldos = new Map();
    function responsable(valor, nombre) {
        return valor?.trim().replace(/\s+/g, ' ').toUpperCase() === nombre.toUpperCase() ? nombre : valor;
    }
    const filas = movimientos.map(m => {
        const fecha = String(m.fecha || '');
        const hora = m.hora_movimiento || m.hora || fecha.slice(11);
        const salida = Number(m.salida) > 0;
        // Las entradas sin hora abren el d?a y las salidas sin hora lo cierran.
        return {m, dia: fecha.slice(0,10), hora: hora || (salida ? '24:00' : '00:00'), salida};
    });
    filas.sort((a,b) => a.dia.localeCompare(b.dia) || a.hora.localeCompare(b.hora)
        || Number(a.salida) - Number(b.salida));
    return filas.map(({m}) => {
        const clave = JSON.stringify([m.producto_id, m.kardex_lote_id ?? m.lote]);
        const saldo = (saldos.get(clave) ?? 0) + Number(m.ingreso || 0) - Number(m.salida || 0);
        saldos.set(clave, saldo);
        return {...m, saldo,
            realizado_por: responsable(m.realizado_por, 'SAMER HASNAIN'),
            verificado_por: responsable(m.verificado_por, 'Taylor Lujan')};
    });
};
