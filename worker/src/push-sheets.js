// Push best-effort D1 → Sheets. Si falla (red, Apps Script caído, etc.), no
// interrumpe la respuesta al usuario — la reconciliación periódica (paso 7b)
// cubre cualquier fila que quede con sincronizado_sheets = 0.

import { _fechaHoraBogota } from "./d1-negocio.js";

export async function _pushRegistrosYMarcar(env, ids, filas) {
  if (!ids || ids.length === 0) return;
  try {
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_pushRegistros",
        token: env.APPS_SCRIPT_TOKEN,
        datos: { filas },
      }),
    });
    const body = await res.json();
    if (!body.success) return;

    const placeholders = ids.map(() => "?").join(",");
    await env.DB.prepare(
      "UPDATE registros SET sincronizado_sheets = 1, sincronizado_en = ? WHERE id IN (" +
        placeholders +
        ")",
    )
      .bind(new Date().toISOString(), ...ids)
      .run();
  } catch (err) {
    // best-effort: se queda con sincronizado_sheets = 0, la reconciliación lo recoge después.
  }
}

// Relee la fila completa y fresca de D1 (ya con los cambios de editar/anular/
// reactivar aplicados), calcula "Última acción" según el estado actual, y
// sobreescribe la fila entera en Sheets.
export async function _pushFilaRegistroYMarcar(env, idRegistro) {
  try {
    const fila = await env.DB.prepare(
      "SELECT id, lote_id, fecha, coordinador, cedula_operario, operario, supernumerario, " +
        "cliente, proceso, unidades_hora_estandar, sublinea, evento, numero_pedido, ean, " +
        "unidades_totales_procesadas, hora_inicio, hora_final, suplemento, observacion, " +
        "duracion_bruta_min, clasificacion_proceso, tiempo_total, unidades_procesadas_operario, " +
        "unidades_hora_real, eficiencia, anulado, anulado_por, anulado_en, motivo_anulacion, " +
        "editado_por, editado_en, motivo_edicion FROM registros WHERE id = ?",
    )
      .bind(idRegistro)
      .first();
    if (!fila) return; // se borró justo antes de que este push corriera

    const ultimaAccion =
      fila.anulado === 1
        ? "ANULADO — " +
          fila.anulado_por +
          " — " +
          fila.motivo_anulacion +
          " — " +
          _fechaHoraBogota(fila.anulado_en)
        : fila.editado_por
          ? "EDITADO — " +
            fila.editado_por +
            " — " +
            fila.motivo_edicion +
            " — " +
            _fechaHoraBogota(fila.editado_en)
          : "";

    const valores = [
      fila.lote_id,
      fila.fecha,
      fila.coordinador,
      fila.cedula_operario,
      fila.operario,
      fila.supernumerario,
      fila.cliente,
      fila.proceso,
      fila.unidades_hora_estandar,
      fila.sublinea,
      fila.evento,
      fila.numero_pedido,
      fila.ean,
      fila.unidades_totales_procesadas,
      fila.hora_inicio,
      fila.hora_final,
      fila.suplemento,
      fila.observacion,
      fila.duracion_bruta_min,
      fila.clasificacion_proceso,
      fila.tiempo_total,
      fila.unidades_procesadas_operario,
      fila.unidades_hora_real,
      fila.eficiencia,
      fila.id,
      ultimaAccion,
    ];

    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_actualizarFilaRegistro",
        token: env.APPS_SCRIPT_TOKEN,
        datos: { idRegistro, valores },
      }),
    });
    const body = await res.json();
    if (!body.success) return;

    await env.DB.prepare(
      "UPDATE registros SET anulado_sincronizado_sheets = 1 WHERE id = ?",
    )
      .bind(idRegistro)
      .run();
  } catch (err) {
    // best-effort: se queda con anulado_sincronizado_sheets = 0, la reconciliación lo recoge después.
  }
}

// Ya no es best-effort ciego: eliminarRegistro deja la fila en
// eliminaciones_pendientes antes de llamar aquí. Esta función la saca de la
// cola solo si la hoja confirmó el borrado; si no, deja el motivo escrito
// para que la reconciliación reintente y el fallo sea visible en D1.
export async function _eliminarFilaRegistroSheets(env, idRegistro, loteId) {
  let motivo = "";
  try {
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_eliminarFilaRegistro",
        token: env.APPS_SCRIPT_TOKEN,
        datos: { idRegistro, loteId },
      }),
    });
    const body = await res.json();

    // "ID D1 no encontrado" = la fila ya no está en la hoja (purga previa, o
    // un borrado anterior que sí funcionó): el objetivo ya se cumplió.
    if (body.success || body.message === "ID D1 no encontrado en la hoja.") {
      await env.DB.prepare(
        "DELETE FROM eliminaciones_pendientes WHERE id_registro = ?",
      )
        .bind(idRegistro)
        .run();
      return;
    }
    motivo = String(body.message || "respuesta sin success");
  } catch (err) {
    motivo = "push: " + (err && err.message ? err.message : String(err));
  }

  try {
    await env.DB.prepare(
      "UPDATE eliminaciones_pendientes SET intentos = intentos + 1, " +
        "ultimo_error = ? WHERE id_registro = ?",
    )
      .bind(motivo.slice(0, 300), idRegistro)
      .run();
  } catch (err) {
    // La fila ya quedó encolada por eliminarRegistro; guardar el motivo es
    // deseable pero no crítico — la reconciliación la recoge igual.
  }
}

