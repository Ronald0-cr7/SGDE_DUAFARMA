const assert = require('node:assert/strict');
const fs = require('node:fs');
const contexto = {};
Function('window', fs.readFileSync('js/cronologiaKardex.js','utf8'))(contexto);
const calcular = contexto.prepararKardex;
const base = {producto_id:'P', lote:'A', fecha:'2026-09-02', saldo:999};
const movimientos = [
    {...base, salida:2, realizado_por:'Ana'},
    {...base, ingreso:'7', hora:'15:00'},
    {...base, salida:3, hora:'10:00'},
    {...base, ingreso:4, realizado_por:'Samer Hasnain', verificado_por:'TAYLOR LUJAN'},
    {...base, ingreso:20, lote:'B'},
    {...base, ingreso:30, producto_id:'Q'},
    {...base, ingreso:5, fecha:'2026-09-01'}
].map(Object.freeze);
const filas = calcular(movimientos);
assert.deepEqual(filas.map(m=>m.saldo), [5,9,20,30,6,13,11]);
assert.equal(filas[1].realizado_por,'SAMER HASNAIN');
assert.equal(filas[1].verificado_por,'Taylor Lujan');
assert.equal(filas.at(-1).realizado_por,'Ana');
assert.equal(filas[0].verificado_por,undefined);
assert.deepEqual(calcular(filas),filas);
assert.equal(calcular([...movimientos,{...base,ingreso:2}]).at(-1).saldo,13);
assert.equal(calcular(movimientos.slice(1)).at(-1).saldo,13);
assert.equal(calcular(movimientos.map(m=>m.hora==='10:00'?{...m,salida:1}:m)).at(-1).saldo,13);
console.log('OK cronologia, responsables y saldos por producto y lote');
