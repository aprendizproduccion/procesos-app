// Helpers de negocio compartidos por las acciones de escritura (submitRegistro,
// submitRegistroOperario, justificarPedido). Traducción fiel de code.js.

const TTL_EN_PROCESO_SEG = 120;
const TTL_IDEMPOTENCIA_SEG = 21600; // 6 horas — igual al tope que ya usaba CacheService

// Horas encadenadas del operario
export const HORA_LIMITE_ENVIO = "23:30";
export const TURNO_POR_DEFECTO = "06:00";
// Pendiente 16: un turno que cruza la medianoche acepta envíos hasta su hora
// fin más este margen (22:00–06:00 → 07:30), y dura como máximo 12 horas.
const MARGEN_ENVIO_TURNO_MIN = 90;
export const MAX_TURNO_CRUZA_MIN = 12 * 60;

// Días hacia atrás que acepta submitRegistro. Debe coincidir con
// DIAS_MAX_ATRAS_REGISTRO en index.html (_resetFechaAdmin).
const DIAS_MAX_ATRAS_REGISTRO = 15;

// Sin uso desde 2026-09-28: se quitaron el piso del registro del operario y el
// tope del flujo administrativo. El umbral de "registro corto" NO vive aquí:
// es DURACION_CORTA_MIN en index.html, y solo decide si se muestra el modal de
// confirmación, no si el envío se rechaza. Estas dos quedan como registro de lo
// que hubo; si alguna vuelve a usarse, pasa por _calcularDuracionValidada
// (opciones.duracionMinimaMin / duracionMaximaMin), que sigue soportándolas.
export const DURACION_MINIMA_MIN = 5;
export const DURACION_MAXIMA_ADMIN_MIN = 720;

async function _sha256Hex(texto) {
  const buf = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(texto),
  );
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function _huellaPayload(accion, payload) {
  const datosOrdenados = {};
  Object.keys(payload)
    .sort()
    .forEach((key) => {
      let valor = payload[key];
      if (Array.isArray(valor)) valor = [...valor].sort();
      datosOrdenados[key] = valor;
    });
  return (
    "idem_" + (await _sha256Hex(accion + "|" + JSON.stringify(datosOrdenados)))
  );
}

// Reemplaza CacheService+LockService: el PRIMARY KEY de "idempotencia" hace de
// reserva atómica — si dos envíos idénticos llegan casi juntos, el segundo INSERT
// choca contra el primero sin necesidad de un lock explícito.
export async function _chequearIdempotencia(env, huella) {
  const ahora = Date.now();
  await env.DB.prepare(
    "DELETE FROM idempotencia WHERE huella = ? AND expira_en < ?",
  )
    .bind(huella, String(ahora))
    .run();

  try {
    await env.DB.prepare(
      "INSERT INTO idempotencia (huella, respuesta, expira_en) VALUES (?, '__EN_PROCESO__', ?)",
    )
      .bind(huella, String(ahora + TTL_EN_PROCESO_SEG * 1000))
      .run();
    return { duplicado: false, enProceso: false };
  } catch (err) {
    const existente = await env.DB.prepare(
      "SELECT respuesta FROM idempotencia WHERE huella = ?",
    )
      .bind(huella)
      .first();
    if (!existente) throw err;
    if (existente.respuesta === "__EN_PROCESO__")
      return { duplicado: false, enProceso: true };
    return { duplicado: true, respuesta: JSON.parse(existente.respuesta) };
  }
}

export async function _confirmarIdempotencia(env, huella, respuesta) {
  await env.DB.prepare(
    "UPDATE idempotencia SET respuesta = ?, expira_en = ? WHERE huella = ?",
  )
    .bind(
      JSON.stringify(respuesta),
      String(Date.now() + TTL_IDEMPOTENCIA_SEG * 1000),
      huella,
    )
    .run();
}

export async function _liberarIdempotencia(env, huella) {
  await env.DB.prepare("DELETE FROM idempotencia WHERE huella = ?")
    .bind(huella)
    .run();
}

// Hasta el corte, los nombres salen de `supervisores` (la hoja). Desde el
// corte (supervisores en la app), de roles_persona: el rol activo de una
// persona activa (módulo Usuarios). `actuales` (solo editarRegistro): el
// coordinador y el supernumerario que el registro ya tiene se aceptan aunque
// ya no estén en la lista, como el decimal de antes del 12-11.
export async function _validarSupervisorYSupernumerario(
  env,
  coordinadorEscrito,
  supernumerarioEscrito,
  actuales,
) {
  if (!coordinadorEscrito) throw new Error("Falta el nombre del coordinador.");
  if (!supernumerarioEscrito)
    throw new Error("Falta el nombre del supernumerario.");

  const enApp = await _catalogoEnApp(env, "supervisores");
  const buscar = async function (tipo, escrito) {
    const previo = String((actuales && actuales[tipo]) || "").trim();
    if (previo && previo.toLowerCase() === escrito.toLowerCase()) return previo;
    const fila = await env.DB.prepare(
      enApp
        ? "SELECT r.nombre FROM roles_persona r JOIN operarios o ON o.cedula = r.cedula " +
            "WHERE r.tipo = ? AND r.activo = 1 AND o.activo = 1 AND lower(r.nombre) = lower(?)"
        : "SELECT nombre FROM supervisores WHERE tipo = ? AND lower(nombre) = lower(?)",
    )
      .bind(tipo, escrito)
      .first();
    if (!fila)
      throw new Error(
        "El " +
          tipo +
          ' "' +
          escrito +
          (enApp
            ? '" no tiene el rol de ' + tipo + " activo en Usuarios."
            : '" no existe en el catálogo de supervisores.'),
      );
    return fila.nombre;
  };

  return {
    coordinador: await buscar("coordinador", coordinadorEscrito),
    supernumerario: await buscar("supernumerario", supernumerarioEscrito),
  };
}

// Devuelve las dos formas posibles de un EAN escaneado: la de 12 dígitos
// (real) y la de 13 con el "0" que antepone el preamble UPC-A por defecto
// del escáner Zebra (mismo problema que en code.js). Se usan ambas en el
// WHERE para que la fila coincida sin importar cuál quedó guardada en D1.
export function _formasEan(ean) {
  const valor = String(ean || "").trim();
  const sinPreambulo =
    valor.length === 13 && valor.charAt(0) === "0" ? valor.substring(1) : valor;
  const conPreambulo =
    sinPreambulo.length === 12 ? "0" + sinPreambulo : sinPreambulo;
  return [sinPreambulo, conPreambulo];
}

// Clave de comparación de pedidos: sin tildes, minúsculas y sin espacios.
export function _normalizarPedido(texto) {
  return String(texto || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, "");
}

// Resuelve lo escrito al texto exacto de numero_pedido en D1.
// Si no hay coincidencia única, devuelve el texto recortado sin cambios.
export async function _resolverPedido(env, texto) {
  const limpio = String(texto || "").trim();
  if (!limpio) return "";

  const exacto = await env.DB.prepare(
    "SELECT (EXISTS(SELECT 1 FROM validacion_eanes WHERE numero_pedido = ?) " +
      "OR EXISTS(SELECT 1 FROM registros WHERE numero_pedido = ?)) AS existe",
  )
    .bind(limpio, limpio)
    .first();
  if (exacto && exacto.existe) return limpio;

  const clave = _normalizarPedido(limpio);
  const { results } = await env.DB.prepare(
    "SELECT numero_pedido FROM validacion_eanes " +
      "UNION SELECT numero_pedido FROM registros",
  ).all();
  const coincidencias = results
    .map((r) => String(r.numero_pedido))
    .filter((p) => _normalizarPedido(p) === clave);

  return coincidencias.length === 1 ? coincidencias[0] : limpio;
}

