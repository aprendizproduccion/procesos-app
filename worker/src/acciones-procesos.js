// Módulo Procesos del rol Planeación (F5): el catálogo de procesos. Todas las
// acciones van en PERMISOS_POR_ACCION de index.js como ["planeacion"].
//
// Un proceso es único: un nombre específico con su estándar y su link (si
// hay), y se asigna a los pedidos que lo necesiten. La tabla `procesos` sigue
// siendo la asignación proceso-pedido (la hoja repetía el proceso en una fila
// por pedido); su estándar y su link pasan a ser copia del catálogo.
//
// P1 (funciona antes del corte, sin interruptor: el pull no toca
// catalogo_procesos): ver el catálogo y los procesos que se usan en los
// pedidos pero no están en él; crear, editar, marcar como general, desactivar,
// eliminar (inactivo y sin uso) y agregar al catálogo los que están en uso.
// Lo que se cambia aquí todavía no llega a los pedidos: eso va con el
// interruptor `procesos` (corte único de F4).
//
// P2 (el catálogo manda en los pedidos): el formulario de pedido solo elige
// procesos activos del catálogo (acciones-planeacion.js). Con el interruptor
// `procesos`, editar el estándar, el link o el nombre de un proceso lo cambia
// también en todos los pedidos que lo tienen (el nombre, solo sin registros),
// y alinearProcesosPedidos iguala una vez todas las filas de `procesos` con el
// catálogo en la ventana del corte. Los registros guardados conservan su
// estándar.
//
// P3 (01-12): cargarProcesos agrega al catálogo varios procesos pegados desde
// Excel (nombre, estándar y link). Solo crea: lo que ya está igual se omite y
// lo que está distinto se cambia con Editar.
//
// R (01-12): recalcular el estándar de los registros ya enviados. Un registro
// copia el estándar del proceso al enviarse; si después se corrige el
// estándar (en la hoja hasta el corte, en el catálogo después), el registro
// se queda con el viejo. obtenerEstandaresDesfasados lista las combinaciones
// pedido + proceso con registros de otro estándar, y
// recalcularEstandarRegistros las iguala al estándar actual del pedido, con
// confirmación. Después del corte, editar el estándar en el catálogo devuelve
// las combinaciones que quedaron desfasadas para preguntar ahí mismo.
//
// M (02-12): mover registros a otro proceso del mismo pedido. Cuando el
// proceso se renombró en la hoja (o se eligió el equivocado), los registros
// quedan con un nombre que ya no está en su pedido o con el proceso que no
// era. obtenerEstandaresDesfasados devuelve también los que tienen un proceso
// fuera de su pedido, obtenerProcesosRegistrosPedido da los procesos y los
// registros de un pedido, y moverRegistrosProceso los pasa al proceso
// destino con su nombre y su estándar.

import {
  _normalizarPedido,
  _exigirCatalogoEnApp,
  _ahoraISO,
  _pedidoEstaCompleto,
  _actualizarSeguimientoPedido,
} from "./d1-negocio.js";
import {
  _pushFilaRegistroYMarcar,
  _pushSeguimientoYMarcar,
} from "./push-sheets.js";
import { PROCESOS_GENERALES } from "./acciones-planeacion.js";

const MAX_ESTANDAR = 100000;
const MAX_LARGO_NOMBRE = 300;
const MAX_LARGO_LINK = 1000;
const MAX_IDS_BLOQUE = 1000;

function _limpiar(texto) {
  return String(texto || "")
    .trim()
    .replace(/\s+/g, " ");
}

function _redondear2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function _linkValido(link) {
  return !link || /^https?:\/\/\S+$/i.test(link);
}

// Fila de auditoria_catalogos con la cédula y el nombre de la sesión.
function _auditoria(env, sesion, fila) {
  return env.DB.prepare(
    "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
      "VALUES ('catalogo_procesos', ?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    fila.llave,
    fila.accion,
    fila.antes === undefined ? null : JSON.stringify(fila.antes),
    fila.despues === undefined ? null : JSON.stringify(fila.despues),
    sesion.cedula,
    sesion.nombre || "",
    _ahoraISO(),
  );
}

// Igual que _auditoria, con una guarda: si `condicion` se cumple, hecho_en
// queda NULL contra su NOT NULL y D1 deshace el batch completo.
function _auditoriaConGuarda(env, sesion, fila, condicion, binds) {
  return env.DB.prepare(
    "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
      "SELECT ?, ?, ?, ?, ?, ?, ?, CASE WHEN " +
      condicion +
      " THEN NULL ELSE ? END",
  ).bind(
    fila.tabla || "catalogo_procesos",
    fila.llave,
    fila.accion,
    fila.antes === undefined ? null : JSON.stringify(fila.antes),
    fila.despues === undefined ? null : JSON.stringify(fila.despues),
    sesion.cedula,
    sesion.nombre || "",
    ...binds,
    _ahoraISO(),
  );
}

// true si el catálogo de procesos ya es de la app (interruptor `procesos`).
async function _procesosEnApp(env) {
  try {
    await _exigirCatalogoEnApp(env, "procesos");
    return true;
  } catch (err) {
    return false;
  }
}

// Minúsculas como las hace LOWER() de SQLite: solo A-Z. Así se compara con
// _obtenerProcesoValidado, que busca el proceso de un registro con lower().
function _minusculasSql(texto) {
  return String(texto).replace(/[A-Z]/g, (c) => c.toLowerCase());
}

// Valida nombre, estándar (obligatorio, desde 0, 2 decimales), link (vacío o
// http(s)://) y general.
function _procesoValidado(datos) {
  const nombre = _limpiar(datos.nombre);
  const clave = _normalizarPedido(nombre);
  if (!clave) throw new Error("Escribe el nombre del proceso.");
  if (nombre.length < 2) throw new Error("El nombre del proceso es muy corto.");
  if (nombre.length > MAX_LARGO_NOMBRE)
    throw new Error(
      "El nombre del proceso pasa de " + MAX_LARGO_NOMBRE + " caracteres.",
    );
  const crudo = datos.estandar;
  const estandar = _redondear2(
    typeof crudo === "string" ? crudo.trim().replace(",", ".") : crudo,
  );
  if (
    crudo === "" ||
    crudo === null ||
    crudo === undefined ||
    (typeof crudo === "string" && !/^\d+([.,]\d+)?$/.test(crudo.trim())) ||
    !Number.isFinite(estandar) ||
    estandar < 0 ||
    estandar > MAX_ESTANDAR
  )
    throw new Error(
      "El estándar debe ser un número desde 0 hasta " + MAX_ESTANDAR + ".",
    );
  const link = String(datos.link || "").trim();
  if (link.length > MAX_LARGO_LINK)
    throw new Error("El link pasa de " + MAX_LARGO_LINK + " caracteres.");
  if (!_linkValido(link))
    throw new Error("El link debe empezar por http:// o https://.");
  if (datos.general !== undefined && typeof datos.general !== "boolean")
    throw new Error("Falta indicar si el proceso es general.");
  return { nombre, clave, estandar, link, general: datos.general === true };
}

// Uso de cada nombre normalizado en los pedidos (tabla procesos) y en los
// registros (anulados incluidos: también guardan el nombre).
async function _usoProcesos(env) {
  const { results: filas } = await env.DB.prepare(
    "SELECT pr.id, pr.nombre_proceso AS nombre, pr.unidades_hora_estandar AS estandar, " +
      "COALESCE(pr.link_procesos, '') AS link, pr.numero_pedido AS pedido, " +
      "COALESCE(f.fecha, '') AS fecha FROM procesos pr LEFT JOIN " +
      "(SELECT numero_pedido, MIN(fecha) AS fecha FROM pedidos GROUP BY numero_pedido) f " +
      "ON f.numero_pedido = pr.numero_pedido",
  ).all();
  const { results: regs } = await env.DB.prepare(
    "SELECT proceso, COUNT(*) AS n, MAX(fecha) AS ultima FROM registros GROUP BY proceso",
  ).all();

  const uso = new Map();
  const grupo = (clave) => {
    if (!uso.has(clave))
      uso.set(clave, {
        escrituras: new Map(),
        estandares: new Map(),
        filas: [],
        pedidos: new Set(),
        registros: 0,
        ultimoUso: "",
        reciente: null,
      });
    return uso.get(clave);
  };
  filas.forEach((r) => {
    const nombre = _limpiar(r.nombre);
    const clave = _normalizarPedido(nombre);
    if (!clave) return;
    const g = grupo(clave);
    g.escrituras.set(nombre, (g.escrituras.get(nombre) || 0) + 1);
    const estandar = _redondear2(Number(r.estandar) || 0);
    g.estandares.set(estandar, (g.estandares.get(estandar) || 0) + 1);
    g.filas.push({
      id: r.id,
      pedido: String(r.pedido),
      estandar,
      link: String(r.link || "").trim(),
    });
    g.pedidos.add(String(r.pedido));
    const fecha = String(r.fecha || "");
    if (fecha > g.ultimoUso) g.ultimoUso = fecha;
    const masNuevo =
      !g.reciente ||
      fecha > g.reciente.fecha ||
      (fecha === g.reciente.fecha && r.id > g.reciente.id);
    if (masNuevo)
      g.reciente = {
        id: r.id,
        fecha,
        estandar,
        link: String(r.link || "").trim(),
      };
  });
  // Un nombre que solo queda en registros (su pedido ya no está) también
  // cuenta: un proceso del catálogo con ese nombre no se renombra ni se borra.
  regs.forEach((r) => {
    const clave = _normalizarPedido(r.proceso);
    if (!clave) return;
    const g = grupo(clave);
    g.registros += Number(r.n) || 0;
    const ultima = String(r.ultima || "");
    if (ultima > g.ultimoUso) g.ultimoUso = ultima;
  });

  uso.forEach((g) => {
    g.nombre = g.escrituras.size
      ? [...g.escrituras.entries()].sort(
          (a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "es"),
        )[0][0]
      : "";
    // Estándares usados, el más frecuente primero.
    g.listaEstandares = [...g.estandares.entries()]
      .sort((a, b) => b[1] - a[1] || b[0] - a[0])
      .map((e) => e[0]);
  });
  return uso;
}

async function _procesoPorId(env, id) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw new Error("Falta el proceso.");
  const fila = await env.DB.prepare(
    "SELECT id, nombre, clave, estandar, link, general, activo FROM catalogo_procesos WHERE id = ?",
  )
    .bind(n)
    .first();
  if (!fila)
    throw new Error("El proceso ya no está en el catálogo. Recarga la lista.");
  return fila;
}

