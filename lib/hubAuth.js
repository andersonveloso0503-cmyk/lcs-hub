// Login do LCS Hub conferido no servidor.
// A senha fica só na variável HUB_SENHA da Vercel (nunca com prefixo VITE_).
// Senha certa → token do Firebase com a marca "hub", que o navegador usa nas
// chamadas ao servidor e, depois, nas regras do Firestore.
//
// Não usa "firebase-admin/auth": ele depende de um pacote que não carrega nas
// funções da Vercel (ERR_REQUIRE_ESM) e derrubaria o webhook inteiro.
import { createHash, createPublicKey, createSign, timingSafeEqual, X509Certificate } from "node:crypto";
import { OAuth2Client } from "google-auth-library";

const PROJETO = "lcscrm";
const AUDIENCIA_LOGIN =
  "https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit";
const URL_CERTIFICADOS =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";

const TAMANHO_MINIMO_SENHA = 12;
const ESPERA_SENHA_ERRADA_MS = 1500;

const resumo = (texto) => createHash("sha256").update(String(texto)).digest();

// A Vercel pode guardar valores com "\\n" literal, aspas ou vírgula em volta.
const limpar = (valor) =>
  String(valor || "").replace(/\\n/g, "\n").trim().replace(/^["']|["'],?$/g, "").trim();

function contasDeServico() {
  const contas = [
    { origem: "FIREBASE_*", email: limpar(process.env.FIREBASE_CLIENT_EMAIL), chave: limpar(process.env.FIREBASE_PRIVATE_KEY) },
  ];
  try {
    const json = JSON.parse(process.env.FCM_SERVICE_ACCOUNT || "null");
    if (json?.project_id === PROJETO) {
      contas.push({ origem: "FCM_SERVICE_ACCOUNT", email: limpar(json.client_email), chave: limpar(json.private_key) });
    }
  } catch {
    console.warn("Login do Hub: FCM_SERVICE_ACCOUNT não é um JSON válido");
  }
  return contas;
}

// O Firebase só aceita a sessão se a chave ainda estiver ativa no Google.
// Nos logs vai só a origem e o motivo, nunca o conteúdo.
async function contaAtiva() {
  for (const conta of contasDeServico()) {
    let motivo = "";
    try {
      if (!conta.email.endsWith(`@${PROJETO}.iam.gserviceaccount.com`)) {
        motivo = "conta vazia ou de outro projeto";
      } else {
        const nossa = createPublicKey(conta.chave).export({ type: "spki", format: "der" });
        const r = await fetch(`https://www.googleapis.com/robot/v1/metadata/x509/${encodeURIComponent(conta.email)}`);
        if (!r.ok) motivo = `conta não encontrada no Google (${r.status})`;
        else {
          const ativa = Object.values(await r.json()).some((pem) =>
            new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" }).equals(nossa)
          );
          if (ativa) return conta;
          motivo = "chave não está mais ativa no Google";
        }
      }
    } catch (err) {
      motivo = `chave ilegível (${err.code || err.name})`;
    }
    console.error(`Login do Hub: ${conta.origem} recusada: ${motivo}`);
  }
  return null;
}

function criarTokenDeLogin({ email, chave }) {
  const agora = Math.floor(Date.now() / 1000);
  const parte = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const conteudo = [
    parte({ alg: "RS256", typ: "JWT" }),
    parte({ iss: email, sub: email, aud: AUDIENCIA_LOGIN, iat: agora, exp: agora + 300, uid: "lcs-hub", claims: { hub: true } }),
  ].join(".");
  return `${conteudo}.${createSign("RSA-SHA256").update(conteudo).sign(chave, "base64url")}`;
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
    const conta = await contaAtiva();
    if (!conta) {
      return res.status(503).json({ error: "Senha certa, mas a chave do Firebase salva na Vercel não vale mais. Gere uma nova." });
    }
    console.log(`Login do Hub: sessão criada com ${conta.origem}`);
    return res.status(200).json({ token: criarTokenDeLogin(conta) });
  } catch (err) {
    console.error("Erro ao criar sessão do Hub:", err);
    return res.status(500).json({ error: "Não foi possível criar a sessão." });
  }
}
