const assert=require('node:assert/strict');
const fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {PGlite}=require('../.test-tools/node_modules/@electric-sql/pglite');
const {JSDOM}=require('../.test-tools/node_modules/jsdom');
const ExcelJS=require('../.test-tools/node_modules/exceljs');
(async()=>{
    const db=new PGlite();
    const sql=f=>fs.readFileSync(`sql/${f}`,'utf8');
    await db.exec('create schema auth; create table auth.users(id uuid primary key);');
    await db.exec(sql('schema.sql').replace('create extension if not exists "pgcrypto";',''));
    await db.exec("insert into usuarios(username,nombre,rol) values ('admin','Administrador','admin')");
    for(const f of ['migracion_actas_kardex_excel.sql','migracion_edicion_kardex.sql','migracion_edicion_actas.sql','migracion_salidas_kardex.sql'])await db.exec(sql(f));
    const p=(await db.query("select * from productos where codigo='D00031'")).rows[0];
    const cabecera=guia=>({fecha:'2026-09-26',guia_numero:guia,proveedor:'Proveedor',usuario_registro:'admin'});
    const detalle=cantidad=>[{producto_id:p.id,lote:'LOTE-COMPARTIDO',fecha_venc:'2028-05-31',cant_recibida:cantidad,cant_solicitada:cantidad}];
    const acta=async(guia,cantidad)=>(await db.query('select registrar_recepcion_completa($1,$2) as id',[JSON.stringify(cabecera(guia)),JSON.stringify(detalle(cantidad))])).rows[0].id;
    const a=await acta('ACTA-A',200),b=await acta('ACTA-B',300);
    const registro=(id,cantidad)=>({recepcion_id:id,producto_id:p.id,fecha:'2026-09-27',proveedor_cliente:'Cliente',tipo_doc:'Factura',num_doc:'F001',guia_numero:'T001',lote:'LOTE-COMPARTIDO',fecha_venc:'2028-05-31',salida:cantidad,realizado_por:'Operador',verificado_por:'Supervisor'});
    const salida=async(r,id=randomUUID())=>(await db.query('select registrar_salida_kardex($1,$2,$3) as r',[id,'admin',JSON.stringify(r)])).rows[0].r;
    const pendiente=randomUUID();
    await salida(registro(null,50),pendiente); // Salida de la versión anterior sin acta.
    const total=async()=>Number((await db.query('select stock from productos where id=$1',[p.id])).rows[0].stock);
    const saldo=async(id)=>Number((await db.query('select stock from kardex_por_acta where recepcion_id=$1 and producto_id=$2',[id,p.id])).rows[0].stock);
    await db.exec(sql('migracion_kardex_por_acta.sql'));
    await db.exec(sql('migracion_kardex_por_acta.sql'));
    await db.exec(sql('migracion_eliminar_kardex.sql'));
    await db.exec(sql('migracion_eliminar_kardex.sql'));
    await db.exec(sql('migracion_documentos_salidas_kardex.sql'));
    await db.exec(sql('migracion_documentos_salidas_kardex.sql'));
    await db.exec(sql('migracion_cantidades_enteras.sql'));
    await db.exec(sql('migracion_cantidades_enteras.sql'));
    await assert.rejects(acta('ACTA-DECIMAL',1.5),/cantidades solicitadas y recibidas/);
    await assert.rejects(db.query('update recepcion_detalle set cant_solicitada=0 where recepcion_id=$1',[a]),/cantidades solicitadas y recibidas/);
    assert.equal(await total(),450);
    assert.equal(await saldo(a),200);assert.equal(await saldo(b),300);
    await assert.rejects(salida(registro(a,10)),/Asigna primero/);
    await db.query('select asignar_salida_acta($1,$2,$3)',[pendiente,a,'admin']);
    assert.equal(await saldo(a),150);assert.equal(await saldo(b),300);assert.equal(await total(),450);
    await assert.rejects(salida(registro(null,10)),/Completa/);
    await assert.rejects(salida(registro(a,0)),/mayor que cero/);
    await assert.rejects(salida(registro(a,-1)),/mayor que cero/);
    await assert.rejects(salida({...registro(a,1),verificado_por:' '}),/Completa Realizado por y Verificado por/);
    await assert.rejects(salida(registro(a,1.5)),/unidades enteras/);
    await assert.rejects(db.query('select registrar_salida_kardex($1,$2,$3)',[randomUUID(),'auxiliar',JSON.stringify(registro(a,1))]),/permiso/);
    await assert.rejects(salida(registro(a,151)),/Stock insuficiente.*150/);
    const id=randomUUID();
    assert.equal(Number((await salida(registro(a,50),id)).saldo),100);
    assert.equal(Number((await salida(registro(a,50),id)).saldo),100);
    assert.equal(await saldo(b),300);assert.equal(await total(),400);
    await assert.rejects(salida(registro(b,50),id),/otro movimiento/);
    const antesB=(await db.query('select * from kardex_movimientos where recepcion_id=$1 order by created_at,id',[b])).rows;
    await salida(registro(a,100));
    assert.equal(await saldo(a),0);assert.equal(await saldo(b),300);
    await assert.rejects(salida(registro(a,1)),/Stock insuficiente.*0/);
    assert.deepEqual((await db.query('select * from kardex_movimientos where recepcion_id=$1 order by created_at,id',[b])).rows,antesB);
    await assert.rejects(db.query('select eliminar_acta_completa($1)',[a]),/salidas registradas/);
    await assert.rejects(db.query('select actualizar_acta_completa($1,$2,$3)',[a,JSON.stringify(cabecera('ACTA-A')),JSON.stringify(detalle(1000))]),/salidas registradas/);
    await db.query('update kardex_movimientos set salida=40 where id=$1',[id]);
    await assert.rejects(db.query('update kardex_movimientos set salida=1.5 where id=$1',[id]),/unidades enteras/);
    assert.equal(await saldo(a),10);assert.equal(await saldo(b),300);
    await assert.rejects(db.query('update kardex_movimientos set salida=1000 where id=$1',[id]),/stock negativo/);
    await db.query('delete from kardex_movimientos where id=$1',[id]);
    assert.equal(await saldo(a),50);assert.equal(await saldo(b),300);assert.equal(await total(),350);
    const c=await acta('ACTA-C',70);
    assert.equal(await saldo(c),70);
    await db.query('select actualizar_acta_completa($1,$2,$3)',[c,JSON.stringify(cabecera('ACTA-C')),JSON.stringify(detalle(80))]);
    assert.equal(await saldo(c),80);assert.equal(await saldo(b),300);
    await db.query('select eliminar_acta_completa($1)',[c]);
    assert.equal(await total(),350);
    await db.exec(`create function prueba_auditoria_falla() returns trigger language plpgsql as $$ begin raise exception 'Auditoria falla'; end $$;
        create trigger prueba_auditoria before insert on log_auditoria for each row execute function prueba_auditoria_falla();`);
    await assert.rejects(salida(registro(a,1)),/Auditoria falla/);
    await db.exec('drop trigger prueba_auditoria on log_auditoria');
    assert.equal(await saldo(a),50);assert.equal(await total(),350);
    console.log('OK SQL: actas A/B con mismo producto, lote y vencimiento; saldos aislados; stock total; migración, asignación, reintento, edición y eliminación.');

    await db.exec('create role anon; create role authenticated; create role service_role');
    await db.query("update productos set fabricante='Fabricante', procedencia='Perú', reg_sanitario='RS-A' where id=$1",[p.id]);
    await db.query(`update recepcion_detalle set producto_snapshot=producto_snapshot ||
        jsonb_build_object('fabricante','Fabricante','procedencia','Perú','reg_sanitario',
        case when recepcion_id=$1 then 'RS-A' else 'RS-B' end) where producto_id=$2`,[a,p.id]);
    await db.exec(sql('migracion_kardex_por_lote.sql'));
    await db.exec(sql('migracion_kardex_por_lote.sql'));
    const claveLote=async acta=>(await db.query('select kardex_lote_id from kardex_movimientos where recepcion_id=$1 and producto_id=$2 and ingreso>0',[acta,p.id])).rows[0].kardex_lote_id;
    const loteA=await claveLote(a), loteB=await claveLote(b);
    assert.notEqual(loteA,loteB);

    const normalize=row=>Object.fromEntries(Object.entries(row).map(([k,v])=>[k,v instanceof Date?(k.includes('fecha')?v.toISOString().slice(0,10):v.toISOString()):v]));
    const dom=new JSDOM(fs.readFileSync('html/kardex.html','utf8'),{url:'http://localhost/html/kardex.html',runScripts:'outside-only'});
    const w=dom.window;await new Promise(r=>w.addEventListener('load',r));
    w.$=()=>({modal(){},on(){}});
    w.localStorage.setItem('sesion_usuario',JSON.stringify({usuario:'admin',rol:'admin'}));
    w.alert=m=>{throw new Error(m);};w.manejarErrorSupabase=e=>{throw e;};
    w.supabaseClient={
        from(tabla){
            if (tabla === 'productos') return {select(){return this}, async in(campo,ids){
                assert.equal(campo,'id');
                const r=await db.query('select id,fabricante,procedencia,reg_sanitario from productos where id in ('+ids.map((_,i)=>'$'+(i+1)).join(',')+')',ids);
                return {data:r.rows};
            }};
            assert.ok(['kardex_por_lote','kardex_movimientos'].includes(tabla));
            let filtros=[],params=[],limite='';
            const q={select(){return q;},order(){return q;},eq(k,v){assert.ok(['id','producto_id','recepcion_id','kardex_lote_id'].includes(k));params.push(v);filtros.push(`${k}=$${params.length}`);return q;},is(k,v){assert.equal(k,'recepcion_id');assert.equal(v,null);filtros.push('recepcion_id is null');return q;},gt(k,v){assert.ok(['salida','ingreso'].includes(k));params.push(v);filtros.push(`${k}>$${params.length}`);return q;},range(a,b){limite=` limit ${b-a+1} offset ${a}`;return q;},then(ok,fail){return db.query(`select * from ${tabla}${filtros.length?' where '+filtros.join(' and '):''} order by ${tabla==='kardex_por_lote'?'id':'created_at,id'}${limite}`,params).then(r=>({data:r.rows.map(normalize)})).then(ok,fail);}};
            return q;
        },
        async rpc(nombre,args){try{
            if(nombre==='consultar_lote_kardex')return {data:(await db.query('select * from consultar_lote_kardex($1)',[args.p_kardex_id])).rows.map(normalize)};
            if(nombre==='registrar_salida_kardex')return {data:await salida(args.p_registro,args.p_id)};
            if(nombre==='eliminar_kardex_lote') {
                await db.query('select eliminar_kardex_lote($1,$2)',[args.p_kardex_id,args.p_usuario]);
                return {data:null};
            }
            throw new Error('RPC inesperada');
        }catch(e){return {error:{code:e.code,message:e.message}};}}
    };
    w.perfilSGDEListo = Promise.resolve({ rol: 'admin' });
    w.eval(fs.readFileSync('js/cronologiaKardex.js','utf8'));
    w.eval(fs.readFileSync('js/kardex.js','utf8'));w.document.dispatchEvent(new w.Event('DOMContentLoaded'));
    for(let i=0;i<100&&!w.document.querySelector('#tabla-lista-kardex tbody tr');i++)await new Promise(r=>setTimeout(r,10));
    assert.equal(w.document.querySelectorAll('#kx-producto option').length,2);
    w.document.getElementById('kx-producto').value=loteA;await w.cargarKardex();await w.abrirSalidaKardex();
    assert.equal(w.document.getElementById('ks-producto').disabled,true);
    assert.equal(w.document.querySelectorAll('#ks-producto option').length,1);
    assert.match(w.document.getElementById('ks-disponible').textContent,/50/);
    for(const[k,v]of Object.entries({'ks-fecha':'2026-10-01','ks-cliente':'Cliente del acta A','ks-tipo-doc':'Factura','ks-num-doc':'A-UI','ks-cantidad':'25','ks-realizado':'Ana Soto','ks-verificado':'Luis Vega'}))w.document.getElementById(k).value=v;
    await w.guardarSalidaKardex({preventDefault(){}});
    assert.equal(await saldo(a),25);assert.equal(await saldo(b),300);
    const factura=(await db.query("select * from kardex_movimientos where num_doc='A-UI'")).rows[0];
    assert.equal(factura.guia_numero,null);
    assert.ok(factura.fecha_doc);
    assert.equal(factura.realizado_por,'Ana Soto');
    assert.equal(factura.verificado_por,'Luis Vega');
    assert.equal(factura.observaciones,'CONFORME');

    assert.match(w.document.getElementById('kx-cabecera').textContent,/25/);
    assert.match(w.document.querySelector('#tabla-kardex tbody').textContent,/A-UI/);
    w.document.getElementById('kx-producto').value=loteB;await w.cargarKardex();
    assert.equal(w.document.getElementById('kx-resultado').textContent,'');
    assert.doesNotMatch(w.document.querySelector('#tabla-kardex tbody').textContent,/A-UI/);
    assert.match(w.document.getElementById('kx-cabecera').textContent,/300/);
    w.document.getElementById('kx-desde').value='2026-09-26';
    w.document.getElementById('kx-hasta').value='2026-09-26';
    await w.aplicarFiltroFechas();
    assert.equal(w.document.querySelectorAll('#kx-producto option').length,2);
    w.document.getElementById('kx-buscar').value='a ui';
    w.document.getElementById('kx-desde').value=normalize(factura).fecha_doc;
    w.document.getElementById('kx-hasta').value=normalize(factura).fecha_doc;
    await w.aplicarFiltroFechas();
    assert.deepEqual([...w.document.getElementById('kx-producto').options].map(o=>o.value),[loteA]);
    w.document.getElementById('kx-buscar').value='';
    w.document.getElementById('kx-desde').value='2090-09-27';
    w.document.getElementById('kx-hasta').value='2090-09-28';
    await w.aplicarFiltroFechas();
    assert.equal(w.document.querySelectorAll('#tabla-lista-kardex tbody tr').length,0);
    assert.equal(w.document.getElementById('kx-producto').value,'');
    assert.equal(w.document.getElementById('kx-eliminar').disabled,true);
    assert.equal(w.document.querySelector('#tabla-kardex tbody').textContent,'');
    w.document.getElementById('kx-hasta').value='2026-09-20';
    await assert.rejects(w.aplicarFiltroFechas(),/posterior/);
    w.document.getElementById('kx-filtro-fechas').reset();await w.aplicarFiltroFechas();
    assert.equal(w.document.querySelectorAll('#tabla-lista-kardex tbody tr').length,2);
    for (const fila of w.document.querySelectorAll('#tabla-lista-kardex tbody tr')) {
        assert.match(fila.textContent, /R\.S\. RS-A/);
    }
    w.document.getElementById('kx-buscar').value='acta-b';await w.aplicarFiltroFechas();
    assert.deepEqual([...w.document.getElementById('kx-producto').options].map(o=>o.value),[loteB]);
    w.document.getElementById('kx-buscar').value=p.nombre.toLowerCase();await w.aplicarFiltroFechas();
    assert.equal(w.document.getElementById('kx-producto').options.length,2);
    w.document.getElementById('kx-filtro-fechas').reset();await w.aplicarFiltroFechas();
    console.log('OK filtro: fechas inclusivas, sin resultados, rango inválido y mostrar todos.');
    console.log('OK UI: un selector por acta/producto; salida fijada al Kardex; saldo propio; cambio de acta limpia aviso e historial.');

    let archivo,nombre;
    w.eval(fs.readFileSync('.test-tools/node_modules/exceljs/dist/exceljs.min.js','utf8'));
    w.Blob=Blob;w.fetch=async()=>({ok:false});w.URL.createObjectURL=blob=>{archivo=blob;return 'blob:test';};w.URL.revokeObjectURL=()=>{};
    w.HTMLAnchorElement.prototype.click=function(){nombre=this.download;};
    w.eval(fs.readFileSync('js/exportacionExcel.js','utf8'));
    const ka=normalize((await db.query('select * from kardex_por_acta where recepcion_id=$1',[a])).rows[0]);
    const movimientos=(await db.query('select * from kardex_movimientos where recepcion_id=$1 order by created_at,id',[a])).rows.map(normalize);
    await w.SGDEExcel.exportarKardexPlantilla({...ka.producto,...ka},movimientos);
    assert.ok(nombre.includes(a));
    const buffer=Buffer.from(await archivo.arrayBuffer());
    fs.writeFileSync('pruebas/Kardex_ACTA_A_ejemplo.xlsx',buffer);
    const wb=new ExcelJS.Workbook();await wb.xlsx.load(buffer);const hoja=wb.getWorksheet('KARDEX');
    assert.match(hoja.getCell('A4').value,/ACTA-A/);
    assert.equal(hoja.getCell(`F${11+movimientos.length}`).value,'STOCK: 25');
    await assert.rejects(w.SGDEExcel.exportarKardexPlantilla({...ka.producto,...ka},antesB),/otro Kardex/);
    const filaFactura=11+movimientos.findIndex(m=>m.num_doc==='A-UI');
    assert.equal(hoja.getCell(`A${filaFactura}`).value,'');
    assert.equal(hoja.getCell(`B${filaFactura}`).value,'');
    assert.equal(hoja.getCell(`C${filaFactura}`).value,'Factura');
    assert.equal(hoja.getCell(`J${filaFactura}`).value,25);
    for(const col of ['I','J','K'])assert.equal(hoja.getCell(`${col}${filaFactura}`).numFmt,'0');
    assert.equal(hoja.getCell(`L${filaFactura}`).value,'Ana Soto');
    assert.equal(hoja.getCell(`M${filaFactura}`).value,'Luis Vega');
    console.log('OK Excel: acta identificada, archivo único, saldo 25 y rechazo de movimientos ajenos.');

    const p2=(await db.query("select id from productos where codigo='D00035'")).rows[0].id;
    await db.query("update productos set reg_sanitario='RS-MULTI' where id=$1",[p.id]);
    const multiproducto=(await db.query('select registrar_recepcion_completa($1,$2) as id',[
        JSON.stringify(cabecera('ACTA-MULTI')),JSON.stringify([...detalle(60),{...detalle(90)[0],producto_id:p2}])])).rows[0].id;
    const saldomulti=async pid=>Number((await db.query('select stock from kardex_por_acta where recepcion_id=$1 and producto_id=$2',[multiproducto,pid])).rows[0].stock);
    assert.equal(await saldomulti(p.id),60);assert.equal(await saldomulti(p2),90);
    await salida(registro(multiproducto,10));
    assert.equal(await saldomulti(p.id),50);assert.equal(await saldomulti(p2),90);
    assert.equal(await saldo(a),25);assert.equal(await saldo(b),300);
    console.log('OK acta multiproducto: cada producto del acta tiene su Kardex y saldo independiente.');
    const eliminar=async(acta,producto,usuario='admin')=>db.query('select eliminar_kardex_acta($1,$2,$3)',[acta,producto,usuario]);
    await assert.rejects(eliminar(multiproducto,p2,'auxiliar'),/permiso/);
    await assert.rejects(eliminar(multiproducto,p.id),/salidas registradas/);
    const stockAntes=await total();
    // Borrar el otro producto del acta conserva el Kardex que ya tiene salidas.
    await eliminar(multiproducto,p2);
    assert.equal(await saldomulti(p.id),50);assert.equal(await total(),stockAntes);
    assert.equal(Number((await db.query('select count(*) as n from recepcion_detalle where recepcion_id=$1 and producto_id=$2',[multiproducto,p2])).rows[0].n),0);
    assert.equal(Number((await db.query('select stock from productos where id=$1',[p2])).rows[0].stock),0);
    await db.query("update productos set reg_sanitario='RS-BORRAR' where id=$1",[p.id]);
    const borrar=await acta('ACTA-BORRAR',30);
    const loteBorrar=await claveLote(borrar);
    await db.exec('create trigger prueba_auditoria before insert on log_auditoria for each row execute function prueba_auditoria_falla()');
    await assert.rejects(eliminar(borrar,p.id),/Auditoria falla/);
    await db.exec('drop trigger prueba_auditoria on log_auditoria');
    assert.equal(await saldo(borrar),30);
    await w.refrescarKardex();
    w.document.getElementById('kx-producto').value=loteBorrar;
    w.confirm=()=>false;await w.eliminarKardexSeleccionado();assert.equal(await saldo(borrar),30);
    w.confirm=()=>true;await w.eliminarKardexSeleccionado();
    assert.equal(Number((await db.query('select count(*) as n from recepciones where id=$1',[borrar])).rows[0].n),0);
    assert.equal(await total(),stockAntes);
    assert.match(w.document.getElementById('kx-resultado').textContent,/eliminado/);
    assert.equal(Number((await db.query("select count(*) as n from log_auditoria where accion='DELETE' and registro_id=$1",[loteBorrar])).rows[0].n),1);
    assert.equal(await saldo(a),25);assert.equal(await saldo(b),300);
    console.log('OK eliminar Kardex: permisos, cancelación, protección de salidas, aislamiento por producto, acta vacía, stock y auditoría atómica.');

    w.document.getElementById('kx-producto').value=loteB;
    await w.cargarKardex();await w.abrirSalidaKardex();
    for(const[k,v]of Object.entries({'ks-cliente':'Cliente','ks-tipo-doc':'Guía de remisión','ks-num-doc':'GUIA-UI','ks-cantidad':'1','ks-realizado':'Operador','ks-verificado':'Supervisor','ks-observacion-opcion':'texto','ks-observaciones':'Entrega revisada'}))w.document.getElementById(k).value=v;
    w.actualizarDocumentoSalida();w.actualizarObservacionSalida();
    assert.equal(w.document.getElementById('ks-observaciones').disabled,false);
    await w.guardarSalidaKardex({preventDefault(){}});
    const guia=(await db.query("select * from kardex_movimientos where guia_numero='GUIA-UI'")).rows[0];
    assert.equal(guia.tipo_doc,null);assert.equal(guia.num_doc,null);assert.equal(guia.fecha_doc,null);
    assert.equal(guia.observaciones,'Entrega revisada');
    await w.SGDEExcel.exportarKardexPlantilla({...ka.producto,producto_id:p.id,recepcion_id:b},[normalize(guia)]);
    const libroGuia=new ExcelJS.Workbook();await libroGuia.xlsx.load(Buffer.from(await archivo.arrayBuffer()));
    const hg=libroGuia.getWorksheet('KARDEX');
    assert.ok(hg.getCell('A11').value);assert.equal(hg.getCell('B11').value,'GUIA-UI');
    for(const col of ['C','D','E'])assert.equal(hg.getCell(`${col}11`).value,'');
    console.log('OK documentos: factura y guia excluyentes en SQL/Excel, responsables y observaciones.');

    await db.query("update productos set reg_sanitario='RS-A' where id=$1",[p.id]);
    const nuevaActa=(await db.query('select registrar_recepcion_completa($1,$2) as id',[
        JSON.stringify({...cabecera('ACTA-SEGUNDO-INGRESO'),fecha:'2026-09-29'}),
        JSON.stringify(detalle(100))
    ])).rows[0].id;
    assert.equal(await claveLote(nuevaActa),loteA);
    const grupo=async id=>(await db.query('select * from kardex_por_lote where id=$1',[id])).rows[0];
    assert.equal(Number((await grupo(loteA)).stock),125);
    assert.equal((await grupo(loteA)).actas.length,2);
    const identidadBase={fabricante:'Fabricante',procedencia:'Perú',reg_sanitario:'RS-A'};
    const identificar=async(lote,vencimiento,snapshot)=>(await db.query(
        'select fn_clave_kardex_lote(fn_identidad_kardex_lote($1,$2,$3,$4,$5)) as clave',
        [a,p.id,lote,vencimiento,JSON.stringify(snapshot)]
    )).rows[0].clave;
    assert.equal(await identificar('LOTE-COMPARTIDO','2028-05-31',identidadBase),loteA);
    assert.notEqual(await identificar('OTRO-LOTE','2028-05-31',identidadBase),loteA);
    assert.notEqual(await identificar('LOTE-COMPARTIDO','2028-06-01',identidadBase),loteA);
    for(const campo of ['fabricante','procedencia','reg_sanitario']){
        assert.notEqual(await identificar('LOTE-COMPARTIDO','2028-05-31',{...identidadBase,[campo]:'Otro'}),loteA);
    }
    const retiro=await salida({...registro(a,115),fecha:'2026-09-30'});
    assert.equal(Number(retiro.saldo),10);
    assert.equal(Number((await grupo(loteB)).stock),299);
    await assert.rejects(salida(registro(a,11)),/Stock insuficiente.*10/);
    await assert.rejects(db.query('select eliminar_acta_completa($1)',[nuevaActa]),/salidas registradas/);
    const saldos=(await db.query('select sum(stock) as total from kardex_por_lote where producto_id=$1',[p.id])).rows[0];
    assert.equal(await total(),Number(saldos.total));

    await w.refrescarKardex();
    w.document.getElementById('kx-desde').value='2026-09-29';
    w.document.getElementById('kx-hasta').value='2026-09-29';
    w.document.getElementById('kx-buscar').value='segundo-ingreso';
    await w.aplicarFiltroFechas();
    assert.deepEqual([...w.document.getElementById('kx-producto').options].map(o=>o.value),[loteA]);
    const consolidado=await w.leerMovimientosKardex(loteA);
    assert.ok(consolidado.some(m=>m.recepcion_id===a));
    assert.ok(consolidado.some(m=>m.recepcion_id===nuevaActa && Number(m.saldo)===150));
    assert.equal(consolidado.at(-1).saldo,10);
    assert.ok(consolidado.some(m=>Number(m.salida)>0));
    assert.ok(consolidado.some(m=>Number(m.ingreso)>0));
    for(const accion of ['editar-movimiento','eliminar-movimiento','eliminar-ingreso'])
        assert.ok(w.document.querySelector('#tabla-kardex .'+accion),accion);
    for (const entrada of [true,false]) {
        const fila=w.document.querySelector(entrada ? '#tabla-kardex .eliminar-ingreso' : '#tabla-kardex .eliminar-movimiento').closest('tr');
        await w.manejarAccionKardex({target:fila.querySelector('.editar-movimiento')});
        assert.equal(w.document.getElementById('km-ingreso').readOnly,!entrada);
        assert.equal(w.document.getElementById('km-salida').readOnly,entrada);
        assert.ok(w.document.getElementById('form-movimiento').checkValidity());
    }
    const ficha=await grupo(loteA);
    await w.SGDEExcel.exportarKardexPlantilla({...ficha.producto,...ficha},consolidado);
    const libroLote=new ExcelJS.Workbook();await libroLote.xlsx.load(Buffer.from(await archivo.arrayBuffer()));
    const hojaLote=libroLote.getWorksheet('KARDEX');
    consolidado.forEach((m,i)=>{
        for(const [col,campo] of [['I','ingreso'],['J','salida'],['K','saldo']])
            assert.equal(hojaLote.getCell(col+(11+i)).value,Number(m[campo]));
    });
    assert.match(hojaLote.getCell('A4').value,/ACTAS DE ORIGEN: 2/);
    assert.equal(hojaLote.getCell(`F${11+consolidado.length}`).value,'STOCK: 10');
    console.log('OK Kardex por lote: actas de distintas fechas, saldo consolidado, búsqueda y Excel.');
    await w.SGDEExcel.exportarActaExcel({
        ...cabecera('ACTA-EXCEL'),
        recepcion_detalle: [...Array.from({length:15},()=>detalle(25)[0]),detalle(1.5)[0]]
    });
    const libroActa=new ExcelJS.Workbook();await libroActa.xlsx.load(Buffer.from(await archivo.arrayBuffer()));
    const hojaActa=libroActa.worksheets[0];
    for(const col of ['A','B']){
        assert.equal(hojaActa.getCell(`${col}9`).value,25);
        assert.equal(hojaActa.getCell(`${col}9`).numFmt,'0');
        assert.equal(hojaActa.getCell(`${col}24`).value,1.5);
    }
    assert.equal(hojaActa.pageSetup.fitToWidth,1);
    assert.equal(hojaActa.pageSetup.fitToHeight,0);
    assert.equal(hojaActa.pageSetup.printTitlesRow,'2:8');
    await db.exec(`insert into auth.users values(gen_random_uuid());
        create function auth.uid() returns uuid language sql as $$select id from auth.users limit 1$$;
        update usuarios set auth_user_id=auth.uid() where username='admin';`);
    await db.exec(sql('migracion_mejoras_26122026.sql'));
    await db.exec(`insert into recepciones(fecha,guia_numero,proveedor,usuario_registro,created_at) values
        ('2026-12-31','PRE','Proveedor','admin','2026-12-23 04:59:59+00'),
        ('2026-12-22','POST','Proveedor','admin','2026-12-23 05:00:00+00')`);
    await db.exec(sql('migracion_codigo_recepcion.sql'));
    await db.exec("update recepciones set codigo_recepcion='12 - 70' where guia_numero='PRE'");
    assert.equal((await db.query("select codigo_recepcion from recepciones where guia_numero='PRE'")).rows[0].codigo_recepcion,null);
    assert.equal((await db.query("select codigo_recepcion from recepciones where guia_numero='POST'")).rows[0].codigo_recepcion,'12 - 01');
    const guardarCodigo = async (id, guia, codigo) => (await db.query(
        'select guardar_acta_con_codigo($1,$2,$3) id',
        [id,JSON.stringify({...cabecera(guia),fecha:'2030-12-01',codigo_recepcion:codigo}),JSON.stringify([{...detalle(1)[0],lote:'DIC-TEST'}])]
    )).rows[0].id;
    const leerCodigo = async id => (await db.query('select codigo_recepcion from recepciones where id=$1',[id])).rows[0].codigo_recepcion;
    const dic = await guardarCodigo(null,'DIC-A','');
    assert.equal(await leerCodigo(dic),'12 - 01');
    await guardarCodigo(dic,'DIC-A','12 - 07');
    assert.equal(await leerCodigo(dic),'12 - 07');
    await assert.rejects(guardarCodigo(null,'DIC-B','12 - 07'),/recepcion_codigo_anual/);
    const inicial=await total();
    const modificado=[{...detalle(23)[0],fabricante:'Laboratorio Z',procedencia:'Chile',lote:'Z99'}];
    const crearZ=async guia=>(await db.query('select registrar_recepcion_completa($1,$2) id',
        [JSON.stringify(cabecera(guia)),JSON.stringify(modificado)])).rows[0].id;
    const z1=await crearZ('Z-1'), z2=await crearZ('Z-2');
    const mov=(await db.query('select * from kardex_movimientos where recepcion_id=$1',[z1])).rows[0];
    assert.equal(mov.kardex_identidad.fabricante,'Laboratorio Z');
    assert.equal(mov.kardex_identidad.procedencia,'Chile');
    await assert.rejects(db.query('select eliminar_ingreso_kardex($1,24,$2)',[mov.id,z1]),/cambi/);
    await db.query('select eliminar_ingreso_kardex($1,23,$2)',[mov.id,z1]);
    assert.equal(await total(),inicial+23);
    assert.equal(Number((await grupo(await claveLote(z2))).stock),23);
    const entradaZ=(await db.query('select id from kardex_movimientos where recepcion_id=$1',[z2])).rows[0];
    const salidaZ=randomUUID();
    await salida({...registro(z2,10),lote:'Z99'},salidaZ);
    await assert.rejects(db.query('select eliminar_ingreso_kardex($1,23,$2)',[entradaZ.id,z2]),/último ingreso/);
    // Simular filas históricas anteriores al requisito de acta en la base local.
    const antiguo=randomUUID(), pendienteZ=randomUUID();
    await db.exec('begin; set local session_replication_role=replica');
    await db.query(`insert into kardex_movimientos(id,producto_id,lote,ingreso,salida)
        values ($1,$3,'H0926003',1000,0),($2,$3,'H0926003',0,5)`,[antiguo,pendienteZ,p.id]);
    await db.exec('commit');
    await assert.rejects(db.query('select eliminar_ingreso_kardex($1,1000,null)',[antiguo]),/salida sin acta/);
    await db.query('delete from kardex_movimientos where id=$1',[pendienteZ]);
    await db.query('select eliminar_ingreso_kardex($1,1000,null)',[antiguo]);
    assert.equal(await total(),inicial+13);
    assert.equal(Number((await grupo(await claveLote(z2))).stock),13);
    console.log('OK ingreso sin acta: protege la salida pendiente y conserva salidas de otros lotes.');
    const corregir=n=>db.query('select corregir_ingreso_kardex($1,23,$2,$3)',[entradaZ.id,z2,n]);
    await assert.rejects(corregir(5),/negativo/);
    await corregir(32);
    assert.equal(await total(),inicial+22);
    assert.equal(Number((await db.query('select cant_recibida from recepcion_detalle where recepcion_id=$1',[z2])).rows[0].cant_recibida),32);
    await db.query('update kardex_movimientos set salida=12 where id=$1',[salidaZ]);
    assert.equal(await total(),inicial+20);
    await db.query('delete from kardex_movimientos where id=$1',[salidaZ]);
    await db.query('select eliminar_acta_completa($1)',[z2]);
    assert.equal(await total(),inicial);
    const z3=await crearZ('Z-3'), z4=await crearZ('Z-4'), z5=await crearZ('Z-5');
    const retiroZ=randomUUID();
    await salida({...registro(z3,15),lote:'Z99'},retiroZ);
    const borrarZ=id=>db.query('select eliminar_acta_completa($1)',[id]);
    await borrarZ(z5);
    assert.equal(await total(),inicial+31);
    await borrarZ(z3);
    assert.equal(await total(),inicial+8);
    const leerRetiro=async()=> (await db.query('select * from kardex_movimientos where id=$1',[retiroZ])).rows[0];
    assert.equal((await leerRetiro()).recepcion_id,z4);
    assert.equal(Number((await leerRetiro()).saldo),8);
    await assert.rejects(borrarZ(z4),/faltarían 15/);
    assert.equal(await total(),inicial+8);
    assert.equal(Number((await leerRetiro()).salida),15);
    console.log('OK eliminar acta con salidas compartidas, reasignación y reversión por faltante.');
    w.close();await db.close();
})().catch(e=>{console.error(e);process.exit(1);});