export async function _localizarValidacionEan(env, pedido, ean) {
  const [eanA, eanB] = _formasEan(ean);
  const row = await env.DB.prepare(
    "SELECT sublinea, unidades_totales, sin_limite, unidades_procesadas, codigos_sobrantes, ean_producto, " +
      "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean IN (?, ?)) AS justificado " +
      "FROM validacion_eanes WHERE numero_pedido = ? AND ean_producto IN (?, ?)",
  )
    .bind(pedido, eanA, eanB, pedido, eanA, eanB)
    .first();
  if (!row)
    throw new Error(
      "El pedido " +
        pedido +
        " con el EAN " +
        ean +
        " no existe en la hoja de Validación.",
    );
  return row;
}

export async function _obtenerDatosPedido(env, pedido, sublinea) {
  const row = await env.DB.prepare(
    "SELECT cliente, evento, clasificacion_proceso AS clasificacionProceso FROM pedidos " +
      "WHERE numero_pedido = ? AND sublinea = ?",
  )
    .bind(pedido, sublinea)
    .first();
  if (!row) {
    throw new Error(
      "El pedido " +
        pedido +
        ' con la sublínea "' +
        sublinea +
        '" no está registrado en Numero pedidos. Verifica que exista esa combinación exacta.',
    );
  }
  return row;
}

export async function _obtenerProcesoValidado(env, nombreProceso, pedido) {
  const nombre = String(nombreProceso || "").trim();
  if (!nombre) throw new Error("Falta seleccionar el proceso.");
  const row = await env.DB.prepare(
    "SELECT nombre_proceso AS nombre, unidades_hora_estandar AS unidadesHora, " +
      "etapa_ean AS etapaEan, orden_etapa AS ordenEtapa FROM procesos " +
      "WHERE lower(nombre_proceso) = lower(?) AND numero_pedido = ?",
  )
    .bind(nombre, pedido)
    .first();
  if (!row)
    throw new Error(
      'El proceso "' +
        nombre +
        '" no existe o no está asignado al pedido ' +
        pedido +
        ".",
    );
  return row;
}

// Cómo saca el registro su EAN (pendiente 17 y E2 de etapas). Solo se pide
// escanear cuando hay que elegir entre varias filas de Validación:
// - "etapas": el EAN sale del proceso (procesos.etapa_ean, o 0 si no cuenta).
// - "auto": el pedido tiene una sola fila; el registro va a esa.
// - "escanear": dos filas o más; hace falta el EAN.
// - "sinEan": ninguna fila; no se puede registrar.
export async function _modoEanPedido(env, pedido) {
  const r = await env.DB.prepare(
    "SELECT (SELECT COUNT(*) FROM validacion_eanes WHERE numero_pedido = ?1) AS filas, " +
      "(SELECT MIN(ean_producto) FROM validacion_eanes WHERE numero_pedido = ?1) AS unico, " +
      "EXISTS (SELECT 1 FROM pedidos WHERE numero_pedido = ?1 AND tipo = 'etapas') AS etapas",
  )
    .bind(pedido)
    .first();
  const filas = Number(r.filas) || 0;
  if (r.etapas) return { modo: "etapas", filas };
  if (filas === 0) return { modo: "sinEan", filas };
  if (filas === 1) return { modo: "auto", filas, ean: r.unico };
  return { modo: "escanear", filas };
}

export function _msgPedidoSinEan(pedido) {
  return (
    "El pedido " +
    pedido +
    " no tiene EAN cargados en Validación (o no existe). Revisa el número o pide que carguen sus EAN."
  );
}

// La fila de validacion_eanes a la que va un registro, con la regla de
// _modoEanPedido. En "auto" y "escanear", un EAN que llegue en el payload se
// valida como siempre (un navegador con caché vieja lo sigue mandando). En
// "etapas" se ignora: manda el proceso. Devuelve { modo, validacion, proceso }
// (proceso solo en etapas).
export async function _resolverEanRegistro(env, pedido, opciones) {
  const ean = String((opciones && opciones.ean) || "").trim();
  const m = await _modoEanPedido(env, pedido);
  if (m.modo === "etapas") {
    const proceso = await _obtenerProcesoValidado(
      env,
      opciones && opciones.proceso,
      pedido,
    );
    const codigo = proceso.etapaEan || "0";
    return {
      modo: m.modo,
      proceso,
      validacion: await _localizarValidacionEan(env, pedido, codigo),
    };
  }
  if (m.modo === "sinEan") throw new Error(_msgPedidoSinEan(pedido));
  let codigo = ean;
  if (!codigo && m.modo === "auto") codigo = m.ean;
  if (!codigo) throw new Error("Falta escanear el código EAN del producto.");
  return {
    modo: m.modo,
    validacion: await _localizarValidacionEan(env, pedido, codigo),
  };
}

// Excluye las filas con cédula vacía (huérfanas que el pull no alcanza a borrar,
// porque el DELETE por 'cedula = ""' no matchea NULL en SQLite). Sin este filtro,
// un nombre presente en dos filas podía resolver contra la vacía y guardar el
// registro sin cédula: invisible para _inicioCadena y para Control tiempos.
// ORDER BY hace determinista cuál gana si el nombre está repetido.
export async function _buscarCedulaPorNombre(env, nombre) {
  const row = await env.DB.prepare(
    "SELECT cedula FROM operarios WHERE lower(nombre_operario) = lower(?) AND activo = 1 " +
      "AND es_operario = 1 " +
      "AND cedula IS NOT NULL AND TRIM(cedula) <> '' ORDER BY cedula LIMIT 1",
  )
    .bind(nombre)
    .first();
  return row ? String(row.cedula).trim() : "";
}

// Equivalente a _marcarPedidoIniciado: la primera vez que un pedido recibe un
// registro, inicializa a 'Pendiente' los EANes que aún estén en blanco.
export async function _marcarPedidoIniciado(env, pedido, ahora) {
  const resultado = await env.DB.prepare(
    "UPDATE validacion_eanes SET estado = 'Pendiente', actualizado_en = ? " +
      "WHERE numero_pedido = ? AND (estado IS NULL OR estado = '')",
  )
    .bind(ahora, pedido)
    .run();

  if (resultado.meta.changes > 0) {
    await env.DB.prepare(
      "INSERT INTO control_produccion (numero_pedido, estado, actualizado_en) VALUES (?, 'En proceso', ?) " +
        "ON CONFLICT(numero_pedido) DO UPDATE SET estado = 'En proceso', actualizado_en = excluded.actualizado_en",
    )
      .bind(pedido, ahora)
      .run();
  }
}

// EAN "referente": tiene unidades asignadas. Solo estos deciden el cierre del
// pedido y suman a sus cifras. Van aparte: los sin límite (trabajo sin
// unidades estimadas) y el EAN 0 con unidades en 0 (inducciones,
// explicaciones). Un EAN 0 CON unidades es un producto sin código y sí
// cuenta. "EAN 0" = texto solo de ceros. alias: prefijo de tabla ("v.") o "".
export function _sqlEanReferente(alias) {
  const a = alias || "";
  return (
    "(" + a + "sin_limite = 0 AND (TRIM(" + a + "ean_producto, '0') <> '' OR " +
    a + "unidades_totales > 0))"
  );
}

