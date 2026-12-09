import { auth } from "../firebase/auth";

// Chama o servidor do Hub com a sessão de quem está logado.
export async function chamarHub(action, extra = {}) {
  const token = await auth.currentUser?.getIdToken();
  const resp = await fetch("/api/whatsapp-webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ action, ...extra }),
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(data?.error || "Falha na requisição (" + resp.status + ")");
  return data;
}
