// Pendiente 19: módulo "Paros y permisos". Tablas propias en D1:
// motivos_paro (lista fija por tipo, sin "Otro") y paros (cada envío).
// Los paros son parte de la cadena de horas del operario junto con sus
// registros de trabajo (ver _sqlFinesJornada y _filasActivasDia en
// d1-negocio.js), pero no cuentan en eficiencia, Control tiempos ni
// Seguimiento. En la hoja "Registros" sí van, como filas marcadas, para que
// las hojas de horas sigan sumando el día completo (ver push-sheets.js).
// Todas estas acciones exigen sesión en cualquier modo (PERMISOS_POR_ACCION
// en index.js): las del operario con su rol; las demás con el rol supervisor
// (Administrativo). Planeación no recibe nada de este módulo.

import {
  _huellaPayload,
  _chequearIdempotencia,
  _confirmarIdempotencia,
  _liberarIdempotencia,
  _ahoraBogota,
  _ahoraISO,
  _fechaHoyBogota,
  _validarFechaRegistro,
  _inicioCadena,
  _turnoOperario,
  _fechaJornada,
  _claveHora,
  _sqlClaveHora,
  _pivoteSql,
  _sqlFinesJornada,
  _bindsFinesJornada,
  _limiteEnvio,
  _calcularDuracionValidada,
  _planCascadaRegistro,
  _idParoCadena,
} from "./d1-negocio.js";

import { _aplicarCascadaSinFallar, _trasCascada } from "./acciones-escritura.js";
import {
  _pushParoNuevoYMarcar,
  _pushParoActualizadoYMarcar,
  _eliminarFilaParoSheets,
} from "./push-sheets.js";

const TIPOS = ["paro", "permiso"];
const PATRON_HORA = /^([01]\d|2[0-3]):[0-5]\d$/;
const PATRON_FECHA = /^\d{4}-\d{2}-\d{2}$/;
const PATRON_MES = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_OBSERVACION = 300;
const MAX_NOMBRE_MOTIVO = 60;
// Registrar por otro: personas por envío (un equipo completo cabe de sobra).
const MAX_PERSONAS_POR_OTRO = 60;
// Envíos: rango máximo de fechas y tope de filas por consulta.
const MAX_DIAS_ENVIOS = 366;
const MAX_FILAS_ENVIOS = 20000;
// Limpieza: solo meses que terminaron hace más de estos días, para no tocar
// la cadena de horas ni envíos que alguien todavía pueda estar revisando.
const DIAS_MIN_LIMPIEZA = 60;

// ---------------------------- validaciones ----------------------------

function _validarTipo(valor) {
  const tipo = String(valor || "").trim().toLowerCase();
  if (!TIPOS.includes(tipo)) throw new Error("Elige Paro o Permiso.");
  return tipo;
}

function _validarObservacion(valor) {
  const texto = String(valor == null ? "" : valor)
    .replace(/\s+/g, " ")
    .trim();
  if (texto.length > MAX_OBSERVACION) {
    throw new Error(
      "La observación es muy larga (máximo " + MAX_OBSERVACION + " caracteres).",
    );
  }
  return texto;
}

function _validarHora(valor, campo) {
  const hora = String(valor == null ? "" : valor).trim();
  if (!PATRON_HORA.test(hora)) {
    throw new Error("La " + campo + " no es válida (formato HH:MM).");
  }
  return hora;
}