// La misma regla que _sqlEanReferente, para un EAN ya leído (la simulación de
// F3b). Si cambia una, cambia la otra.
export function _esEanReferente(ean, sinLimite, totales) {
  return !sinLimite && (/[^0]/.test(String(ean)) || Number(totales) > 0);
}

// Registros que cuentan para las cifras del pedido: todos menos los de un EAN
// no referente. NOT EXISTS (y no IN) para conservar los registros cuyo EAN ya
// no está en validacion_eanes. alias: nombre o alias de la tabla registros,
// sin punto.
export function _sqlRegistroReferente(alias) {
  return (
    "NOT EXISTS (SELECT 1 FROM validacion_eanes vx " +
    "WHERE vx.numero_pedido = " + alias + ".numero_pedido AND vx.ean_producto = " +
    alias + ".ean AND NOT " + _sqlEanReferente("vx.") + ")"
  );
}

export async function _pedidoEstaCompleto(env, pedido) {
  const row = await env.DB.prepare(
    // COALESCE: con estado NULL, \"NULL != 'Completado'\" da NULL y el EAN no se
    // contaba como pendiente. Los EANes nuevos entran desde el pull sin estado,
    // así que un pedido podía darse por completo con EANes sin tocar.
    // Solo deciden los EAN referentes (ver _sqlEanReferente). Sin ninguno
    // (trabajo indirecto puro) el pedido nunca cierra solo.
    "SELECT COALESCE(SUM(CASE WHEN " + _sqlEanReferente("") + " THEN 1 ELSE 0 END), 0) AS total, " +
      "COALESCE(SUM(CASE WHEN " + _sqlEanReferente("") +
      " AND COALESCE(estado, '') != 'Completado' THEN 1 ELSE 0 END), 0) AS pendientes " +
      "FROM validacion_eanes WHERE numero_pedido = ?",
  )
    .bind(pedido)
    .first();
  return row.total > 0 && row.pendientes === 0;
}

// Complementa _pedidoEstaCompleto: además de poder CERRAR un pedido (lo que ya
// hacen submitRegistro/submitRegistroOperario de forma inline), esta función
// también puede REABRIRLO si una edición o anulación hizo que ya no esté
// completo. La usan edición/anulación/reactivación de registros y
// justificarPedido; los dos flujos de envío siguen con su bloque inline.
export async function _sincronizarEstadoPedido(env, pedido) {
  const completo = await _pedidoEstaCompleto(env, pedido);
  const ahora = _ahoraISO();
  await env.DB.prepare(
    "INSERT INTO control_produccion (numero_pedido, estado, actualizado_en) VALUES (?, ?, ?) " +
      "ON CONFLICT(numero_pedido) DO UPDATE SET estado = excluded.estado, actualizado_en = excluded.actualizado_en",
  )
    .bind(pedido, completo ? "Completado" : "En proceso", ahora)
    .run();
  return completo;
}

// Fila de "Seguimiento paquetes" calculada desde la fuente en una sola
// sentencia (D1 ejecuta una por vez). ?1 se repite en todas las subconsultas.
// - Unds procesadas: sin códigos sobrantes, igual que Seguimiento de paquetes.
// - Unds pendientes: lo justificado; null si cerró sin faltante.
// - Eficiencia: misma fórmula que obtenerSeguimientoPaquetes. Arriba solo van
//   las unidades de los registros con estándar (Inventario, inducciones o
//   apoyos tienen estándar 0: no suman tiempo esperado, así que tampoco suman
//   unidades). Unds procesadas sigue contando todo.
// - Supernumerario: los de los registros activos.
// - Justificación: "quien justificó - motivo" (quien justificó se guarda en
//   justificaciones.supernumerario).
// GROUP_CONCAT(DISTINCT x, sep) no existe en SQLite: se deduplica en subconsulta.
export async function _datosSeguimientoPedido(env, pedido) {
  const r = await env.DB.prepare(
    "SELECT " +
      "(SELECT MIN(fecha) FROM pedidos WHERE numero_pedido = ?1 AND fecha <> '') AS fecha, " +
      "(SELECT GROUP_CONCAT(par, ' | ') FROM (SELECT DISTINCT p.sublinea || ' - ' || p.cliente AS par " +
      "FROM pedidos p WHERE p.numero_pedido = ?1 AND p.sublinea IN " +
      "(SELECT sublinea FROM validacion_eanes WHERE numero_pedido = ?1) ORDER BY par)) AS sublineaCliente, " +
      // EAN 0 y sin límite no suman a las cifras del pedido (ver _sqlEanReferente).
      "(SELECT COALESCE(SUM(unidades_procesadas), 0) FROM validacion_eanes WHERE numero_pedido = ?1 " +
      "AND " + _sqlEanReferente("") + ") AS procesadas, " +
      "(SELECT COALESCE(SUM(faltante), 0) FROM justificaciones WHERE pedido = ?1) AS justificado, " +
      "(SELECT COALESCE(SUM(tiempo_total * unidades_hora_estandar), 0) FROM registros " +
      "WHERE numero_pedido = ?1 AND anulado = 0 AND " +
      _sqlRegistroReferente("registros") +
      ") AS estandar, " +
      "(SELECT COALESCE(SUM(unidades_procesadas_operario), 0) FROM registros " +
      "WHERE numero_pedido = ?1 AND anulado = 0 AND unidades_hora_estandar > 0 AND " +
      _sqlRegistroReferente("registros") +
      ") AS unidadesConEstandar, " +
      "(SELECT GROUP_CONCAT(nombre, ' - ') FROM (SELECT DISTINCT supernumerario AS nombre FROM registros " +
      "WHERE numero_pedido = ?1 AND anulado = 0 AND supernumerario <> '' ORDER BY nombre)) AS supernumerarios, " +
      "(SELECT GROUP_CONCAT(nombre, ' - ') FROM (SELECT DISTINCT coordinador AS nombre FROM registros " +
      "WHERE numero_pedido = ?1 AND anulado = 0 AND coordinador <> '' ORDER BY nombre)) AS supervisores, " +
      "(SELECT GROUP_CONCAT(texto, ' | ') FROM (SELECT DISTINCT CASE WHEN supernumerario <> '' " +
      "THEN supernumerario || ' - ' || motivo ELSE motivo END AS texto FROM justificaciones " +
      "WHERE pedido = ?1 AND motivo <> '')) AS justificacion",
  )
    .bind(pedido)
    .first();

  const procesadas = Number(r.procesadas) || 0;
  const justificado = Number(r.justificado) || 0;
  const estandar = Number(r.estandar) || 0;
  const unidadesConEstandar = Number(r.unidadesConEstandar) || 0;
  return {
    fecha: r.fecha || "",
    sublineaCliente: r.sublineaCliente || "",
    undsProcesadas: procesadas,
    undsPendientes: justificado > 0 ? justificado : null,
    eficiencia:
      estandar > 0 ? Math.round((unidadesConEstandar / estandar) * 100) : null,
    supernumerarios: r.supernumerarios || "",
    supervisores: r.supervisores || "",
    estado: justificado > 0 ? "No cumple" : "Cumple",
    justificacion: r.justificacion || "",
  };
}