function _errorUnico(err) {
  return /UNIQUE/i.test(String(err && err.message))
    ? new Error("Ya hay un proceso con ese nombre en el catálogo.")
    : err;
}

// true si algún pedido tiene el proceso en dos filas (escrito con otras
// mayúsculas, tildes o espacios): renombrar las juntaría en el mismo nombre.
function _repetidoEnPedido(g) {
  const vistos = new Set();
  return g.filas.some((f) => {
    if (vistos.has(f.pedido)) return true;
    vistos.add(f.pedido);
    return false;
  });
}

function _textoUso(g) {
  const partes = [];
  if (g.pedidos.size)
    partes.push(
      g.pedidos.size + (g.pedidos.size === 1 ? " pedido" : " pedidos"),
    );
  if (g.registros)
    partes.push(g.registros + (g.registros === 1 ? " registro" : " registros"));
  return partes.join(" y ");
}

// Un nombre nuevo (crear o renombrar) no puede ser el de otro proceso del
// catálogo ni el de un proceso que ya se usa fuera de él: ese se agrega desde
// "En uso, fuera del catálogo".
async function _exigirNombreLibre(env, clave, uso, idPropio) {
  const otro = await env.DB.prepare(
    "SELECT id, nombre, activo FROM catalogo_procesos WHERE clave = ?",
  )
    .bind(clave)
    .first();
  if (otro && otro.id !== idPropio)
    throw new Error(
      'Ya está en el catálogo como "' +
        otro.nombre +
        '"' +
        (otro.activo === 1 ? "." : " (inactivo): reactívalo."),
    );
  const g = uso.get(clave);
  if (!otro && g && g.pedidos.size)
    throw new Error(
      'El nombre "' +
        g.nombre +
        '" ya se usa en ' +
        _textoUso(g) +
        ': agrégalo desde "En uso, fuera del catálogo".',
    );
}

const FILAS_POR_SENTENCIA = 400;
const MAX_LISTA_VISTA = 50;
const MAX_AUDITORIA = 1500000;

// ---------------- P3: pegar procesos desde Excel (01-12) ----------------

const MAX_FILAS_CARGA_PROC = 300;
const MAX_LARGO_CARGA_PROC = 400000;

// Encabezado: si la primera línea nombra las columnas (nombre o proceso y
// estándar), dice en qué columna está cada dato; si no, devuelve null y el
// orden es Nombre, Estándar, Link.
function _columnasCargaProcesos(celdas) {
  const columnas = {};
  celdas.forEach((celda, i) => {
    const t = _normalizarPedido(celda);
    let campo = "";
    if (t.includes("estandar") || t.includes("unidadeshora"))
      campo = "estandar";
    else if (t.includes("link") || t.includes("enlace")) campo = "link";
    else if (t.includes("nombre") || t.includes("proceso")) campo = "nombre";
    if (campo && columnas[campo] === undefined) columnas[campo] = i;
  });
  return columnas.nombre !== undefined && columnas.estandar !== undefined
    ? columnas
    : null;
}

// Lee la carga y revisa cada fila con las reglas de crear (_procesoValidado y
// _exigirNombreLibre), sin escribir. Estados: "nuevo", "igual" (ya está en el
// catálogo con el mismo estándar y link: se omite) o "error". Las líneas se
// numeran como en el texto pegado.
function _analizarCargaProcesos(texto, catalogo, uso) {
  let columnas = null;
  let primera = true;
  const lineas = [];
  String(texto || "")
    .split(/\r\n|\r|\n/)
    .forEach((linea, i) => {
      if (!linea.trim()) return;
      const celdas = linea.split("\t").map((c) => c.trim());
      if (primera) {
        primera = false;
        columnas = _columnasCargaProcesos(celdas);
        if (columnas) return;
      }
      lineas.push({ linea: i + 1, celdas });
    });
  if (lineas.length > MAX_FILAS_CARGA_PROC)
    throw new Error(
      "Son " +
        lineas.length +
        " procesos: el máximo por carga es " +
        MAX_FILAS_CARGA_PROC +
        ". Divide la carga en partes.",
    );
  const indice = columnas || { nombre: 0, estandar: 1, link: 2 };
  const vistas = new Map();
  const filas = lineas.map(({ linea, celdas }) => {
    const celda = (c) =>
      indice[c] === undefined ? "" : celdas[indice[c]] || "";
    const fila = {
      linea,
      estado: "nuevo",
      nombre: celda("nombre"),
      estandar: celda("estandar"),
      link: celda("link"),
      mensaje: "",
    };
    try {
      if (!columnas && celdas.length === 1)
        throw new Error(
          "Copia las filas desde Excel: las columnas van separadas por tabulador.",
        );
      if (!columnas && celdas.slice(3).some(Boolean))
        throw new Error("Sobran columnas: van Nombre, Estándar y Link.");
      // "1.200" puede ser mil doscientos o 1,2: no se adivina.
      if (/^\d{1,3}(\.\d{3})+$/.test(fila.estandar))
        throw new Error(
          'Estándar "' +
            fila.estandar +
            '": escríbelo sin punto de miles (1200) o con coma si es decimal (1,2).',
        );
      const p = _procesoValidado({
        nombre: fila.nombre,
        estandar: fila.estandar,
        link: fila.link,
      });
      fila.nombre = p.nombre;
      fila.estandar = p.estandar;
      fila.link = p.link;
      if (vistas.has(p.clave))
        throw new Error(
          "Repetido: ya está en la línea " + vistas.get(p.clave) + ".",
        );
      vistas.set(p.clave, linea);
      const c = catalogo.get(p.clave);
      if (c) {
        if (c.activo !== 1)
          throw new Error(
            'Está inactivo en el catálogo como "' + c.nombre + '": reactívalo.',
          );
        if (
          _redondear2(c.estandar) !== p.estandar ||
          String(c.link || "") !== p.link
        )
          throw new Error(
            'Ya está en el catálogo como "' +
              c.nombre +
              '" con estándar ' +
              _redondear2(c.estandar) +
              (c.link ? " y otro link" : " y sin link") +
              ": cámbialo con Editar.",
          );
        fila.estado = "igual";
        fila.nombre = c.nombre;
        return fila;
      }
      const g = uso.get(p.clave);
      if (g && g.pedidos.size)
        throw new Error(
          "Ya se usa en " +
            _textoUso(g) +
            ': agrégalo desde "En uso, fuera del catálogo".',
        );
      Object.defineProperty(fila, "clave", {
        value: p.clave,
        enumerable: false,
      });
    } catch (err) {
      fila.estado = "error";
      fila.mensaje = err.message;
    }
    return fila;
  });
  const nuevos = filas.filter((f) => f.estado === "nuevo");
  return {
    filas,
    nuevos,
    resumen: {
      filas: filas.length,
      nuevos: nuevos.length,
      iguales: filas.filter((f) => f.estado === "igual").length,
      errores: filas.filter((f) => f.estado === "error").length,
    },
  };
}

// Plan de la alineación de P2 (ventana del corte), sin escribir. Cada fila de
// `procesos` toma el estándar y el link de su proceso del catálogo, y también
// su nombre, salvo que tenga registros que ya no encontrarían su proceso:
// _obtenerProcesoValidado lo busca con lower(), que no quita tildes ni
// espacios. Un proceso repetido en un pedido con otra escritura queda en una
// sola fila; las demás se borran si ningún registro depende de ellas. Las
// filas de procesos que faltan en el catálogo no se tocan (van en `fuera`).
async function _planAlineacion(env) {
  const { results: filas } = await env.DB.prepare(
    "SELECT id, nombre_proceso AS nombre, unidades_hora_estandar AS estandar, " +
      "COALESCE(link_procesos, '') AS link, numero_pedido AS pedido FROM procesos ORDER BY id",
  ).all();
  const { results: regs } = await env.DB.prepare(
    "SELECT numero_pedido AS pedido, LOWER(TRIM(proceso)) AS proceso, COUNT(*) AS n " +
      "FROM registros GROUP BY numero_pedido, LOWER(TRIM(proceso))",
  ).all();
  const { results: cat } = await env.DB.prepare(
    "SELECT clave, nombre, estandar, link FROM catalogo_procesos",
  ).all();
  const marca = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(MAX(actualizado_en), '') AS ultimo FROM catalogo_procesos",
  ).first();

  const catalogo = new Map(cat.map((c) => [String(c.clave), c]));
  // Registros que encuentran cada fila: mismo pedido y mismo lower().
  const dependen = new Map(
    regs.map((r) => [r.pedido + "\n" + r.proceso, Number(r.n) || 0]),
  );
  const grupos = new Map();
  const fuera = new Map();
  filas.forEach((f) => {
    const nombre = String(f.nombre == null ? "" : f.nombre);
    const clave = _normalizarPedido(nombre);
    if (!clave) return;
    if (!catalogo.has(clave)) {
      if (!fuera.has(clave)) fuera.set(clave, _limpiar(nombre));
      return;
    }
    const pedido = String(f.pedido);
    const k = pedido + "\n" + clave;
    if (!grupos.has(k)) grupos.set(k, { clave, pedido, filas: [] });
    grupos.get(k).filas.push({
      id: f.id,
      pedido,
      nombre,
      estandar: Number(f.estandar) || 0,
      link: String(f.link || ""),
      registros: dependen.get(pedido + "\n" + _minusculasSql(nombre)) || 0,
    });
  });

  const cambios = [];
  const borrar = [];
  const quedan = [];
  const riesgo = []; // { p, n }: registros que no deben llegar antes del batch
  grupos.forEach((grupo) => {
    const c = catalogo.get(grupo.clave);
    const nombreC = String(c.nombre);
    const destino = {
      estandar: Number(c.estandar) || 0,
      link: String(c.link || ""),
    };
    const mismoLower = (a, b) => _minusculasSql(a) === _minusculasSql(b);
    grupo.filas.forEach((f) => {
      f.final =
        !f.registros || mismoLower(f.nombre, nombreC) ? nombreC : f.nombre;
    });
    // Repetidos: queda la fila con registros y el nombre del catálogo; si
    // no, la que tenga registros, luego la del nombre del catálogo. Entre
    // iguales, la que ya está escrita como en el catálogo y después la más
    // vieja.
    const puntaje = (f) =>
      (f.registros ? 4 : 0) +
      (f.final === nombreC ? 2 : 0) +
      (f.nombre === nombreC ? 1 : 0);
    const orden = [...grupo.filas].sort(
      (a, b) => puntaje(b) - puntaje(a) || a.id - b.id,
    );
    const guardada = orden[0];
    const conservar = [guardada];
    orden.slice(1).forEach((f) => {
      if (!f.registros || mismoLower(f.nombre, guardada.final)) {
        borrar.push({
          id: f.id,
          pedido: f.pedido,
          nombre: f.nombre,
          estandar: f.estandar,
          link: f.link,
          queda: guardada.final,
        });
        if (!mismoLower(f.nombre, guardada.final))
          riesgo.push({ p: f.pedido, n: _minusculasSql(f.nombre) });
      } else {
        conservar.push(f);
        quedan.push({ pedido: f.pedido, nombres: [guardada.final, f.nombre] });
      }
    });
    conservar.forEach((f) => {
      if (
        f.final === f.nombre &&
        f.estandar === destino.estandar &&
        f.link === destino.link
      )
        return;
      cambios.push({
        id: f.id,
        pedido: f.pedido,
        antes: { nombre: f.nombre, estandar: f.estandar, link: f.link },
        despues: { nombre: f.final, ...destino },
      });
      if (!mismoLower(f.nombre, f.final))
        riesgo.push({ p: f.pedido, n: _minusculasSql(f.nombre) });
    });
  });

  const contar = (campo) =>
    cambios.filter((c) => c.antes[campo] !== c.despues[campo]).length;
  return {
    cambios,
    borrar,
    quedan,
    riesgo,
    fuera: [...fuera.values()].sort((a, b) => a.localeCompare(b, "es")),
    marca: { n: Number(marca.n) || 0, ultimo: String(marca.ultimo || "") },
    resumen: {
      filas: filas.length,
      cambian: cambios.length,
      estandar: contar("estandar"),
      link: contar("link"),
      nombre: contar("nombre"),
      repetidosQuitados: borrar.length,
      repetidosQuedan: quedan.length,
      pedidos: new Set(cambios.concat(borrar).map((x) => x.pedido)).size,
      fuera: fuera.size,
    },
  };
}