// El motivo tiene que existir, estar activo y ser del tipo elegido: el envío
// guarda el id, así que renombrar un motivo no rompe el histórico.
async function _motivoValido(env, motivoId, tipo) {
  const id = Number(motivoId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("Elige un motivo.");
  const motivo = await env.DB.prepare(
    "SELECT id, tipo, nombre FROM motivos_paro WHERE id = ? AND activo = 1",
  )
    .bind(id)
    .first();
  if (!motivo || motivo.tipo !== tipo) {
    throw new Error(
      "Ese motivo ya no está disponible para " +
        (tipo === "paro" ? "Paro" : "Permiso") +
        ". Actualiza la página y elige otro.",
    );
  }
  return motivo;
}

// Persona activa con rol de operario, con el nombre de su turno para el
// filtro de Envíos (si el turno no está en el catálogo, la hora de inicio).
async function _operarioActivo(env, cedula) {
  const ced = String(cedula == null ? "" : cedula).trim();
  if (!ced) return null;
  return env.DB.prepare(
    "SELECT o.cedula, o.nombre_operario AS nombre, " +
      "COALESCE(t.nombre, o.turno, '') AS turno " +
      "FROM operarios o LEFT JOIN turnos t ON t.id = o.turno_id " +
      "WHERE o.cedula = ? AND o.activo = 1 AND o.es_operario = 1",
  )
    .bind(ced)
    .first();
}

function _nombreSesion(sesion) {
  return String((sesion && sesion.nombre) || "").trim();
}

function _fechaMenosDias(fecha, dias) {
  const d = new Date(fecha + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() - dias);
  return d.toISOString().slice(0, 10);
}

function _diasEntre(desde, hasta) {
  return Math.round(
    (new Date(hasta + "T12:00:00Z") - new Date(desde + "T12:00:00Z")) /
      86400000,
  );
}

// Primer día del mes siguiente a "aaaa-mm" (límite exclusivo del mes).
function _inicioMesSiguiente(mes) {
  const [a, m] = mes.split("-").map(Number);
  const d = new Date(Date.UTC(a, m, 1));
  return d.toISOString().slice(0, 10);
}

// Un mes es elegible para limpieza si su último día quedó hace más de
// DIAS_MIN_LIMPIEZA días.
function _mesElegible(mes, hoy) {
  const ultimoDia = _fechaMenosDias(_inicioMesSiguiente(mes), 1);
  return ultimoDia < _fechaMenosDias(hoy, DIAS_MIN_LIMPIEZA);
}

// Fila de auditoria_catalogos (la misma tabla que usa Pedidos y Procesos).
function _auditoria(env, sesion, fila) {
  return env.DB.prepare(
    "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).bind(
    fila.tabla,
    String(fila.llave),
    fila.accion,
    fila.antes === undefined ? null : JSON.stringify(fila.antes),
    fila.despues === undefined ? null : JSON.stringify(fila.despues),
    sesion.cedula,
    _nombreSesion(sesion),
    _ahoraISO(),
  );
}

// Lo que el operario tiene registrado en la jornada: trabajo y paros,
// ordenado con la clave de la jornada (turnos que cruzan la medianoche).
async function _jornadaOperario(env, cedula, fecha, turnoOp) {
  const [reg, par] = await env.DB.batch([
    env.DB.prepare(
      "SELECT id, numero_pedido AS pedido, proceso, hora_inicio AS horaInicio, " +
        "hora_final AS horaFinal FROM registros " +
        "WHERE cedula_operario = ? AND fecha = ? AND anulado = 0",
    ).bind(cedula, fecha),
    env.DB.prepare(
      "SELECT p.id, p.tipo, m.nombre AS motivo, p.hora_inicio AS horaInicio, " +
        "p.hora_final AS horaFinal, p.origen, p.registrado_por AS registradoPor " +
        "FROM paros p JOIN motivos_paro m ON m.id = p.motivo_id " +
        "WHERE p.cedula_operario = ? AND p.fecha = ?",
    ).bind(cedula, fecha),
  ]);
  const limpiar = (h) => String(h == null ? "" : h).trim();
  const items = reg.results
    .map((r) => ({
      clase: "trabajo",
      id: r.id,
      descripcion: "Pedido " + r.pedido + " · " + r.proceso,
      horaInicio: limpiar(r.horaInicio),
      horaFinal: limpiar(r.horaFinal),
    }))
    .concat(
      par.results.map((p) => ({
        clase: p.tipo,
        id: p.id,
        descripcion: (p.tipo === "paro" ? "Paro" : "Permiso") + " · " + p.motivo,
        horaInicio: limpiar(p.horaInicio),
        horaFinal: limpiar(p.horaFinal),
        registradoPor: p.origen === "administrativo" ? p.registradoPor : "",
      })),
    );
  const k = (h) => _claveHora(h, turnoOp);
  items.sort((a, b) => (k(a.horaFinal) < k(b.horaFinal) ? -1 : 1));
  return items;
}

// Envíos que se cruzan con la franja [inicio, fin) en la jornada.
function _cruces(items, horaInicio, horaFin, turnoOp) {
  const k = (h) => _claveHora(h, turnoOp);
  return items.filter(
    (it) =>
      PATRON_HORA.test(it.horaInicio) &&
      PATRON_HORA.test(it.horaFinal) &&
      k(horaInicio) < k(it.horaFinal) &&
      k(horaFin) > k(it.horaInicio),
  );
}

// El paro con el nombre de su motivo (editar y obtener para editar).
function _leerParo(env, id) {
  return env.DB.prepare(
    "SELECT p.*, m.nombre AS motivo FROM paros p " +
      "JOIN motivos_paro m ON m.id = p.motivo_id WHERE p.id = ?",
  )
    .bind(id)
    .first();
}

async function _motivosActivos(env) {
  const { results } = await env.DB.prepare(
    "SELECT id, tipo, nombre FROM motivos_paro WHERE activo = 1 ORDER BY tipo, orden, nombre",
  ).all();
  const motivos = { paro: [], permiso: [] };
  results.forEach((m) => {
    if (motivos[m.tipo]) motivos[m.tipo].push({ id: m.id, nombre: m.nombre });
  });
  return motivos;
}

export const accionesParos = {
  // ------------------------------ operario ------------------------------

  // Todo lo que pinta la tarjeta del operario: motivos activos, la vista
  // previa de la hora de inicio, la hora fin capturada y "Mis paros de hoy".
  // "Marcar tiempo" vuelve a llamar esta acción: horaCaptura es la hora del
  // servidor en ese momento (vigencia de 25 min en el navegador, como en
  // Registro).
  async obtenerParosOperario(datos, env, ctx, ip, sesion) {
    const op = await _operarioActivo(env, sesion.cedula);
    if (!op) {
      return {
        success: false,
        message: "Tu cédula no está activa como operario. Habla con tu supernumerario.",
      };
    }
    const { fecha: fechaHoy, hora } = _ahoraBogota();
    const turnoOp = await _turnoOperario(env, op.cedula);
    const fecha = _fechaJornada(fechaHoy, hora, turnoOp);

    const [motivos, cadena, mis] = await Promise.all([
      _motivosActivos(env),
      _inicioCadena(env, op.cedula, fecha, turnoOp),
      env.DB.prepare(
        "SELECT p.id, p.tipo, m.nombre AS motivo, p.hora_inicio AS horaInicio, " +
          "p.hora_final AS horaFinal, p.duracion_min AS duracionMin, p.observacion, " +
          "p.origen, p.registrado_por AS registradoPor " +
          "FROM paros p JOIN motivos_paro m ON m.id = p.motivo_id " +
          "WHERE p.cedula_operario = ? AND p.fecha = ? " +
          "ORDER BY " +
          _sqlClaveHora("p.hora_final"),
      )
        .bind(op.cedula, fecha, _pivoteSql(turnoOp))
        .all(),
    ]);

    return {
      success: true,
      cedula: op.cedula,
      nombre: op.nombre,
      fechaJornada: fecha,
      horaInicioPrevista: cadena.inicio,
      turnoConfigurado: cadena.turnoConfigurado,
      horaCaptura: hora,
      pivoteJornada: _pivoteSql(turnoOp),
      motivos,
      misParos: mis.results.map((p) => ({
        ...p,
        registradoPor: p.origen === "administrativo" ? p.registradoPor : "",
      })),
    };
  },

  // Igual que submitRegistroOperario: la cédula es la de la sesión, el
  // inicio sale de la cadena (trabajo + paros) y el fin es la hora que dio
  // el servidor en "Marcar tiempo". La guarda del INSERT rechaza el envío si
  // otro envío del mismo operario ocupó la franja entre medias.
  async submitParoOperario(payload, env, ctx, ip, sesion) {
    const { fecha: fechaHoy, hora } = _ahoraBogota();
    const cedula = sesion.cedula;
    const huella = await _huellaPayload("submitParoOperario", {
      ...payload,
      cedula,
      horaCaptura: undefined,
      _nonce: payload.idEnvio || hora,
    });
    const chequeo = await _chequearIdempotencia(env, huella);
    if (chequeo.duplicado) return chequeo.respuesta;
    if (chequeo.enProceso) {
      return {
        success: false,
        message:
          "Este envío ya se está procesando (posible doble envío). Espera unos segundos y revisa \"Mis paros de hoy\".",
      };
    }

    try {
      const op = await _operarioActivo(env, cedula);
      if (!op) throw new Error("Tu cédula no está activa como operario.");
      const tipo = _validarTipo(payload.tipo);
      const motivo = await _motivoValido(env, payload.motivoId, tipo);
      const observacion = _validarObservacion(payload.observacion);

      const turnoOp = await _turnoOperario(env, op.cedula);
      const fecha = _fechaJornada(fechaHoy, hora, turnoOp);
      const horaCaptura = String(payload.horaCaptura || "").trim();
      const horaFin = PATRON_HORA.test(horaCaptura) ? horaCaptura : hora;
      const { inicio: horaInicio } = await _inicioCadena(
        env,
        op.cedula,
        fecha,
        turnoOp,
      );
      const claveFin = _claveHora(horaFin, turnoOp);
      const claveInicio = _claveHora(horaInicio, turnoOp);

      const limiteEnvio = _limiteEnvio(turnoOp);
      if (claveFin > _claveHora(limiteEnvio, turnoOp)) {
        throw new Error(
          "Fuera del horario de registro (el límite para enviar es las " +
            limiteEnvio +
            "). Pide a tu supernumerario que lo registre por ti.",
        );
      }
      if (claveFin < claveInicio) {
        throw new Error(
          "Tu hora fin (" +
            horaFin +
            ") quedó antes de tu hora de inicio (" +
            horaInicio +
            "). Vuelve a tocar Marcar tiempo; si sigue igual, pide a tu supernumerario que revise tu último envío del día.",
        );
      }
      if (horaFin === horaInicio) {
        throw new Error(
          "Tu hora fin quedó igual a tu hora de inicio (" +
            horaInicio +
            "). Espera a que cambie el minuto y vuelve a tocar Marcar tiempo.",
        );
      }
      const { duracionBrutaMin } = _calcularDuracionValidada(
        horaInicio,
        horaFin,
        0,
        { turno: turnoOp },
      );

      const ahora = _ahoraISO();
      const insercion = await env.DB.prepare(
        "INSERT INTO paros (fecha, cedula_operario, operario, turno, tipo, motivo_id, " +
          "hora_inicio, hora_final, duracion_min, observacion, hora_inicio_auto, origen, " +
          "registrado_por, registrado_por_cedula, creado_en) " +
          "SELECT ?,?,?,?,?,?,?,?,?,?,1,'operario',?,?,? " +
          "WHERE NOT EXISTS (SELECT 1 FROM " +
          _sqlFinesJornada() +
          " AS f WHERE " +
          _sqlClaveHora("hora_final") +
          " > ?)",
      )
        .bind(
          fecha,
          op.cedula,
          op.nombre,
          op.turno,
          tipo,
          motivo.id,
          horaInicio,
          horaFin,
          duracionBrutaMin,
          observacion,
          op.nombre,
          op.cedula,
          ahora,
          ..._bindsFinesJornada(op.cedula, fecha),
          _pivoteSql(turnoOp),
          claveInicio,
        )
        .run();

      if (insercion.meta.changes === 0) {
        throw new Error(
          "Otro envío tuyo ocupó esta franja de tiempo justo antes (desde " +
            horaInicio +
            "). Vuelve a tocar Marcar tiempo para tomar la hora nueva y envía otra vez.",
        );
      }

      ctx.waitUntil(_pushParoNuevoYMarcar(env, insercion.meta.last_row_id));
      const respuesta = {
        success: true,
        id: insercion.meta.last_row_id,
        fecha,
        tipo,
        motivo: motivo.nombre,
        horaInicio,
        horaFin,
        duracionMin: duracionBrutaMin,
      };
      try {
        await _confirmarIdempotencia(env, huella, respuesta);
      } catch (errPostCommit) {
        // No relanzamos: el paro ya es válido en D1.
      }
      return respuesta;
    } catch (err) {
      await _liberarIdempotencia(env, huella);
      throw err;
    }
  },

  // --------------------------- administrativo ---------------------------

  // Personas activas con rol de operario, con cédula: solo para el buscador
  // de "Registrar por otro" (getOperariosData no trae cédulas a propósito).
  async listarOperariosParos(datos, env) {
    const { results } = await env.DB.prepare(
      "SELECT o.cedula, o.nombre_operario AS nombre, o.equipo, " +
        "COALESCE(t.nombre, o.turno, '') AS turno " +
        "FROM operarios o LEFT JOIN turnos t ON t.id = o.turno_id " +
        "WHERE o.activo = 1 AND o.es_operario = 1 ORDER BY o.nombre_operario",
    ).all();
    return { success: true, data: results };
  },

  // "Jornada del <fecha>": lo que el operario ya tiene registrado ese día
  // (trabajo y paros), su última hora y las horas de su turno para el atajo
  // "Día completo".
  async obtenerJornadaParos(datos, env) {
    const op = await _operarioActivo(env, datos.cedula);
    if (!op) {
      return {
        success: false,
        message: "Esa cédula no está activa como operario.",
      };
    }
    const fecha = _validarFechaRegistro(datos.fecha);
    const turnoOp = await _turnoOperario(env, op.cedula);
    const items = await _jornadaOperario(env, op.cedula, fecha, turnoOp);
    const ultimo = items.length ? items[items.length - 1] : null;
    return {
      success: true,
      cedula: op.cedula,
      nombre: op.nombre,
      turno: op.turno,
      fecha,
      turnoInicio: turnoOp.inicio || "",
      turnoFin: turnoOp.fin || "",
      pivoteJornada: _pivoteSql(turnoOp),
      items,
      ultimaHora: ultimo ? ultimo.horaFinal : turnoOp.inicio || "",
      ultimaDescripcion: ultimo ? ultimo.descripcion : "Inicio de turno",
    };
  },

  // Paro o permiso por otras personas (una, varias o un equipo completo:
  // paro de banda), con horas libres. Primero sin `confirmar`: devuelve el
  // resumen y los cruces de cada persona para el aviso. Con `confirmar: true`
  // guarda un paro por persona, todos o ninguno. No mueve otros envíos
  // (hora_inicio_auto = 0), igual que el registro del administrador.
  // Acepta `cedulas` (lista) y, por páginas viejas en caché, `cedula`.
  async registrarParoPorOtro(payload, env, ctx, ip, sesion) {
    const cedulas = [
      ...new Set(
        (Array.isArray(payload.cedulas) ? payload.cedulas : [payload.cedula])
          .map((c) => String(c == null ? "" : c).trim())
          .filter(Boolean),
      ),
    ];
    if (cedulas.length === 0) throw new Error("Agrega al menos un operario.");
    if (cedulas.length > MAX_PERSONAS_POR_OTRO) {
      throw new Error(
        "Máximo " + MAX_PERSONAS_POR_OTRO + " personas por envío.",
      );
    }
    const fecha = _validarFechaRegistro(payload.fecha);
    const tipo = _validarTipo(payload.tipo);
    const motivo = await _motivoValido(env, payload.motivoId, tipo);
    const observacion = _validarObservacion(payload.observacion);
    const horaInicio = _validarHora(payload.horaInicio, "hora de inicio");
    const horaFin = _validarHora(payload.horaFin, "hora de fin");

    // Cada persona con su turno: la duración y los cruces se miden en su
    // propia jornada (un turno Noche cruza la medianoche).
    const personas = [];
    for (const cedula of cedulas) {
      const op = await _operarioActivo(env, cedula);
      if (!op) {
        throw new Error("La cédula " + cedula + " no está activa como operario.");
      }
      const turnoOp = await _turnoOperario(env, op.cedula);
      let duracionMin;
      try {
        duracionMin = _calcularDuracionValidada(horaInicio, horaFin, 0, {
          turno: turnoOp,
        }).duracionBrutaMin;
      } catch (err) {
        throw new Error(
          (cedulas.length > 1 ? op.nombre + ": " : "") + err.message,
        );
      }
      const items = await _jornadaOperario(env, op.cedula, fecha, turnoOp);
      const cruces = _cruces(items, horaInicio, horaFin, turnoOp).map((it) => ({
        operario: op.nombre,
        descripcion: it.descripcion,
        horaInicio: it.horaInicio,
        horaFinal: it.horaFinal,
      }));
      personas.push({ op, duracionMin, cruces });
    }
    const cruces = [].concat(...personas.map((p) => p.cruces));
    const resumen = {
      cedulas: personas.map((p) => p.op.cedula),
      operarios: personas.map((p) => p.op.nombre),
      operario: personas.map((p) => p.op.nombre).join(", "),
      fecha,
      tipo,
      motivo: motivo.nombre,
      horaInicio,
      horaFin,
      duracionMin: personas[0].duracionMin,
    };

    if (payload.confirmar !== true) {
      return { success: true, requiereConfirmacion: true, resumen, cruces };
    }

    const huella = await _huellaPayload("registrarParoPorOtro", {
      ...payload,
      _nonce: payload.idEnvio || "",
    });
    const chequeo = await _chequearIdempotencia(env, huella);
    if (chequeo.duplicado) return chequeo.respuesta;
    if (chequeo.enProceso) {
      return {
        success: false,
        message:
          "Este envío ya se está procesando (posible doble envío). Espera unos segundos y revisa Envíos.",
      };
    }
    try {
      const ahora = _ahoraISO();
      const resultados = await env.DB.batch(
        personas.map((p) =>
          env.DB.prepare(
            "INSERT INTO paros (fecha, cedula_operario, operario, turno, tipo, motivo_id, " +
              "hora_inicio, hora_final, duracion_min, observacion, hora_inicio_auto, origen, " +
              "registrado_por, registrado_por_cedula, creado_en) " +
              "VALUES (?,?,?,?,?,?,?,?,?,?,0,'administrativo',?,?,?)",
          ).bind(
            fecha,
            p.op.cedula,
            p.op.nombre,
            p.op.turno,
            tipo,
            motivo.id,
            horaInicio,
            horaFin,
            p.duracionMin,
            observacion,
            _nombreSesion(sesion),
            sesion.cedula,
            ahora,
          ),
        ),
      );
      const ids = resultados.map((r) => r.meta.last_row_id);
      // Uno tras otro: Apps Script toma un lock por fila.
      ctx.waitUntil(
        (async () => {
          for (const id of ids) await _pushParoNuevoYMarcar(env, id);
        })(),
      );
      const respuesta = {
        success: true,
        id: ids[0],
        ids,
        resumen,
        cruces,
      };
      try {
        await _confirmarIdempotencia(env, huella, respuesta);
      } catch (errPostCommit) {
        // No relanzamos: los paros ya son válidos en D1.
      }
      return respuesta;
    } catch (err) {
      await _liberarIdempotencia(env, huella);
      throw err;
    }
  },

  // Pestaña Envíos y Descargar Excel (el Excel se arma en el navegador con
  // estas mismas filas). Filtros: rango de fechas (obligatorio), tipo,
  // motivo, cédula y turno.
  async obtenerEnviosParos(datos, env) {
    const hoy = _fechaHoyBogota();
    const desde = String(datos.desde || hoy).trim();
    const hasta = String(datos.hasta || hoy).trim();
    if (!PATRON_FECHA.test(desde) || !PATRON_FECHA.test(hasta)) {
      return { success: false, message: "Las fechas no tienen un formato válido." };
    }
    if (desde > hasta) {
      return { success: false, message: "La fecha inicial es posterior a la final." };
    }
    if (_diasEntre(desde, hasta) > MAX_DIAS_ENVIOS) {
      return {
        success: false,
        message: "El rango máximo es de " + MAX_DIAS_ENVIOS + " días.",
      };
    }

    let sql =
      "SELECT p.id, p.fecha, p.cedula_operario AS cedula, p.operario, p.turno, p.tipo, " +
      "p.motivo_id AS motivoId, m.nombre AS motivo, p.hora_inicio AS horaInicio, " +
      "p.hora_final AS horaFinal, p.duracion_min AS duracionMin, p.observacion, " +
      "p.origen, p.registrado_por AS registradoPor, p.creado_en AS creadoEn " +
      "FROM paros p JOIN motivos_paro m ON m.id = p.motivo_id " +
      "WHERE p.fecha >= ? AND p.fecha <= ?";
    const binds = [desde, hasta];
    const tipo = String(datos.tipo || "").trim().toLowerCase();
    if (tipo) {
      if (!TIPOS.includes(tipo)) return { success: false, message: "Tipo no válido." };
      sql += " AND p.tipo = ?";
      binds.push(tipo);
    }
    const motivoId = Number(datos.motivoId);
    if (datos.motivoId && Number.isInteger(motivoId)) {
      sql += " AND p.motivo_id = ?";
      binds.push(motivoId);
    }
    const cedula = String(datos.cedula || "").trim();
    if (cedula) {
      sql += " AND p.cedula_operario = ?";
      binds.push(cedula);
    }
    const turno = String(datos.turno || "").trim();
    if (turno) {
      sql += " AND p.turno = ?";
      binds.push(turno);
    }
    sql += " ORDER BY p.fecha DESC, p.operario, p.hora_inicio LIMIT ?";
    binds.push(MAX_FILAS_ENVIOS + 1);

    const { results } = await env.DB.prepare(sql)
      .bind(...binds)
      .all();
    const truncado = results.length > MAX_FILAS_ENVIOS;
    const filas = truncado ? results.slice(0, MAX_FILAS_ENVIOS) : results;

    const porMotivo = {};
    let minutos = 0;
    filas.forEach((f) => {
      minutos += Number(f.duracionMin) || 0;
      porMotivo[f.motivo] = (porMotivo[f.motivo] || 0) + 1;
    });
    let motivoTop = null;
    Object.keys(porMotivo).forEach((nombre) => {
      if (!motivoTop || porMotivo[nombre] > motivoTop.cantidad)
        motivoTop = { nombre, cantidad: porMotivo[nombre] };
    });

    return {
      success: true,
      desde,
      hasta,
      truncado,
      cifras: {
        envios: filas.length,
        horas: Math.round((minutos / 60) * 100) / 100,
        motivoTop,
      },
      data: filas,
    };
  },

  // Eliminar un paro (no hay anular ni reactivar). Sin `confirmar`: devuelve
  // el paro y los envíos del operario que se recorren para no dejar un hueco
  // (cascada de horas, opción A del 10-12). Con `confirmar: true`: borra,
  // deja la auditoría y aplica la cascada.
  async eliminarParo(datos, env, ctx, ip, sesion) {
    const id = Number(datos.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Falta el paro a eliminar.");
    const paro = await env.DB.prepare(
      "SELECT p.*, m.nombre AS motivo FROM paros p " +
        "JOIN motivos_paro m ON m.id = p.motivo_id WHERE p.id = ?",
    )
      .bind(id)
      .first();
    if (!paro) {
      throw new Error("Este paro ya no existe (otra persona pudo eliminarlo). Actualiza la lista.");
    }

    const plan = await _planCascadaRegistro(env, {
      id: _idParoCadena(paro.id),
      cedula: paro.cedula_operario,
      antes: {
        fecha: paro.fecha,
        hora_inicio: paro.hora_inicio,
        hora_final: paro.hora_final,
      },
      despues: null,
    });
    if (plan.conflicto) throw new Error(plan.conflicto);

    const ajustes = plan.cambios.map((c) => ({
      descripcion: c.esParo ? "Paro" : "Pedido " + c.pedido,
      horaInicioAnterior: c.inicioAnterior,
      horaInicio: c.horaInicio,
      horaFinal: c.horaFinal,
    }));
    const resumen = {
      id: paro.id,
      operario: paro.operario,
      fecha: paro.fecha,
      tipo: paro.tipo,
      motivo: paro.motivo,
      horaInicio: paro.hora_inicio,
      horaFinal: paro.hora_final,
    };
    if (datos.confirmar !== true) {
      return { success: true, requiereConfirmacion: true, paro: resumen, ajustes };
    }

    // La auditoría y la cola de borrado en la hoja van primero, solo si el
    // paro sigue igual; el DELETE con las mismas condiciones. En un batch: o
    // quedan las tres cosas o ninguna.
    const condicion = "SELECT 1 FROM paros WHERE id = ? AND hora_inicio = ? AND hora_final = ?";
    const condBinds = [paro.id, paro.hora_inicio, paro.hora_final];
    const resultados = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
          "SELECT 'paros', ?, 'eliminar', ?, NULL, ?, ?, ? WHERE EXISTS (" +
          condicion +
          ")",
      ).bind(
        String(paro.id),
        JSON.stringify({ ...paro }),
        sesion.cedula,
        _nombreSesion(sesion),
        _ahoraISO(),
        ...condBinds,
      ),
      env.DB.prepare(
        "INSERT OR REPLACE INTO paros_eliminar_sheets (id_paro, creado_en, intentos) " +
          "SELECT ?, ?, 0 WHERE EXISTS (" +
          condicion +
          ")",
      ).bind(paro.id, _ahoraISO(), ...condBinds),
      env.DB.prepare(
        "DELETE FROM paros WHERE id = ? AND hora_inicio = ? AND hora_final = ?",
      ).bind(...condBinds),
    ]);
    if (resultados[2].meta.changes === 0) {
      throw new Error(
        "Este paro cambió o ya fue eliminado por otra persona. Actualiza la lista e intenta de nuevo.",
      );
    }

    ctx.waitUntil(_eliminarFilaParoSheets(env, paro.id));
    const aplicados = await _aplicarCascadaSinFallar(env, plan.cambios);
    const cadenaAjustada = await _trasCascada(env, ctx, aplicados, []);
    return { success: true, id: paro.id, cadenaAjustada };
  },

  // El paro y los motivos para el modal de edición (Envíos y Editar
  // registros). Si su motivo ya está inactivo, va al final de su lista para
  // que se pueda editar lo demás sin cambiarlo.
  async obtenerParoParaEditar(datos, env) {
    const id = Number(datos.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Falta el paro a editar.");
    const paro = await _leerParo(env, id);
    if (!paro) {
      return {
        success: false,
        message: "Este paro ya no existe (otra persona pudo eliminarlo). Actualiza la lista.",
      };
    }
    const motivos = await _motivosActivos(env);
    const lista = motivos[paro.tipo];
    if (lista && !lista.some((m) => m.id === paro.motivo_id)) {
      lista.push({ id: paro.motivo_id, nombre: paro.motivo + " (inactivo)" });
    }
    return {
      success: true,
      paro: {
        id: paro.id,
        fecha: paro.fecha,
        operario: paro.operario,
        tipo: paro.tipo,
        motivoId: paro.motivo_id,
        motivo: paro.motivo,
        horaInicio: String(paro.hora_inicio || "").trim(),
        horaFinal: String(paro.hora_final || "").trim(),
        observacion: paro.observacion || "",
        origen: paro.origen,
        registradoPor: paro.registrado_por,
      },
      motivos,
    };
  },

  // Editar un paro: tipo, motivo, horas y observación. La fecha y la persona
  // no cambian (para eso se elimina y se registra de nuevo). Sin motivo de
  // edición: queda la auditoría con el antes y el después. Sin `confirmar`:
  // devuelve los ajustes de la cascada y los cruces con otros envíos del día
  // (aviso, no bloqueo, como en Registrar por otro). Con `confirmar: true`:
  // guarda solo si el paro sigue como se leyó y aplica la cascada.
  async editarParo(datos, env, ctx, ip, sesion) {
    const id = Number(datos.id);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Falta el paro a editar.");
    const paro = await _leerParo(env, id);
    if (!paro) {
      throw new Error("Este paro ya no existe (otra persona pudo eliminarlo). Actualiza la lista.");
    }

    const tipo = _validarTipo(datos.tipo);
    // El motivo que ya tenía vale aunque esté inactivo; uno nuevo, no.
    const motivo =
      Number(datos.motivoId) === paro.motivo_id && tipo === paro.tipo
        ? { id: paro.motivo_id, nombre: paro.motivo }
        : await _motivoValido(env, datos.motivoId, tipo);
    const observacion = _validarObservacion(datos.observacion);
    const horaInicio = _validarHora(datos.horaInicio, "hora de inicio");
    const horaFin = _validarHora(datos.horaFin, "hora de fin");
    const inicioAntes = String(paro.hora_inicio || "").trim();
    const finAntes = String(paro.hora_final || "").trim();

    const cambianHoras = horaInicio !== inicioAntes || horaFin !== finAntes;
    if (
      !cambianHoras &&
      tipo === paro.tipo &&
      motivo.id === paro.motivo_id &&
      observacion === (paro.observacion || "")
    ) {
      return { success: false, message: "No hay cambios para guardar." };
    }

    const turnoOp = await _turnoOperario(env, paro.cedula_operario);
    const { duracionBrutaMin } = _calcularDuracionValidada(horaInicio, horaFin, 0, {
      turno: turnoOp,
    });

    let plan = { conflicto: null, cambios: [] };
    let cruces = [];
    if (cambianHoras) {
      plan = await _planCascadaRegistro(env, {
        id: _idParoCadena(paro.id),
        cedula: paro.cedula_operario,
        antes: { fecha: paro.fecha, hora_inicio: inicioAntes, hora_final: finAntes },
        despues: { fecha: paro.fecha, hora_inicio: horaInicio, hora_final: horaFin },
      });
      if (plan.conflicto) {
        throw new Error(plan.conflicto.replace(/^Este registro/, "Este paro"));
      }
      // Cruces con las horas que quedarían: los envíos que la cascada
      // recorre ya no se cruzan, así que se miden con su inicio nuevo.
      const items = (
        await _jornadaOperario(env, paro.cedula_operario, paro.fecha, turnoOp)
      )
        .filter((it) => !(it.clase !== "trabajo" && it.id === paro.id))
        .map((it) => {
          const c = plan.cambios.find((x) =>
            it.clase === "trabajo" ? !x.esParo && x.id === it.id : x.esParo && x.paroId === it.id,
          );
          return c ? { ...it, horaInicio: c.horaInicio } : it;
        });
      cruces = _cruces(items, horaInicio, horaFin, turnoOp).map((it) => ({
        descripcion: it.descripcion,
        horaInicio: it.horaInicio,
        horaFinal: it.horaFinal,
      }));
    }

    const ajustes = plan.cambios.map((c) => ({
      descripcion: c.esParo ? "Paro" : "Pedido " + c.pedido,
      horaInicioAnterior: c.inicioAnterior,
      horaInicio: c.horaInicio,
      horaFinal: c.horaFinal,
    }));
    if (datos.confirmar !== true) {
      return {
        success: true,
        requiereConfirmacion: true,
        paro: { id: paro.id, operario: paro.operario, fecha: paro.fecha },
        ajustes,
        cruces,
      };
    }

    // Auditoría y UPDATE en un batch, los dos solo si el paro sigue como se
    // leyó. Si cambia la hora de inicio, el paro deja de ser automático
    // (igual que editarRegistro): la cascada ya no lo vuelve a mover.
    const condicion =
      "SELECT 1 FROM paros WHERE id = ? AND hora_inicio = ? AND hora_final = ? " +
      "AND tipo = ? AND motivo_id = ? AND observacion = ?";
    const condBinds = [
      paro.id,
      paro.hora_inicio,
      paro.hora_final,
      paro.tipo,
      paro.motivo_id,
      paro.observacion,
    ];
    const despues = {
      ...paro,
      tipo,
      motivo_id: motivo.id,
      motivo: motivo.nombre,
      hora_inicio: horaInicio,
      hora_final: horaFin,
      duracion_min: duracionBrutaMin,
      observacion,
    };
    const resultados = await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO auditoria_catalogos (tabla, llave, accion, antes, despues, cedula, nombre, hecho_en) " +
          "SELECT 'paros', ?, 'editar', ?, ?, ?, ?, ? WHERE EXISTS (" +
          condicion +
          ")",
      ).bind(
        String(paro.id),
        JSON.stringify({ ...paro }),
        JSON.stringify(despues),
        sesion.cedula,
        _nombreSesion(sesion),
        _ahoraISO(),
        ...condBinds,
      ),
      env.DB.prepare(
        "UPDATE paros SET tipo = ?, motivo_id = ?, hora_inicio = ?, hora_final = ?, " +
          "duracion_min = ?, observacion = ?, actualizar_sheets = 1, " +
          // El CASE ve la hora_inicio de antes (SQLite evalúa el SET sobre la
          // fila original).
          "hora_inicio_auto = CASE WHEN TRIM(hora_inicio) = ? THEN hora_inicio_auto ELSE 0 END " +
          "WHERE id = ? AND hora_inicio = ? AND hora_final = ? " +
          "AND tipo = ? AND motivo_id = ? AND observacion = ?",
      ).bind(
        tipo,
        motivo.id,
        horaInicio,
        horaFin,
        duracionBrutaMin,
        observacion,
        horaInicio,
        ...condBinds,
      ),
    ]);
    if (resultados[1].meta.changes === 0) {
      throw new Error(
        "Este paro cambió o fue eliminado por otra persona. Actualiza la lista e intenta de nuevo.",
      );
    }

    ctx.waitUntil(_pushParoActualizadoYMarcar(env, paro.id));
    const aplicados = await _aplicarCascadaSinFallar(env, plan.cambios);
    const cadenaAjustada = await _trasCascada(env, ctx, aplicados, []);
    return { success: true, id: paro.id, cadenaAjustada };
  },

  // ------------------------------- motivos -------------------------------

  async obtenerMotivosParoAdmin(datos, env) {
    const { results } = await env.DB.prepare(
      "SELECT m.id, m.tipo, m.nombre, m.orden, m.activo, " +
        "(SELECT COUNT(*) FROM paros p WHERE p.motivo_id = m.id) AS usos " +
        "FROM motivos_paro m ORDER BY m.tipo, m.orden, m.nombre",
    ).all();
    return { success: true, data: results };
  },

  // Crear (sin id) o editar (con id): nombre y activo. El tipo no cambia
  // después de creado. Desactivar solo saca el motivo de la lista del
  // operario; los envíos viejos lo siguen mostrando.
  async guardarMotivoParo(datos, env, ctx, ip, sesion) {
    const nombre = String(datos.nombre || "")
      .replace(/\s+/g, " ")
      .trim();
    if (nombre.length < 2 || nombre.length > MAX_NOMBRE_MOTIVO) {
      throw new Error(
        "El nombre del motivo debe tener entre 2 y " + MAX_NOMBRE_MOTIVO + " caracteres.",
      );
    }
    const activo = datos.activo === false || datos.activo === 0 ? 0 : 1;
    const ahora = _ahoraISO();

    try {
      if (!datos.id) {
        const tipo = _validarTipo(datos.tipo);
        const fila = await env.DB.prepare(
          "INSERT INTO motivos_paro (tipo, nombre, orden, activo, creado_en) " +
            "SELECT ?, ?, COALESCE(MAX(orden), 0) + 1, ?, ? FROM motivos_paro WHERE tipo = ? " +
            "RETURNING id, tipo, nombre, orden, activo",
        )
          .bind(tipo, nombre, activo, ahora, tipo)
          .first();
        await _auditoria(env, sesion, {
          tabla: "motivos_paro",
          llave: fila.id,
          accion: "crear",
          despues: fila,
        }).run();
        return { success: true, data: fila };
      }

      const id = Number(datos.id);
      const antes = await env.DB.prepare(
        "SELECT id, tipo, nombre, orden, activo FROM motivos_paro WHERE id = ?",
      )
        .bind(id)
        .first();
      if (!antes) throw new Error("Ese motivo ya no existe. Actualiza la lista.");
      if (activo === 0 && antes.activo === 1) {
        const otros = await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM motivos_paro WHERE tipo = ? AND activo = 1 AND id <> ?",
        )
          .bind(antes.tipo, id)
          .first();
        if (!otros || otros.n === 0) {
          throw new Error(
            "No se puede desactivar: es el único motivo activo de " +
              (antes.tipo === "paro" ? "Paro" : "Permiso") +
              ".",
          );
        }
      }
      const despues = { ...antes, nombre, activo };
      await env.DB.batch([
        env.DB.prepare(
          "UPDATE motivos_paro SET nombre = ?, activo = ? WHERE id = ?",
        ).bind(nombre, activo, id),
        _auditoria(env, sesion, {
          tabla: "motivos_paro",
          llave: id,
          accion: "editar",
          antes,
          despues,
        }),
      ]);
      return { success: true, data: despues };
    } catch (err) {
      if (/UNIQUE/i.test(String(err.message))) {
        throw new Error('Ya existe un motivo llamado "' + nombre + '" en esa lista.');
      }
      throw err;
    }
  },

  // Nuevo orden de una lista: `ids` con todos los motivos de ese tipo, en el
  // orden en que deben salir (los primeros son los botones grandes del
  // operario).
  async ordenarMotivosParo(datos, env, ctx, ip, sesion) {
    const tipo = _validarTipo(datos.tipo);
    const ids = Array.isArray(datos.ids) ? datos.ids.map(Number) : [];
    const { results } = await env.DB.prepare(
      "SELECT id FROM motivos_paro WHERE tipo = ? ORDER BY orden, nombre",
    )
      .bind(tipo)
      .all();
    const actuales = results.map((r) => r.id);
    const mismos =
      ids.length === actuales.length &&
      new Set(ids).size === ids.length &&
      ids.every((id) => actuales.includes(id));
    if (!mismos) {
      throw new Error("La lista cambió mientras la ordenabas. Actualiza e intenta de nuevo.");
    }
    await env.DB.batch(
      ids
        .map((id, i) =>
          env.DB.prepare("UPDATE motivos_paro SET orden = ? WHERE id = ?").bind(i + 1, id),
        )
        .concat([
          _auditoria(env, sesion, {
            tabla: "motivos_paro",
            llave: "orden:" + tipo,
            accion: "ordenar",
            antes: actuales,
            despues: ids,
          }),
        ]),
    );
    return { success: true };
  },

  // ------------------------------- limpieza -------------------------------

  // Meses con envíos, cuántos tiene cada uno, su id máximo (para que el
  // borrado sea exactamente lo que se descargó) y si ya se pueden limpiar.
  async obtenerLimpiezaParos(datos, env) {
    const hoy = _fechaHoyBogota();
    const { results } = await env.DB.prepare(
      "SELECT substr(fecha, 1, 7) AS mes, COUNT(*) AS cantidad, MAX(id) AS maxId " +
        "FROM paros GROUP BY mes ORDER BY mes",
    ).all();
    return {
      success: true,
      diasMinimos: DIAS_MIN_LIMPIEZA,
      meses: results.map((r) => ({ ...r, elegible: _mesElegible(r.mes, hoy) })),
    };
  },

  // Borra los meses elegidos. Cada mes llega con el maxId y la cantidad que
  // se vieron al descargar el Excel: si alguno no coincide, no se borra nada.
  async limpiarParos(datos, env, ctx, ip, sesion) {
    const hoy = _fechaHoyBogota();
    const meses = Array.isArray(datos.meses) ? datos.meses : [];
    if (meses.length === 0) throw new Error("Elige al menos un mes.");

    const plan = [];
    for (const m of meses) {
      const mes = String((m && m.mes) || "").trim();
      const maxId = Number(m && m.maxId);
      const cantidad = Number(m && m.cantidad);
      if (!PATRON_MES.test(mes) || !Number.isInteger(maxId) || !Number.isInteger(cantidad)) {
        throw new Error("Los meses a limpiar no son válidos.");
      }
      if (!_mesElegible(mes, hoy)) {
        throw new Error(
          "El mes " + mes + " todavía no se puede limpiar (tiene que haber terminado hace más de " +
            DIAS_MIN_LIMPIEZA +
            " días).",
        );
      }
      const desde = mes + "-01";
      const hastaExcl = _inicioMesSiguiente(mes);
      const fila = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM paros WHERE fecha >= ? AND fecha < ? AND id <= ?",
      )
        .bind(desde, hastaExcl, maxId)
        .first();
      if (!fila || fila.n !== cantidad) {
        throw new Error(
          "Los envíos de " + mes + " cambiaron desde que descargaste el Excel. Vuelve a descargarlo antes de limpiar.",
        );
      }
      plan.push({ mes, desde, hastaExcl, maxId, cantidad });
    }

    const total = plan.reduce((s, p) => s + p.cantidad, 0);
    const resultados = await env.DB.batch(
      plan
        .map((p) =>
          env.DB.prepare(
            "DELETE FROM paros WHERE fecha >= ? AND fecha < ? AND id <= ?",
          ).bind(p.desde, p.hastaExcl, p.maxId),
        )
        .concat([
          _auditoria(env, sesion, {
            tabla: "paros",
            llave: "limpieza:" + plan.map((p) => p.mes).join(","),
            accion: "limpieza",
            despues: { meses: plan.map((p) => ({ mes: p.mes, cantidad: p.cantidad })), total },
          }),
        ]),
    );
    const borrados = resultados
      .slice(0, plan.length)
      .reduce((s, r) => s + r.meta.changes, 0);
    return { success: true, borrados };
  },
};