// Relee la fila fresca de D1 y la manda a la hoja. El estado manda: vigente = 1
// escribe, vigente = 0 borra. La marca de sincronizado va condicionada a
// actualizado_en, así que si el pedido cambió entre el SELECT y el UPDATE la
// bandera se queda en 0 y la reconciliación de 10 min lo recoge.
export async function _pushSeguimientoYMarcar(env, pedido) {
  try {
    const f = await env.DB.prepare(
      "SELECT fecha, sublinea_cliente, unds_procesadas, unds_pendientes, eficiencia, " +
        "supernumerarios, supervisores, estado, justificacion, vigente, actualizado_en " +
        "FROM seguimiento_paquetes WHERE numero_pedido = ?",
    )
      .bind(pedido)
      .first();
    if (!f) return;

    // El orden debe coincidir con HEADERS_SEGUIMIENTO_PAQUETES de code.js.
    const fila = [
      f.fecha || "", // ISO; code.js lo pasa a dd/mm/aaaa
      f.sublinea_cliente || "",
      pedido,
      f.unds_procesadas,
      f.unds_pendientes === null ? "" : f.unds_pendientes,
      f.eficiencia === null ? "" : f.eficiencia,
      f.supernumerarios || "",
      f.supervisores || "",
      f.estado,
      f.justificacion || "",
    ];

    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_pushSeguimientoPaquete",
        token: env.APPS_SCRIPT_TOKEN,
        datos: { fila, vigente: f.vigente === 1 },
      }),
    });
    const body = await res.json();
    if (!body.success) return;

    await env.DB.prepare(
      "UPDATE seguimiento_paquetes SET sincronizado_sheets = 1 " +
        "WHERE numero_pedido = ? AND actualizado_en = ?",
    )
      .bind(pedido, f.actualizado_en)
      .run();
  } catch (err) {
    // best-effort: se queda con sincronizado_sheets = 0.
  }
}

// ---------------- Paros y permisos (pendiente 19) ----------------
// En D1 los paros viven en su propia tabla, pero en la hoja "Registros" van
// como una fila más, con las mismas 26 columnas, para que Control_Horas,
// Horas, Horas 2 y Validacion Horas sigan sumando el día completo de cada
// operario. Sin unidades ni eficiencia: las hojas de eficiencia filtran por
// "%" y no los cuentan. "ID D1" lleva una P delante (P15) para no chocar con
// los ids de registros; por eso Apps Script compara "ID D1" como texto.
// La misma fila la arma _filaParo en SyncD1AHojas.js: si cambia una, cambia
// la otra.

export function _idSheetsParo(idParo) {
  return "P" + idParo;
}

function _loteSheetsParo(idParo) {
  return "paro-" + idParo;
}

