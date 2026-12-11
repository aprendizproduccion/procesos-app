import {
  _huellaPayload,
  _chequearIdempotencia,
  _confirmarIdempotencia,
  _liberarIdempotencia,
  _validarSupervisorYSupernumerario,
  _resolverEanRegistro,
  _obtenerDatosPedido,
  _obtenerProcesoValidado,
  _buscarCedulaPorNombre,
  _calcularDuracionValidada,
  _ahoraBogota,
  _inicioCadena,
  _turnoOperario,
  _fechaJornada,
  _claveHora,
  _sqlClaveHora,
  _pivoteSql,
  _sqlFinesJornada,
  _bindsFinesJornada,
  _limiteEnvio,
  _turnoComunCruza,
  _nombresSinTurnoQueCruza,
  _calcularMetricasProduccion,
  _validarCodigosSobrantes,
  _marcarPedidoIniciado,
  _pedidoEstaCompleto,
  _fechaHoyBogota,
  _validarFechaRegistro,
  _validarInicioNoFuturo,
  _ahoraISO,
  _revertirReserva,
  _recalcularContadorValidacion,
  _sincronizarEstadoPedido,
  _actualizarSeguimientoPedido,
  _resolverPedido,
  _planCascadaRegistro,
  _aplicarCascada,
  _sqlEanReferente,
} from "./d1-negocio.js";

import {
  _pushRegistrosYMarcar,
  _pushFilaRegistroYMarcar,
  _eliminarFilaRegistroSheets,
  _pushSeguimientoYMarcar,
  _pushParoActualizadoYMarcar,
} from "./push-sheets.js";

// Unidades solo enteras: un punto o una coma casi siempre es un separador de
// miles mal puesto (29.530 llegaba como 29.53 unidades), no un decimal real.
const MSG_UNIDADES_ENTERAS =
  "Las unidades deben ser un número entero, sin puntos, comas ni decimales (ej: 29530).";

// Nombre de quien hace el cambio: con sesión, el de la sesión; sin ella (modo
// mixto, página vieja en caché), el que se escribió en el formulario.
function _nombreAutor(sesion, valorFormulario) {
  if (sesion && sesion.nombre) return String(sesion.nombre).trim();
  return String(valorFormulario || "").trim();
}

// Reparte un entero entre n operarios sin decimales: todos reciben la parte
// entera y el sobrante se reparte de a 1 entre los primeros de la lista
// (ej: 287 / 12 → once de 24 y uno de 23). Nadie le lleva más de 1 unidad
// a otro y la suma de las filas da siempre el total exacto.
function _repartirEntero(total, n) {
  const base = Math.floor(total / n);
  const resto = total - base * n;
  return Array.from({ length: n }, (_, i) => (i < resto ? base + 1 : base));
}

// La fila tocada ya quedó en D1: si la cascada falla, no se le falla al
// usuario. Los posteriores quedan como hoy (sin ajustar) y queda el log.
export async function _aplicarCascadaSinFallar(env, cambios) {
  try {
    return await _aplicarCascada(env, cambios);
  } catch (err) {
    console.error("Cascada de horas: no se aplicó — " + err.message);
    return [];
  }
}

// Después de aplicar la cascada: push a Sheets de cada fila ajustada (su
// anulado_sincronizado_sheets ya quedó en 0, así que la reconciliación la
// recoge si el push falla) y refresco de "Seguimiento paquetes" de los pedidos
// cerrados que tocó, porque cambió su eficiencia. Los pedidos que la acción ya
// actualiza por su cuenta van en yaAtendidos. Nunca lanza.
export async function _trasCascada(env, ctx, aplicados, yaAtendidos) {
  if (!aplicados || aplicados.length === 0) return [];
  // Los paros ajustados reescriben su fila en "Registros" (van ahí como
  // filas marcadas), pero no tocan Seguimiento: no son de ningún pedido.
  const registros = aplicados.filter((c) => !c.esParo);
  registros.forEach((c) => ctx.waitUntil(_pushFilaRegistroYMarcar(env, c.id)));
  aplicados
    .filter((c) => c.esParo)
    .forEach((c) => ctx.waitUntil(_pushParoActualizadoYMarcar(env, c.paroId)));
  const pedidos = [...new Set(registros.map((c) => c.pedido))].filter(
    (p) => !(yaAtendidos || []).includes(p),
  );
  for (const p of pedidos) {
    try {
      if (await _pedidoEstaCompleto(env, p)) {
        await _actualizarSeguimientoPedido(env, p, true);
        ctx.waitUntil(_pushSeguimientoYMarcar(env, p));
      }
    } catch (err) {
      console.error(
        "Cascada de horas: no se refrescó Seguimiento de " + p + " — " + err.message,
      );
    }
  }
  return aplicados.map((c) => ({
    id: c.id,
    esParo: Boolean(c.esParo),
    pedido: c.pedido,
    horaInicioAnterior: c.inicioAnterior,
    horaInicio: c.horaInicio,
    horaFinal: c.horaFinal,
  }));
}