// ---- R: registros con un estándar distinto del actual de su pedido ----

const MAX_COMBINACIONES_RECALCULO = 200;
// Hasta este número de filas la hoja Registros se actualiza al momento; más,
// las escribe la reconciliación (50 cada 10 min).
const MAX_PUSH_INMEDIATO = 10;

// Eficiencia de un grupo de registros activos: unidades de los que tienen
// estándar ÷ (tiempo × estándar), como _datosSeguimientoPedido. null si no
// hay tiempo esperado.
function _eficienciaGrupo(unidades, esperado) {
  return esperado > 0 ? Math.round((unidades / esperado) * 100) : null;
}

// Combinaciones pedido + proceso cuyo pedido tiene hoy otro estándar que el
// de algunos de sus registros (anulados incluidos: al reactivarse deben
// quedar bien). El proceso del registro se busca como en
// _obtenerProcesoValidado: mismo pedido y lower() del nombre. Con `pedidos`
// (lista) solo mira esos pedidos (usa el índice de numero_pedido); sin ella,
// todos los registros.
async function _combinacionesDesfasadas(env, pedidos) {
  const filtro = pedidos
    ? "WHERE numero_pedido IN (SELECT value FROM json_each(?)) "
    : "";
  const sentencia = env.DB.prepare(
    "SELECT g.pedido, p.nombre_proceso AS proceso, p.unidades_hora_estandar AS actual, " +
      "g.std, g.n, g.anulados, g.desde, g.hasta, g.u, g.t FROM " +
      "(SELECT numero_pedido AS pedido, lower(proceso) AS lp, unidades_hora_estandar AS std, " +
      "COUNT(*) AS n, SUM(anulado) AS anulados, MIN(fecha) AS desde, MAX(fecha) AS hasta, " +
      "SUM(CASE WHEN anulado = 0 THEN unidades_procesadas_operario ELSE 0 END) AS u, " +
      "SUM(CASE WHEN anulado = 0 THEN COALESCE(tiempo_total, 0) ELSE 0 END) AS t " +
      "FROM registros " +
      filtro +
      "GROUP BY numero_pedido, lower(proceso), unidades_hora_estandar) g " +
      "JOIN procesos p ON p.numero_pedido = g.pedido AND lower(p.nombre_proceso) = g.lp " +
      "WHERE p.unidades_hora_estandar <> g.std",
  );
  const { results } = await (
    pedidos ? sentencia.bind(JSON.stringify(pedidos)) : sentencia
  ).all();

  const mapa = new Map();
  results.forEach((r) => {
    const pedido = String(r.pedido);
    const proceso = String(r.proceso);
    const llave = pedido + "\u0000" + _minusculasSql(proceso);
    if (!mapa.has(llave))
      mapa.set(llave, {
        pedido,
        proceso,
        estandar: _redondear2(Number(r.actual) || 0),
        exacto: Number(r.actual) || 0,
        registros: 0,
        anulados: 0,
        desde: "",
        hasta: "",
        viejos: [],
        unidadesAntes: 0,
        esperadoAntes: 0,
        unidades: 0,
        tiempo: 0,
      });
    const c = mapa.get(llave);
    const std = Number(r.std) || 0;
    const n = Number(r.n) || 0;
    const u = Number(r.u) || 0;
    const t = Number(r.t) || 0;
    c.registros += n;
    c.anulados += Number(r.anulados) || 0;
    const desde = String(r.desde || "");
    const hasta = String(r.hasta || "");
    if (desde && (!c.desde || desde < c.desde)) c.desde = desde;
    if (hasta > c.hasta) c.hasta = hasta;
    c.viejos.push({ estandar: _redondear2(std), registros: n });
    if (std > 0) {
      c.unidadesAntes += u;
      c.esperadoAntes += t * std;
    }
    c.unidades += u;
    c.tiempo += t;
  });

  const combinaciones = [...mapa.values()].map((c) => {
    const salida = {
      pedido: c.pedido,
      proceso: c.proceso,
      estandar: c.estandar,
      registros: c.registros,
      anulados: c.anulados,
      desde: c.desde,
      hasta: c.hasta,
      estandaresViejos: c.viejos.sort(
        (a, b) => b.registros - a.registros || a.estandar - b.estandar,
      ),
      eficienciaAntes: _eficienciaGrupo(c.unidadesAntes, c.esperadoAntes),
      eficienciaDespues: _eficienciaGrupo(c.unidades, c.tiempo * c.exacto),
    };
    // El estándar tal como está en `procesos` (sin redondear): con él se
    // compara la guarda y se escribe. No sale en la respuesta.
    Object.defineProperty(salida, "exacto", { value: c.exacto });
    return salida;
  });

  // Pedidos cerrados: su eficiencia de Seguimiento paquetes también cambia.
  const conFila = new Set();
  const lista = [...new Set(combinaciones.map((c) => c.pedido))];
  if (lista.length) {
    const { results: seg } = await env.DB.prepare(
      "SELECT numero_pedido FROM seguimiento_paquetes WHERE vigente = 1 " +
        "AND numero_pedido IN (SELECT value FROM json_each(?))",
    )
      .bind(JSON.stringify(lista))
      .all();
    seg.forEach((s) => conFila.add(String(s.numero_pedido)));
  }
  combinaciones.forEach((c) => (c.pedidoCerrado = conFila.has(c.pedido)));
  combinaciones.sort(
    (a, b) =>
      b.hasta.localeCompare(a.hasta) ||
      a.pedido.localeCompare(b.pedido, "es") ||
      a.proceso.localeCompare(b.proceso, "es"),
  );
  return combinaciones;
}

// Valida la lista que manda el frontend: [{ pedido, proceso, estandar }],
// con el estándar actual que vio Planeación.
function _combinacionesPedidas(datos) {
  const lista = Array.isArray(datos.combinaciones) ? datos.combinaciones : [];
  if (!lista.length) throw new Error("Elige qué registros se recalculan.");
  if (lista.length > MAX_COMBINACIONES_RECALCULO)
    throw new Error(
      "Se recalculan máximo " +
        MAX_COMBINACIONES_RECALCULO +
        " combinaciones de pedido y proceso a la vez.",
    );
  const vistas = new Set();
  return lista.map((c) => {
    const pedido = String((c && c.pedido) || "").trim();
    const proceso = String((c && c.proceso) || "").trim();
    const estandar = Number(c && c.estandar);
    if (!pedido || !proceso || !Number.isFinite(estandar) || estandar < 0)
      throw new Error("Falta el pedido, el proceso o el estándar.");
    const llave = pedido + "\u0000" + _minusculasSql(proceso);
    if (vistas.has(llave))
      throw new Error(
        'El proceso "' + proceso + '" del pedido ' + pedido + " está repetido.",
      );
    vistas.add(llave);
    return { pedido, proceso, estandar: _redondear2(estandar), llave };
  });
}

