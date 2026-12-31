const assert = require('node:assert/strict');
const fs = require('node:fs');
const {JSDOM} = require('../.test-tools/node_modules/jsdom');

(async()=>{
    const {window:w} = new JSDOM(fs.readFileSync('html/recepcion.html','utf8'),
        {url:'http://localhost/html/recepcion.html',runScripts:'outside-only'});
    await new Promise(resolve=>w.addEventListener('load',resolve));
    const filas = Array.from({length:501},(_,id)=>({id,fecha:'2026-09-29',
        created_at:'2026-09-29T15:00:00Z',guia_numero:'T-'+id}));
    filas.push({id:502,codigo_recepcion:'09 - 01',fecha:'2026-09-30',created_at:'2026-10-02T04:59:00Z',
        guia_numero:'F001 - 00002548',recepcion_detalle:[{count:3}]});
    w.supabaseClient={from(tabla){
        assert.equal(tabla,'recepciones');
        let datos=filas;
        const valor=(k,v)=>k==='fecha'?v:Date.parse(v);
        return {
            select(){return this;},order(){return this;},
            gte(k,v){datos=datos.filter(r=>valor(k,r[k])>=valor(k,v));return this;},
            lte(k,v){datos=datos.filter(r=>valor(k,r[k])<=valor(k,v));return this;},
            lt(k,v){datos=datos.filter(r=>valor(k,r[k])<valor(k,v));return this;},
            range(a,b){return {data:datos.slice(a,b+1)};}
        };
    }};
    w.manejarErrorSupabase=e=>{throw e;};
    w.eval(fs.readFileSync('js/recepcion.js','utf8'));
    const campo=id=>w.document.getElementById('buscar-acta-'+id);
    const buscar=async(guia='',fecha='',hasta='',tipo='fecha')=>{
        for(const [k,v] of Object.entries({guia,fecha,hasta,tipo})) campo(k).value=v;
        await w.cargarRecepciones();
        return w.document.querySelector('#tabla-recepciones tbody').textContent;
    };
    assert.match(await buscar('f00100002548'),/30.09.2026/);
    assert.equal(w.document.querySelector('#tabla-recepciones tbody td').textContent,'09 - 01');
    assert.match(await buscar('2548','2026-09-30'),/F001/);
    assert.match(await buscar('','2026-09-30'),/F001/);
    assert.doesNotMatch(await buscar('2548','2026-09-29'),/F001/);
    assert.match(await buscar('2548','2026-09-29','2026-09-30'),/F001/);
    assert.match(await buscar('','2026-10-01','','created_at'),/F001/);
    assert.match(await buscar('t 500'),/T-500/);
    await buscar('','2026-10-02','2026-10-01');
    assert.match(w.document.getElementById('estado-actas').textContent,/posterior/);
    await buscar();
    assert.equal(w.document.querySelectorAll('#tabla-recepciones tbody tr').length,25);
    w.close();
    console.log('OK búsqueda de actas, segunda página, fechas, guías y facturas');
})().catch(e=>{console.error(e);process.exit(1);});
