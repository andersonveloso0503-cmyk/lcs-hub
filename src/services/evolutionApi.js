// Envio de WhatsApp do painel. Passa pelo servidor do Hub: a chave da
// Evolution API nunca vem pro navegador.
import { chamarHub } from "./hubApi";

/**
 * Normaliza um número de telefone brasileiro para o formato esperado
 * pela Evolution API: DDI + DDD + número, só dígitos.
 */
export function normalizePhone(raw) {
  if (!raw) return "";
  let digits = raw.replace(/\D/g, "");
  // remove zero inicial de DDD se vier tipo 051...
  if (digits.startsWith("0")) digits = digits.slice(1);
  // se não tem código do país, assume Brasil
  if (!digits.startsWith("55")) digits = "55" + digits;
  return digits;
}

// Todas retornam { ok: true, data } ou { ok: false, error }.
async function enviar(action, extra) {
  try {
    return { ok: true, data: await chamarHub(action, extra) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

export async function sendWhatsAppMessage(toPhone, text) {
  const number = normalizePhone(toPhone);
  if (!number || !text) return { ok: false, error: "Número ou texto vazio" };
  return enviar("hub_enviar_texto", { number, text });
}

/** audioBase64: base64 puro, sem o prefixo "data:audio/...;base64,". */
export async function sendWhatsAppAudio(toPhone, audioBase64) {
  const number = normalizePhone(toPhone);
  if (!number || !audioBase64) return { ok: false, error: "Número ou áudio vazio" };
  return enviar("hub_enviar_audio", { number, audio: audioBase64 });
}

/** Status de conexão da instância (útil para diagnóstico). */
export async function getInstanceStatus() {
  return enviar("hub_status");
}