// Coordinador y supernumerario: los del último registro de trabajo del
// operario, primero los del mismo día. Validacion Horas los busca por
// operario en las filas de la hoja, y una fila con esos campos vacíos le
// ganaría a la buena.
export async function _filaParoSheets(env, idParo) {
  const p = await env.DB.prepare(
    "SELECT p.id, p.fecha, p.cedula_operario, p.operario, p.tipo, p.hora_inicio, " +
      "p.hora_final, p.duracion_min, p.observacion, p.origen, p.registrado_por, " +
      "m.nombre AS motivo, " +
      "(SELECT r.coordinador FROM registros r WHERE r.cedula_operario = p.cedula_operario " +
      "AND r.anulado = 0 ORDER BY (r.fecha = p.fecha) DESC, r.fecha DESC, r.id DESC LIMIT 1) AS coordinador, " +
      "(SELECT r.supernumerario FROM registros r WHERE r.cedula_operario = p.cedula_operario " +
      "AND r.anulado = 0 ORDER BY (r.fecha = p.fecha) DESC, r.fecha DESC, r.id DESC LIMIT 1) AS supernumerario " +
      "FROM paros p JOIN motivos_paro m ON m.id = p.motivo_id WHERE p.id = ?",
  )
    .bind(idParo)
    .first();
  if (!p) return null;

  const observacion = [
    String(p.observacion || "").trim(),
    p.origen === "administrativo" ? "Registrado por " + p.registrado_por : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const minutos = Number(p.duracion_min) || 0;

  // El orden debe coincidir con HEADERS_REGISTROS de code.js.
  return [
    _loteSheetsParo(p.id), // Lote ID
    p.fecha, // Fecha
    p.coordinador || "", // Coordinador
    p.cedula_operario, // Cedula operario
    p.operario, // Operario
    p.supernumerario || "", // Supernumerario
    "Paros y permisos", // Cliente
    // "Paros por: Baño" / "Permiso: Incapacidad": se entiende solo, sin mirar
    // la columna Numero pedido.
    (p.tipo === "permiso" ? "Permiso: " : "Paros por: ") + p.motivo, // Proceso
    0, // Unidades hora estandar
    "Ninguna", // Sublinea
    "Ninguna", // Evento
    p.tipo === "permiso" ? "Permiso" : "Paro", // Numero pedido
    "", // EAN
    0, // Unidades totales procesadas
    p.hora_inicio, // Hora inicio
    p.hora_final, // Hora final
    0, // Suplemento
    observacion, // Observación
    minutos, // Total tiempo (minutos)
    "Procesos Internos", // Clasificacion proceso
    Math.round((minutos / 60) * 100) / 100, // Tiempo total (horas)
    0, // Unidades procesadas operario
    0, // Unidades hora real
    null, // Eficiencia (vacía)
    _idSheetsParo(p.id), // ID D1
    "", // Última acción
  ];
}

// Paro nuevo → fila nueva en "Registros". Si falla, queda con
// sincronizado_sheets = 0 y la reconciliación lo recoge. Solo marca
// sincronizado: si la cascada cambió las horas entre medias, actualizar_sheets
// sigue en 1 y la fila se reescribe aparte (_pushRegistros no reescribe una
// fila que ya existe en la hoja).
export async function _pushParoNuevoYMarcar(env, idParo) {
  try {
    const fila = await _filaParoSheets(env, idParo);
    if (!fila) return; // se eliminó antes de que este push corriera
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_pushRegistros",
        token: env.APPS_SCRIPT_TOKEN,
        datos: { filas: [fila] },
      }),
    });
    const body = await res.json();
    if (!body.success) return;
    await env.DB.prepare("UPDATE paros SET sincronizado_sheets = 1 WHERE id = ?")
      .bind(idParo)
      .run();
  } catch (err) {
    // best-effort: la reconciliación lo recoge.
  }
}

// Paro cuyas horas cambió la cascada → se reescribe su fila. La marca se
// limpia solo si la hoja quedó con estas horas: con éxito, o con "no
// encontrado" en un paro que ya se había escrito (la purga de la hoja lo
// sacó). Si todavía no se había escrito, la marca queda y la reconciliación
// reescribe la fila después del primer push.
export async function _pushParoActualizadoYMarcar(env, idParo) {
  try {
    const fila = await _filaParoSheets(env, idParo);
    if (!fila) return;
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_actualizarFilaRegistro",
        token: env.APPS_SCRIPT_TOKEN,
        datos: { idRegistro: _idSheetsParo(idParo), valores: fila },
      }),
    });
    const body = await res.json();
    const noEsta = body.message === "ID D1 no encontrado en la hoja.";
    if (!body.success && !noEsta) return;
    await env.DB.prepare(
      "UPDATE paros SET actualizar_sheets = 0 " +
        "WHERE id = ? AND hora_inicio = ? AND hora_final = ?" +
        (noEsta ? " AND sincronizado_sheets = 1" : ""),
    )
      .bind(idParo, fila[14], fila[15])
      .run();
  } catch (err) {
    // best-effort: queda con actualizar_sheets = 1.
  }
}

// Igual que _eliminarFilaRegistroSheets: eliminarParo ya dejó el paro en
// paros_eliminar_sheets, y solo sale de la cola si la hoja confirmó.
export async function _eliminarFilaParoSheets(env, idParo) {
  let motivo = "";
  try {
    const res = await fetch(env.APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "_eliminarFilaRegistro",
        token: env.APPS_SCRIPT_TOKEN,
        datos: {
          idRegistro: _idSheetsParo(idParo),
          loteId: _loteSheetsParo(idParo),
        },
      }),
    });
    const body = await res.json();
    if (body.success || body.message === "ID D1 no encontrado en la hoja.") {
      await env.DB.prepare("DELETE FROM paros_eliminar_sheets WHERE id_paro = ?")
        .bind(idParo)
        .run();
      return;
    }
    motivo = String(body.message || "respuesta sin success");
  } catch (err) {
    motivo = "push: " + (err && err.message ? err.message : String(err));
  }
  try {
    await env.DB.prepare(
      "UPDATE paros_eliminar_sheets SET intentos = intentos + 1, ultimo_error = ? " +
        "WHERE id_paro = ?",
    )
      .bind(motivo.slice(0, 300), idParo)
      .run();
  } catch (err) {
    // La cola ya tiene el paro; la reconciliación lo reintenta.
  }
}