// Refleja en seguimiento_paquetes si el pedido está cerrado.
// - completo: escribe la fila fresca y la deja vigente. cerrado_en solo se fija
//   en la transición abierto → cerrado; una edición sobre un pedido que sigue
//   cerrado refresca los datos sin mover esa fecha.
// - no completo: si la fila estaba vigente, pasa a no vigente (F3 la borra de
//   la hoja hasta que el pedido vuelva a cerrar).
// Todo cambio deja sincronizado_sheets = 0 para que el push aplique el estado
// actual. Devuelve true si cambió algo.
export async function _actualizarSeguimientoPedido(env, pedido, completo) {
  const ahora = _ahoraISO();
  if (!completo) {
    const res = await env.DB.prepare(
      "UPDATE seguimiento_paquetes SET vigente = 0, sincronizado_sheets = 0, actualizado_en = ? " +
        "WHERE numero_pedido = ? AND vigente = 1",
    )
      .bind(ahora, pedido)
      .run();
    return res.meta.changes > 0;
  }

  const d = await _datosSeguimientoPedido(env, pedido);
  await env.DB.prepare(
    "INSERT INTO seguimiento_paquetes (numero_pedido, fecha, sublinea_cliente, unds_procesadas, " +
      "unds_pendientes, eficiencia, supernumerarios, supervisores, estado, justificacion, " +
      "vigente, sincronizado_sheets, cerrado_en, actualizado_en) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,1,0,?,?) " +
      "ON CONFLICT(numero_pedido) DO UPDATE SET fecha = excluded.fecha, " +
      "sublinea_cliente = excluded.sublinea_cliente, unds_procesadas = excluded.unds_procesadas, " +
      "unds_pendientes = excluded.unds_pendientes, eficiencia = excluded.eficiencia, " +
      "supernumerarios = excluded.supernumerarios, supervisores = excluded.supervisores, " +
      "estado = excluded.estado, justificacion = excluded.justificacion, " +
      "cerrado_en = CASE WHEN seguimiento_paquetes.vigente = 1 " +
      "THEN seguimiento_paquetes.cerrado_en ELSE excluded.cerrado_en END, " +
      "vigente = 1, sincronizado_sheets = 0, actualizado_en = excluded.actualizado_en",
  )
    .bind(
      pedido,
      d.fecha,
      d.sublineaCliente,
      d.undsProcesadas,
      d.undsPendientes,
      d.eficiencia,
      d.supernumerarios,
      d.supervisores,
      d.estado,
      d.justificacion,
      ahora,
      ahora,
    )
    .run();
  return true;
}

// Red de seguridad de seguimiento_paquetes, la llama el cron del Worker.
// 1) Pedidos cerrados (todos sus EAN referentes Completado) que no
//    tienen fila vigente → se les escribe. También hace el backfill.
// 2) Filas vigentes cuyo pedido sigue en validacion_eanes pero ya no está
//    cerrado → pasan a no vigentes. Si el pedido desapareció de
//    validacion_eanes (depuración), la fila NO se toca: la hoja es histórico.
// Topes por corrida: D1 limita las consultas por invocación (50 en el plan
// gratuito). 2 detecciones + 15 cierres × 2 + 10 reaperturas × 1 = 42. Lo que
// quede pendiente lo toma la siguiente corrida.
// El push a la hoja lo hace la reconciliación de Apps Script, porque todo lo
// que se toca aquí queda con sincronizado_sheets = 0.
export async function _reconciliarSeguimientoD1(env) {
  const { results: sinFila } = await env.DB.prepare(
    "SELECT v.numero_pedido FROM validacion_eanes v GROUP BY v.numero_pedido " +
      "HAVING SUM(CASE WHEN " + _sqlEanReferente("v.") + " AND COALESCE(v.estado, '') <> 'Completado' THEN 1 ELSE 0 END) = 0 " +
      "AND SUM(CASE WHEN " + _sqlEanReferente("v.") + " THEN 1 ELSE 0 END) > 0 " +
      "AND NOT EXISTS (SELECT 1 FROM seguimiento_paquetes s " +
      "WHERE s.numero_pedido = v.numero_pedido AND s.vigente = 1) " +
      "LIMIT 15",
  ).all();

  const { results: reabiertos } = await env.DB.prepare(
    "SELECT s.numero_pedido FROM seguimiento_paquetes s WHERE s.vigente = 1 " +
      "AND EXISTS (SELECT 1 FROM validacion_eanes v WHERE v.numero_pedido = s.numero_pedido " +
      "AND " + _sqlEanReferente("v.") + " AND COALESCE(v.estado, '') <> 'Completado') " +
      "LIMIT 10",
  ).all();

  for (const r of sinFila) {
    await _actualizarSeguimientoPedido(env, r.numero_pedido, true);
  }
  for (const r of reabiertos) {
    await _actualizarSeguimientoPedido(env, r.numero_pedido, false);
  }

  console.log(
    "Reconciliación seguimiento: " +
      sinFila.length +
      " cerrados sin fila" +
      (sinFila.length
        ? " (" + sinFila.map((r) => r.numero_pedido).join(", ") + ")"
        : "") +
      ", " +
      reabiertos.length +
      " reabiertos" +
      (reabiertos.length
        ? " (" + reabiertos.map((r) => r.numero_pedido).join(", ") + ")"
        : ""),
  );
}

// Revierte una reserva de unidades ya aplicada, para cuando el INSERT de
// registros falla DESPUÉS de que la reserva ya comprometió cambios en D1.
export async function _revertirReserva(
  env,
  { pedido, ean, total, codigosSobrantes },
) {
  await env.DB.prepare(
    "UPDATE validacion_eanes SET " +
      "unidades_procesadas = unidades_procesadas - ?, " +
      "codigos_sobrantes = codigos_sobrantes - ?, " +
      "estado = CASE " +
      "WHEN ((unidades_procesadas - ?) + (codigos_sobrantes - ?) + " +
      "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean = ?)) <= 0 THEN 'Pendiente' " +
      "WHEN sin_limite = 0 AND ((unidades_procesadas - ?) + (codigos_sobrantes - ?) + " +
      "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean = ?)) >= unidades_totales THEN 'Completado' " +
      "ELSE 'En proceso' END, " +
      "actualizado_en = ? " +
      "WHERE numero_pedido = ? AND ean_producto = ?",
  )
    .bind(
      total,
      codigosSobrantes,
      total,
      codigosSobrantes,
      pedido,
      ean,
      total,
      codigosSobrantes,
      pedido,
      ean,
      _ahoraISO(),
      pedido,
      ean,
    )
    .run();
}

// Reconstruye el contador de validacion_eanes desde la fuente real (registros +
// justificaciones) en una sola sentencia atómica, en vez de sumar/restar un
// delta a mano. Excluye registros anulados. Se usa SOLO desde edición/anulación
// de registros — submitRegistro y submitRegistroOperario NO usan esta función;
// su reserva atómica sigue exactamente igual.
// Lo ocupado se redondea al entero al decidir el estado: el reparto con
// decimales de antes del 12-11 deja sumas como 2906,97 de 2907, y ese 0,03 no
// se puede registrar (las unidades son enteras). _estadoContador repite la
// regla en JS para la simulación de F3b.
// _sentenciaRecalcularContador devuelve la sentencia sin ejecutarla, para
// meterla en un batch (F3b).
export async function _recalcularContadorValidacion(env, pedido, ean) {
  await _sentenciaRecalcularContador(env, pedido, ean).run();
}

