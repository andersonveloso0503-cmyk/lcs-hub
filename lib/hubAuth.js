// Login do LCS Hub conferido no servidor.
// A senha fica só na variável HUB_SENHA da Vercel (nunca com prefixo VITE_).
// Senha certa → token do Firebase com a marca "hub", que o navegador usa nas
// chamadas ao servidor e, depois, nas regras do Firestore.
//
// Não usa "firebase-admin/auth": ele depende de um pacote que não carrega nas
// funções da Vercel (ERR_REQUIRE_ESM) e derrubaria o webhook inteiro.
import { createHash, createSign, timingSafeEqual } from "node:crypto";
import { OAuth2Client } from "google-auth-library";

const PROJETO = "lcscrm";
const AUDIENCIA_LOGIN =
  "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
const URL_CERTIFICADOS =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

const TAMANHO_MINIMO_SENHA = 12;
const ESPERA_SENHA_ERRADA_MS = 1500;

const resumo = (texto) => createHash("sha256").update(String(texto)).digest();

// A Vercel pode guardar a chave com "\\n" literal ou com aspas em volta.
function chavePrivada() {
  return (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n").trim().replace(/^"|"$/g, "").trim();
}

function criarTokenDeLogin() {
  const conta = (process.env.FIREBASE_CLIENT_EMAIL || "").trim();
  const agora = Math.floor(Date.now() / 1000);
  const parte = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const conteudo = [
    parte({ alg: "RS256", typ: "JWT" }),
    parte({ iss: conta, sub: conta, aud: AUDIENCIA_LOGIN, iat: agora, exp: agora + 300, uid: "lcs-hub", claims: { hub: true } }),
  ].join(".");
  return `${conteudo}.${createSign("RSA-SHA256").update(conteudo).sign(chavePrivada(), "base64url")}`;
}

// Certificados públicos do Google, guardados pelo tempo que ele indicar.
let certificados = null;
let certificadosValemAte = 0;
async function buscarCertificados() {
  if (certificados && Date.now() < certificadosValemAte) return certificados;
  const r = await fetch(URL_CERTIFICADOS);
  if (!r.ok) throw new Error(`Certificados do Google: ${r.status}`);
  certificados = await r.json();
  const segundos = Number(/max-age=(\d+)/.exec(r.headers.get("cache-control") || "")?.[1] || 300);
  certificadosValemAte = Date.now() + segundos * 1000;
  return certificados;
}

export async function usuarioDoHub(req) {
  const token = /^Bearer (.+)$/.exec(req.headers?.authorization || "")?.[1];
  if (!token) return false;
  try {
    // Confere assinatura, validade, projeto e emissor.
    const sessao = await new OAuth2Client().verifySignedJwtWithCertsAsync(
      token,
      await buscarCertificados(),
      PROJETO,
      [`https://securetoken.google.com/${PROJETO}`]
    );
    return sessao.getPayload()?.hub === true;
  } catch (err) {
    console.warn("Sessão do Hub recusada:", String(err.message).slice(0, 80));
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
    return res.status(200).json({ token: criarTokenDeLogin() });
  } catch (err) {
    console.error("Erro ao criar sessão do Hub:", err);
    return res.status(500).json({ error: "Não foi possível criar a sessão." });
  }
}