// Recalcula las combinaciones pedidas (todas con su estándar actual ya
// verificado). Un batch: auditoría con guarda (si el estándar de alguna
// cambió entre la lectura y el batch, no se escribe nada) y un UPDATE por
// combinación. La eficiencia se calcula en SQL con el orden de operaciones de
// _calcularMetricasProduccion, sobre el tiempo y las unidades que tenga la
// fila en ese momento: así un registro editado mientras tanto no se pisa con
// valores viejos. Devuelve cuántos registros cambiaron.
async function _aplicarRecalculo(env, sesion, plan) {
  const guarda = JSON.stringify(
    plan.map((c) => ({
      pedido: c.pedido,
      proceso: c.proceso,
      estandar: c.exacto,
    })),
  );
  const condicion =
    "EXISTS(SELECT 1 FROM json_each(?) c WHERE NOT EXISTS(SELECT 1 FROM procesos p " +
    "WHERE p.numero_pedido = json_extract(c.value, '$.pedido') " +
    "AND lower(p.nombre_proceso) = lower(json_extract(c.value, '$.proceso')) " +
    "AND p.unidades_hora_estandar = json_extract(c.value, '$.estandar')))";
  const auditoria = plan.map((c) => ({
    llave: c.pedido,
    antes: {
      proceso: c.proceso,
      estandares: c.estandaresViejos,
      eficiencia: c.eficienciaAntes,
    },
    despues: {
      proceso: c.proceso,
      estandar: c.estandar,
      registros: c.registros,
      eficiencia: c.eficienciaDespues,
    },
  }));
  const lote = [
    env.DB.prepare(
      "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
        "SELECT 'registros', json_extract(j.value, '$.llave'), 'recalcular_estandar', " +
        "json_extract(j.value, '$.antes'), json_extract(j.value, '$.despues'), ?, ?, " +
        "CASE WHEN " +
        condicion +
        " THEN NULL ELSE ? END FROM json_each(?) j",
    ).bind(
      sesion.cedula,
      sesion.nombre || "",
      guarda,
      _ahoraISO(),
      JSON.stringify(auditoria),
    ),
    ...plan.map((c) =>
      env.DB.prepare(
        "UPDATE registros SET unidades_hora_estandar = ?1, " +
          "eficiencia = CASE WHEN ?1 * tiempo_total > 0 " +
          "THEN ROUND((unidades_procesadas_operario / (?1 * tiempo_total)) * 100) ELSE NULL END, " +
          "anulado_sincronizado_sheets = 0 " +
          "WHERE numero_pedido = ?2 AND lower(proceso) = lower(?3) AND unidades_hora_estandar <> ?1",
      ).bind(c.exacto, c.pedido, c.proceso),
    ),
  ];
  let res;
  try {
    res = await env.DB.batch(lote);
  } catch (err) {
    const g = await env.DB.prepare(
      "SELECT CASE WHEN " + condicion + " THEN 1 ELSE 0 END AS si",
    )
      .bind(guarda)
      .first();
    if (g && g.si === 1)
      throw new Error(
        "El estándar de un proceso cambió mientras recalculabas. Recarga la lista y vuelve a revisar.",
      );
    throw err;
  }
  return res
    .slice(1)
    .reduce(
      (s, r) =>
        s +
        (r && r.meta && Number.isFinite(r.meta.changes) ? r.meta.changes : 0),
      0,
    );
}

// Después de recalcular: la eficiencia de los pedidos cerrados en
// "Seguimiento paquetes" y, si son pocos, las filas de la hoja Registros al
// momento (el resto lo recoge la reconciliación, porque quedaron con
// anulado_sincronizado_sheets = 0). Nunca lanza: lo de D1 ya quedó.
async function _trasRecalculo(env, ctx, plan, cambiados) {
  const seguimiento = [];
  for (const pedido of new Set(plan.map((c) => c.pedido))) {
    try {
      if (await _pedidoEstaCompleto(env, pedido)) {
        await _actualizarSeguimientoPedido(env, pedido, true);
        ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));
        seguimiento.push(pedido);
      }
    } catch (err) {
      console.error(
        "Recalcular estándar: no se refrescó Seguimiento de " +
          pedido +
          " — " +
          err.message,
      );
    }
  }
  let hojaAlMomento = false;
  if (cambiados > 0 && cambiados <= MAX_PUSH_INMEDIATO) {
    try {
      const { results } = await env.DB.prepare(
        "SELECT r.id FROM registros r JOIN json_each(?) c " +
          "ON r.numero_pedido = json_extract(c.value, '$.pedido') " +
          "AND lower(r.proceso) = lower(json_extract(c.value, '$.proceso')) " +
          "WHERE r.anulado_sincronizado_sheets = 0 ORDER BY r.id LIMIT ?",
      )
        .bind(
          JSON.stringify(
            plan.map((c) => ({ pedido: c.pedido, proceso: c.proceso })),
          ),
          MAX_PUSH_INMEDIATO,
        )
        .all();
      // Uno tras otro: Apps Script toma un lock por fila.
      ctx.waitUntil(
        (async () => {
          for (const r of results) await _pushFilaRegistroYMarcar(env, r.id);
        })(),
      );
      hojaAlMomento = true;
    } catch (err) {
      console.error("Recalcular estándar: push a la hoja — " + err.message);
    }
  }
  return { seguimiento, hojaAlMomento };
}

// ---- M: registros con un proceso que ya no está en su pedido ----

// Pendiente 19: los pedidos y procesos que se usaban para registrar paros se
// retiraron de Pedidos y Procesos (los paros van ahora a su propio módulo).
// Sus registros viejos se quedan como están y no son "por corregir": no hay a
// dónde moverlos. Misma selección que claude/lista-paros-permisos-2026-12-09.md.
const SQL_REGISTRO_PARO_RETIRADO =
  "(lower(numero_pedido) LIKE 'paros por%' " +
  "OR lower(trim(numero_pedido)) IN ('brigada', 'divulgacion de informacion', " +
  "'reunion con lider', 'semana de la salud', 'presente', 'permiso', " +
  "'permisos/incapacidades', 'llegada tarde') " +
  "OR lower(proceso) IN ('paro por produccion', 'paro por insumos'))";

// Grupos de registros (pedido + lower(proceso)) sin fila en `procesos` para
// su pedido. Devuelve las combinaciones de pedidos que tienen procesos (con
// los procesos del pedido como destinos) y aparte la cuenta de los que son de
// pedidos sin procesos (ya no existen: no hay a dónde moverlos).
async function _registrosFueraDelPedido(env) {
  const { results } = await env.DB.prepare(
    "SELECT g.pedido, g.proceso, g.std, g.n, g.anulados, g.desde, g.hasta, g.u, g.t, g.lp FROM " +
      "(SELECT numero_pedido AS pedido, MIN(proceso) AS proceso, lower(proceso) AS lp, " +
      "unidades_hora_estandar AS std, COUNT(*) AS n, SUM(anulado) AS anulados, " +
      "MIN(fecha) AS desde, MAX(fecha) AS hasta, " +
      "SUM(CASE WHEN anulado = 0 THEN unidades_procesadas_operario ELSE 0 END) AS u, " +
      "SUM(CASE WHEN anulado = 0 THEN COALESCE(tiempo_total, 0) ELSE 0 END) AS t " +
      "FROM registros WHERE NOT " +
      SQL_REGISTRO_PARO_RETIRADO +
      " GROUP BY numero_pedido, lower(proceso), unidades_hora_estandar) g " +
      "WHERE NOT EXISTS (SELECT 1 FROM procesos p WHERE p.numero_pedido = g.pedido " +
      "AND lower(p.nombre_proceso) = g.lp)",
  ).all();
  const mapa = new Map();
  results.forEach((r) => {
    const pedido = String(r.pedido);
    const llave = pedido + "\u0000" + String(r.lp);
    if (!mapa.has(llave))
      mapa.set(llave, {
        pedido,
        proceso: String(r.proceso),
        grupos: [],
      });
    mapa.get(llave).grupos.push(r);
  });
  const pedidos = [...new Set([...mapa.values()].map((c) => c.pedido))];
  const destinos = await _procesosDePedidos(env, pedidos);
  const cerrados = await _pedidosCerrados(env, pedidos);
  const combinaciones = [];
  const sinPedido = { combinaciones: 0, registros: 0, pedidos: new Set() };
  for (const c of mapa.values()) {
    const resumen = _resumenGrupos(c.grupos);
    const lista = destinos.get(c.pedido) || [];
    if (!lista.length) {
      sinPedido.combinaciones++;
      sinPedido.registros += resumen.registros;
      sinPedido.pedidos.add(c.pedido);
      continue;
    }
    combinaciones.push({
      pedido: c.pedido,
      proceso: c.proceso,
      ...resumen,
      pedidoCerrado: cerrados.has(c.pedido),
      destinos: lista,
    });
  }
  combinaciones.sort(
    (a, b) =>
      b.hasta.localeCompare(a.hasta) ||
      a.pedido.localeCompare(b.pedido, "es") ||
      a.proceso.localeCompare(b.proceso, "es"),
  );
  return {
    combinaciones,
    sinPedido: {
      combinaciones: sinPedido.combinaciones,
      registros: sinPedido.registros,
      pedidos: sinPedido.pedidos.size,
    },
  };
}

// Resumen de los grupos (uno por estándar) de una combinación: registros,
// anulados, fechas, estándares y eficiencia actual de los activos.
function _resumenGrupos(grupos) {
  let registros = 0;
  let anulados = 0;
  let desde = "";
  let hasta = "";
  let unidadesAntes = 0;
  let esperadoAntes = 0;
  let unidades = 0;
  let tiempo = 0;
  const viejos = [];
  grupos.forEach((r) => {
    const std = Number(r.std) || 0;
    const n = Number(r.n) || 0;
    const u = Number(r.u) || 0;
    const t = Number(r.t) || 0;
    registros += n;
    anulados += Number(r.anulados) || 0;
    const d = String(r.desde || "");
    const h = String(r.hasta || "");
    if (d && (!desde || d < desde)) desde = d;
    if (h > hasta) hasta = h;
    viejos.push({ estandar: _redondear2(std), registros: n });
    if (std > 0) {
      unidadesAntes += u;
      esperadoAntes += t * std;
    }
    unidades += u;
    tiempo += t;
  });
  const salida = {
    registros,
    anulados,
    desde,
    hasta,
    estandaresViejos: viejos.sort(
      (a, b) => b.registros - a.registros || a.estandar - b.estandar,
    ),
    eficienciaAntes: _eficienciaGrupo(unidadesAntes, esperadoAntes),
  };
  // Para calcular la eficiencia con otro estándar. No sale en la respuesta.
  Object.defineProperty(salida, "totales", { value: { unidades, tiempo } });
  return salida;
}