export function _estadoContador(ocupado, totales, sinLimite) {
  if (!sinLimite && Math.round(ocupado) >= totales) return "Completado";
  if (ocupado <= 0) return "Pendiente";
  return "En proceso";
}

export function _sentenciaRecalcularContador(env, pedido, ean) {
  const ahora = _ahoraISO();
  return env.DB.prepare(
    "WITH agregados AS (" +
      "SELECT COALESCE(SUM(unidades_procesadas_operario),0) AS procesado, " +
      "COALESCE(SUM(codigos_sobrantes),0) AS sobrantes " +
      "FROM registros WHERE numero_pedido = ? AND ean = ? AND anulado = 0" +
      "), justif AS (" +
      "SELECT COALESCE(SUM(faltante),0) AS justificado " +
      "FROM justificaciones WHERE pedido = ? AND ean = ?" +
      "), operarios_activos AS (" +
      "SELECT GROUP_CONCAT(nombre, ' - ') AS nombres FROM (" +
      "SELECT DISTINCT operario AS nombre FROM registros " +
      "WHERE numero_pedido = ? AND ean = ? AND anulado = 0)" +
      ") " +
      "UPDATE validacion_eanes SET " +
      "unidades_procesadas = (SELECT procesado FROM agregados), " +
      "codigos_sobrantes = (SELECT sobrantes FROM agregados), " +
      "operarios = COALESCE((SELECT nombres FROM operarios_activos), ''), " +
      "estado = CASE " +
      "WHEN sin_limite = 0 AND ROUND((SELECT procesado FROM agregados) + (SELECT sobrantes FROM agregados) + (SELECT justificado FROM justif), 0) >= unidades_totales THEN 'Completado' " +
      "WHEN ((SELECT procesado FROM agregados) + (SELECT sobrantes FROM agregados) + (SELECT justificado FROM justif)) <= 0 THEN 'Pendiente' " +
      "ELSE 'En proceso' END, " +
      "actualizado_en = ? " +
      "WHERE numero_pedido = ? AND ean_producto = ?",
  ).bind(pedido, ean, pedido, ean, pedido, ean, ahora, pedido, ean);
}

const PATRON_HORA = /^([01]\d|2[0-3]):([0-5]\d)$/;

// Antes, una hora vacía o mal formada producía NaN y ninguna guarda lo atrapaba
// (NaN <= 0, NaN > max y NaN < min son todas false): el registro se guardaba con
// duracion_bruta_min y tiempo_total en NaN, sin error.
function _minutosDeHora(valor, etiqueta) {
  const texto = String(valor == null ? "" : valor).trim();
  const m = PATRON_HORA.exec(texto);
  if (!m) {
    throw new Error(
      "La " +
        etiqueta +
        ' no es válida ("' +
        texto +
        '"). Usa el formato HH:MM de 24 horas.',
    );
  }
  return Number(m[1]) * 60 + Number(m[2]);
}

// ---------------- TURNOS QUE CRUZAN LA MEDIANOCHE (pendiente 16) ----------------
// Un turno cruza la medianoche si su hora fin es menor que la de inicio
// (22:00–06:00). Su pivote es la mitad del hueco entre el fin y el inicio
// (14:00): en una jornada de ese turno, las horas antes del pivote son de la
// madrugada siguiente. La clave "1"+hora / "0"+hora ordena la jornada como
// texto ("102:00" va después de "023:00"). En un turno de día la clave es
// siempre "0"+hora, así que nada cambia.

function _horaDeMinutos(minutos) {
  const m = ((minutos % 1440) + 1440) % 1440;
  const h = Math.floor(m / 60);
  return (h < 10 ? "0" : "") + h + ":" + (m % 60 < 10 ? "0" : "") + (m % 60);
}

export function _infoTurno(inicio, fin) {
  const i = String(inicio == null ? "" : inicio).trim();
  const f = String(fin == null ? "" : fin).trim();
  const cruza = PATRON_HORA.test(i) && PATRON_HORA.test(f) && f < i;
  const pivote = cruza
    ? _horaDeMinutos(
        Math.floor(
          (_minutosDeHora(f, "hora fin del turno") +
            _minutosDeHora(i, "hora de inicio del turno")) /
            2,
        ),
      )
    : "";
  return { inicio: i, fin: f, cruza, pivote };
}

// Turno del operario: la hora de inicio que lee la cadena (operarios.turno) y
// la hora fin de su turno del catálogo, si coinciden.
export async function _turnoOperario(env, cedula) {
  const row = await env.DB.prepare(
    "SELECT o.turno, t.hora_fin AS horaFin FROM operarios o " +
      "LEFT JOIN turnos t ON t.id = o.turno_id AND t.hora_inicio = o.turno " +
      "WHERE o.cedula = ?",
  )
    .bind(String(cedula == null ? "" : cedula).trim())
    .first();
  return _infoTurno(row && row.turno, row && row.horaFin);
}

// Turno común de un lote del administrador cuyo bloque cruza la medianoche:
// todos los operarios deben tener un turno que la cruce, con el mismo pivote.
// Devuelve ese turno, o null si alguno no lo tiene.
export async function _turnoComunCruza(env, nombres) {
  let comun = null;
  for (const nombre of nombres) {
    const cedula = await _buscarCedulaPorNombre(env, nombre);
    if (!cedula) return null;
    const t = await _turnoOperario(env, cedula);
    if (!t.cruza || (comun && comun.pivote !== t.pivote)) return null;
    comun = comun || t;
  }
  return comun;
}

// Para el mensaje de un lote que cruza la medianoche y no pasa
// _turnoComunCruza: quiénes del lote no tienen un turno que la cruce, o tienen
// uno con otro pivote que el primero que sí la cruza (11-12: sin los nombres,
// una supernumeraria reintentó una hora sin saber a quién quitar).
export async function _nombresSinTurnoQueCruza(env, nombres) {
  const faltan = [];
  let pivote = "";
  for (const nombre of nombres) {
    const cedula = await _buscarCedulaPorNombre(env, nombre);
    const t = cedula ? await _turnoOperario(env, cedula) : null;
    if (!t || !t.cruza || (pivote && t.pivote !== pivote)) {
      faltan.push(nombre);
    } else if (!pivote) {
      pivote = t.pivote;
    }
  }
  return faltan;
}

export function _claveHora(hora, turno) {
  const h = String(hora == null ? "" : hora).trim();
  return (turno && turno.cruza && h < turno.pivote ? "1" : "0") + h;
}

// La misma clave en SQL: lleva un parámetro, el pivote ("" si no cruza, y
// ninguna hora es menor que "").
export function _sqlClaveHora(columna) {
  return (
    "((CASE WHEN " + columna + " < ? THEN '1' ELSE '0' END) || " + columna + ")"
  );
}

export function _pivoteSql(turno) {
  return turno && turno.cruza ? turno.pivote : "";
}

// Pendiente 19: la cadena de horas del operario son DOS tablas, sus registros
// de trabajo vigentes y sus paros. Toda lectura del "último fin del día" usa
// esta subconsulta (una columna: hora_final) para que ninguna se quede
// mirando solo registros. Lleva 4 parámetros: _bindsFinesJornada.
export function _sqlFinesJornada() {
  return (
    "(SELECT hora_final FROM registros WHERE cedula_operario = ? AND fecha = ? AND anulado = 0 " +
    "UNION ALL SELECT hora_final FROM paros WHERE cedula_operario = ? AND fecha = ?)"
  );
}