export const accionesEscritura = {
  async submitRegistro(payload, env, ctx) {
    const huella = await _huellaPayload("submitRegistro", payload);
    const chequeo = await _chequearIdempotencia(env, huella);
    if (chequeo.duplicado) return chequeo.respuesta;
    if (chequeo.enProceso) {
      return {
        success: false,
        message:
          "Este registro ya se está procesando (posible doble envío). Espera unos segundos y verifica en Registros antes de reintentar.",
      };
    }

    let reservaAplicada = null;

    try {
      const pedido = await _resolverPedido(env, payload.pedido);
      if (!pedido) throw new Error("Falta el número de pedido.");

      const { coordinador, supernumerario } =
        await _validarSupervisorYSupernumerario(
          env,
          String(payload.coordinador || "").trim(),
          String(payload.supernumerario || "").trim(),
        );

      const observaciones = String(payload.observaciones || "").trim();
      const operarios = (payload.operarios || [])
        .map((n) => String(n).trim())
        .filter(Boolean);
      const n = operarios.length;
      if (n === 0) throw new Error("Debes agregar al menos un operario.");

      const total = Number(payload.totalUnidades);
      if (!Number.isFinite(total) || total < 0)
        throw new Error("Total de unidades inválido.");
      if (!Number.isInteger(total)) throw new Error(MSG_UNIDADES_ENTERAS);

      // El EAN lo decide _resolverEanRegistro: solo se exige escanear si el
      // pedido tiene varias filas en Validación; en etapas sale del proceso.
      const { validacion } = await _resolverEanRegistro(env, pedido, {
        ean: payload.codigoEan,
        proceso: payload.proceso,
      });
      // De aquí en adelante se usa el EAN tal como quedó en D1 (ean_producto),
      // no el crudo del escáner — evita que el "0" del preamble UPC-A rompa
      // la reserva/INSERT si el catálogo tiene la otra forma.
      const codigoEan = validacion.ean_producto;
      const unidadesEsperadas = validacion.unidades_totales;
      const sublinea = validacion.sublinea;
      const datosPedido = await _obtenerDatosPedido(env, pedido, sublinea);

      const codigosSobrantes = _validarCodigosSobrantes(
        payload.codigosSobrantes,
      );
      const restantes =
        unidadesEsperadas -
        validacion.unidades_procesadas -
        validacion.justificado -
        validacion.codigos_sobrantes;

      if (!validacion.sin_limite && total + codigosSobrantes > restantes) {
        throw new Error(
          "La cantidad ingresada (" +
            total +
            (codigosSobrantes > 0
              ? " unidades + " + codigosSobrantes + " códigos sobrantes"
              : " unidades") +
            ") supera lo que falta del pedido (" +
            restantes +
            " de " +
            unidadesEsperadas +
            " totales). Verifica antes de continuar.",
        );
      }

      const suplementoMin = Number(payload.suplementoMin) || 0;

      // Pendiente 16: una hora fin anterior a la de inicio solo vale si todo
      // el lote tiene un turno que cruza la medianoche (22:00–02:00). La fecha
      // es la del inicio de la jornada.
      const patronHora = /^([01]\d|2[0-3]):[0-5]\d$/;
      const hIni = String(payload.horaInicio || "").trim();
      const hFin = String(payload.horaFin || "").trim();
      let turnoLote = null;
      if (patronHora.test(hIni) && patronHora.test(hFin) && hFin < hIni) {
        turnoLote = await _turnoComunCruza(env, operarios);
        if (!turnoLote) {
          const faltan = await _nombresSinTurnoQueCruza(env, operarios);
          throw new Error(
            "La hora de fin (" +
              hFin +
              ") es anterior a la de inicio (" +
              hIni +
              "). " +
              (faltan.length > 0
                ? "Si el trabajo cruzó la medianoche, estas personas no tienen un turno que la cruce (en Usuarios): " +
                  faltan.join(", ") +
                  ". Quítalas del lote o corrige su turno; si no, revisa si las horas quedaron invertidas."
                : "Si el trabajo cruzó la medianoche, todos los operarios del lote deben tener un turno que la cruce (en Usuarios); si no, revisa si las horas quedaron invertidas."),
          );
        }
      }

      // Sin tope de duración: coherente con la edición y con el flujo operario.
      const { duracionBrutaMin, duracionRealMin } = _calcularDuracionValidada(
        payload.horaInicio,
        payload.horaFin,
        suplementoMin,
        { turno: turnoLote },
      );
      const procesoValidado = await _obtenerProcesoValidado(
        env,
        payload.proceso,
        pedido,
      );
      const tasaEstandar = procesoValidado.unidadesHora;
      const loteId = crypto.randomUUID();
      const fecha = _validarFechaRegistro(payload.fecha);
      _validarInicioNoFuturo(fecha, hIni);
      const ahora = _ahoraISO();

      const unidadesPorOperario = _repartirEntero(total, n);
      // Al revés: el +1 de sobrantes cae en los últimos de la lista, no en los
      // mismos que ya llevan el +1 de unidades.
      const sobrantesPorOperario = _repartirEntero(codigosSobrantes, n).reverse();
      const durHoras = Math.round((duracionRealMin / 60) * 100) / 100;
      // Una métrica por operario: los primeros pueden llevar 1 unidad de más.
      // El estándar del proceso es por persona, no por banda.
      const metricas = unidadesPorOperario.map((u) =>
        _calcularMetricasProduccion(u, tasaEstandar, durHoras),
      );

      await _marcarPedidoIniciado(env, pedido, ahora);

      // UPDATE atómico: reemplaza el LockService consolidado del Apps Script original.
      const reserva = await env.DB.prepare(
        "UPDATE validacion_eanes SET " +
          "unidades_procesadas = unidades_procesadas + ?, " +
          "codigos_sobrantes = codigos_sobrantes + ?, " +
          "estado = CASE WHEN sin_limite = 0 AND (unidades_procesadas + ? + codigos_sobrantes + ? + " +
          "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean = ?)) >= unidades_totales THEN 'Completado' ELSE 'En proceso' END, " +
          "actualizado_en = ? " +
          "WHERE numero_pedido = ? AND ean_producto = ? " +
          "AND (sin_limite = 1 OR (unidades_procesadas + ? + codigos_sobrantes + ? + " +
          "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean = ?)) <= unidades_totales)",
      )
        .bind(
          total,
          codigosSobrantes,
          total,
          codigosSobrantes,
          pedido,
          codigoEan,
          ahora,
          pedido,
          codigoEan,
          total,
          codigosSobrantes,
          pedido,
          codigoEan,
        )
        .run();

      if (reserva.meta.changes === 0) {
        throw new Error(
          "Otro envío concurrente ya ocupó estas unidades. Verifica el estado actual del pedido antes de reintentar.",
        );
      }
      // A partir de aquí, si algo falla, hay que revertir esta reserva antes de fallar.
      reservaAplicada = { pedido, ean: codigoEan, total, codigosSobrantes };

      // Lista de operarios — informativa, best-effort (ver nota de diseño de la sesión anterior).
      const filaOperarios = await env.DB.prepare(
        "SELECT operarios FROM validacion_eanes WHERE numero_pedido = ? AND ean_producto = ?",
      )
        .bind(pedido, codigoEan)
        .first();
      const listaActual = (filaOperarios.operarios || "")
        .split(" - ")
        .map((s) => s.trim())
        .filter(Boolean);
      operarios.forEach((nom) => {
        if (!listaActual.includes(nom)) listaActual.push(nom);
      });
      await env.DB.prepare(
        "UPDATE validacion_eanes SET operarios = ? WHERE numero_pedido = ? AND ean_producto = ?",
      )
        .bind(listaActual.join(" - "), pedido, codigoEan)
        .run();

      const cedulas = await Promise.all(
        operarios.map((nom) => _buscarCedulaPorNombre(env, nom)),
      );

      const sinCedula = operarios.filter((nom, i) => !cedulas[i]);
      if (sinCedula.length > 0) {
        throw new Error(
          "Estos operarios no tienen cédula en el catálogo: " +
            sinCedula.join(", ") +
            ". Sin cédula el registro no aparece en Control tiempos ni en el " +
            "encadenado de horas. Pide que se corrija la hoja Operarios antes de registrar.",
        );
      }

      const statements = operarios.map((nombre, i) =>
        env.DB.prepare(
          "INSERT INTO registros (lote_id, fecha, coordinador, cedula_operario, operario, supernumerario, cliente, " +
            "proceso, unidades_hora_estandar, sublinea, evento, numero_pedido, ean, unidades_totales_procesadas, " +
            "hora_inicio, hora_final, suplemento, observacion, clasificacion_proceso, duracion_bruta_min, tiempo_total, " +
            "unidades_procesadas_operario, codigos_sobrantes, unidades_hora_real, eficiencia, creado_en) " +
            "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        ).bind(
          loteId,
          fecha,
          coordinador,
          cedulas[i],
          nombre,
          supernumerario,
          datosPedido.cliente,
          procesoValidado.nombre,
          tasaEstandar,
          sublinea,
          datosPedido.evento,
          pedido,
          codigoEan,
          total,
          payload.horaInicio,
          payload.horaFin,
          suplementoMin,
          observaciones,
          datosPedido.clasificacionProceso,
          duracionBrutaMin,
          durHoras,
          unidadesPorOperario[i],
          sobrantesPorOperario[i],
          metricas[i].unidadesHoraReal,
          metricas[i].eficiencia,
          ahora,
        ),
      );

      const pedidoCompleto = await _pedidoEstaCompleto(env, pedido);
      if (pedidoCompleto) {
        statements.push(
          env.DB.prepare(
            "INSERT INTO control_produccion (numero_pedido, estado, actualizado_en) VALUES (?, 'Completado', ?) " +
              "ON CONFLICT(numero_pedido) DO UPDATE SET estado = 'Completado', actualizado_en = excluded.actualizado_en",
          ).bind(pedido, ahora),
        );
      }

      const filasParaSheets = operarios.map((nombre, i) => [
        loteId,
        fecha,
        coordinador,
        cedulas[i],
        nombre,
        supernumerario,
        datosPedido.cliente,
        procesoValidado.nombre,
        tasaEstandar,
        sublinea,
        datosPedido.evento,
        pedido,
        codigoEan,
        total,
        payload.horaInicio,
        payload.horaFin,
        suplementoMin,
        observaciones,
        duracionBrutaMin,
        datosPedido.clasificacionProceso,
        durHoras,
        unidadesPorOperario[i],
        metricas[i].unidadesHoraReal,
        metricas[i].eficiencia,
      ]);

      const resultadosBatch = await env.DB.batch(statements);
      // ean: el EAN donde quedó el registro, para el aviso del formulario.
      const respuestaFinal = { success: true, loteId, ean: codigoEan };

      // Igual que en el flujo del operario: después del batch y aislado.
      if (pedidoCompleto) {
        try {
          await _actualizarSeguimientoPedido(env, pedido, true);
          ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));
        } catch (errSeguimiento) {
          // No relanzamos: el registro ya es válido en D1.
        }
      }

      // A partir de aquí D1 ya tiene el estado correcto — cualquier fallo de acá
      // en adelante NO debe liberar la idempotencia ni fallarle al usuario.
      try {
        await _confirmarIdempotencia(env, huella, respuestaFinal);
        const idsRegistros = resultadosBatch
          .slice(0, operarios.length)
          .map((r) => r.meta.last_row_id);
        const filasParaSheetsConId = filasParaSheets.map((fila, i) => [
          ...fila,
          idsRegistros[i],
        ]);
        ctx.waitUntil(
          _pushRegistrosYMarcar(env, idsRegistros, filasParaSheetsConId),
        );
      } catch (errPostCommit) {
        // No relanzamos: el registro ya es válido en D1. Queda sin push
        // inmediato, pero la reconciliación periódica lo recoge.
      }

      return respuestaFinal;
    } catch (err) {
      if (reservaAplicada) {
        await _revertirReserva(env, reservaAplicada);
      }
      await _liberarIdempotencia(env, huella);
      throw err;
    }
  },

  async submitRegistroOperario(payload, env, ctx, ip, sesion) {
    const { fecha: fechaHoy, hora } = _ahoraBogota();
    // Con sesión (solo la de operario llega aquí) la cédula es la de la
    // sesión: nadie registra a nombre de otro. Sin sesión (modo mixto, página
    // vieja), la del formulario como antes.
    const cedulaOperario = sesion
      ? sesion.cedula
      : String(payload.cedula || "").trim();
    // Las horas salían del payload y eran lo que distinguía dos envíos
    // legítimos iguales. Al salir de ahí, la huella necesita otro
    // diferenciador: el idEnvio del formulario, con la hora como respaldo
    // para un navegador con caché vieja.
    // horaCaptura fuera de la huella: si un envío llegó a D1 pero la respuesta
    // se perdió y el operario reconfirma la cédula, el reintento lleva otra
    // captura con el mismo idEnvio y debe devolver la respuesta guardada, no
    // crear un segundo registro.
    const huella = await _huellaPayload("submitRegistroOperario", {
      ...payload,
      cedula: cedulaOperario,
      horaCaptura: undefined,
      _nonce: payload.idEnvio || hora,
    });
    const chequeo = await _chequearIdempotencia(env, huella);
    if (chequeo.duplicado) return chequeo.respuesta;
    if (chequeo.enProceso) {
      return {
        success: false,
        message:
          "Este registro ya se está procesando (posible doble envío). Espera unos segundos y verifica en Registros antes de reintentar.",
      };
    }

    let reservaAplicada = null;

    try {
      const cedula = cedulaOperario;
      if (!cedula) throw new Error("Falta la cédula del operario.");

      const operarioMatch = await env.DB.prepare(
        "SELECT nombre_operario AS nombre, cedula FROM operarios WHERE cedula = ? AND activo = 1 " +
          "AND es_operario = 1",
      )
        .bind(cedula)
        .first();
      if (!operarioMatch)
        throw new Error(
          'La cédula "' + cedula + '" no existe en el catálogo de Operarios.',
        );
      // Pendiente 16: en un turno que cruza la medianoche, la fecha es la del
      // inicio de la jornada (01:00 del 11 → jornada del 10).
      const turnoOp = await _turnoOperario(env, operarioMatch.cedula);
      const fecha = _fechaJornada(fechaHoy, hora, turnoOp);

      const { coordinador, supernumerario } =
        await _validarSupervisorYSupernumerario(
          env,
          String(payload.coordinador || "").trim(),
          String(payload.supernumerario || "").trim(),
        );

      const pedido = await _resolverPedido(env, payload.pedido);
      if (!pedido) throw new Error("Falta el número de pedido.");

      const total = Number(payload.unidadesProcesadas);
      if (!Number.isFinite(total) || total < 0)
        throw new Error("Unidades procesadas inválidas.");
      if (!Number.isInteger(total)) throw new Error(MSG_UNIDADES_ENTERAS);

      // Misma regla que submitRegistro (ver _resolverEanRegistro).
      const { validacion } = await _resolverEanRegistro(env, pedido, {
        ean: payload.codigoEan,
        proceso: payload.proceso,
      });
      const codigoEan = validacion.ean_producto;
      const unidadesEsperadas = validacion.unidades_totales;
      const sublinea = validacion.sublinea;
      const datosPedido = await _obtenerDatosPedido(env, pedido, sublinea);

      const codigosSobrantes = _validarCodigosSobrantes(
        payload.codigosSobrantes,
      );
      const restantes =
        unidadesEsperadas -
        validacion.unidades_procesadas -
        validacion.justificado -
        validacion.codigos_sobrantes;
      if (!validacion.sin_limite && total + codigosSobrantes > restantes) {
        throw new Error(
          "La cantidad ingresada (" +
            total +
            (codigosSobrantes > 0
              ? " unidades + " + codigosSobrantes + " sobrantes"
              : " unidades") +
            ") no corresponde con lo disponible de este pedido",
        );
      }

      const procesoValidado = await _obtenerProcesoValidado(
        env,
        payload.proceso,
        pedido,
      );
      const tasaEstandar = procesoValidado.unidadesHora;
      const suplementoMin = Number(payload.suplementoMin) || 0;
      // La hora fin es la que dio el servidor al tocar "Marcar tiempo"
      // (payload.horaCaptura): lo que el operario tarda digitando no cuenta.
      // payload.horaInicio y payload.horaFin se siguen ignorando. Sin captura
      // válida (navegador con caché vieja) se usa la hora actual, como antes.
      const horaCaptura = String(payload.horaCaptura || "").trim();
      const horaFin = /^([01]\d|2[0-3]):[0-5]\d$/.test(horaCaptura)
        ? horaCaptura
        : hora;
      const { inicio: horaInicio, turnoConfigurado } = await _inicioCadena(
        env,
        operarioMatch.cedula,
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
            "). Pide a tu supernumerario que registre por ti.",
        );
      }
      // La cadena puede venir adelantada por un registro del administrador con
      // la hora fin mal digitada: el mensaje tiene que decir qué hacer.
      if (claveFin < claveInicio) {
        throw new Error(
          "Tu hora fin (" +
            horaFin +
            ") quedó antes de tu hora de inicio (" +
            horaInicio +
            "). Vuelve a tocar Marcar tiempo; si sigue igual, pide a tu supernumerario que corrija tu último registro del día en Editar registros.",
        );
      }
      // Mensaje propio: con horas encadenadas esto lo dispara un operario
      // haciendo lo correcto, no una captura invertida.
      if (horaFin === horaInicio) {
        throw new Error(
          "Tu hora fin quedó igual a tu hora de inicio (" +
            horaInicio +
            "). Espera a que cambie el minuto y vuelve a tocar Marcar tiempo.",
        );
      }
      // Sin piso de duración: con horas encadenadas el operario no elige la
      // ventana, así que un bloque corto es dato real, no error de captura.
      // Quedan vivas dos guardas: duración bruta 0 y suplemento > duración.
      const { duracionBrutaMin, duracionRealMin } = _calcularDuracionValidada(
        horaInicio,
        horaFin,
        suplementoMin,
        { turno: turnoOp },
      );

      const observaciones = String(payload.observaciones || "").trim();
      const loteId = crypto.randomUUID();
      const ahora = _ahoraISO();
      const durHoras = Math.round((duracionRealMin / 60) * 100) / 100;
      const { unidadesHoraReal, eficiencia } = _calcularMetricasProduccion(
        total,
        tasaEstandar,
        durHoras,
      );

      await _marcarPedidoIniciado(env, pedido, ahora);

      const reserva = await env.DB.prepare(
        "UPDATE validacion_eanes SET " +
          "unidades_procesadas = unidades_procesadas + ?, " +
          "codigos_sobrantes = codigos_sobrantes + ?, " +
          "estado = CASE WHEN sin_limite = 0 AND (unidades_procesadas + ? + codigos_sobrantes + ? + " +
          "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean = ?)) >= unidades_totales THEN 'Completado' ELSE 'En proceso' END, " +
          "actualizado_en = ? " +
          "WHERE numero_pedido = ? AND ean_producto = ? " +
          "AND (sin_limite = 1 OR (unidades_procesadas + ? + codigos_sobrantes + ? + " +
          "(SELECT COALESCE(SUM(faltante),0) FROM justificaciones WHERE pedido = ? AND ean = ?)) <= unidades_totales)",
      )
        .bind(
          total,
          codigosSobrantes,
          total,
          codigosSobrantes,
          pedido,
          codigoEan,
          ahora,
          pedido,
          codigoEan,
          total,
          codigosSobrantes,
          pedido,
          codigoEan,
        )
        .run();

      if (reserva.meta.changes === 0) {
        throw new Error(
          "Otro envío concurrente ya ocupó estas unidades. Verifica el estado actual del pedido antes de reintentar.",
        );
      }
      // A partir de aquí, si algo falla, hay que revertir esta reserva antes de fallar.
      reservaAplicada = { pedido, ean: codigoEan, total, codigosSobrantes };

      const filaOperarios = await env.DB.prepare(
        "SELECT operarios FROM validacion_eanes WHERE numero_pedido = ? AND ean_producto = ?",
      )
        .bind(pedido, codigoEan)
        .first();
      const listaActual = (filaOperarios.operarios || "")
        .split(" - ")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!listaActual.includes(operarioMatch.nombre))
        listaActual.push(operarioMatch.nombre);
      await env.DB.prepare(
        "UPDATE validacion_eanes SET operarios = ? WHERE numero_pedido = ? AND ean_producto = ?",
      )
        .bind(listaActual.join(" - "), pedido, codigoEan)
        .run();

      // Guarda atómica de la cadena (P1-1): si otro envío del mismo operario
      // ya ocupó una franja que termina después de esta hora de inicio, el
      // INSERT no escribe nada y devuelve changes = 0. Es '>' estricto porque
      // el predecesor legítimo tiene hora_final exactamente = horaInicio.
      const insercion = await env.DB.prepare(
        "INSERT INTO registros (lote_id, fecha, coordinador, cedula_operario, operario, supernumerario, cliente, " +
          "proceso, unidades_hora_estandar, sublinea, evento, numero_pedido, ean, unidades_totales_procesadas, " +
          "hora_inicio, hora_final, suplemento, observacion, clasificacion_proceso, duracion_bruta_min, tiempo_total, " +
          "unidades_procesadas_operario, codigos_sobrantes, unidades_hora_real, eficiencia, creado_en, hora_inicio_auto) " +
          "SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1 " +
          "WHERE NOT EXISTS (SELECT 1 FROM " +
          _sqlFinesJornada() +
          " AS f WHERE " +
          _sqlClaveHora("hora_final") +
          " > ?)",
      )
        .bind(
          loteId,
          fecha,
          coordinador,
          operarioMatch.cedula,
          operarioMatch.nombre,
          supernumerario,
          datosPedido.cliente,
          procesoValidado.nombre,
          tasaEstandar,
          sublinea,
          datosPedido.evento,
          pedido,
          codigoEan,
          total,
          horaInicio,
          horaFin,
          suplementoMin,
          observaciones,
          datosPedido.clasificacionProceso,
          duracionBrutaMin,
          durHoras,
          total,
          codigosSobrantes,
          unidadesHoraReal,
          eficiencia,
          ahora,
          ..._bindsFinesJornada(operarioMatch.cedula, fecha),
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
      const idRegistro = insercion.meta.last_row_id;
      // La fila ya existe: a partir de acá la reserva es legítima y NO debe
      // revertirse. Antes el INSERT iba en el batch y un fallo no dejaba nada
      // escrito; ahora sí. Si algo falla más abajo, el operario reintenta y la
      // guarda de cadena rechaza el duplicado.
      reservaAplicada = null;

      // Fuera del lote a propósito: si el INSERT se rechaza por la guarda de
      // arriba, este estado no debe quedar escrito de más.
      const pedidoCompleto = await _pedidoEstaCompleto(env, pedido);
      if (pedidoCompleto) {
        await env.DB.prepare(
          "INSERT INTO control_produccion (numero_pedido, estado, actualizado_en) VALUES (?, 'Completado', ?) " +
            "ON CONFLICT(numero_pedido) DO UPDATE SET estado = 'Completado', actualizado_en = excluded.actualizado_en",
        )
          .bind(pedido, ahora)
          .run();
      }

      const filaParaSheets = [
        loteId,
        fecha,
        coordinador,
        operarioMatch.cedula,
        operarioMatch.nombre,
        supernumerario,
        datosPedido.cliente,
        procesoValidado.nombre,
        tasaEstandar,
        sublinea,
        datosPedido.evento,
        pedido,
        codigoEan,
        total,
        horaInicio,
        horaFin,
        suplementoMin,
        observaciones,
        duracionBrutaMin,
        datosPedido.clasificacionProceso,
        durHoras,
        total,
        unidadesHoraReal,
        eficiencia,
      ];

      const respuestaFinal = {
        success: true,
        loteId,
        ean: codigoEan,
        fecha,
        horaInicio,
        horaFin,
        eficiencia,
        turnoConfigurado,
      };

      // La fila se calcula DESPUÉS del INSERT: eficiencia, supernumerarios y
      // coordinadores salen de los registros, este incluido. Aislado en su
      // propio try para que un fallo aquí no se lleve el push de registros.
      if (pedidoCompleto) {
        try {
          await _actualizarSeguimientoPedido(env, pedido, true);
          ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));
        } catch (errSeguimiento) {
          // No relanzamos: el registro ya es válido en D1.
        }
      }

      try {
        await _confirmarIdempotencia(env, huella, respuestaFinal);
        ctx.waitUntil(
          _pushRegistrosYMarcar(
            env,
            [idRegistro],
            [[...filaParaSheets, idRegistro]],
          ),
        );
      } catch (errPostCommit) {
        // No relanzamos: el registro ya es válido en D1.
      }

      return respuestaFinal;
    } catch (err) {
      if (reservaAplicada) {
        await _revertirReserva(env, reservaAplicada);
      }
      await _liberarIdempotencia(env, huella);
      throw err;
    }
  },

  // Justificación por pedido completo: un solo motivo cierra todos los EAN
  // con faltante. Todo va en un solo batch (D1 lo ejecuta como transacción):
  // si el faltante de algún EAN cambió, su INSERT lleva faltante NULL, choca
  // con el NOT NULL y D1 deshace el batch completo. Cierran todos o ninguno.
  // justificaciones.supernumerario guarda a quien justificó ("Justificado por").
  async justificarPedido(payload, env, ctx, ip, sesion) {
    const huella = await _huellaPayload("justificarPedido", payload);
    const chequeo = await _chequearIdempotencia(env, huella);
    if (chequeo.duplicado) return chequeo.respuesta;
    if (chequeo.enProceso) {
      return {
        success: false,
        message:
          "Esta justificación ya se está procesando (posible doble envío). Espera unos segundos y verifica antes de reintentar.",
      };
    }

    try {
      const pedido = await _resolverPedido(env, payload.pedido);
      const motivo = String(payload.motivo || "").trim();
      const justificadoPor = _nombreAutor(sesion, payload.justificadoPor);
      const faltanteEsperado =
        Math.round(Number(payload.faltanteEsperado) * 100) / 100;

      if (!pedido) throw new Error("Falta el número de pedido.");
      if (!motivo)
        throw new Error("Debes escribir el motivo de la justificación.");
      if (!justificadoPor)
        throw new Error("Escribe el nombre de quien hace la justificación.");
      if (!Number.isFinite(faltanteEsperado) || faltanteEsperado <= 0)
        throw new Error("Falta el faltante del pedido que se va a justificar.");

      // Lectura previa: da los mensajes claros y arma el batch. La autoridad
      // real es la guarda de cada INSERT, que vuelve a leer dentro del batch.
      const { results: eanes } = await env.DB.prepare(
        "SELECT v.ean_producto AS ean, v.sin_limite AS sinLimite, " +
          "CASE WHEN " + _sqlEanReferente("v.") + " THEN 1 ELSE 0 END AS referente, " +
          "(v.unidades_totales - v.unidades_procesadas - v.codigos_sobrantes - " +
          "(SELECT COALESCE(SUM(j.faltante), 0) FROM justificaciones j " +
          "WHERE j.pedido = v.numero_pedido AND j.ean = v.ean_producto)) AS faltante " +
          "FROM validacion_eanes v WHERE v.numero_pedido = ?",
      )
        .bind(pedido)
        .all();

      if (eanes.length === 0)
        throw new Error(
          "El pedido " + pedido + " no existe en Validación eanes.",
        );
      // Solo se justifican los EAN referentes: el EAN 0 y los sin límite no
      // cuentan para el cierre (ver _sqlEanReferente).
      const referentes = eanes.filter((e) => e.referente === 1);
      if (referentes.length === 0)
        throw new Error(
          "Este pedido no tiene EAN con unidades asignadas; no se cierra por justificación.",
        );

      const conFaltante = referentes.filter((e) => e.faltante > 0);
      if (conFaltante.length === 0)
        throw new Error(
          "Este pedido ya no tiene faltante pendiente por justificar.",
        );

      const faltanteActual =
        Math.round(conFaltante.reduce((s, e) => s + e.faltante, 0) * 100) / 100;
      if (faltanteActual !== faltanteEsperado) {
        throw new Error(
          "El faltante del pedido cambió: ahora es " +
            faltanteActual +
            " unidades y se mostraron " +
            faltanteEsperado +
            ". Vuelve a buscar el pedido y revisa antes de cerrar.",
        );
      }

      const ahora = _ahoraISO();
      const hoy = _fechaHoyBogota();

      // sincronizado_sheets = 1: la hoja vieja "Justificaciones" no recibe
      // nada; el dato llega a Sheets por "Seguimiento paquetes".
      const statements = conFaltante.map((e) =>
        env.DB.prepare(
          "INSERT INTO justificaciones (fecha, supernumerario, pedido, ean, faltante, motivo, " +
            "creado_en, sincronizado_sheets, sincronizado_en) VALUES (?, ?, ?, ?, " +
            "(SELECT CASE WHEN (v.unidades_totales - v.unidades_procesadas - v.codigos_sobrantes - " +
            "(SELECT COALESCE(SUM(j.faltante), 0) FROM justificaciones j " +
            "WHERE j.pedido = v.numero_pedido AND j.ean = v.ean_producto)) = ? THEN ? END " +
            "FROM validacion_eanes v WHERE v.numero_pedido = ? AND v.ean_producto = ? AND v.sin_limite = 0), " +
            "?, ?, 1, ?)",
        ).bind(
          hoy,
          justificadoPor,
          pedido,
          e.ean,
          e.faltante,
          e.faltante,
          pedido,
          e.ean,
          motivo,
          ahora,
          ahora,
        ),
      );

      // Un solo UPDATE para todo el pedido, después de los INSERT: cierra
      // cada EAN cuyo faltante quedó en 0 (incluye los que ya estaban en 0
      // sin marcar Completado).
      statements.push(
        env.DB.prepare(
          "UPDATE validacion_eanes SET estado = 'Completado', actualizado_en = ? " +
            "WHERE numero_pedido = ? AND sin_limite = 0 AND COALESCE(estado, '') <> 'Completado' " +
            "AND (unidades_totales - unidades_procesadas - codigos_sobrantes - " +
            "(SELECT COALESCE(SUM(j.faltante), 0) FROM justificaciones j " +
            "WHERE j.pedido = validacion_eanes.numero_pedido " +
            "AND j.ean = validacion_eanes.ean_producto)) <= 0",
        ).bind(ahora, pedido),
      );

      try {
        await env.DB.batch(statements);
      } catch (errBatch) {
        if (String(errBatch.message || "").includes("NOT NULL")) {
          throw new Error(
            "El pedido cambió justo antes de confirmar (alguien registró unidades). No se cerró nada. Vuelve a buscar el pedido y revisa el faltante.",
          );
        }
        throw errBatch;
      }

      // De aquí en adelante D1 ya quedó bien: nada debe fallarle al usuario.
      let pedidoCompleto = true;
      try {
        pedidoCompleto = await _sincronizarEstadoPedido(env, pedido);
        await _actualizarSeguimientoPedido(env, pedido, pedidoCompleto);
        ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));
      } catch (errSeguimiento) {
        // No relanzamos: el cron de seguimiento recoge la fila.
      }

      const respuestaFinal = {
        success: true,
        pedido,
        unidadesJustificadas: faltanteActual,
        eanesCerrados: conFaltante.length,
        pedidoCompleto,
      };

      try {
        await _confirmarIdempotencia(env, huella, respuestaFinal);
      } catch (errPostCommit) {
        // No relanzamos: la justificación ya quedó en D1.
      }

      return respuestaFinal;
    } catch (err) {
      await _liberarIdempotencia(env, huella);
      throw err;
    }
  },

  async editarRegistro(payload, env, ctx, ip, sesion) {
    const id = Number(payload.id);
    if (!Number.isInteger(id) || id <= 0)
      throw new Error("Falta el ID del registro a editar.");

    const motivo = String(payload.motivo || "").trim();
    if (!motivo) throw new Error("Debes indicar el motivo de la edición.");

    const editadoPor = _nombreAutor(sesion, payload.editadoPor);
    if (!editadoPor) throw new Error("Falta el nombre de quien edita.");

    const actual = await env.DB.prepare(
      "SELECT numero_pedido, ean, cedula_operario, fecha, hora_inicio, hora_final, " +
        "unidades_procesadas_operario, coordinador, supernumerario " +
        "FROM registros WHERE id = ? AND anulado = 0",
    )
      .bind(id)
      .first();
    if (!actual)
      throw new Error(
        "El registro no existe o ya fue anulado. Actualiza la lista e intenta de nuevo.",
      );

    const pedidoOrigen = actual.numero_pedido;
    const eanOrigen = actual.ean;

    // Pedido y EAN DESTINO: si el payload no los trae, se conserva el par
    // actual. El EAN se canoniza contra Validación, así que el preámbulo
    // UPC-A del escáner no abre un par distinto. Con la regla de
    // _resolverEanRegistro: sin EAN y en otro pedido, va a su única fila; en
    // un pedido por etapas sale del proceso (cambiar el proceso puede mover el
    // registro de etapa).
    const pedido = payload.pedido
      ? await _resolverPedido(env, payload.pedido)
      : pedidoOrigen;
    if (!pedido) throw new Error("Falta el número de pedido.");
    const { validacion: validacionDestino } = await _resolverEanRegistro(
      env,
      pedido,
      {
        ean:
          String(payload.ean || "").trim() ||
          (pedido === pedidoOrigen ? eanOrigen : ""),
        proceso: payload.proceso,
      },
    );
    const ean = validacionDestino.ean_producto;
    const seMueve = pedido !== pedidoOrigen || ean !== eanOrigen;
    // Cliente, sublínea, evento y clasificación se derivan del pedido/EAN:
    // si el registro se mueve, tienen que moverse con él.
    const datosPedido = await _obtenerDatosPedido(
      env,
      pedido,
      validacionDestino.sublinea,
    );

    // Los que el registro ya tiene se aceptan aunque ya no estén en la lista.
    const { coordinador, supernumerario } =
      await _validarSupervisorYSupernumerario(
        env,
        String(payload.coordinador || "").trim(),
        String(payload.supernumerario || "").trim(),
        {
          coordinador: actual.coordinador,
          supernumerario: actual.supernumerario,
        },
      );

    const procesoValidado = await _obtenerProcesoValidado(
      env,
      payload.proceso,
      pedido,
    );
    const tasaEstandar = procesoValidado.unidadesHora;

    const horaInicio = String(payload.horaInicio || "").trim();
    const horaFin = String(payload.horaFin || "").trim();
    const suplementoMin = Number(payload.suplementoMin) || 0;
    // Sin tope de duración: la edición es la vía correctiva y debe poder tocar
    // cualquier registro, incluidos los bloques largos que genera la cadena.
    // Con el turno del operario: si cruza la medianoche, 22:00–02:00 vale.
    const { duracionBrutaMin, duracionRealMin } = _calcularDuracionValidada(
      horaInicio,
      horaFin,
      suplementoMin,
      { turno: await _turnoOperario(env, actual.cedula_operario) },
    );
    const durHoras = Math.round((duracionRealMin / 60) * 100) / 100;

    const unidadesNuevas = Number(payload.unidadesProcesadas);
    if (!Number.isFinite(unidadesNuevas) || unidadesNuevas < 0)
      throw new Error("Unidades procesadas inválidas.");
    // Decimal solo si no cambió: las filas de un lote repartido (100 / 3)
    // traen decimales legítimos y deben poder editarse en lo demás.
    if (
      !Number.isInteger(unidadesNuevas) &&
      unidadesNuevas !== Number(actual.unidades_procesadas_operario)
    )
      throw new Error(MSG_UNIDADES_ENTERAS);
    const codigosSobrantesNuevos = _validarCodigosSobrantes(
      payload.codigosSobrantes,
    );

    const observaciones = String(payload.observaciones || "").trim();

    const fecha = String(payload.fecha || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha))
      throw new Error("La fecha del registro no tiene un formato válido.");
    if (fecha > _fechaHoyBogota())
      throw new Error("La fecha del registro no puede ser posterior a hoy.");

    const disponible = await env.DB.prepare(
      "SELECT v.unidades_totales AS totales, v.sin_limite AS sinLimite, " +
        "(SELECT COALESCE(SUM(r.unidades_procesadas_operario + r.codigos_sobrantes), 0) " +
        "FROM registros r WHERE r.numero_pedido = v.numero_pedido AND r.ean = v.ean_producto " +
        "AND r.anulado = 0 AND r.id != ?) AS ocupadoOtras, " +
        "(SELECT COALESCE(SUM(faltante), 0) FROM justificaciones " +
        "WHERE pedido = v.numero_pedido AND ean = v.ean_producto) AS justificado " +
        "FROM validacion_eanes v WHERE v.numero_pedido = ? AND v.ean_producto = ?",
    )
      .bind(id, pedido, ean)
      .first();

    const restante =
      disponible.totales - disponible.ocupadoOtras - disponible.justificado;
    if (
      !disponible.sinLimite &&
      unidadesNuevas + codigosSobrantesNuevos > restante
    ) {
      throw new Error(
        "La cantidad ingresada (" +
          unidadesNuevas +
          (codigosSobrantesNuevos > 0
            ? " unidades + " + codigosSobrantesNuevos + " códigos sobrantes"
            : " unidades") +
          ") supera lo disponible " +
          (seMueve
            ? "del EAN destino " + ean + " del pedido " + pedido
            : "del pedido") +
          " (" +
          restante +
          " de " +
          disponible.totales +
          " totales, contando las demás filas y lo justificado). Verifica antes de continuar.",
      );
    }

    const { unidadesHoraReal, eficiencia } = _calcularMetricasProduccion(
      unidadesNuevas,
      tasaEstandar,
      durHoras,
    );

    // Cascada de horas encadenadas: se calcula ANTES de escribir. Si el cambio
    // choca con un registro posterior del operario, no se guarda nada.
    const planCadena = await _planCascadaRegistro(env, {
      id,
      cedula: actual.cedula_operario,
      antes: {
        fecha: actual.fecha,
        hora_inicio: actual.hora_inicio,
        hora_final: actual.hora_final,
      },
      despues: { fecha, hora_inicio: horaInicio, hora_final: horaFin },
    });
    if (planCadena.conflicto) throw new Error(planCadena.conflicto);

    const ahora = _ahoraISO();
    const resultado = await env.DB.prepare(
      "UPDATE registros SET fecha = ?, coordinador = ?, supernumerario = ?, proceso = ?, " +
        "numero_pedido = ?, ean = ?, cliente = ?, sublinea = ?, evento = ?, " +
        "clasificacion_proceso = ?, " +
        "unidades_hora_estandar = ?, hora_inicio = ?, hora_final = ?, suplemento = ?, " +
        "observacion = ?, duracion_bruta_min = ?, tiempo_total = ?, " +
        "unidades_procesadas_operario = ?, codigos_sobrantes = ?, unidades_hora_real = ?, " +
        "eficiencia = ?, editado_por = ?, editado_en = ?, motivo_edicion = ?, " +
        "anulado_sincronizado_sheets = 0, " +
        // El CASE compara contra la hora_inicio ANTERIOR: en SQLite el lado
        // derecho de un SET se evalúa sobre la fila original. Si el editor
        // cambió la hora de inicio, la fila deja de ser automática.
        "hora_inicio_auto = CASE WHEN hora_inicio = ? THEN hora_inicio_auto ELSE 0 END " +
        "WHERE id = ? AND anulado = 0",
    )
      .bind(
        fecha,
        coordinador,
        supernumerario,
        procesoValidado.nombre,
        pedido,
        ean,
        datosPedido.cliente,
        validacionDestino.sublinea,
        datosPedido.evento,
        datosPedido.clasificacionProceso,
        tasaEstandar,
        horaInicio,
        horaFin,
        suplementoMin,
        observaciones,
        duracionBrutaMin,
        durHoras,
        unidadesNuevas,
        codigosSobrantesNuevos,
        unidadesHoraReal,
        eficiencia,
        editadoPor,
        ahora,
        motivo,
        horaInicio,
        id,
      )
      .run();

    if (resultado.meta.changes === 0) {
      throw new Error(
        "El registro fue anulado justo antes de guardar los cambios. Actualiza la lista e intenta de nuevo.",
      );
    }

    // Antes de los recálculos: así Seguimiento del pedido propio ya toma la
    // eficiencia ajustada de los posteriores.
    const cadenaAplicada = await _aplicarCascadaSinFallar(env, planCadena.cambios);

    // Mover unidades = recalcular LOS DOS pares desde la fuente, nunca llevar
    // un delta a mano: el destino las recibe y el origen las suelta.
    await _recalcularContadorValidacion(env, pedido, ean);
    if (seMueve) {
      await _recalcularContadorValidacion(env, pedidoOrigen, eanOrigen);
    }
    const pedidoCompleto = await _sincronizarEstadoPedido(env, pedido);
    await _actualizarSeguimientoPedido(env, pedido, pedidoCompleto);
    // Mover un registro toca DOS pedidos: el destino puede quedar cerrado y el
    // origen puede reabrirse. Cada uno necesita su propia fila actualizada.
    if (pedidoOrigen !== pedido) {
      const origenCompleto = await _sincronizarEstadoPedido(env, pedidoOrigen);
      await _actualizarSeguimientoPedido(env, pedidoOrigen, origenCompleto);
      ctx.waitUntil(_pushSeguimientoYMarcar(env, pedidoOrigen));
    }

    ctx.waitUntil(_pushFilaRegistroYMarcar(env, id));
    ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));

    const cadenaAjustada = await _trasCascada(env, ctx, cadenaAplicada, [
      pedido,
      pedidoOrigen,
    ]);

    return {
      success: true,
      id,
      pedido,
      ean,
      movido: seMueve,
      pedidoCompleto,
      cadenaAjustada,
    };
  },

  async anularRegistro(payload, env, ctx, ip, sesion) {
    const id = Number(payload.id);
    if (!Number.isInteger(id) || id <= 0)
      throw new Error("Falta el ID del registro a anular.");

    const motivo = String(payload.motivo || "").trim();
    if (!motivo) throw new Error("Debes indicar el motivo de la anulación.");

    const anuladoPor = _nombreAutor(sesion, payload.anuladoPor);
    if (!anuladoPor) throw new Error("Falta el nombre de quien anula.");

    const actual = await env.DB.prepare(
      "SELECT numero_pedido, ean, cedula_operario, fecha, hora_inicio, hora_final " +
        "FROM registros WHERE id = ? AND anulado = 0",
    )
      .bind(id)
      .first();
    if (!actual)
      throw new Error(
        "El registro no existe o ya estaba anulado. Actualiza la lista e intenta de nuevo.",
      );

    const pedido = actual.numero_pedido;
    const ean = actual.ean;
    const ahora = _ahoraISO();

    // Al salir de la cadena, el siguiente hereda el fin del anterior (o el turno).
    const planCadena = await _planCascadaRegistro(env, {
      id,
      cedula: actual.cedula_operario,
      antes: {
        fecha: actual.fecha,
        hora_inicio: actual.hora_inicio,
        hora_final: actual.hora_final,
      },
      despues: null,
    });
    if (planCadena.conflicto) throw new Error(planCadena.conflicto);

    const resultado = await env.DB.prepare(
      "UPDATE registros SET anulado = 1, anulado_por = ?, anulado_en = ?, " +
        "motivo_anulacion = ?, anulado_sincronizado_sheets = 0 WHERE id = ? AND anulado = 0",
    )
      .bind(anuladoPor, ahora, motivo, id)
      .run();

    if (resultado.meta.changes === 0) {
      throw new Error(
        "El registro fue anulado por otro proceso justo antes. Actualiza la lista e intenta de nuevo.",
      );
    }

    const cadenaAplicada = await _aplicarCascadaSinFallar(env, planCadena.cambios);

    await _recalcularContadorValidacion(env, pedido, ean);
    const pedidoCompleto = await _sincronizarEstadoPedido(env, pedido);
    // Si la anulación reabrió el pedido, esto deja la fila como no vigente y
    // el push la borra de la hoja.
    await _actualizarSeguimientoPedido(env, pedido, pedidoCompleto);

    ctx.waitUntil(_pushFilaRegistroYMarcar(env, id));
    ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));

    const cadenaAjustada = await _trasCascada(env, ctx, cadenaAplicada, [pedido]);

    return { success: true, id, pedidoCompleto, cadenaAjustada };
  },

  async reactivarRegistro(payload, env, ctx, ip, sesion) {
    const id = Number(payload.id);
    if (!Number.isInteger(id) || id <= 0)
      throw new Error("Falta el ID del registro a reactivar.");

    const motivo = String(payload.motivo || "").trim();
    if (!motivo) throw new Error("Debes indicar el motivo de la reactivación.");

    const reactivadoPor = _nombreAutor(sesion, payload.reactivadoPor);
    if (!reactivadoPor) throw new Error("Falta el nombre de quien reactiva.");

    const actual = await env.DB.prepare(
      "SELECT numero_pedido, ean, unidades_procesadas_operario, codigos_sobrantes, " +
        "cedula_operario, fecha, hora_inicio, hora_final " +
        "FROM registros WHERE id = ? AND anulado = 1",
    )
      .bind(id)
      .first();
    if (!actual)
      throw new Error(
        "El registro no existe o no está anulado. Actualiza la lista e intenta de nuevo.",
      );

    const pedido = actual.numero_pedido;
    const ean = actual.ean;

    const disponible = await env.DB.prepare(
      "SELECT v.unidades_totales AS totales, v.sin_limite AS sinLimite, " +
        "(SELECT COALESCE(SUM(r.unidades_procesadas_operario + r.codigos_sobrantes), 0) " +
        "FROM registros r WHERE r.numero_pedido = v.numero_pedido AND r.ean = v.ean_producto " +
        "AND r.anulado = 0) AS ocupadoActivos, " +
        "(SELECT COALESCE(SUM(faltante), 0) FROM justificaciones " +
        "WHERE pedido = v.numero_pedido AND ean = v.ean_producto) AS justificado " +
        "FROM validacion_eanes v WHERE v.numero_pedido = ? AND v.ean_producto = ?",
    )
      .bind(pedido, ean)
      .first();

    const restante =
      disponible.totales - disponible.ocupadoActivos - disponible.justificado;
    const ocupaEstaFila =
      actual.unidades_procesadas_operario + actual.codigos_sobrantes;
    if (!disponible.sinLimite && ocupaEstaFila > restante) {
      throw new Error(
        "No se puede reactivar: este registro ocupa " +
          ocupaEstaFila +
          " unidades y el pedido solo tiene " +
          restante +
          " disponibles ahora mismo (contando lo ya activo y lo justificado). " +
          "Edita las unidades antes de reactivarlo, o revisa el pedido.",
      );
    }

    const ahora = _ahoraISO();
    // Al volver a la cadena, puede chocar con un registro que ocupó su franja
    // mientras estaba anulado: en ese caso no se reactiva.
    const planCadena = await _planCascadaRegistro(env, {
      id,
      cedula: actual.cedula_operario,
      antes: null,
      despues: {
        fecha: actual.fecha,
        hora_inicio: actual.hora_inicio,
        hora_final: actual.hora_final,
      },
    });
    if (planCadena.conflicto) throw new Error(planCadena.conflicto);

    const resultado = await env.DB.prepare(
      "UPDATE registros SET anulado = 0, editado_por = ?, editado_en = ?, " +
        "motivo_edicion = ?, anulado_sincronizado_sheets = 0 WHERE id = ? AND anulado = 1",
    )
      .bind(reactivadoPor, ahora, motivo, id)
      .run();

    if (resultado.meta.changes === 0) {
      throw new Error(
        "El registro fue modificado por otro proceso justo antes. Actualiza la lista e intenta de nuevo.",
      );
    }

    const cadenaAplicada = await _aplicarCascadaSinFallar(env, planCadena.cambios);

    await _recalcularContadorValidacion(env, pedido, ean);
    const pedidoCompleto = await _sincronizarEstadoPedido(env, pedido);
    await _actualizarSeguimientoPedido(env, pedido, pedidoCompleto);

    ctx.waitUntil(_pushFilaRegistroYMarcar(env, id));
    ctx.waitUntil(_pushSeguimientoYMarcar(env, pedido));

    const cadenaAjustada = await _trasCascada(env, ctx, cadenaAplicada, [pedido]);

    return { success: true, id, pedidoCompleto, cadenaAjustada };
  },

  async eliminarRegistro(payload, env, ctx) {
    const id = Number(payload.id);
    if (!Number.isInteger(id) || id <= 0)
      throw new Error("Falta el ID del registro a eliminar.");

    const actual = await env.DB.prepare(
      "SELECT numero_pedido, ean, lote_id FROM registros WHERE id = ? AND anulado = 1",
    )
      .bind(id)
      .first();
    if (!actual)
      throw new Error(
        "El registro no existe o no está anulado. Solo se pueden eliminar registros ya anulados.",
      );

    const resultado = await env.DB.prepare(
      "DELETE FROM registros WHERE id = ? AND anulado = 1",
    )
      .bind(id)
      .run();

    if (resultado.meta.changes === 0) {
      throw new Error(
        "El registro fue modificado por otro proceso justo antes. Actualiza la lista e intenta de nuevo.",
      );
    }

    // Borrar una fila anulada no cambia unidades_procesadas/codigos_sobrantes
    // (ya estaba excluida de esa suma), pero sí hace falta recalcular para
    // refrescar "operarios" y el estado — sobre todo en filas anuladas antes
    // de que este recálculo existiera, que quedaron con datos obsoletos.
    await _recalcularContadorValidacion(env, actual.numero_pedido, actual.ean);

    // Se encola ANTES de disparar el push y de forma síncrona: si el push
    // falla, o el Worker muere, la fila queda registrada y la reconciliación
    // de 10 min la recoge. Va después del DELETE a propósito — encolar antes
    // dejaría una orden de borrado viva si el DELETE no llegara a aplicarse.
    await env.DB.prepare(
      "INSERT INTO eliminaciones_pendientes (id_registro, lote_id, creado_en) " +
        "VALUES (?, ?, ?) ON CONFLICT(id_registro) DO UPDATE SET " +
        "lote_id = excluded.lote_id, creado_en = excluded.creado_en, " +
        "intentos = 0, ultimo_error = NULL",
    )
      .bind(id, actual.lote_id || "", _ahoraISO())
      .run();

    ctx.waitUntil(_eliminarFilaRegistroSheets(env, id, actual.lote_id));

    return { success: true, id };
  },
};
