// Login do LCS Hub conferido no servidor.
// A senha fica só na variável HUB_SENHA da Vercel (nunca com prefixo VITE_).
// Senha certa → token do Firebase com a marca "hub", que o navegador usa nas
// chamadas ao servidor e, depois, nas regras do Firestore.
import { createHash, timingSafeEqual } from "node:crypto";
import { getAuth } from "firebase-admin/auth";
import { getAdminApp } from "./firebaseAdmin.js";

const TAMANHO_MINIMO_SENHA = 12;
const ESPERA_SENHA_ERRADA_MS = 1500;

const resumo = (texto) => createHash("sha256").update(String(texto)).digest();

export async function usuarioDoHub(req) {
  const token = /^Bearer (.+)$/.exec(req.headers?.authorization || "")?.[1];
  if (!token) return false;
  try {
    return (await getAuth(getAdminApp()).verifyIdToken(token)).hub === true;
  } catch {
    return false;
  }
}

export async function handleHubLogin(req, res) {
  const senhaCerta = process.env.HUB_SENHA || "";
  if (senhaCerta.length < TAMANHO_MINIMO_SENHA) {
    return res.status(503).json({ error: `Configure HUB_SENHA na Vercel com pelo menos ${TAMANHO_MINIMO_SENHA} caracteres.` });
  }
  if (!timingSafeEqual(resumo(req.body?.senha ?? ""), resumo(senhaCerta))) {
    await new Promise((r) => setTimeout(r, ESPERA_SENHA_ERRADA_MS));
    return res.status(401).json({ error: "Senha incorreta. Tente novamente." });
  }
  try {
    const token = await getAuth(getAdminApp()).createCustomToken("lcs-hub", { hub: true });
    return res.status(200).json({ token });
  } catch (err) {
    console.error("Erro ao criar sessão do Hub:", err);
    return res.status(500).json({ error: "Não foi possível criar a sessão." });
  }
}