export function _bindsFinesJornada(cedula, fecha) {
  return [cedula, fecha, cedula, fecha];
}

// Fecha de la jornada: la del día, salvo en la madrugada de un turno que
// cruza, que es la del día anterior (01:00 del 11 → jornada del 10).
export function _fechaJornada(fechaHoy, hora, turno) {
  if (!(turno && turno.cruza && String(hora).trim() < turno.pivote))
    return fechaHoy;
  const d = new Date(fechaHoy + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function _limiteEnvio(turno) {
  return turno && turno.cruza
    ? _horaDeMinutos(
        _minutosDeHora(turno.fin, "hora fin del turno") +
          MARGEN_ENVIO_TURNO_MIN,
      )
    : HORA_LIMITE_ENVIO;
}

// Sin wrap de medianoche en los turnos de día: el último envío es a las 23:30,
// así que una hora fin anterior a la de inicio es captura invertida. El
// "+= 24 * 60" anterior convertía un bloque real de 15:00–18:00 mal digitado
// en un registro de 21 horas, silenciosamente. En un turno que cruza, las horas
// de la madrugada (antes del pivote) suman 24 h; un 18:00–15:00 invertido
// sigue siendo error.
export function _duracionMinutos(horaInicio, horaFin, turno) {
  const extra = (h) =>
    turno && turno.cruza && String(h).trim() < turno.pivote ? 24 * 60 : 0;
  return (
    _minutosDeHora(horaFin, "hora de fin") +
    extra(horaFin) -
    _minutosDeHora(horaInicio, "hora de inicio") -
    extra(horaInicio)
  );
}

export function _calcularDuracionValidada(
  horaInicio,
  horaFin,
  suplementoMin,
  opciones,
) {
  const minima = (opciones && opciones.duracionMinimaMin) || 0;
  const maxima = (opciones && opciones.duracionMaximaMin) || 0;

  const duracionBrutaMin = _duracionMinutos(
    horaInicio,
    horaFin,
    opciones && opciones.turno,
  );
  if (duracionBrutaMin < 0) {
    throw new Error(
      "La hora de fin (" +
        horaFin +
        ") es anterior a la de inicio (" +
        horaInicio +
        "). Revisa si los dos campos quedaron invertidos.",
    );
  }
  if (duracionBrutaMin === 0)
    throw new Error("La hora de fin debe ser posterior a la hora de inicio.");

  if (maxima && duracionBrutaMin > maxima) {
    throw new Error(
      "Este registro cubriría " +
        Math.round((duracionBrutaMin / 60) * 10) / 10 +
        " horas (" +
        horaInicio +
        " a " +
        horaFin +
        "), y el máximo permitido es " +
        maxima / 60 +
        " horas. Verifica que las horas no estén invertidas o mal digitadas.",
    );
  }

  // M6: el error de suplemento solo sale si es MAYOR al tiempo operado.
  if (suplementoMin > duracionBrutaMin) {
    throw new Error(
      "El suplemento (" +
        suplementoMin +
        " min) no puede ser mayor al tiempo trabajado (" +
        duracionBrutaMin +
        " min).",
    );
  }

  const duracionRealMin = duracionBrutaMin - suplementoMin;

  if (minima && duracionRealMin < minima) {
    throw new Error(
      "El registro es demasiado corto (" +
        duracionRealMin +
        " min de trabajo efectivo). El mínimo es " +
        minima +
        " minutos.",
    );
  }
  if (duracionRealMin <= 0)
    throw new Error("El suplemento no puede ser igual al tiempo trabajado.");

  return { duracionBrutaMin, duracionRealMin };
}

export function _calcularMetricasProduccion(
  unidadesOperario,
  tasaEstandarOperario,
  durHoras,
) {
  const esperado = tasaEstandarOperario * durHoras;
  const unidadesHoraReal =
    durHoras > 0 ? Math.round((unidadesOperario / durHoras) * 100) / 100 : 0;
  const eficiencia =
    esperado > 0 ? Math.round((unidadesOperario / esperado) * 100) : null;
  return { unidadesHoraReal, eficiencia };
}

export function _validarCodigosSobrantes(valor) {
  if (valor === undefined || valor === null || valor === "") return 0;
  const num = Number(valor);
  if (!Number.isInteger(num) || num < 0) {
    throw new Error(
      "Los códigos sobrantes deben ser un número entero mayor o igual a 0 (sin decimales).",
    );
  }
  return num;
}

// Fecha y hora de Bogotá de UN SOLO objeto Date: calcularlas por separado
// dejaría que un envío a las 23:59:59 quedara con la fecha de un día y la
// hora del otro. hourCycle "h23" evita el "24:xx" que algunos motores
// devuelven a medianoche con hour12: false.
export function _ahoraBogota() {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());

  const obtener = (tipo) => partes.find((p) => p.type === tipo).value;
  return {
    fecha: obtener("year") + "-" + obtener("month") + "-" + obtener("day"),
    hora: obtener("hour") + ":" + obtener("minute"),
  };
}

// Hora de inicio que le toca al próximo registro del operario: el fin de su
// último registro vigente de la jornada, o su hora de turno si es el primero.
// "Último" se mide con la clave de la jornada (pendiente 16), no como texto.
// Subconsultas escalares en una sola sentencia (D1 ejecuta una por vez).
export async function _inicioCadena(env, cedula, fecha, turnoInfo) {
  const row = await env.DB.prepare(
    "SELECT (SELECT hora_final FROM " +
      _sqlFinesJornada() +
      " AS f ORDER BY " +
      _sqlClaveHora("hora_final") +
      " DESC LIMIT 1) AS ultimoFin, " +
      "(SELECT turno FROM operarios WHERE cedula = ?) AS turno",
  )
    .bind(..._bindsFinesJornada(cedula, fecha), _pivoteSql(turnoInfo), cedula)
    .first();

  const ultimoFin = String((row && row.ultimoFin) || "").trim();
  if (ultimoFin) return { inicio: ultimoFin, turnoConfigurado: true };

  const turno = String((row && row.turno) || "").trim();
  if (turno) return { inicio: turno, turnoConfigurado: true };

  return { inicio: TURNO_POR_DEFECTO, turnoConfigurado: false };
}

// ---------------- CASCADA DE HORAS ENCADENADAS (pendiente 7) ----------------
// En una fila del operario (hora_inicio_auto = 1) la hora fin es un hecho (la
// hora del servidor al confirmar la cédula) y la hora inicio es derivada: el
// fin del registro anterior del día, o el turno si no hay anterior. Cuando una
// edición, anulación o reactivación cambia los fines de un día, se recalcula el
// inicio de las filas automáticas POSTERIORES al cambio cuyo predecesor cambió.
// La fila tocada y las filas manuales nunca se recalculan. No se tocan
// editado_por / editado_en / motivo_edicion de las filas ajustadas.

function _horaValida(h) {
  return PATRON_HORA.test(String(h == null ? "" : h).trim());
}

// ISO aaaa-mm-dd → dd/mm/aaaa para los mensajes de conflicto de la cadena.
function _fechaCadenaTexto(fecha) {
  const p = String(fecha || "").split("-");
  return p.length === 3 ? p[2] + "/" + p[1] + "/" + p[0] : String(fecha || "");
}

// Inicio que le corresponde a "fila" según la cadena: la mayor hora_final de
// las demás filas activas del día que terminan antes que ella; si no hay
// ninguna, el turno. Se compara con la clave de la jornada (pendiente 16): en
// un turno de día es la hora HH:MM con un "0" delante, que compara bien como
// texto.
function _inicioDerivado(filas, fila, turno, info) {
  const k = (h) => _claveHora(h, info);
  let mejor = "";
  filas.forEach((f) => {
    if (f.id === fila.id || !_horaValida(f.hora_final)) return;
    if (
      k(f.hora_final) < k(fila.hora_final) &&
      (!mejor || k(f.hora_final) > k(mejor))
    )
      mejor = f.hora_final;
  });
  return mejor || turno;
}

// Plan de UN día, sin D1 (función pura: se prueba sola).
// - antes / despues: filas activas del día sin el cambio y con el cambio.
// - x: la fila tocada { id, antes, despues }, donde antes/despues son
//   { hora_inicio, hora_final } o null si en ese momento no está activa en
//   este día (anulada, o en otra fecha).
// Devuelve { conflicto: texto | null, cambios: [...] }.
// - info: el turno del operario (_infoTurno), para la clave de la jornada.
export function _planCadenaDia({ antes, despues, turno, x, fecha, info }) {
  const k = (h) => _claveHora(h, info);
  const finesX = [x.antes, x.despues]
    .filter((v) => v && _horaValida(v.hora_final))
    .map((v) => v.hora_final);
  if (finesX.length === 0) return { conflicto: null, cambios: [] };

  // Conflicto: la fila tocada alcanza el fin de un registro posterior. Si ya
  // estaba en este día, solo cuentan los fines que quedaban después de su fin
  // anterior (no se bloquea por cruces que ya existían). Si llega al día
  // (reactivar o cambio de fecha), cuenta cualquier fin dentro de su franja.
  if (x.despues && _horaValida(x.despues.hora_final)) {
    const limite = x.antes ? x.antes.hora_final : x.despues.hora_inicio;
    const choques = despues
      .filter(
        (f) =>
          f.id !== x.id &&
          _horaValida(f.hora_final) &&
          k(f.hora_final) > k(limite) &&
          k(f.hora_final) <= k(x.despues.hora_final),
      )
      .sort((a, b) => (k(a.hora_final) < k(b.hora_final) ? -1 : 1));
    if (choques.length > 0) {
      const c = choques[0];
      return {
        conflicto:
          "Este registro terminaría a las " +
          x.despues.hora_final +
          " y se cruza con " +
          (c.esParo ? "un paro" : "un registro") +
          " posterior de este operario: el del " +
          _fechaCadenaTexto(fecha) +
          ", de " +
          c.hora_inicio +
          " a " +
          c.hora_final +
          (c.esParo
            ? ". Elimina primero ese paro en Paros y permisos."
            : ". Corrige o anula primero ese registro."),
        cambios: [],
      };
    }
  }

  const desde = finesX.reduce((m, h) => (k(h) < k(m) ? h : m));
  const cambios = [];
  const posteriores = despues
    .filter(
      (f) =>
        f.id !== x.id &&
        Number(f.hora_inicio_auto) === 1 &&
        _horaValida(f.hora_final) &&
        k(f.hora_final) > k(desde),
    )
    .sort((a, b) => (k(a.hora_final) < k(b.hora_final) ? -1 : 1));

  for (const f of posteriores) {
    const inicioViejo = _inicioDerivado(antes, f, turno, info);
    const inicioNuevo = _inicioDerivado(despues, f, turno, info);
    // Solo se tocan las filas cuyo predecesor cambió por ESTE cambio.
    if (inicioNuevo === inicioViejo || inicioNuevo === f.hora_inicio) continue;

    let duracion;
    try {
      duracion = _calcularDuracionValidada(
        inicioNuevo,
        f.hora_final,
        Number(f.suplemento) || 0,
        { turno: info },
      );
    } catch (err) {
      return {
        conflicto:
          "El cambio genera conflicto con " +
          (f.esParo ? "un paro" : "un registro") +
          " posterior de este operario: el del " +
          _fechaCadenaTexto(fecha) +
          " que termina a las " +
          f.hora_final +
          " pasaría a empezar a las " +
          inicioNuevo +
          " y quedaría inválido: " +
          err.message +
          (f.esParo
            ? " Elimina primero ese paro en Paros y permisos."
            : " Corrige o anula primero ese registro."),
        cambios: [],
      };
    }

    const durHoras = Math.round((duracion.duracionRealMin / 60) * 100) / 100;
    const { unidadesHoraReal, eficiencia } = _calcularMetricasProduccion(
      Number(f.unidades_procesadas_operario) || 0,
      Number(f.unidades_hora_estandar) || 0,
      durHoras,
    );
    cambios.push({
      id: f.id,
      esParo: Boolean(f.esParo),
      paroId: f.paroId,
      pedido: f.numero_pedido,
      horaFinal: f.hora_final,
      inicioAnterior: f.hora_inicio,
      horaInicio: inicioNuevo,
      duracionBrutaMin: duracion.duracionBrutaMin,
      tiempoTotal: durHoras,
      unidadesHoraReal,
      eficiencia,
    });
  }
  return { conflicto: null, cambios };
}

// En la cadena, un paro se identifica como "paro:<id>" para que su id no se
// confunda con el de un registro (las dos tablas numeran desde 1).
export function _idParoCadena(id) {
  return "paro:" + id;
}

// Filas del día en la cadena del operario: registros vigentes y paros. Los
// paros llegan con esParo, paroId y sin unidades ni pedido.
async function _filasActivasDia(env, cedula, fecha) {
  const [reg, par] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id, hora_inicio, hora_final, hora_inicio_auto, suplemento, " +
        "unidades_procesadas_operario, unidades_hora_estandar, numero_pedido " +
        "FROM registros WHERE cedula_operario = ? AND fecha = ? AND anulado = 0",
    ).bind(cedula, fecha),
    env.DB.prepare(
      "SELECT id, hora_inicio, hora_final, hora_inicio_auto " +
        "FROM paros WHERE cedula_operario = ? AND fecha = ?",
    ).bind(cedula, fecha),
  ]);
  const limpiar = (r) => ({
    ...r,
    hora_inicio: String(r.hora_inicio == null ? "" : r.hora_inicio).trim(),
    hora_final: String(r.hora_final == null ? "" : r.hora_final).trim(),
  });
  const paros = par.results.map((r) => ({
    ...limpiar(r),
    id: _idParoCadena(r.id),
    paroId: r.id,
    esParo: true,
    suplemento: 0,
    unidades_procesadas_operario: 0,
    unidades_hora_estandar: 0,
    numero_pedido: "",
  }));
  return reg.results.map(limpiar).concat(paros);
}