// Procesos de hoy de cada pedido: [{ nombre, estandar, etapa }], por nombre.
async function _procesosDePedidos(env, pedidos) {
  const mapa = new Map();
  if (!pedidos.length) return mapa;
  const { results } = await env.DB.prepare(
    "SELECT numero_pedido, nombre_proceso, unidades_hora_estandar, etapa_ean FROM procesos " +
      "WHERE numero_pedido IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(pedidos))
    .all();
  results.forEach((f) => {
    const pedido = String(f.numero_pedido);
    if (!mapa.has(pedido)) mapa.set(pedido, []);
    const d = {
      nombre: String(f.nombre_proceso),
      estandar: _redondear2(Number(f.unidades_hora_estandar) || 0),
      etapa: String(f.etapa_ean || ""),
    };
    Object.defineProperty(d, "exacto", {
      value: Number(f.unidades_hora_estandar) || 0,
    });
    mapa.get(pedido).push(d);
  });
  mapa.forEach((l) => l.sort((a, b) => a.nombre.localeCompare(b.nombre, "es")));
  return mapa;
}

async function _pedidosCerrados(env, pedidos) {
  const cerrados = new Set();
  if (!pedidos.length) return cerrados;
  const { results } = await env.DB.prepare(
    "SELECT numero_pedido FROM seguimiento_paquetes WHERE vigente = 1 " +
      "AND numero_pedido IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(pedidos))
    .all();
  results.forEach((s) => cerrados.add(String(s.numero_pedido)));
  return cerrados;
}

// Valida [{ pedido, origen, destino, estandar }]. `estandar` es el del
// destino que vio Planeación. Un proceso no puede ser origen y destino en la
// misma solicitud (el orden cambiaría el resultado).
function _movimientosPedidos(datos) {
  const lista = Array.isArray(datos.movimientos) ? datos.movimientos : [];
  if (!lista.length) throw new Error("Elige qué registros se mueven.");
  if (lista.length > MAX_COMBINACIONES_RECALCULO)
    throw new Error(
      "Se mueven máximo " + MAX_COMBINACIONES_RECALCULO + " procesos a la vez.",
    );
  const origenes = new Set();
  const salida = lista.map((m) => {
    const pedido = String((m && m.pedido) || "").trim();
    const origen = String((m && m.origen) || "").trim();
    const destino = String((m && m.destino) || "").trim();
    const estandar = Number(m && m.estandar);
    if (
      !pedido ||
      !origen ||
      !destino ||
      !Number.isFinite(estandar) ||
      estandar < 0
    )
      throw new Error(
        "Falta el pedido, el proceso de origen, el de destino o el estándar.",
      );
    if (_minusculasSql(origen) === _minusculasSql(destino))
      throw new Error("El proceso de destino es el mismo de origen.");
    const llave = pedido + "\u0000" + _minusculasSql(origen);
    if (origenes.has(llave))
      throw new Error(
        'El proceso "' + origen + '" del pedido ' + pedido + " está repetido.",
      );
    origenes.add(llave);
    return {
      pedido,
      origen,
      destino,
      estandar: _redondear2(estandar),
      llave,
      llaveDestino: pedido + "\u0000" + _minusculasSql(destino),
    };
  });
  salida.forEach((m) => {
    if (origenes.has(m.llaveDestino))
      throw new Error(
        'El proceso "' +
          m.destino +
          '" del pedido ' +
          m.pedido +
          " no puede ser origen y destino a la vez.",
      );
  });
  return salida;
}

// Plan de los movimientos ya validados contra los procesos de hoy. Lanza si
// un destino ya no está en su pedido, si su estándar cambió o si en un pedido
// por etapas el destino es de otra etapa que los registros.
async function _planMovimientos(env, pedidas) {
  const pedidos = [...new Set(pedidas.map((m) => m.pedido))];
  const destinos = await _procesosDePedidos(env, pedidos);
  const cerrados = await _pedidosCerrados(env, pedidos);
  const { results: etapas } = await env.DB.prepare(
    "SELECT DISTINCT numero_pedido FROM pedidos WHERE tipo = 'etapas' " +
      "AND numero_pedido IN (SELECT value FROM json_each(?))",
  )
    .bind(JSON.stringify(pedidos))
    .all();
  const porEtapas = new Set(etapas.map((e) => String(e.numero_pedido)));
  const plan = [];
  for (const m of pedidas) {
    const d = (destinos.get(m.pedido) || []).find(
      (x) => _minusculasSql(x.nombre) === _minusculasSql(m.destino),
    );
    if (!d)
      throw new Error(
        'El proceso "' +
          m.destino +
          '" ya no está en el pedido ' +
          m.pedido +
          ". Recarga y vuelve a revisar.",
      );
    if (d.estandar !== m.estandar)
      throw new Error(
        'El estándar de "' +
          d.nombre +
          '" en el pedido ' +
          m.pedido +
          " cambió: ahora es " +
          d.estandar +
          ". Recarga y vuelve a revisar.",
      );
    const { results: grupos } = await env.DB.prepare(
      "SELECT MIN(proceso) AS proceso, unidades_hora_estandar AS std, COUNT(*) AS n, " +
        "SUM(anulado) AS anulados, MIN(fecha) AS desde, MAX(fecha) AS hasta, " +
        "SUM(CASE WHEN anulado = 0 THEN unidades_procesadas_operario ELSE 0 END) AS u, " +
        "SUM(CASE WHEN anulado = 0 THEN COALESCE(tiempo_total, 0) ELSE 0 END) AS t, " +
        "GROUP_CONCAT(DISTINCT ean) AS eanes " +
        "FROM registros WHERE numero_pedido = ? AND lower(proceso) = lower(?) " +
        "GROUP BY unidades_hora_estandar",
    )
      .bind(m.pedido, m.origen)
      .all();
    if (!grupos.length) continue;
    if (porEtapas.has(m.pedido)) {
      const etapa = d.etapa || "0";
      const eanes = new Set(
        grupos.flatMap((g) => String(g.eanes || "").split(",")),
      );
      if ([...eanes].some((e) => e !== etapa))
        throw new Error(
          "El pedido " +
            m.pedido +
            ' es por etapas y "' +
            d.nombre +
            '" es de otra etapa: solo se mueven registros a un proceso de la misma etapa.',
        );
    }
    const resumen = _resumenGrupos(grupos);
    const mov = {
      pedido: m.pedido,
      origen: String(grupos[0].proceso),
      destino: d.nombre,
      estandar: d.estandar,
      ...resumen,
      eficienciaDespues: _eficienciaGrupo(
        resumen.totales.unidades,
        resumen.totales.tiempo * d.exacto,
      ),
      origenEnPedido: (destinos.get(m.pedido) || []).some(
        (x) => _minusculasSql(x.nombre) === _minusculasSql(m.origen),
      ),
      pedidoCerrado: cerrados.has(m.pedido),
    };
    Object.defineProperty(mov, "exacto", { value: d.exacto });
    Object.defineProperty(mov, "origenPedido", { value: m.origen });
    plan.push(mov);
  }
  return plan;
}

// Un batch: por movimiento, la auditoría (con los ids que se mueven y una
// guarda: el destino sigue en su pedido con el mismo estándar) y el UPDATE,
// que pone el nombre y el estándar del destino y recalcula la eficiencia como
// _aplicarRecalculo. Devuelve cuántos registros cambiaron.
async function _aplicarMovimientos(env, sesion, plan) {
  const guarda = JSON.stringify(
    plan.map((m) => ({
      pedido: m.pedido,
      destino: m.destino,
      estandar: m.exacto,
    })),
  );
  const condicion =
    "EXISTS(SELECT 1 FROM json_each(?) c WHERE NOT EXISTS(SELECT 1 FROM procesos p " +
    "WHERE p.numero_pedido = json_extract(c.value, '$.pedido') " +
    "AND p.nombre_proceso = json_extract(c.value, '$.destino') " +
    "AND p.unidades_hora_estandar = json_extract(c.value, '$.estandar')))";
  const ahora = _ahoraISO();
  const lote = [];
  plan.forEach((m) => {
    lote.push(
      env.DB.prepare(
        "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
          "SELECT 'registros', ?, 'mover_proceso', " +
          "json_object('proceso', ?, 'registros', COUNT(*), 'ids', json_group_array(id), " +
          "'estandares', json(?), 'eficiencia', ?), json(?), ?, ?, " +
          "CASE WHEN " +
          condicion +
          " THEN NULL ELSE ? END " +
          "FROM registros WHERE numero_pedido = ? AND lower(proceso) = lower(?)",
      ).bind(
        m.pedido,
        m.origen,
        JSON.stringify(m.estandaresViejos),
        m.eficienciaAntes,
        JSON.stringify({
          proceso: m.destino,
          estandar: m.estandar,
          registros: m.registros,
          eficiencia: m.eficienciaDespues,
        }),
        sesion.cedula,
        sesion.nombre || "",
        guarda,
        ahora,
        m.pedido,
        m.origenPedido,
      ),
      env.DB.prepare(
        "UPDATE registros SET proceso = ?1, unidades_hora_estandar = ?2, " +
          "eficiencia = CASE WHEN ?2 * tiempo_total > 0 " +
          "THEN ROUND((unidades_procesadas_operario / (?2 * tiempo_total)) * 100) ELSE NULL END, " +
          "anulado_sincronizado_sheets = 0 " +
          "WHERE numero_pedido = ?3 AND lower(proceso) = lower(?4)",
      ).bind(m.destino, m.exacto, m.pedido, m.origenPedido),
    );
  });
  let res;
  try {
    res = await env.DB.batch(lote);
  } catch (err) {
    const g = await env.DB.prepare(
      "SELECT CASE WHEN " + condicion + " THEN 1 ELSE 0 END AS si",
    )
      .bind(guarda)
      .first();
    if (g && g.si === 1)
      throw new Error(
        "Un proceso de destino cambió mientras movías los registros. Recarga y vuelve a revisar.",
      );
    throw err;
  }
  return res.reduce(
    (s, r, i) =>
      i % 2 === 1 && r && r.meta && Number.isFinite(r.meta.changes)
        ? s + r.meta.changes
        : s,
    0,
  );
}

export const accionesProcesos = {
  // Todo lo que muestra el módulo, en solo lectura.
  async obtenerProcesosPlaneacion(datos, env) {
    const { results: filas } = await env.DB.prepare(
      "SELECT id, nombre, clave, estandar, link, general, activo, creado_en AS creadoEn, " +
        "actualizado_en AS actualizadoEn FROM catalogo_procesos",
    ).all();
    const uso = await _usoProcesos(env);
    const enCatalogo = new Set();

    const procesos = filas.map((f) => {
      enCatalogo.add(f.clave);
      const g = uso.get(f.clave);
      const estandar = _redondear2(Number(f.estandar) || 0);
      const link = String(f.link || "");
      // Filas de pedidos con otro estándar u otro link que el del catálogo:
      // se igualan cuando el catálogo llegue a los pedidos (corte).
      const distintos = g
        ? g.filas.filter((r) => r.estandar !== estandar || r.link !== link)
            .length
        : 0;
      return {
        id: f.id,
        nombre: String(f.nombre),
        estandar,
        link,
        general: f.general === 1,
        activo: f.activo === 1,
        pedidos: g ? g.pedidos.size : 0,
        registros: g ? g.registros : 0,
        ultimoUso: g ? g.ultimoUso : "",
        estandaresUsados: g ? g.listaEstandares : [],
        escrituras: g ? g.escrituras.size : 0,
        distintos,
        linkValido: _linkValido(link),
      };
    });

    const fueraDelCatalogo = [];
    uso.forEach((g, clave) => {
      if (enCatalogo.has(clave) || !g.pedidos.size) return;
      fueraDelCatalogo.push({
        clave,
        nombre: g.nombre,
        estandar: g.reciente ? g.reciente.estandar : 0,
        link: g.reciente ? g.reciente.link : "",
        pedidos: g.pedidos.size,
        registros: g.registros,
        ultimoUso: g.ultimoUso,
        estandaresUsados: g.listaEstandares,
        escrituras: g.escrituras.size,
        linkValido: _linkValido(g.reciente ? g.reciente.link : ""),
      });
    });

    const porNombre = (a, b) => a.nombre.localeCompare(b.nombre, "es");
    procesos.sort(
      (a, b) => Number(b.activo) - Number(a.activo) || porNombre(a, b),
    );
    fueraDelCatalogo.sort(porNombre);

    let edicionHabilitada = true;
    try {
      await _exigirCatalogoEnApp(env, "procesos");
    } catch (err) {
      edicionHabilitada = false;
    }
    return { success: true, procesos, fueraDelCatalogo, edicionHabilitada };
  },

  // datos: { accion, id, nombre, estandar, link, general, claves, ids }
  // - crear: nombre libre (ni en el catálogo ni en uso fuera de él).
  // - editar: estándar, link y general siempre; el nombre solo si el proceso
  //   no se usa en pedidos ni en registros (hasta que el catálogo llegue a los
  //   pedidos, un nombre en uso no se cambia: se crea uno más específico).
  //   Con el interruptor (P2) el nombre se cambia si no tiene registros, y
  //   nombre, estándar y link llegan a todos los pedidos que lo tienen
  //   (devuelve pedidosActualizados).
  // - desactivar / reactivar: un proceso inactivo no se ofrece en pedidos
  //   nuevos; los pedidos que ya lo tienen no cambian.
  // - eliminar: solo inactivo y sin uso.
  // - agregarEnUso: agrega al catálogo los procesos en uso que faltan
  //   (`claves`, o todos con `todos: true`) con el nombre más usado y el
  //   estándar y el link del pedido más reciente.
  // - desactivarVarios: desactiva los `ids` (por ejemplo, los que no se usan
  //   hace tiempo).
  async guardarProceso(datos, env, ctx, ip, sesion) {
    const accion = String(datos.accion || "");
    const ahora = _ahoraISO();

    if (accion === "crear") {
      const p = _procesoValidado(datos);
      const uso = await _usoProcesos(env);
      await _exigirNombreLibre(env, p.clave, uso, null);
      try {
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO catalogo_procesos (nombre, clave, estandar, link, general, activo, creado_en, actualizado_en) " +
              "VALUES (?, ?, ?, ?, ?, 1, ?, ?)",
          ).bind(
            p.nombre,
            p.clave,
            p.estandar,
            p.link,
            p.general ? 1 : 0,
            ahora,
            ahora,
          ),
          _auditoria(env, sesion, {
            llave: p.nombre,
            accion: "crear",
            despues: {
              nombre: p.nombre,
              estandar: p.estandar,
              link: p.link,
              general: p.general,
            },
          }),
        ]);
      } catch (err) {
        throw _errorUnico(err);
      }
      return { success: true, nombre: p.nombre };
    }

    if (accion === "editar") {
      const actual = await _procesoPorId(env, datos.id);
      const p = _procesoValidado(datos);
      const antes = {
        nombre: actual.nombre,
        estandar: _redondear2(Number(actual.estandar) || 0),
        link: String(actual.link || ""),
        general: actual.general === 1,
      };
      const despues = {
        nombre: p.nombre,
        estandar: p.estandar,
        link: p.link,
        general: p.general,
      };
      const cambios = Object.keys(despues).filter(
        (k) => despues[k] !== antes[k],
      );
      if (!cambios.length)
        return { success: true, nombre: actual.nombre, sinCambios: true };
      // Con el interruptor (P2), un cambio de nombre, estándar o link llega a
      // los pedidos que tienen el proceso.
      const enApp = await _procesosEnApp(env);
      const renombra = p.nombre !== actual.nombre;
      const aPedidos = enApp && cambios.some((k) => k !== "general");
      const uso = renombra || aPedidos ? await _usoProcesos(env) : null;
      const g = uso ? uso.get(actual.clave) : null;
      if (renombra) {
        // Antes del corte, un nombre en uso no se cambia; con el interruptor
        // basta con que no tenga registros: el nombre nuevo llega a los
        // pedidos.
        if (g && (g.registros || (!enApp && g.pedidos.size)))
          throw new Error(
            'El nombre "' +
              actual.nombre +
              '" ya se usa en ' +
              _textoUso(g) +
              ": no se cambia. Si hace falta un nombre más específico, crea otro proceso.",
          );
        if (g && _repetidoEnPedido(g))
          throw new Error(
            'Hay pedidos con "' +
              actual.nombre +
              '" repetido con otra escritura: alinea los pedidos con el catálogo antes de cambiarle el nombre.',
          );
        if (p.clave !== actual.clave)
          await _exigirNombreLibre(env, p.clave, uso, actual.id);
      }
      const filtro = (o) => Object.fromEntries(cambios.map((k) => [k, o[k]]));
      const ids = aPedidos && g ? g.filas.map((f) => f.id) : [];
      // Guarda del cambio de nombre: no llegó un registro con el nombre viejo
      // (en una fila del proceso o con el nombre del catálogo).
      const condicion =
        aPedidos && renombra
          ? "EXISTS(SELECT 1 FROM registros r WHERE LOWER(r.proceso) = LOWER(?) " +
            "OR EXISTS(SELECT 1 FROM procesos pr WHERE pr.id IN (SELECT value FROM json_each(?)) " +
            "AND pr.numero_pedido = r.numero_pedido AND LOWER(pr.nombre_proceso) = LOWER(r.proceso)))"
          : "0";
      const binds =
        aPedidos && renombra ? [actual.nombre, JSON.stringify(ids)] : [];
      const lote = [
        _auditoriaConGuarda(
          env,
          sesion,
          {
            llave: actual.nombre,
            accion: "editar",
            antes: filtro(antes),
            despues: aPedidos
              ? { ...filtro(despues), pedidos: g ? g.pedidos.size : 0 }
              : filtro(despues),
          },
          condicion,
          binds,
        ),
        env.DB.prepare(
          "UPDATE catalogo_procesos SET nombre = ?, clave = ?, estandar = ?, link = ?, " +
            "general = ?, actualizado_en = ? WHERE id = ?",
        ).bind(
          p.nombre,
          p.clave,
          p.estandar,
          p.link,
          p.general ? 1 : 0,
          ahora,
          actual.id,
        ),
      ];
      // Todas las filas del proceso (por id) y las que se hayan creado entre
      // la lectura y el batch, que llevan el nombre del catálogo. El nombre
      // solo se toca al renombrar: una fila con otra escritura puede tener
      // registros que la buscan así.
      if (aPedidos)
        lote.push(
          env.DB.prepare(
            "UPDATE procesos SET nombre_proceso = CASE WHEN ? THEN ? ELSE nombre_proceso END, " +
              "unidades_hora_estandar = ?, link_procesos = ? " +
              "WHERE id IN (SELECT value FROM json_each(?)) OR nombre_proceso = ?",
          ).bind(
            renombra ? 1 : 0,
            p.nombre,
            p.estandar,
            p.link,
            JSON.stringify(ids),
            actual.nombre,
          ),
        );
      try {
        await env.DB.batch(lote);
      } catch (err) {
        if (/procesos\.nombre_proceso/i.test(String(err && err.message)))
          throw new Error(
            'Hay pedidos con "' +
              actual.nombre +
              '" repetido con otra escritura: alinea los pedidos con el catálogo antes de cambiarle el nombre.',
          );
        if (binds.length) {
          const guarda = await env.DB.prepare(
            "SELECT CASE WHEN " + condicion + " THEN 1 ELSE 0 END AS si",
          )
            .bind(...binds)
            .first();
          if (guarda && guarda.si === 1)
            throw new Error(
              'Llegó un registro con "' +
                actual.nombre +
                '" mientras guardabas: su nombre ya no se cambia. Si hace falta un nombre más específico, crea otro proceso.',
            );
        }
        throw _errorUnico(err);
      }
      // R (01-12): si cambió el estándar, los registros de esos pedidos que
      // quedaron con el viejo, para preguntar ahí mismo si se recalculan. Lo
      // del catálogo ya se guardó: si esto falla, quedan en la lista.
      let recalcular = null;
      if (aPedidos && g && cambios.includes("estandar")) {
        try {
          const claves = new Set([actual.clave, p.clave]);
          const lista = (
            await _combinacionesDesfasadas(env, [...g.pedidos])
          ).filter(
            (c) =>
              c.exacto === p.estandar &&
              claves.has(_normalizarPedido(c.proceso)),
          );
          if (lista.length) {
            const enviar = lista.slice(0, MAX_COMBINACIONES_RECALCULO);
            recalcular = {
              estandar: p.estandar,
              registros: enviar.reduce((s, c) => s + c.registros, 0),
              pedidos: new Set(enviar.map((c) => c.pedido)).size,
              combinaciones: enviar.map((c) => ({
                pedido: c.pedido,
                proceso: c.proceso,
                estandar: c.estandar,
              })),
              restantes: lista.length - enviar.length,
            };
          }
        } catch (err) {
          console.error(
            "Editar proceso: no se revisaron los registros — " + err.message,
          );
        }
      }
      return {
        success: true,
        nombre: p.nombre,
        pedidosActualizados: aPedidos && g ? g.pedidos.size : 0,
        recalcular,
      };
    }

    if (accion === "desactivar" || accion === "reactivar") {
      const actual = await _procesoPorId(env, datos.id);
      const activo = accion === "reactivar" ? 1 : 0;
      if (actual.activo === activo)
        return { success: true, nombre: actual.nombre, sinCambios: true };
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE catalogo_procesos SET activo = ?, actualizado_en = ? WHERE id = ?",
        ).bind(activo, ahora, actual.id),
        _auditoria(env, sesion, {
          llave: actual.nombre,
          accion: activo ? "activar" : "desactivar",
          antes: { activo: actual.activo === 1 },
          despues: { activo: activo === 1 },
        }),
      ]);
      return { success: true, nombre: actual.nombre };
    }

    if (accion === "eliminar") {
      const actual = await _procesoPorId(env, datos.id);
      if (actual.activo === 1)
        throw new Error(
          "Primero desactiva el proceso; después se puede eliminar.",
        );
      const uso = await _usoProcesos(env);
      const g = uso.get(actual.clave);
      if (g && (g.pedidos.size || g.registros))
        throw new Error(
          'El proceso "' +
            actual.nombre +
            '" se usa en ' +
            _textoUso(g) +
            ": no se elimina, queda inactivo.",
        );
      await env.DB.batch([
        env.DB.prepare(
          "DELETE FROM catalogo_procesos WHERE id = ? AND activo = 0",
        ).bind(actual.id),
        _auditoria(env, sesion, {
          llave: actual.nombre,
          accion: "eliminar",
          antes: {
            nombre: actual.nombre,
            estandar: _redondear2(Number(actual.estandar) || 0),
            link: String(actual.link || ""),
            general: actual.general === 1,
          },
        }),
      ]);
      return { success: true, nombre: actual.nombre };
    }

    if (accion === "agregarEnUso") {
      const todos = datos.todos === true;
      const pedidas = Array.isArray(datos.claves)
        ? new Set(datos.claves.map((c) => _normalizarPedido(c)))
        : null;
      if (!todos && (!pedidas || !pedidas.size))
        throw new Error("Elige los procesos que se agregan.");
      const uso = await _usoProcesos(env);
      const { results: existentes } = await env.DB.prepare(
        "SELECT clave FROM catalogo_procesos",
      ).all();
      const yaEstan = new Set(existentes.map((e) => e.clave));
      const generales = new Set(PROCESOS_GENERALES.map(_normalizarPedido));
      const nuevos = [];
      uso.forEach((g, clave) => {
        if (yaEstan.has(clave) || !g.pedidos.size) return;
        if (!todos && !pedidas.has(clave)) return;
        nuevos.push({
          nombre: g.nombre.slice(0, MAX_LARGO_NOMBRE),
          clave,
          estandar: g.reciente ? g.reciente.estandar : 0,
          link: g.reciente ? g.reciente.link.slice(0, MAX_LARGO_LINK) : "",
          general: generales.has(clave) ? 1 : 0,
        });
      });
      if (!nuevos.length)
        return { success: true, agregados: 0, sinCambios: true };
      nuevos.sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
      const res = await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO catalogo_procesos (nombre, clave, estandar, link, general, activo, creado_en, actualizado_en) " +
            "SELECT json_extract(value, '$.nombre'), json_extract(value, '$.clave'), " +
            "json_extract(value, '$.estandar'), json_extract(value, '$.link'), " +
            "json_extract(value, '$.general'), 1, ?, ? FROM json_each(?) WHERE 1 " +
            "ON CONFLICT(clave) DO NOTHING",
        ).bind(ahora, ahora, JSON.stringify(nuevos)),
        _auditoria(env, sesion, {
          llave: todos ? "(todos los en uso)" : nuevos[0].nombre,
          accion: "cargar",
          despues: { procesos: nuevos.map((n) => n.nombre) },
        }),
      ]);
      const agregados =
        res[0] && res[0].meta && Number.isFinite(res[0].meta.changes)
          ? res[0].meta.changes
          : nuevos.length;
      return { success: true, agregados };
    }

    if (accion === "desactivarVarios") {
      const ids = Array.isArray(datos.ids)
        ? [...new Set(datos.ids.map(Number))].filter(
            (n) => Number.isInteger(n) && n > 0,
          )
        : [];
      if (!ids.length) throw new Error("No hay procesos para desactivar.");
      if (ids.length > MAX_IDS_BLOQUE)
        throw new Error(
          "Se desactivan máximo " + MAX_IDS_BLOQUE + " procesos a la vez.",
        );
      const { results: activos } = await env.DB.prepare(
        "SELECT id, nombre FROM catalogo_procesos WHERE activo = 1 AND id IN (SELECT value FROM json_each(?))",
      )
        .bind(JSON.stringify(ids))
        .all();
      if (!activos.length)
        return { success: true, desactivados: 0, sinCambios: true };
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE catalogo_procesos SET activo = 0, actualizado_en = ? " +
            "WHERE activo = 1 AND id IN (SELECT value FROM json_each(?))",
        ).bind(ahora, JSON.stringify(activos.map((a) => a.id))),
        _auditoria(env, sesion, {
          llave: "(" + activos.length + " procesos)",
          accion: "desactivar",
          despues: { procesos: activos.map((a) => a.nombre) },
        }),
      ]);
      return { success: true, desactivados: activos.length };
    }

    throw new Error("Acción de proceso no válida.");
  },

  // P2: iguala todas las filas de `procesos` con el catálogo (ventana del
  // corte, ver _planAlineacion). Con soloSimular devuelve el resumen sin
  // escribir; funciona también antes del corte. Aplicar exige el interruptor
  // `procesos` y que ningún proceso en uso falte en el catálogo, y va en un
  // solo batch con guarda: si el catálogo cambió o llegó un registro que
  // dependa de una fila que se renombra o se borra, no se escribe nada.
  // datos: { soloSimular }
  async alinearProcesosPedidos(datos, env, ctx, ip, sesion) {
    const simular = datos.soloSimular === true;
    const plan = await _planAlineacion(env);
    const enApp = await _procesosEnApp(env);
    const hayCambios = plan.cambios.length > 0 || plan.borrar.length > 0;
    let motivo = "";
    if (plan.fuera.length)
      motivo =
        'Primero agrega al catálogo los procesos de "En uso, fuera del catálogo" (' +
        plan.fuera.length +
        "): sus filas no se pueden alinear.";
    else if (!hayCambios)
      motivo = "Los pedidos ya están alineados con el catálogo.";
    else if (!enApp)
      motivo =
        "Hasta el corte solo se puede revisar: los pedidos se alinean en la ventana del corte, con el catálogo de procesos ya en la app.";

    if (simular)
      return {
        success: true,
        simulacion: true,
        resumen: plan.resumen,
        repetidos: plan.borrar.slice(0, MAX_LISTA_VISTA).map((b) => ({
          pedido: b.pedido,
          nombre: b.nombre,
          queda: b.queda,
        })),
        quedanRepetidos: plan.quedan.slice(0, MAX_LISTA_VISTA),
        fuera: plan.fuera.slice(0, MAX_LISTA_VISTA),
        aplicable: !motivo,
        motivo,
        edicionHabilitada: enApp,
      };

    await _exigirCatalogoEnApp(env, "procesos");
    if (plan.fuera.length) throw new Error(motivo);
    if (!hayCambios)
      return { success: true, sinCambios: true, resumen: plan.resumen };

    let condicion =
      "(SELECT COUNT(*) FROM catalogo_procesos) <> ? OR " +
      "(SELECT COALESCE(MAX(actualizado_en), '') FROM catalogo_procesos) <> ?";
    const binds = [plan.marca.n, plan.marca.ultimo];
    if (plan.riesgo.length) {
      condicion +=
        " OR EXISTS(SELECT 1 FROM json_each(?) j WHERE EXISTS(SELECT 1 FROM registros r " +
        "WHERE r.numero_pedido = json_extract(j.value, '$.p') " +
        "AND LOWER(TRIM(r.proceso)) = json_extract(j.value, '$.n')))";
      binds.push(JSON.stringify(plan.riesgo));
    }
    // Auditoría: cómo estaba cada fila que cambia o se borra.
    let antes = {
      cambian: plan.cambios.map((c) => ({
        id: c.id,
        pedido: c.pedido,
        ...c.antes,
      })),
      borradas: plan.borrar,
    };
    if (JSON.stringify(antes).length > MAX_AUDITORIA)
      antes = {
        cambian: plan.cambios.map((c) => c.id),
        borradas: plan.borrar.map((b) => b.id),
      };
    const lote = [
      _auditoriaConGuarda(
        env,
        sesion,
        {
          tabla: "procesos",
          llave: "(alinear con el catálogo)",
          accion: "alinear",
          antes,
          despues: plan.resumen,
        },
        condicion,
        binds,
      ),
    ];
    if (plan.borrar.length)
      lote.push(
        env.DB.prepare(
          "DELETE FROM procesos WHERE id IN (SELECT value FROM json_each(?))",
        ).bind(JSON.stringify(plan.borrar.map((b) => b.id))),
      );
    for (let i = 0; i < plan.cambios.length; i += FILAS_POR_SENTENCIA) {
      const parte = plan.cambios
        .slice(i, i + FILAS_POR_SENTENCIA)
        .map((c) => ({ id: c.id, ...c.despues }));
      lote.push(
        env.DB.prepare(
          "UPDATE procesos SET nombre_proceso = json_extract(j.value, '$.nombre'), " +
            "unidades_hora_estandar = json_extract(j.value, '$.estandar'), " +
            "link_procesos = json_extract(j.value, '$.link') " +
            "FROM json_each(?) AS j WHERE procesos.id = json_extract(j.value, '$.id')",
        ).bind(JSON.stringify(parte)),
      );
    }
    try {
      await env.DB.batch(lote);
    } catch (err) {
      const guarda = await env.DB.prepare(
        "SELECT CASE WHEN " + condicion + " THEN 1 ELSE 0 END AS si",
      )
        .bind(...binds)
        .first();
      if (guarda && guarda.si === 1)
        throw new Error(
          "El catálogo o los registros cambiaron mientras se alineaba (se editó un proceso o llegó un registro). Vuelve a revisar.",
        );
      throw err;
    }
    return {
      success: true,
      filasActualizadas: plan.cambios.length,
      repetidosQuitados: plan.borrar.length,
      pedidos: plan.resumen.pedidos,
      resumen: plan.resumen,
    };
  },

  // P3 (01-12): agrega al catálogo los procesos pegados desde Excel.
  // datos: { texto, soloSimular }
  // - Columnas Nombre, Estándar y Link (opcional), en ese orden o con
  //   encabezado. Cada fila se revisa con las reglas de crear un proceso.
  // - Solo crea: un proceso que ya está igual se omite; con otro estándar o
  //   link, o inactivo, es error (se cambia con Editar o se reactiva).
  // - Como el resto del catálogo, funciona antes del corte. Guardar es todo
  //   o nada; un reintento tras un error de red encuentra los procesos ya
  //   creados como "igual" y responde sin cambios.
  async cargarProcesos(datos, env, ctx, ip, sesion) {
    const texto = String(datos.texto || "");
    if (texto.length > MAX_LARGO_CARGA_PROC)
      throw new Error(
        "El texto pegado es demasiado largo: divide la carga en partes de hasta " +
          MAX_FILAS_CARGA_PROC +
          " procesos.",
      );
    const { results } = await env.DB.prepare(
      "SELECT nombre, clave, estandar, link, activo FROM catalogo_procesos",
    ).all();
    const catalogo = new Map(results.map((r) => [String(r.clave), r]));
    const { filas, nuevos, resumen } = _analizarCargaProcesos(
      texto,
      catalogo,
      await _usoProcesos(env),
    );
    if (datos.soloSimular === true)
      return {
        success: true,
        simulacion: true,
        filas,
        resumen,
        guardable: resumen.errores === 0 && resumen.nuevos > 0,
      };

    if (resumen.errores)
      throw new Error(
        (resumen.errores === 1
          ? "1 fila tiene"
          : resumen.errores + " filas tienen") +
          " error: revisa la vista previa. No se guardó nada.",
      );
    if (!nuevos.length)
      return {
        success: true,
        sinCambios: true,
        agregados: 0,
        omitidos: resumen.iguales,
      };

    const ahora = _ahoraISO();
    const lista = nuevos.map((f) => ({
      nombre: f.nombre,
      clave: f.clave,
      estandar: f.estandar,
      link: f.link,
    }));
    const condicion =
      "EXISTS(SELECT 1 FROM catalogo_procesos WHERE clave IN " +
      "(SELECT json_extract(value, '$.clave') FROM json_each(?)))";
    const binds = [JSON.stringify(lista)];
    try {
      await env.DB.batch([
        _auditoriaConGuarda(
          env,
          sesion,
          {
            llave:
              lista.length === 1
                ? lista[0].nombre
                : "(carga de " + lista.length + " procesos)",
            accion: "cargar",
            despues: {
              procesos: lista.map((p) => ({
                nombre: p.nombre,
                estandar: p.estandar,
                link: p.link,
              })),
            },
          },
          condicion,
          binds,
        ),
        env.DB.prepare(
          "INSERT INTO catalogo_procesos (nombre, clave, estandar, link, general, activo, creado_en, actualizado_en) " +
            "SELECT json_extract(value, '$.nombre'), json_extract(value, '$.clave'), " +
            "json_extract(value, '$.estandar'), json_extract(value, '$.link'), 0, 1, ?, ? " +
            "FROM json_each(?)",
        ).bind(ahora, ahora, JSON.stringify(lista)),
      ]);
    } catch (err) {
      const guarda = await env.DB.prepare(
        "SELECT CASE WHEN " + condicion + " THEN 1 ELSE 0 END AS si",
      )
        .bind(...binds)
        .first();
      if (guarda && guarda.si === 1)
        throw new Error(
          "Uno de los procesos de la carga se creó en el catálogo mientras guardabas. Vuelve a revisar la carga.",
        );
      throw _errorUnico(err);
    }
    return {
      success: true,
      agregados: lista.length,
      omitidos: resumen.iguales,
    };
  },
  // R (01-12): combinaciones pedido + proceso con registros de otro estándar
  // que el actual del pedido. Solo lectura; recorre los registros una vez.
  // M (02-12): también los registros con un proceso que ya no está en su
  // pedido (fueraDelPedido), con los procesos de hoy del pedido como destinos.
  async obtenerEstandaresDesfasados(datos, env) {
    const combinaciones = await _combinacionesDesfasadas(env, null);
    const fuera = await _registrosFueraDelPedido(env);
    return {
      success: true,
      combinaciones,
      registros: combinaciones.reduce((s, c) => s + c.registros, 0),
      fueraDelPedido: fuera.combinaciones,
      registrosFuera: fuera.combinaciones.reduce((s, c) => s + c.registros, 0),
      sinPedido: fuera.sinPedido,
    };
  },

  // M (02-12): los procesos con registros de un pedido (estén o no en el
  // pedido) y los procesos de hoy del pedido, para mover registros a mano.
  async obtenerProcesosRegistrosPedido(datos, env) {
    const pedido = String(datos.pedido || "").trim();
    if (!pedido) throw new Error("Escribe el número de pedido.");
    const destinos =
      (await _procesosDePedidos(env, [pedido])).get(pedido) || [];
    if (!destinos.length)
      throw new Error(
        "El pedido " + pedido + " no existe o no tiene procesos.",
      );
    const { results } = await env.DB.prepare(
      "SELECT MIN(proceso) AS proceso, lower(proceso) AS lp, unidades_hora_estandar AS std, " +
        "COUNT(*) AS n, SUM(anulado) AS anulados, MIN(fecha) AS desde, MAX(fecha) AS hasta, " +
        "SUM(CASE WHEN anulado = 0 THEN unidades_procesadas_operario ELSE 0 END) AS u, " +
        "SUM(CASE WHEN anulado = 0 THEN COALESCE(tiempo_total, 0) ELSE 0 END) AS t " +
        "FROM registros WHERE numero_pedido = ? GROUP BY lower(proceso), unidades_hora_estandar",
    )
      .bind(pedido)
      .all();
    const porProceso = new Map();
    results.forEach((r) => {
      if (!porProceso.has(r.lp)) porProceso.set(r.lp, []);
      porProceso.get(r.lp).push(r);
    });
    const enPedido = new Set(destinos.map((d) => _minusculasSql(d.nombre)));
    const origenes = [...porProceso.values()]
      .map((grupos) => ({
        proceso: String(grupos[0].proceso),
        ..._resumenGrupos(grupos),
        enPedido: enPedido.has(String(grupos[0].lp)),
      }))
      .sort((a, b) => a.proceso.localeCompare(b.proceso, "es"));
    return {
      success: true,
      pedido,
      origenes,
      destinos,
      pedidoCerrado: (await _pedidosCerrados(env, [pedido])).has(pedido),
    };
  },

  // R (01-12): iguala los registros de las combinaciones al estándar actual
  // de su pedido y recalcula su eficiencia. Sin interruptor: funciona antes
  // del corte (el estándar llega de la hoja) y después (del catálogo).
  // datos: { combinaciones: [{ pedido, proceso, estandar }], soloSimular }
  // - estandar es el actual que vio Planeación: si cambió, error y no se
  //   escribe nada.
  // - soloSimular devuelve cuántos registros cambian y la eficiencia de antes
  //   y de después, sin escribir.
  // - Una combinación sin registros desfasados se omite; si ninguna tiene,
  //   sinCambios (un reintento tras un error de red cae aquí).
  async recalcularEstandarRegistros(datos, env, ctx, ip, sesion) {
    const pedidas = _combinacionesPedidas(datos);
    const pedidos = [...new Set(pedidas.map((c) => c.pedido))];
    const { results: filas } = await env.DB.prepare(
      "SELECT numero_pedido, nombre_proceso, unidades_hora_estandar FROM procesos " +
        "WHERE numero_pedido IN (SELECT value FROM json_each(?))",
    )
      .bind(JSON.stringify(pedidos))
      .all();
    const actuales = new Map(
      filas.map((f) => [
        String(f.numero_pedido) + "\u0000" + _minusculasSql(f.nombre_proceso),
        f,
      ]),
    );
    pedidas.forEach((c) => {
      const f = actuales.get(c.llave);
      if (!f)
        throw new Error(
          'El proceso "' +
            c.proceso +
            '" ya no está en el pedido ' +
            c.pedido +
            ". Recarga la lista.",
        );
      const actual = _redondear2(Number(f.unidades_hora_estandar) || 0);
      if (actual !== c.estandar)
        throw new Error(
          'El estándar de "' +
            c.proceso +
            '" en el pedido ' +
            c.pedido +
            " cambió: ahora es " +
            actual +
            ". Recarga la lista y vuelve a revisar.",
        );
    });

    const desfasadas = new Map(
      (await _combinacionesDesfasadas(env, pedidos)).map((c) => [
        c.pedido + "\u0000" + _minusculasSql(c.proceso),
        c,
      ]),
    );
    const plan = pedidas.map((c) => desfasadas.get(c.llave)).filter(Boolean);
    if (!plan.length)
      return {
        success: true,
        sinCambios: true,
        combinaciones: [],
        registros: 0,
      };
    const registros = plan.reduce((s, c) => s + c.registros, 0);
    const resumen = {
      combinaciones: plan,
      registros,
      pedidos: new Set(plan.map((c) => c.pedido)).size,
    };
    if (datos.soloSimular === true)
      return { success: true, soloSimular: true, ...resumen };

    const cambiados = await _aplicarRecalculo(env, sesion, plan);
    const tras = await _trasRecalculo(env, ctx, plan, cambiados);
    return {
      success: true,
      ...resumen,
      registros: cambiados,
      previstos: registros,
      seguimiento: tras.seguimiento,
      hojaAlMomento: tras.hojaAlMomento,
    };
  },
  // M (02-12): pasa todos los registros (anulados incluidos) de un proceso de
  // un pedido a otro proceso de hoy del mismo pedido, con su nombre y su
  // estándar, y recalcula la eficiencia. Sin interruptor, como R.
  // datos: { movimientos: [{ pedido, origen, destino, estandar }], soloSimular }
  // - estandar es el del destino que vio Planeación: si cambió, error.
  // - En un pedido por etapas, el destino tiene que ser de la etapa (EAN) de
  //   los registros.
  // - Un origen sin registros se omite; si ninguno tiene, sinCambios.
  async moverRegistrosProceso(datos, env, ctx, ip, sesion) {
    const plan = await _planMovimientos(env, _movimientosPedidos(datos));
    if (!plan.length)
      return { success: true, sinCambios: true, movimientos: [], registros: 0 };
    const registros = plan.reduce((s, m) => s + m.registros, 0);
    const resumen = {
      movimientos: plan,
      registros,
      pedidos: new Set(plan.map((m) => m.pedido)).size,
    };
    if (datos.soloSimular === true)
      return { success: true, soloSimular: true, ...resumen };

    const cambiados = await _aplicarMovimientos(env, sesion, plan);
    const tras = await _trasRecalculo(
      env,
      ctx,
      plan.map((m) => ({ pedido: m.pedido, proceso: m.destino })),
      cambiados,
    );
    return {
      success: true,
      ...resumen,
      registros: cambiados,
      previstos: registros,
      seguimiento: tras.seguimiento,
      hojaAlMomento: tras.hojaAlMomento,
    };
  },
};