// Calcula, SIN escribir, lo que la cascada cambiaría por tocar el registro
// "id" del operario "cedula".
// - antes: { fecha, hora_inicio, hora_final } del registro antes del cambio,
//   o null si estaba anulado (reactivar).
// - despues: lo mismo después del cambio, o null si queda anulado (anular).
// Lee las filas de D1 tal como están (el registro todavía sin el cambio). Si
// devuelve conflicto, el llamador no debe escribir nada.
export async function _planCascadaRegistro(env, { id, cedula, antes, despues }) {
  const ced = String(cedula == null ? "" : cedula).trim();
  const fechas = [
    ...new Set([antes && antes.fecha, despues && despues.fecha].filter(Boolean)),
  ];
  if (!ced || fechas.length === 0) return { conflicto: null, cambios: [] };

  const info = await _turnoOperario(env, ced);
  const turno = info.inicio || TURNO_POR_DEFECTO;

  const limpiar = (v) => ({
    id,
    hora_inicio: String(v.hora_inicio == null ? "" : v.hora_inicio).trim(),
    hora_final: String(v.hora_final == null ? "" : v.hora_final).trim(),
  });

  const cambios = [];
  for (const fecha of fechas) {
    const otras = (await _filasActivasDia(env, ced, fecha)).filter(
      (f) => f.id !== id,
    );
    const xAntes = antes && antes.fecha === fecha ? limpiar(antes) : null;
    const xDespues = despues && despues.fecha === fecha ? limpiar(despues) : null;
    const plan = _planCadenaDia({
      antes: xAntes ? otras.concat([xAntes]) : otras,
      despues: xDespues ? otras.concat([xDespues]) : otras,
      turno,
      x: { id, antes: xAntes, despues: xDespues },
      fecha,
      info,
    });
    if (plan.conflicto) return { conflicto: plan.conflicto, cambios: [] };
    cambios.push(...plan.cambios);
  }
  return { conflicto: null, cambios };
}

// Escribe el plan en un solo batch. Cada UPDATE va condicionado a que la fila
// siga activa, automática y con las mismas horas que se leyeron: si un envío
// del operario la cambió entre medias, esa fila se salta en vez de pisarse.
// Devuelve los cambios que sí se aplicaron (para el push y Seguimiento).
export async function _aplicarCascada(env, cambios) {
  if (!cambios || cambios.length === 0) return [];
  const resultados = await env.DB.batch(
    cambios.map((c) =>
      c.esParo
        ? env.DB.prepare(
            "UPDATE paros SET hora_inicio = ?, duracion_min = ?, actualizar_sheets = 1 " +
              "WHERE id = ? AND hora_inicio_auto = 1 " +
              "AND TRIM(hora_inicio) = ? AND TRIM(hora_final) = ?",
          ).bind(
            c.horaInicio,
            c.duracionBrutaMin,
            c.paroId,
            c.inicioAnterior,
            c.horaFinal,
          )
        : env.DB.prepare(
        "UPDATE registros SET hora_inicio = ?, duracion_bruta_min = ?, tiempo_total = ?, " +
          "unidades_hora_real = ?, eficiencia = ?, anulado_sincronizado_sheets = 0 " +
          "WHERE id = ? AND anulado = 0 AND hora_inicio_auto = 1 " +
          "AND TRIM(hora_inicio) = ? AND TRIM(hora_final) = ?",
      ).bind(
        c.horaInicio,
        c.duracionBrutaMin,
        c.tiempoTotal,
        c.unidadesHoraReal,
        c.eficiencia,
        c.id,
        c.inicioAnterior,
        c.horaFinal,
      ),
    ),
  );
  return cambios.filter((c, i) => resultados[i].meta.changes > 0);
}

export function _fechaHoyBogota() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function _validarFechaRegistro(fechaPayload) {
  const hoy = _fechaHoyBogota();
  const valor = String(fechaPayload || "").trim();
  if (!valor) return hoy;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(valor)) {
    throw new Error("La fecha del registro no tiene un formato válido.");
  }
  if (valor > hoy) {
    throw new Error("La fecha del registro no puede ser posterior a hoy.");
  }
  const limite = new Date(hoy + "T00:00:00Z");
  limite.setUTCDate(limite.getUTCDate() - DIAS_MAX_ATRAS_REGISTRO);
  const limiteStr = limite.toISOString().slice(0, 10);
  if (valor < limiteStr) {
    throw new Error(
      "La fecha del registro no puede ser anterior a " +
        limiteStr +
        " (máximo " +
        DIAS_MAX_ATRAS_REGISTRO +
        " días atrás).",
    );
  }
  return valor;
}

// Un lote del administrador no puede empezar más de MARGEN_INICIO_FUTURO_MIN
// después de la hora actual en la fecha elegida: casi siempre es la fecha
// equivocada. Después de medianoche el formulario ofrecía "hoy" y el turno de
// anoche quedó con la fecha del día siguiente (11-12). La hora fin sí puede ser
// futura (p. ej. "Apoyo Supernumerarios" de 06:00 a 15:00 cargado a las 06:30).
const MARGEN_INICIO_FUTURO_MIN = 60;

export function _validarInicioNoFuturo(fecha, horaInicio) {
  const hIni = String(horaInicio == null ? "" : horaInicio).trim();
  if (!PATRON_HORA.test(hIni)) return; // el formato lo revisa otra validación
  const ahora = _fechaHoraBogota(); // "AAAA-MM-DD HH:MM"
  const limite = new Date(
    Date.parse(ahora.replace(" ", "T") + ":00Z") +
      MARGEN_INICIO_FUTURO_MIN * 60000,
  )
    .toISOString()
    .slice(0, 16)
    .replace("T", " ");
  if (fecha + " " + hIni <= limite) return;
  const ayer = new Date(fecha + "T00:00:00Z");
  ayer.setUTCDate(ayer.getUTCDate() - 1);
  throw new Error(
    "La hora de inicio (" +
      hIni +
      ") del " +
      fecha +
      " todavía no ha llegado. Si el trabajo es del turno de anoche, cambia la fecha del registro a " +
      ayer.toISOString().slice(0, 10) +
      ".",
  );
}

// formatToParts en vez de .format() para controlar el orden exacto del string
// y no depender de cómo el runtime arme el formato "en-CA" con hora incluida.
// Acepta una fecha/ISO opcional para reformatear un valor ya guardado en D1
// (anulado_en/editado_en); sin argumento, formatea "ahora" igual que antes.
export function _fechaHoraBogota(fecha) {
  const partes = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(fecha ? new Date(fecha) : new Date());

  const obtener = (tipo) => partes.find((p) => p.type === tipo).value;
  return (
    obtener("year") +
    "-" +
    obtener("month") +
    "-" +
    obtener("day") +
    " " +
    obtener("hour") +
    ":" +
    obtener("minute")
  );
}

export function _ahoraISO() {
  return new Date().toISOString();
}

// Interruptor por catálogo (tabla config). Las escrituras de un catálogo solo
// se aceptan cuando ya salió de la sincronización con Sheets: antes, el pull
// las revertiría o las borraría.
// true si el catálogo ya es de la app. Sirve para leer de un lado o del otro
// según el corte; las escrituras usan _exigirCatalogoEnApp.
export async function _catalogoEnApp(env, clave) {
  const fila = await env.DB.prepare(
    "SELECT valor FROM config WHERE clave = 'catalogos_en_app'",
  ).first();
  return String((fila && fila.valor) || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .includes(clave);
}
export async function _exigirCatalogoEnApp(env, clave) {
  const fila = await env.DB.prepare(
    "SELECT valor FROM config WHERE clave = 'catalogos_en_app'",
  ).first();
  const lista = String((fila && fila.valor) || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!lista.includes(clave)) {
    throw new Error(
      "Este catálogo todavía se sincroniza desde Sheets: por ahora se edita en la hoja.",
    );
  }
}
