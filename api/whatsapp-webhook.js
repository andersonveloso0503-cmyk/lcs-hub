// /api/whatsapp-webhook.js
// Endpoint que a Evolution API chama quando uma mensagem é recebida (ou enviada).
// Configurar no Evolution Manager: Instância "lcs_crm" → Webhook → URL desta function.
//
// Salva a mensagem em Firestore na coleção "whatsapp_messages", usando o número
// de telefone (sem o sufixo @s.whatsapp.net) como chave de agrupamento da conversa.
//
// Mídia (áudio, imagem, documento/PDF) é enviada para o Vercel Blob e só a URL
// é salva no Firestore — documentos do Firestore têm limite de 1MB, e arquivos
// de mídia (especialmente PDFs de currículo) costumam passar disso facilmente.
//
// NOVO: depois de salvar e classificar a mensagem, o webhook também roda o
// agente de atendimento automático (menu Cliente / Funcionário / Orçamento /
// Currículo / Vendas) e envia as respostas via Evolution API.
//
// IMPORTANTE: a lógica do agente (que antes estava em api/lib/botFlow.js e
// api/lib/sendWhatsApp.js) foi trazida pra DENTRO deste arquivo de propósito.
// O plano Hobby da Vercel limita o deployment a 12 Serverless Functions, e
// cada arquivo dentro de api/ (incluindo api/lib/) conta como uma function —
// criar arquivos novos ali estourava esse limite. Função auxiliar nova =
// colocar aqui dentro, não criar arquivo novo em api/.

import { initializeApp, getApps } from "firebase/app";
import {
  getFirestore,
  collection,
  addDoc,
  serverTimestamp,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  updateDoc,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  runTransaction,
  increment,
} from "firebase/firestore";
import { put } from "@vercel/blob";
import { detectStatusFromMessage, canAutoReclassify } from "../lib/classifyMessage.js";
import { handleHubLogin, usuarioDoHub } from "../lib/hubAuth.js";
import { GoogleAuth } from "google-auth-library";

const firebaseConfig = {
  apiKey: "AIzaSyAHOwdtTpZXVr_BNwG5x54gfEfD3PHSCVk",
  authDomain: "lcscrm.firebaseapp.com",
  projectId: "lcscrm",
  storageBucket: "lcscrm.firebasestorage.app",
  messagingSenderId: "539374293432",
  appId: "1:539374293432:web:a83bf9e10d22440c93bf4d",
};

const EVOLUTION_BASE_URL =
  process.env.EVOLUTION_BASE_URL ||
  "https://evolution-api-production-7c15.up.railway.app";
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || "lcs_crm";
const EVOLUTION_TOKEN = process.env.EVOLUTION_TOKEN || "";

// URL pública (Vercel Blob) do PDF de apresentação da empresa, enviado
// automaticamente ao final do fluxo de orçamento.
const EMPRESA_PRESENTATION_URL = process.env.EMPRESA_PRESENTATION_URL || "";

// URL pública (Vercel Blob) do logo/imagem da empresa, usado no cabeçalho
// do email de prospecção. Opcional — se não configurado, o email sai sem
// imagem, só texto.
const EMPRESA_LOGO_URL = process.env.EMPRESA_LOGO_URL || "";

// Número de WhatsApp da empresa (com DDI+DDD, só dígitos) pra montar o link
// clicável "Fale conosco no WhatsApp" dentro do email de prospecção.
const EMPRESA_WHATSAPP_NUMERO = process.env.EMPRESA_WHATSAPP_NUMERO || "5551998893033";

// WhatsApp do especialista que recebe os dados de cada orçamento finalizado.
const ESPECIALISTA_WHATSAPP = process.env.ESPECIALISTA_WHATSAPP || "5551985025102";

// URLs públicas (Vercel Blob) dos PDFs de proposta por serviço/modalidade.
// Configure cada uma como variável de ambiente no Vercel após subir os PDFs no Blob.
const PDF_PROPOSTAS = {
  portaria_24h:       process.env.PDF_PORTARIA_24H       || "",
  portaria_12h:       process.env.PDF_PORTARIA_12H       || "",
  limpeza_8h_sexta:   process.env.PDF_LIMPEZA_8H_SEXTA   || "",
  limpeza_8h_sabado:  process.env.PDF_LIMPEZA_8H_SABADO  || "",
  limpeza_4h_sabado:  process.env.PDF_LIMPEZA_4H_SABADO  || "",
  limpeza_4h_sexta:   process.env.PDF_LIMPEZA_4H_SEXTA   || "",
  zeladoria_8h_sabado:process.env.PDF_ZELADORIA_8H_SABADO|| "",
};
// ============================================================================
// Prospecção Ativa (busca de leads → email → WhatsApp)
// ============================================================================
// Chave da Google Places API (Text Search + Place Details). Gerar em
// console.cloud.google.com → APIs & Serviços → Credenciais (mesmo projeto
// Google Cloud usado pro Google Ads, ou um novo — precisa ativar "Places API").
const GOOGLE_PLACES_API_KEY = process.env.GOOGLE_PLACES_API_KEY || "";

// Resend (envio de email). RESEND_FROM_EMAIL precisa ser de um domínio
// verificado no Resend (ex: contato@lcsterceirizacaors.com.br).
const RESEND_API_KEY = process.env.RESEND_API_KEY || "";
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || "";
const RESEND_FROM_NAME = process.env.RESEND_FROM_NAME || "LCS Terceirização";

// Segredo simples pra proteger as rotas de prospecção (mesmo padrão do
// UPDATE_SECRET usado em api/google-ads-update-snapshot.js). Cron-job.org
// (ou qualquer disparo manual) precisa mandar esse valor no header
// "x-prospeccao-secret".
const PROSPECCAO_SECRET = process.env.PROSPECCAO_SECRET || "";

// Limite de quantas apresentações (email OU WhatsApp, cada canal com seu
// próprio contador) podem ser mandadas por dia pra leads novos, pra não
// parecer disparo em massa. Vale mesmo que a action seja chamada várias
// vezes no mesmo dia — o contador fica salvo no Firestore.
const PROSPECCAO_LIMITE_DIARIO = parseInt(process.env.PROSPECCAO_LIMITE_DIARIO || "5", 10);

// Endereço público do LCS Hub, usado pra montar o link "sair da lista"
// (descadastro) que vai no rodapé de cada email de prospecção.
const PROSPECCAO_BASE_URL = (process.env.PROSPECCAO_BASE_URL || "https://lcs-hub.vercel.app").replace(/\/$/, "");

// Projeto Firebase para envio de push notifications (FCM)
const FCM_PROJECT_ID = "lcscrm";

async function getFcmAccessToken() {
  const serviceAccount = JSON.parse(process.env.FCM_SERVICE_ACCOUNT);
  const auth = new GoogleAuth({
    credentials: serviceAccount,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const client = await auth.getClient();
  const { token } = await client.getAccessToken();
  return token;
}

/**
 * Dispara push notification pros dispositivos cadastrados e incrementa
 * o contador de não lidas no Firestore. Chamar quando o CLIENTE manda
 * mensagem (branch onde fromMe === false).
 */
async function notificarNovaMensagemWhatsApp({ db, phone, pushName, texto }) {
  try {
    const unreadRef = doc(db, "whatsapp_status", "unread");
    await setDoc(
      unreadRef,
      { count: increment(1), atualizadoEm: serverTimestamp() },
      { merge: true }
    );
    const unreadSnap = await getDoc(unreadRef);
    const unreadCount = unreadSnap.exists() ? unreadSnap.data().count || 1 : 1;

    const tokensSnap = await getDocs(collection(db, "fcm_tokens"));
    if (tokensSnap.empty) return;

    const accessToken = await getFcmAccessToken();
    const nome = pushName || phone;
    const corpoMsg =
      texto && texto.length > 80 ? texto.slice(0, 80) + "..." : texto || "Nova mensagem";

    const envios = tokensSnap.docs.map(async (tokenDoc) => {
      const token = tokenDoc.id;
      const body = {
        message: {
          token,
          notification: {
            title: `💬 ${nome}`,
            body: corpoMsg,
          },
          data: {
            unreadCount: String(unreadCount),
            phone: String(phone),
          },
          webpush: {
            headers: { Urgency: "high" },
            fcm_options: { link: "/?tab=whatsapp" },
          },
        },
      };

      const res = await fetch(
        `https://fcm.googleapis.com/v1/projects/${FCM_PROJECT_ID}/messages:send`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        }
      );

      if (!res.ok) {
        const errText = await res.text();
        console.error(`Erro ao enviar push (token ${token.slice(0, 12)}...):`, errText);
        if (res.status === 404 || res.status === 400) {
          await updateDoc(doc(db, "fcm_tokens", token), { invalido: true }).catch(() => {});
        }
      }
    });

    await Promise.allSettled(envios);
  } catch (err) {
    console.error("Erro em notificarNovaMensagemWhatsApp:", err);
  }
}
/**
 * Monta a mensagem com todos os dados coletados no fluxo de orçamento, pra
 * mandar pro especialista (Luís) assim que o cliente termina de responder.
 * Formato em estilo "recibo": cabeçalho da empresa, divisórias e campos
 * alinhados, fácil de ler rápido no WhatsApp.
 */
function formatarTelefoneExibicao(raw) {
  const digits = (raw || "").toString().replace(/\D/g, "");
  // Espera formato 55DDXXXXXXXXX (13 dígitos, com 9 na frente do número)
  if (digits.length === 13) {
    const ddd = digits.slice(2, 4);
    const parte1 = digits.slice(4, 9);
    const parte2 = digits.slice(9);
    return `(${ddd}) ${parte1}-${parte2}`;
  }
  if (digits.length === 12) {
    const ddd = digits.slice(2, 4);
    const parte1 = digits.slice(4, 8);
    const parte2 = digits.slice(8);
    return `(${ddd}) ${parte1}-${parte2}`;
  }
  return raw;
}

function formatarDataHoraPtBr() {
  return new Date().toLocaleString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Sao_Paulo",
  });
}

function buildEspecialistaMessage({ phone, pushName, data }) {
  const linhas = [
    "🧾 *LCS TERCEIRIZAÇÃO*",
    "_Novo Pedido de Orçamento_",
    "━━━━━━━━━━━━━━━━━━━",
    `🗓️ ${formatarDataHoraPtBr()}`,
    "",
    "*👤 Cliente*",
    pushName || "(sem nome)",
    formatarTelefoneExibicao(phone),
    "",
    "*🧹 Serviço*",
    data.servico,
  ];

  if (data.tipoPortaria) linhas.push(`Tipo de portaria: ${data.tipoPortaria}`);
  linhas.push(`Carga horária: ${data.cargaHoraria}`);

  linhas.push("", "*📍 Endereço*", data.endereco);

  linhas.push("", "*📋 Detalhes*");
  linhas.push(`Visita técnica: ${data.visitaTecnica ? "Sim ✅" : "Não"}`);
  if (data.insalubridade) linhas.push(`Insalubridade: ${data.insalubridade}`);

  linhas.push("━━━━━━━━━━━━━━━━━━━", "_Atendimento via bot WhatsApp_");

  return linhas.join("\n");
}

// Status que, se já estiverem no contato, fazem o agente de IA ficar
// completamente em silêncio (o atendimento já é humano) — diferente de
// "funcionario", que continua usando o submenu de autoatendimento.
const BOT_SKIP_STATUSES = ["cliente", "contrato"];

function getDb() {
  const app = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
  return getFirestore(app);
}

// ============================================================================
// Gerador de posts de Blog (antes em api/lib/blogGenerator.js)
// ============================================================================
// Mesmo motivo do comentário no topo do arquivo: trazido pra dentro daqui
// pra não criar mais um arquivo em api/ e estourar o limite de 12 Serverless
// Functions do plano Hobby. Chamado via action: "generate_blog_post" no
// próprio handler deste webhook.

// (Groq é chamado via fetch direto na API REST — sem dependência de SDK,
// pra não precisar instalar pacote novo nem adicionar nada ao package.json)

const BLOG_TEMPLATE_HTML = `<!DOCTYPE html>
<html lang="pt-BR">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>{{TITLE}} | LCS Terceirização</title>
<meta name="description" content="{{META_DESCRIPTION}}">
<meta name="author" content="LCS Terceirização">
<meta name="robots" content="index, follow">
<meta property="og:title" content="{{TITLE}}">
<meta property="og:description" content="{{META_DESCRIPTION}}">
<meta property="og:type" content="article">
<meta property="og:locale" content="pt_BR">
<link rel="canonical" href="https://lcsterceirizacaors.com.br/blog/{{SLUG}}.html">
<style>
  :root {
    --azul-escuro: #1A4763;
    --azul-medio: #3B6E91;
    --azul-claro: #EAF2F7;
    --texto: #33424F;
    --texto-claro: #5A6B7A;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Arial, sans-serif; color: var(--texto); background: #FFFFFF; line-height: 1.7; }
  header.site { background: var(--azul-escuro); color: #FFFFFF; padding: 14px 20px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
  header.site a { color: #FFFFFF; text-decoration: none; font-weight: 700; font-size: 16px; }
  header.site .contato { font-size: 13px; opacity: 0.9; }
  main { max-width: 720px; margin: 0 auto; padding: 40px 20px 60px; }
  .breadcrumb { font-size: 13px; color: var(--texto-claro); margin-bottom: 18px; }
  .breadcrumb a { color: var(--azul-medio); text-decoration: none; }
  .meta-data { font-size: 13px; color: var(--texto-claro); margin-bottom: 8px; }
  h1 { font-size: 30px; line-height: 1.25; color: #13202E; margin: 0 0 18px; }
  h2 { font-size: 21px; color: var(--azul-escuro); margin: 32px 0 12px; }
  p { margin: 0 0 16px; font-size: 16px; }
  ul { margin: 0 0 16px; padding-left: 22px; }
  li { margin-bottom: 8px; font-size: 16px; }
  .cta-box { margin-top: 40px; padding: 24px; background: var(--azul-claro); border-radius: 12px; text-align: center; }
  .cta-box p { margin: 0 0 14px; font-weight: 600; color: #13202E; }
  .cta-box a { display: inline-block; background: #25D366; color: #FFFFFF; text-decoration: none; font-weight: 700; padding: 12px 24px; border-radius: 999px; font-size: 15px; }
  footer.site { background: #13202E; color: #AAB7C2; text-align: center; padding: 24px 20px; font-size: 13px; }
  footer.site a { color: #FFFFFF; }
</style>
</head>
<body>
<header class="site">
  <a href="https://lcsterceirizacaors.com.br/">LCS Terceirização</a>
  <span class="contato">📞 (51) 99889-3033</span>
</header>
<main>
  <p class="breadcrumb"><a href="https://lcsterceirizacaors.com.br/">Início</a> &nbsp;/&nbsp; <a href="https://lcsterceirizacaors.com.br/blog/">Blog</a></p>
  <p class="meta-data">Publicado em {{DATE}} · LCS Terceirização</p>
  <h1>{{TITLE}}</h1>
  <article>
    {{BODY}}
  </article>
  <div class="cta-box">
    <p>Quer um orçamento sem compromisso pra sua empresa ou condomínio?</p>
    <a href="https://wa.me/5551998893033?text=Olá!%20Vim%20pelo%20blog%20e%20gostaria%20de%20um%20orçamento." target="_blank" rel="noopener">
      Falar no WhatsApp
    </a>
  </div>
</main>
<footer class="site">
  <p>LCS Terceirização · Av. Juca Batista, 1700/201, Cavalhada, Porto Alegre - RS</p>
  <p><a href="mailto:lcs@lcsterceirizacao.com.br">lcs@lcsterceirizacao.com.br</a></p>
</footer>
</body>
</html>`;

function slugifyBlogTitle(texto) {
  return texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 70);
}

function formatarDataPtBr() {
  return new Date().toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "long",
    year: "numeric",
    timeZone: "America/Sao_Paulo",
  });
}

function extrairJsonDaResposta(textoBruto) {
  const limpo = textoBruto.replace(/```json|```/g, "").trim();

  // Tenta o parse direto primeiro (caso a IA já tenha retornado JSON válido)
  try {
    return JSON.parse(limpo);
  } catch (_) {
    // segue para a versão "corrigida" abaixo
  }

  // A IA às vezes devolve quebras de linha reais dentro dos valores das
  // strings (ex: dentro de "bodyHtml"), o que invalida o JSON — JSON exige
  // que isso seja escapado como \n. Aqui percorremos o texto caractere a
  // caractere e escapamos quebras de linha que estejam DENTRO de uma
  // string (entre aspas), preservando as que estão fora (formatação do
  // próprio JSON, que são inofensivas).
  let dentroDeString = false;
  let escapeProximo = false;
  let corrigido = "";

  for (let i = 0; i < limpo.length; i++) {
    const char = limpo[i];

    if (escapeProximo) {
      corrigido += char;
      escapeProximo = false;
      continue;
    }

    if (char === "\\") {
      corrigido += char;
      escapeProximo = true;
      continue;
    }

    if (char === '"') {
      dentroDeString = !dentroDeString;
      corrigido += char;
      continue;
    }

    if (dentroDeString && (char === "\n" || char === "\r")) {
      corrigido += "\\n";
      continue;
    }

    corrigido += char;
  }

  return JSON.parse(corrigido);
}

async function gerarPostBlog(tema) {
  if (!tema || !tema.trim()) {
    throw new Error("Campo 'tema' é obrigatório.");
  }

  const prompt = `Você é redator de SEO da LCS Terceirização, empresa de Porto Alegre (RS) que presta serviços de limpeza, portaria/recepção e zeladoria para condomínios e empresas.

Escreva um post de blog sobre o tema: "${tema.trim()}"

Regras:
- Tom profissional, direto, sem enrolação, focado em ajudar quem administra um condomínio ou empresa a tomar uma decisão.
- 500 a 800 palavras no corpo do texto.
- Use HTML simples: <h2> para subtítulos, <p> para parágrafos, <ul><li> quando fizer sentido listar itens.
- NÃO inclua <h1>, não inclua tags <html>/<body>, não inclua call-to-action de WhatsApp (isso já é adicionado automaticamente depois).
- NÃO invente preços exatos em R$; fale em termos de fatores que influenciam o custo.

Responda SOMENTE com um JSON válido, em uma única linha, sem nenhum texto antes ou depois e sem quebras de linha reais dentro dos valores (use \\n se precisar separar parágrafos dentro de bodyHtml), no formato exato:
{
  "title": "título do post, até 60 caracteres, com a palavra-chave principal",
  "metaDescription": "resumo de até 155 caracteres, atrativo, com a palavra-chave principal",
  "bodyHtml": "o corpo do post em HTML, conforme as regras acima"
}`;

  const groqResponse = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
    },
    body: JSON.stringify({
      model: "llama-3.1-8b-instant",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.7,
      max_tokens: 2000,
    }),
  });

  if (!groqResponse.ok) {
    const errBody = await groqResponse.text();
    console.error("Erro na chamada à Groq (blog):", groqResponse.status, errBody);
    throw new Error("Falha ao chamar a IA (Groq). Verifique a GROQ_API_KEY.");
  }

  const completion = await groqResponse.json();
  const textoResposta = completion.choices?.[0]?.message?.content || "";

  let parsed;
  try {
    parsed = extrairJsonDaResposta(textoResposta);
  } catch (parseErr) {
    console.error("Falha ao parsear JSON da Groq (blog):", textoResposta);
    throw new Error("A IA retornou um formato inesperado. Tente gerar novamente.");
  }

  if (!parsed.title || !parsed.metaDescription || !parsed.bodyHtml) {
    throw new Error("Resposta da IA incompleta (faltou título, meta ou corpo).");
  }

  const slug = slugifyBlogTitle(parsed.title);
  const dataPublicacao = formatarDataPtBr();

  const contentHtml = BLOG_TEMPLATE_HTML
    .replaceAll("{{TITLE}}", parsed.title)
    .replaceAll("{{META_DESCRIPTION}}", parsed.metaDescription)
    .replaceAll("{{BODY}}", parsed.bodyHtml)
    .replaceAll("{{DATE}}", dataPublicacao)
    .replaceAll("{{SLUG}}", slug);

  return {
    title: parsed.title,
    metaDescription: parsed.metaDescription,
    slug,
    date: dataPublicacao,
    contentHtml,
  };
}

// ============================================================================
// Agente de IA — motor de menus (antes em api/lib/botFlow.js)
// ============================================================================

function normalize(text) {
  return (text || "")
    .toString()
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function isYes(text) {
  const t = normalize(text);
  return t === "sim" || t === "s" || t.startsWith("sim") || ["claro", "pode", "quero", "isso"].includes(t);
}

function isNo(text) {
  const t = normalize(text);
  return t === "nao" || t === "n" || t.startsWith("nao");
}

function isMenuCommand(text) {
  const t = normalize(text);
  return ["menu", "voltar", "inicio", "0"].includes(t);
}

function greetingWord() {
  const utcHour = new Date().getUTCHours();
  const hour = (utcHour - 3 + 24) % 24;
  if (hour >= 5 && hour < 12) return "Bom dia";
  if (hour >= 12 && hour < 18) return "Boa tarde";
  return "Boa noite";
}

const MAIN_MENU_OPTIONS_TEXT =
  "1 - Já sou Cliente\n" +
  "2 - Sou Funcionário\n" +
  "3 - Quero um Orçamento\n" +
  "4 - Enviar Currículo\n" +
  "5 - Quero vender para a empresa\n\n" +
  "Digite o número da opção desejada.";

function mainMenuMessage(pushName) {
  const nome = pushName ? `, ${pushName}` : "";
  return (
    `${greetingWord()}${nome}! 👋 Bem-vindo à *LCS Terceirização*.\n\n` +
    `Como posso te ajudar hoje?\n\n${MAIN_MENU_OPTIONS_TEXT}`
  );
}

const FUNCIONARIO_MENU_TEXT =
  "Área do Colaborador 👷\n\nO que você precisa?\n\n" +
  "1 - Escala de Trabalho\n" +
  "2 - Holerite / Pagamento\n" +
  "3 - Benefícios\n" +
  "4 - Férias ou Folga\n" +
  "5 - Reportar Urgência\n" +
  "0 - Voltar ao Menu Principal";

const FUNCIONARIO_RESPOSTAS = {
  "1": "📅 *Escala de Trabalho*\n\nPor favor, informe seu *nome completo* e *matrícula*. Nosso RH retorna em até 2 horas úteis.\n\nDigite *menu* para voltar.",
  "2": "💵 *Holerite / Pagamento*\n\nPagamentos são feitos todo dia 5. Informe sua matrícula e o mês de referência que você precisa consultar.\n\nDigite *menu* para voltar.",
  "3": "🏥 *Benefícios*\n\nInforme qual benefício você quer consultar (vale-transporte, plano de saúde, etc) e sua matrícula.\n\nDigite *menu* para voltar.",
  "4": "📋 *Férias ou Folga*\n\nInforme seu nome completo, matrícula e o período desejado. O RH vai analisar e retornar.\n\nDigite *menu* para voltar.",
  "5": "🆘 *Urgência*\n\nDescreva rapidamente o que está acontecendo. Se for uma emergência grave, ligue diretamente para o setor operacional.\n\nDigite *menu* para voltar.",
};

const ORCAMENTO_MENU_TEXT =
  "Vamos preparar seu orçamento! 💰\n\nQual serviço você precisa?\n\n" +
  "1 - Limpeza\n" +
  "2 - Portaria\n" +
  "3 - Zeladoria\n" +
  "0 - Voltar ao Menu Principal";

const SERVICOS_ORCAMENTO = { "1": "Limpeza", "2": "Portaria", "3": "Zeladoria" };

const TIPO_PORTARIA_PERGUNTA =
  "Qual tipo de portaria você precisa?\n\n1 - Portaria 24 horas\n2 - Portaria 12 horas\n3 - Portaria Virtual";
const TIPOS_PORTARIA = { "1": "Portaria 24 horas", "2": "Portaria 12 horas", "3": "Portaria Virtual" };

const CARGA_HORARIA_PERGUNTA = "Qual a carga horária desejada? (ex: 6h, 8h, 12x36, segunda a sábado, etc)";
const DIAS_SEMANA_PERGUNTA = "Qual o regime de dias?\n\n1 - Segunda a Sexta\n2 - Segunda a Sábado";
const HORAS_DIA_PERGUNTA = "Quantas horas por dia?\n\n1 - 4 horas\n2 - 8 horas";
const ENDERECO_PERGUNTA = "Qual o endereço onde o serviço será prestado?";
const VISITA_TECNICA_PERGUNTA = "Gostaria de agendar uma visita técnica antes do orçamento? (Sim/Não)";
const INSALUBRIDADE_PERGUNTA = "O serviço inclui limpeza de banheiros ou retirada de lixo? (Sim/Não)";

const VENDAS_MENU_TEXT =
  "Parceiros e Fornecedores 🤝\n\nQual categoria você representa?\n\n" +
  "1 - Produtos de Limpeza e EPI\n" +
  "2 - Uniformes e Fardamentos\n" +
  "3 - Tecnologia e Sistemas\n" +
  "4 - Outros Produtos / Serviços\n" +
  "0 - Voltar ao Menu Principal";

const VENDAS_CATEGORIAS = {
  "1": "Produtos de Limpeza e EPI",
  "2": "Uniformes e Fardamentos",
  "3": "Tecnologia e Sistemas",
  "4": "Outros Produtos / Serviços",
};

function emptyState() {
  return { menu: "main", step: 0, data: {} };
}

// Quantas vezes seguidas o bot pode mandar o menu principal sem a pessoa
// escolher uma opção válida, antes de desistir e ficar em silêncio. Evita
// ficar respondendo em loop quando quem está do outro lado é um número que
// manda mensagem automática (propaganda, robô, etc) e não vai escolher nada.
const MAX_UNANSWERED_GREETINGS = 2;

function processMessage({ text, pushName, state }) {
  const incoming = (text || "").trim();
  const current = state && state.menu ? state : emptyState();

  if (isMenuCommand(incoming) && current.menu !== "main") {
    return { replies: [mainMenuMessage(pushName)], newState: emptyState() };
  }

  // Detecção de reclamação sobre proposta enviada
  const incomingLower = incoming.toLowerCase();
  const reclamacaoProposta = [
    "proposta errada", "errada", "incorreta", "não é isso",
    "nao e isso", "não é esse", "nao e esse", "errado",
    "não era isso", "nao era isso", "proposta incorreta",
    "essa não", "essa nao", "não quero isso", "nao quero isso",
    "proposta diferente", "outra proposta",
  ].some(p => incomingLower.includes(p));

  if (reclamacaoProposta) {
    const nome = pushName ? pushName.split(" ")[0] : "";
    return {
      replies: [
        `Oi${nome ? " " + nome : ""}! 😔 Pedimos desculpas pela proposta incorreta!\n\n` +
        `Vamos elaborar uma nova proposta adequada para a sua necessidade e em breve estaremos enviando. ⏳\n\n` +
        `Se preferir, pode nos informar aqui o que precisa ser ajustado, ou entrar em contato diretamente:\n` +
        `📞 (51) 3058-6391 / 99889-3033\n` +
        `📧 lcs@lcsterceirizacao.com.br`
      ],
      newState: emptyState(),
    };
  }

  switch (current.menu) {
    case "funcionario":
      return handleFuncionarioMenu(incoming);
    case "orcamento":
      return handleOrcamentoMenu(incoming);
    case "orcamento_fluxo":
      return handleOrcamentoFluxo(incoming, current);
    case "curriculo_aguardando":
      return handleCurriculoAguardando(incoming, current);
    case "vendas":
      return handleVendasMenu(incoming);
    case "main":
    default:
      return handleMainMenu(incoming, pushName, current);
  }
}

function handleMainMenu(incoming, pushName, current) {
  if (!["1", "2", "3", "4", "5"].includes(incoming)) {
    const greetCount = (current?.greetCount || 0) + 1;

    if (greetCount > MAX_UNANSWERED_GREETINGS) {
      // Já mandamos o menu algumas vezes e a pessoa nunca escolheu uma opção
      // válida — provavelmente é uma mensagem automática (propaganda, robô,
      // número errado). Agradece, encerra e fica em silêncio pra não ficar
      // respondendo em loop.
      return {
        replies: [
          "Agradecemos o contato! 🙏 Se precisar de algo, é só mandar *menu* por aqui que a gente te ajuda.",
        ],
        newState: { ...emptyState(), paused: true, pausedReason: "sem_resposta_valida" },
      };
    }

    return {
      replies: [mainMenuMessage(pushName)],
      newState: { menu: "main", step: 0, data: {}, greetCount },
    };
  }

  if (incoming === "1") {
    return {
      replies: [
        "Que bom te ter como cliente da LCS! 😊 Vou conectar você direto com nossa equipe de atendimento, só um instante.",
      ],
      newState: { ...emptyState(), paused: true },
      statusUpdate: "cliente",
    };
  }

  if (incoming === "2") {
    return {
      replies: [FUNCIONARIO_MENU_TEXT],
      newState: { menu: "funcionario", step: 0, data: {} },
      statusUpdate: "funcionario",
    };
  }

  if (incoming === "3") {
    return { replies: [ORCAMENTO_MENU_TEXT], newState: { menu: "orcamento", step: 0, data: {} } };
  }

  if (incoming === "4") {
    return {
      replies: [
        "Que ótimo seu interesse em fazer parte da equipe LCS! 📋\n\n" +
          "Me conta seu *nome completo* e a *vaga ou área* de interesse. Em seguida, envie seu currículo em PDF aqui mesmo no chat 📎",
      ],
      newState: { menu: "curriculo_aguardando", step: 0, data: {} },
      statusUpdate: "curriculo",
    };
  }

  return { replies: [VENDAS_MENU_TEXT], newState: { menu: "vendas", step: 0, data: {} } };
}

function handleFuncionarioMenu(incoming) {
  if (incoming === "0") {
    return { replies: [mainMenuMessage()], newState: emptyState() };
  }
  const resposta = FUNCIONARIO_RESPOSTAS[incoming];
  if (!resposta) {
    return { replies: ["Não entendi 🤔\n\n" + FUNCIONARIO_MENU_TEXT], newState: { menu: "funcionario", step: 0, data: {} } };
  }
  return { replies: [resposta], newState: { menu: "funcionario", step: 0, data: {} } };
}

function handleOrcamentoMenu(incoming) {
  if (incoming === "0") {
    return { replies: [mainMenuMessage()], newState: emptyState() };
  }
  const servico = SERVICOS_ORCAMENTO[incoming];
  if (!servico) {
    return { replies: ["Não entendi 🤔\n\n" + ORCAMENTO_MENU_TEXT], newState: { menu: "orcamento", step: 0, data: {} } };
  }

  if (servico === "Portaria") {
    return { replies: [TIPO_PORTARIA_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 1, data: { servico } } };
  }

  // Limpeza e Zeladoria: pergunta dias da semana primeiro
  return { replies: [DIAS_SEMANA_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 2, data: { servico } } };
}

function handleOrcamentoFluxo(incoming, state) {
  const data = { ...state.data };
  const servico = data.servico;

  if (state.step === 1) {
    const tipo = TIPOS_PORTARIA[incoming];
    if (!tipo) {
      return { replies: ["Não entendi 🤔\n\n" + TIPO_PORTARIA_PERGUNTA], newState: state };
    }
    data.tipoPortaria = tipo;
    return { replies: [CARGA_HORARIA_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 2, data } };
  }

  if (state.step === 2) {
    // Portaria: captura carga horária direto
    if (servico === "Portaria") {
      data.cargaHoraria = incoming;
      return { replies: [ENDERECO_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 3, data } };
    }

    // Limpeza/Zeladoria: captura dias da semana
    const incomingNorm = incoming.trim();
    if (incomingNorm === "1") {
      data.diasSemana = "segunda a sexta";
    } else if (incomingNorm === "2") {
      data.diasSemana = "segunda a sábado";
    } else {
      // Aceita texto livre também
      data.diasSemana = incomingNorm;
    }
    return { replies: [HORAS_DIA_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 21, data } };
  }

  if (state.step === 21) {
    // Limpeza/Zeladoria: captura horas por dia
    const incomingNorm = incoming.trim();
    let horas = "";
    if (incomingNorm === "1" || incomingNorm.includes("4")) {
      horas = "4h";
    } else if (incomingNorm === "2" || incomingNorm.includes("8")) {
      horas = "8h";
    } else {
      horas = incomingNorm;
    }
    data.cargaHoraria = `${data.diasSemana}, ${horas}`;
    return { replies: [ENDERECO_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 3, data } };
  }

  if (state.step === 3) {
    data.endereco = incoming;
    return { replies: [VISITA_TECNICA_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 4, data } };
  }

  if (state.step === 4) {
    if (!isYes(incoming) && !isNo(incoming)) {
      return { replies: ["Não entendi 🤔\n\n" + VISITA_TECNICA_PERGUNTA], newState: state };
    }
    data.visitaTecnica = isYes(incoming);

    if (servico === "Portaria") {
      return finalizarOrcamento(data);
    }
    return { replies: [INSALUBRIDADE_PERGUNTA], newState: { menu: "orcamento_fluxo", step: 5, data } };
  }

  if (state.step === 5) {
    if (!isYes(incoming) && !isNo(incoming)) {
      return { replies: ["Não entendi 🤔\n\n" + INSALUBRIDADE_PERGUNTA], newState: state };
    }
    data.banheirosOuLixo = isYes(incoming);
    data.insalubridade = data.banheirosOuLixo ? "40%" : "20%";
    return finalizarOrcamento(data);
  }

  return { replies: [mainMenuMessage()], newState: emptyState() };
}

function finalizarOrcamento(data) {
  return {
    replies: [
      "Show, anotei tudo! ✅ Já estamos encaminhando para nossos especialistas — em breve eles entrarão em contato com você.\n\nEnquanto isso, segue nossa apresentação:",
    ],
    newState: emptyState(),
    statusUpdate: "lead",
    sendDocument: "apresentacao_empresa",
    saveQuote: data,
  };
}

/**
 * Determina qual PDF de proposta enviar com base no serviço e carga horária.
 * Retorna { url, fileName } ou null se não houver correspondência.
 */
function selecionarPdfProposta(data) {
  const servico = (data.servico || "").toLowerCase();
  const carga = (data.cargaHoraria || "").toLowerCase();
  const tipo = (data.tipoPortaria || "").toLowerCase();

  if (servico === "portaria") {
    if (tipo.includes("24")) return { url: PDF_PROPOSTAS.portaria_24h, fileName: "Proposta_Portaria_24h_LCS.pdf" };
    if (tipo.includes("12")) return { url: PDF_PROPOSTAS.portaria_12h, fileName: "Proposta_Portaria_12h_LCS.pdf" };
  }

  if (servico === "limpeza") {
    const isSabado = carga.includes("sáb") || carga.includes("sab") || carga.includes("44h") || carga.includes("44 h");
    const is8h = carga.includes("8");
    const is4h = carga.includes("4");
    if (is8h && isSabado) return { url: PDF_PROPOSTAS.limpeza_8h_sabado,  fileName: "Proposta_Limpeza_8h_SegSab_LCS.pdf" };
    if (is8h)             return { url: PDF_PROPOSTAS.limpeza_8h_sexta,   fileName: "Proposta_Limpeza_8h_SegSex_LCS.pdf" };
    if (is4h && isSabado) return { url: PDF_PROPOSTAS.limpeza_4h_sabado,  fileName: "Proposta_Limpeza_4h_SegSab_LCS.pdf" };
    if (is4h)             return { url: PDF_PROPOSTAS.limpeza_4h_sexta,   fileName: "Proposta_Limpeza_4h_SegSex_LCS.pdf" };
  }

  if (servico === "zeladoria") {
    return { url: PDF_PROPOSTAS.zeladoria_8h_sabado, fileName: "Proposta_Zeladoria_8h_SegSab_LCS.pdf" };
  }

  return null; // fallback: nenhum PDF mapeado → envia mensagem genérica
}

/**
 * Envia a proposta personalizada após 4 minutos da apresentação.
 * Roda de forma assíncrona — não bloqueia o fluxo principal do webhook.
 * Se não houver PDF mapeado, envia mensagem de que o orçamento está sendo elaborado.
 */
async function agendarEnvioProposta({ phone, data }) {
  await new Promise((resolve) => setTimeout(resolve, 4 * 60 * 1000)); // aguarda 4 min

  const proposta = selecionarPdfProposta(data);
  const servico = data.servico || "serviço";

  try {
    if (proposta && proposta.url) {
      // PDF específico encontrado — envia mensagem + documento
      const msgProposta =
        `Olá! 😊 Conforme prometido, segue a proposta comercial da *LCS Terceirização* para o serviço de *${servico}*.\n\n` +
        `📋 Incluído na proposta:\n` +
        `• Funcionário(s) uniformizado(s)\n` +
        `• Regime CLT com todos os encargos\n` +
        `• Troca imediata em caso de falta\n` +
        `• Supervisão diária\n` +
        `• Nota Fiscal\n` +
        `• Todos os documentos e impostos incluídos\n\n` +
        `🔒 Além disso, trabalhamos com soluções complementares de segurança:\n` +
        `• CFTV — câmeras de monitoramento\n` +
        `• Leitores de placa veicular\n` +
        `• Biometria facial\n` +
        `_Esses serviços podem ser orçados separadamente conforme sua necessidade._\n\n` +
        `Qualquer dúvida ou ajuste necessário, é só nos chamar! 🤝\n` +
        `📞 (51) 3058-6391 / 99889-3033`;

      await sendText(phone, msgProposta);
      await sendDocumentFromUrl(phone, proposta.url, proposta.fileName, "📄 Proposta Comercial LCS Terceirização");
    } else {
      // Nenhum PDF específico — envia mensagem de que o orçamento está sendo elaborado
      const msgGenerica =
        `Olá! 😊 Estamos finalizando o orçamento personalizado para o serviço de *${servico}* solicitado.\n\n` +
        `Em breve nossa equipe entrará em contato com todos os detalhes e valores. ⏳\n\n` +
        `🔒 Enquanto isso, saiba que além do serviço solicitado, trabalhamos também com:\n` +
        `• CFTV — câmeras de monitoramento\n` +
        `• Leitores de placa veicular\n` +
        `• Biometria facial\n` +
        `_Esses serviços podem ser orçados separadamente, caso tenha interesse._\n\n` +
        `Obrigado pela preferência! Qualquer dúvida, estamos à disposição. 🤝\n` +
        `📞 (51) 3058-6391 / 99889-3033`;

      await sendText(phone, msgGenerica);
    }
  } catch (err) {
    console.error("Erro ao enviar proposta agendada:", err);
  }
}

function handleCurriculoAguardando(incoming, state) {
  return {
    replies: [
      "Anotado! Agora é só enviar seu currículo em PDF por aqui mesmo no chat 📎. " +
        "Assim que recebermos, nossa equipe de RH vai dar retorno.",
    ],
    newState: { menu: "curriculo_aguardando", step: 0, data: { ...state.data, infoTexto: incoming } },
  };
}

function curriculoRecebidoMensagem() {
  return (
    "Recebemos seu currículo! 🙌 Nossa equipe de RH vai analisar e entrar em contato caso haja uma " +
    "vaga compatível com seu perfil. Obrigado pelo interesse em fazer parte da LCS!"
  );
}

function handleVendasMenu(incoming) {
  if (incoming === "0") {
    return { replies: [mainMenuMessage()], newState: emptyState() };
  }
  const categoria = VENDAS_CATEGORIAS[incoming];
  if (!categoria) {
    return { replies: ["Não entendi 🤔\n\n" + VENDAS_MENU_TEXT], newState: { menu: "vendas", step: 0, data: {} } };
  }
  return {
    replies: [
      `Anotado! Categoria: *${categoria}*.\n\n` +
        "Por favor, envie uma breve apresentação da sua empresa/produto e um contato comercial. " +
        "Nosso setor de compras vai analisar e retornar caso haja interesse. Obrigado! 🤝",
    ],
    newState: emptyState(),
    saveSupplierCategory: categoria,
  };
}

// ============================================================================
// Envio via Evolution API (antes em api/lib/sendWhatsApp.js)
// ============================================================================

function normalizePhoneForSend(raw) {
  if (!raw) return "";
  let digits = raw.toString().replace(/\D/g, "");
  if (digits.startsWith("0")) digits = digits.slice(1);
  if (!digits.startsWith("55")) digits = "55" + digits;
  return digits;
}

async function sendText(toPhone, text) {
  const number = normalizePhoneForSend(toPhone);
  if (!number || !text) return { ok: false, error: "Número ou texto vazio" };

  try {
    const res = await fetch(`${EVOLUTION_BASE_URL}/message/sendText/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: EVOLUTION_TOKEN },
      body: JSON.stringify({ number, text }),
    });
    const data = await res.json();
    if (!res.ok) {
      // A Evolution responde [{ exists: false }] quando o número não tem WhatsApp.
      const semWhatsapp = [data?.response?.message].flat(2).some((m) => m?.exists === false);
      return { ok: false, semWhatsapp, error: data?.message || (semWhatsapp ? "Número sem WhatsApp" : "Erro ao enviar mensagem") };
    }
    return { ok: true, data };
  } catch (err) {
    console.error("Erro ao enviar texto via Evolution API:", err);
    return { ok: false, error: err.message };
  }
}

// ── Pedido de avaliação no Google ─────────────────────────────────────
const AVALIACAO_MAX_POR_ENVIO = 10;
const AVALIACAO_INTERVALO_DIAS = 60;

function primeiroNome(nome) {
  const n = String(nome || "").trim().split(/\s+/)[0] || "";
  return n ? n.charAt(0).toUpperCase() + n.slice(1).toLowerCase() : "";
}

async function rotinaPedirAvaliacao({ db, contactIds, link, mensagem, forcar }) {
  const ids = Array.isArray(contactIds) ? [...new Set(contactIds)].slice(0, AVALIACAO_MAX_POR_ENVIO) : [];
  if (!ids.length) throw new Error("Nenhum cliente selecionado.");
  const url = String(link || "").trim();
  if (!/^https:\/\//.test(url)) throw new Error("Informe o link de avaliação do Google (começando com https://).");
  const modelo = String(mensagem || "").trim();
  if (!modelo.includes("{link}")) throw new Error("A mensagem precisa ter {link} para o cliente clicar.");

  const limiteMs = Date.now() - AVALIACAO_INTERVALO_DIAS * 24 * 60 * 60 * 1000;
  const r = { enviados: 0, jaPedidoRecente: 0, semWhatsapp: 0, falhas: 0, detalhes: [] };

  for (const id of ids) {
    const ref = doc(db, "contacts", id);
    const snap = await getDoc(ref);
    if (!snap.exists()) { r.falhas++; r.detalhes.push({ id, erro: "contato não encontrado" }); continue; }
    const c = snap.data();
    const fone = c.whatsapp || c.phone;
    if (!fone) { r.semWhatsapp++; r.detalhes.push({ id, nome: c.name, erro: "sem WhatsApp" }); continue; }
    const ultimo = c.avaliacaoPedidaEm?.toMillis?.() || 0;
    if (!forcar && ultimo > limiteMs) { r.jaPedidoRecente++; r.detalhes.push({ id, nome: c.name, erro: "já pedido nos últimos 60 dias" }); continue; }

    const nome = primeiroNome(c.name);
    const texto = modelo
      .replaceAll("{nome}", nome || "tudo bem")
      .replaceAll("{empresa}", c.company || "seu condomínio")
      .replaceAll("{link}", url);

    const envio = await sendText(fone, texto);
    if (!envio.ok) { r.falhas++; r.detalhes.push({ id, nome: c.name, erro: envio.error }); continue; }

    await updateDoc(ref, {
      avaliacaoPedidaEm: serverTimestamp(),
      avaliacaoPedidaVezes: increment(1),
      lastContactAt: serverTimestamp(),
    });
    r.enviados++;
    r.detalhes.push({ id, nome: c.name, ok: true });
  }
  return r;
}

async function sendTextGrupo(groupJid, text) {
  try {
    const res = await fetch(`${EVOLUTION_BASE_URL}/message/sendText/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: EVOLUTION_TOKEN },
      body: JSON.stringify({ number: groupJid, text }),
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data?.message || "Erro ao enviar pro grupo" };
    return { ok: true, data };
  } catch (err) {
    console.error("Erro ao enviar texto pro grupo via Evolution API:", err);
    return { ok: false, error: err.message };
  }
}

async function sendTextSequence(toPhone, texts) {
  const results = [];
  for (const text of texts) {
    results.push(await sendText(toPhone, text));
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  return results;
}

async function sendDocumentFromUrl(toPhone, url, fileName, caption) {
  const number = normalizePhoneForSend(toPhone);
  if (!number || !url) return { ok: false, error: "Número ou URL vazio" };

  try {
    const res = await fetch(`${EVOLUTION_BASE_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: EVOLUTION_TOKEN },
      body: JSON.stringify({
        number,
        mediatype: "document",
        media: url,
        fileName: fileName || "documento.pdf",
        caption: caption || "",
      }),
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: data?.message || "Erro ao enviar documento" };
    return { ok: true, data };
  } catch (err) {
    console.error("Erro ao enviar documento via Evolution API:", err);
    return { ok: false, error: err.message };
  }
}

// ============================================================================
// Classificação automática por palavra-chave (já existia)
// ============================================================================

async function applyAutoClassification({ db, phone, pushName, text, type, fileName }) {
  const newStatus = detectStatusFromMessage({ text, type, fileName });
  if (!newStatus) return;

  const contactsRef = collection(db, "contacts");
  const q = query(contactsRef, where("whatsapp", "==", phone));
  const snap = await getDocs(q);

  if (snap.empty) {
    await addDoc(contactsRef, {
      name: pushName || "",
      whatsapp: phone,
      status: newStatus,
      service: "Limpeza",
      type: "Empresa",
      createdAt: serverTimestamp(),
      lastContactAt: serverTimestamp(),
      autoClassified: true,
    });
    return;
  }

  const existing = snap.docs[0];
  const currentStatus = existing.data().status || "";

  if (!canAutoReclassify(currentStatus)) return;
  if (currentStatus === newStatus) return;

  await updateDoc(doc(db, "contacts", existing.id), {
    status: newStatus,
    lastContactAt: serverTimestamp(),
  });
}

async function findContactByPhone(db, phone) {
  const contactsRef = collection(db, "contacts");
  const q = query(contactsRef, where("whatsapp", "==", phone));
  const snap = await getDocs(q);
  if (snap.empty) return null;
  return { id: snap.docs[0].id, ...snap.docs[0].data() };
}

async function upsertContactFromBot(db, phone, pushName, status, extraFields = {}) {
  const contactsRef = collection(db, "contacts");
  const q = query(contactsRef, where("whatsapp", "==", phone));
  const snap = await getDocs(q);

  if (snap.empty) {
    await addDoc(contactsRef, {
      name: pushName || "",
      whatsapp: phone,
      status: status || "",
      service: extraFields.service || "Limpeza",
      type: "Empresa",
      createdAt: serverTimestamp(),
      lastContactAt: serverTimestamp(),
      autoClassified: true,
      ...extraFields,
    });
    return;
  }

  const existing = snap.docs[0];
  const currentStatus = existing.data().status || "";
  const updates = { lastContactAt: serverTimestamp(), ...extraFields };

  if (status && (canAutoReclassify(currentStatus) || currentStatus === status)) {
    updates.status = status;
  }

  await updateDoc(doc(db, "contacts", existing.id), updates);
}

// ── Check-in de dúvida pós-proposta ───────────────────────────────────────────
//
// Depois que a proposta é enviada (pelo cron em auto-week.js), o mesmo cron
// manda uma pergunta de check-in ("ficou com dúvida? sim ou não?") 1h depois,
// e de novo 2 dias depois se não teve resposta. Este bloco cuida de:
//   1) Marcar `ultimaMensagemClienteEm` sempre que o cliente escrever algo
//      depois da proposta — é assim que o cron sabe que ele já respondeu e
//      para de mandar check-ins repetidos.
//   2) Interpretar a resposta quando ela vier logo depois de um check-in:
//      "sim"/"gostei"/"quero fechar"/etc → encaminha pro especialista.
//      "não"/"nao"/etc → agradece e encerra o acompanhamento automático.

const PALAVRAS_DUVIDA_POSITIVA = [
  "sim", "s", "quero", "gostei", "fechar", "fecha", "contrato",
  "especialista", "falar com", "interessad", "vamos", "bora", "topo",
  "pode ser", "quero sim", "com certeza", "manda",
];
const PALAVRAS_DUVIDA_NEGATIVA = [
  "não", "nao", "n ", " n", "^n$", "obrigado mas", "obrigada mas",
  "não quero", "nao quero", "não por enquanto", "nao por enquanto",
  "não, obrigado", "nao, obrigado", "não precisa", "nao precisa",
];

function normalizarTexto(t) {
  return (t || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") // remove acentos
    .trim();
}

function classificarRespostaDuvida(textoCliente) {
  const t = normalizarTexto(textoCliente);
  if (!t) return "ambigua";

  // Negativa tem prioridade — frases como "não, obrigado" também contêm
  // palavras que poderiam soar positivas em outro contexto.
  const negativaMatch = PALAVRAS_DUVIDA_NEGATIVA.some((p) => {
    const pn = normalizarTexto(p);
    return t === pn || t.startsWith(pn) || t.includes(` ${pn} `) || t === "nao" || t === "n";
  });
  if (negativaMatch) return "nao";

  const positivaMatch = PALAVRAS_DUVIDA_POSITIVA.some((p) => t.includes(normalizarTexto(p)));
  if (positivaMatch) return "sim";

  return "ambigua";
}

/**
 * Busca o orçamento mais recente do telefone que já teve proposta enviada
 * e ainda está com o acompanhamento de dúvida em aberto (nem encaminhado
 * pro especialista, nem encerrado com "não").
 */
async function findOrcamentoAbertoParaDuvida(db, phone) {
  const snap = await getDocs(
    query(
      collection(db, "orcamentos"),
      where("phone", "==", phone),
      where("propostaEnviada", "==", true),
      orderBy("createdAt", "desc"),
      limit(5)
    )
  );
  for (const d of snap.docs) {
    const data = d.data();
    if (data.encaminhadoEspecialista === true) continue;
    if (data.duvidaEncerrada === true) continue;
    return { id: d.id, ...data };
  }
  return null;
}

/**
 * Para em definitivo o follow-up automático GERAL do CRM (o de
 * src/crm/followUp.js, rodado dentro do cron auto-week.js pela função
 * runFollowUpCheck/needsFollowUp em cima da coleção "contacts").
 *
 * Esse sistema é totalmente separado do check-in de dúvida pós-proposta
 * (que vive na coleção "orcamentos") e por isso não tinha como saber que o
 * cliente já respondeu — ele olha só `lastContactAt`/`status`/
 * `autoFollowUpCount` do contato. Aqui a gente:
 *   1) atualiza `lastContactAt` pra agora (reseta a contagem de dias
 *      atrasados que o `needsFollowUp` usa)
 *   2) força `autoFollowUpCount` bem acima do limite (`MAX_AUTO_FOLLOWUPS`,
 *      hoje 3 no auto-week.js) pra travar de vez, mesmo que no futuro esse
 *      limite mude
 * Assim, uma vez que o cliente respondeu (sim, não, ou qualquer coisa) ao
 * check-in pós-proposta, o CRM nunca mais dispara reengajamento automático
 * pra esse contato — só um humano reabrindo o caso manualmente.
 */
async function stopAutoFollowUpParaContato(db, phone) {
  try {
    const contact = await findContactByPhone(db, phone);
    if (!contact) return;
    await updateDoc(doc(db, "contacts", contact.id), {
      lastContactAt: serverTimestamp(),
      autoFollowUpCount: 999,
      autoFollowUpParadoEm: serverTimestamp(),
    });
  } catch (err) {
    console.error("Erro ao parar follow-up automático do contato:", err);
  }
}

/**
 * Trava a cobrança automática de contatos antigos que já foram atendidos por
 * uma pessoa ou que já receberam cobrança (o contador só existe nesses casos).
 * Não mexe em lastContactAt: o lembrete na tela do CRM continua certo.
 */
async function travarFollowUpDeQuemJaFoiAtendido(db) {
  const snap = await getDocs(
    query(collection(db, "contacts"), where("status", "in", ["lead", "proposta", "contrato"]))
  );
  let travados = 0;
  for (const d of snap.docs) {
    const contato = d.data();
    if (contato.autoFollowUpCount >= 999) continue;
    let atendido = contato.autoFollowUpCount != null;
    if (!atendido && contato.whatsapp) {
      const estado = await getDoc(doc(db, "bot_state", String(contato.whatsapp)));
      atendido =
        estado.exists() &&
        ["atendimento_humano", "conversa_iniciada_pela_lcs"].includes(estado.data().pausedReason);
    }
    if (!atendido) continue;
    await updateDoc(doc(db, "contacts", d.id), {
      autoFollowUpCount: 999,
      autoFollowUpParadoEm: serverTimestamp(),
    });
    travados++;
  }
  console.log(`[followup] contatos já atendidos travados: ${travados}`);
  return travados;
}

/**
 * Roda para toda mensagem de texto recebida do cliente. Se ele tiver um
 * orçamento com proposta já enviada e ainda em aberto, marca que ele
 * respondeu (pra o cron parar de mandar check-in) e, se o check-in já
 * tiver sido disparado, interpreta a resposta.
 *
 * Retorna `true` se a mensagem foi tratada aqui (e portanto o menu normal
 * do bot não deve rodar também, pra não mandar duas respostas conflitantes).
 */
async function handleDuvidaPosProposta({ db, phone, pushName, text }) {
  const orc = await findOrcamentoAbertoParaDuvida(db, phone);
  if (!orc) return false;

  // Sempre marca que o cliente respondeu — o cron usa isso pra não mandar
  // check-in de novo se ele já está engajado na conversa.
  await updateDoc(doc(db, "orcamentos", orc.id), {
    ultimaMensagemClienteEm: serverTimestamp(),
  });

  // Trava também o follow-up GERAL do CRM (coleção "contacts", disparado por
  // runFollowUpCheck/needsFollowUp em auto-week.js). Esse sistema é
  // independente do check-in de dúvida acima e não sabia que o cliente já
  // tinha respondido — por isso continuava mandando a mensagem de
  // reengajamento ("Passando para saber se ainda tem interesse...") mesmo
  // depois de um "sim" ou "não". Ao responder qualquer coisa aqui, paramos
  // esse follow-up automático de vez pra esse contato.
  await stopAutoFollowUpParaContato(db, phone);

  const nome = pushName ? pushName.split(" ")[0] : "";
  const classificacao = classificarRespostaDuvida(text);

  // Se ainda não mandamos nenhum check-in mas o cliente já está respondendo,
  // agradecemos o contato e encerramos — sem abrir o menu.
  if (!orc.duvidaCheck1EnviadoEm) {
    if (classificacao === "nao") {
      await sendText(phone,
        `Tudo bem${nome ? ", " + nome : ""}! 😊 Agradecemos muito o contato e ficamos à disposição caso mude de ideia. Qualquer coisa, é só chamar!\n\n` +
        `📞 (51) 3058-6391 / 99889-3033`
      );
      await updateDoc(doc(db, "orcamentos", orc.id), {
        duvidaEncerrada: true,
        duvidaRespostaEm: serverTimestamp(),
      });
      return true;
    }
    if (classificacao === "sim" || classificacao === "ambiguo") {
      await sendText(phone,
        `Que ótimo${nome ? ", " + nome : ""}! 😊 Nosso especialista já vai entrar em contato com você para esclarecer todos os detalhes.\n\n` +
        `📞 (51) 3058-6391 / 99889-3033`
      );
      await sendText(ESPECIALISTA_WHATSAPP,
        `📋 *Cliente interessado após proposta*\n\n` +
        `👤 Nome: ${pushName || "(sem nome)"}\n` +
        `📱 Telefone: ${phone}\n` +
        `🧾 Serviço: ${orc.servico || "não informado"}\n` +
        `💬 Mensagem: "${text}"`
      );
      await updateDoc(doc(db, "orcamentos", orc.id), {
        encaminhadoEspecialista: true,
        duvidaRespostaEm: serverTimestamp(),
      });
      return true;
    }
    // Mensagem genérica após proposta — agradece e encerra sem abrir menu
    await sendText(phone,
      `Obrigado pelo retorno${nome ? ", " + nome : ""}! 😊 Nossa equipe já está de olho e entrará em contato em breve.\n\n` +
      `Se precisar de algo, é só chamar! 📞 (51) 3058-6391 / 99889-3033`
    );
    return true;
  }

  if (classificacao === "nao") {
    await sendText(phone,
      `Tudo bem! 😊 Agradecemos muito o contato e ficamos à disposição caso mude de ideia. Qualquer coisa, é só chamar!`
    );
    await updateDoc(doc(db, "orcamentos", orc.id), {
      duvidaEncerrada: true,
      duvidaRespostaEm: serverTimestamp(),
    });
    return true;
  }

  // "sim" ou ambígua: encaminha pro especialista
  await sendText(phone,
    `Perfeito${nome ? ", " + nome : ""}! 👍 Vou passar você para o nosso especialista, ele já entra em contato com você por aqui.`
  );
  try {
    await sendText(ESPECIALISTA_WHATSAPP,
      `📋 *Cliente pediu para falar com especialista*\n\n` +
      `👤 Nome: ${pushName || "(sem nome)"}\n` +
      `📱 Telefone: ${phone}\n` +
      `🧾 Serviço: ${orc.servico || "não informado"}\n` +
      `💬 Última mensagem: "${text}"`
    );
  } catch (notifyErr) {
    console.error("Erro ao notificar especialista sobre pedido de contato:", notifyErr);
  }
  await updateDoc(doc(db, "orcamentos", orc.id), {
    encaminhadoEspecialista: true,
    duvidaRespostaEm: serverTimestamp(),
  });
  return true;
}

async function runBotFlow({ db, phone, pushName, messageDoc }) {
  const stateRef = doc(db, "bot_state", phone);
  const stateSnap = await getDoc(stateRef);
  const state = stateSnap.exists() ? stateSnap.data() : null;

  // Se estiver pausado (ex: um atendente humano assumiu a conversa), o bot
  // fica em silêncio — a não ser que a pessoa mande "menu"/"voltar", caso em
  // que entendemos que ela quer retomar o atendimento automático.
  const wantsToResume = messageDoc.type === "text" && isMenuCommand(messageDoc.text);
  if (state?.paused && !wantsToResume) return;

  if (messageDoc.type === "document" && state?.menu === "curriculo_aguardando") {
    await sendTextSequence(phone, [curriculoRecebidoMensagem()]);
    await setDoc(stateRef, {
      menu: "main",
      step: 0,
      data: {},
      paused: false,
      curriculoRecebido: true,
      lastBotSentAt: Date.now(),
      updatedAt: serverTimestamp(),
    });
    return;
  }

  if (messageDoc.type !== "text") return;

  // Currículo já recebido anteriormente: a pessoa escrevendo de novo (texto
  // qualquer) recebe só o agradecimento de novo, sem reabrir o menu ou
  // qualquer outro fluxo. Só "menu"/"voltar" tira a pessoa desse estado.
  const wantsMenuAfterCurriculo = isMenuCommand(messageDoc.text);
  if (state?.curriculoRecebido && !wantsMenuAfterCurriculo) {
    await sendTextSequence(phone, [
      "Já recebemos seu currículo! 🙌 Agradecemos o interesse em fazer parte da LCS — nossa equipe de RH " +
        "vai analisar e entra em contato caso surja uma vaga compatível com seu perfil.",
    ]);
    await setDoc(stateRef, { lastBotSentAt: Date.now(), updatedAt: serverTimestamp() }, { merge: true });
    return;
  }

  const result = processMessage({ text: messageDoc.text, pushName, state });

  let sentMessageIds = [];
  if (result.replies?.length) {
    // Marca o horário ANTES de enviar — assim, se o eco da própria mensagem
    // do bot voltar pelo webhook rapidinho, já encontra esse valor salvo.
    await setDoc(stateRef, { lastBotSentAt: Date.now() }, { merge: true });
    const sendResults = await sendTextSequence(phone, result.replies);
    sentMessageIds = sendResults
      .map((r) => r?.data?.key?.id)
      .filter(Boolean);
  }

  await setDoc(stateRef, {
    menu: result.newState.menu,
    step: result.newState.step,
    data: result.newState.data || {},
    paused: !!result.newState.paused,
    greetCount: result.newState.greetCount || 0,
    lastBotSentAt: Date.now(),
    lastBotMessageIds: sentMessageIds,
    updatedAt: serverTimestamp(),
  });

  if (result.statusUpdate) {
    await upsertContactFromBot(db, phone, pushName, result.statusUpdate);
  }

  if (result.sendDocument === "apresentacao_empresa") {
    if (EMPRESA_PRESENTATION_URL) {
      await sendDocumentFromUrl(phone, EMPRESA_PRESENTATION_URL, "Apresentacao-LCS-Terceirizacao.pdf");
    } else {
      console.warn("EMPRESA_PRESENTATION_URL não configurada — apresentação não enviada.");
    }
  }

  if (result.saveQuote) {
    await addDoc(collection(db, "orcamentos"), {
      phone,
      pushName: pushName || "",
      ...result.saveQuote,
      propostaEnviada: false,
      propostaPendenteSince: Date.now(),
      createdAt: serverTimestamp(),
    });
    await upsertContactFromBot(db, phone, pushName, "lead", { service: result.saveQuote.servico });

    try {
      const especialistaMsg = buildEspecialistaMessage({ phone, pushName, data: result.saveQuote });
      await sendText(ESPECIALISTA_WHATSAPP, especialistaMsg);
    } catch (notifyErr) {
      console.error("Erro ao notificar especialista sobre o orçamento:", notifyErr);
    }

    // Envia mensagem descontraída — o PDF será enviado pelo cron em ~5 minutos
    try {
      const nome = pushName ? pushName.split(" ")[0] : "";
      await sendText(phone,
        `Peraê${nome ? " " + nome : ""}... 🤔💭 já estou elaborando a proposta aqui, me dá um tempinho!`
      );
    } catch (err) {
      console.error("Erro ao enviar mensagem de elaboração:", err);
    }

    // Gera sugestão de follow-up pro dono sobre como dar sequência ao orçamento
    try {
      const d = result.saveQuote;
      const resumo =
        `Serviço: ${d.servico}` +
        (d.tipoPortaria ? ` (${d.tipoPortaria})` : "") +
        ` | Carga horária: ${d.cargaHoraria}` +
        ` | Endereço: ${d.endereco}` +
        ` | Visita técnica: ${d.visitaTecnica ? "Sim" : "Não"}` +
        (d.insalubridade ? ` | Insalubridade: ${d.insalubridade}` : "");

      const aiRes = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": process.env.ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-haiku-4-5-20251001",
          max_tokens: 400,
          messages: [
            {
              role: "user",
              content:
                `Você é um assistente comercial da LCS Terceirização (limpeza, portaria, zeladoria em Porto Alegre/RS).\n\n` +
                `Um potencial cliente chamado "${pushName || phone}" acabou de completar o fluxo de orçamento pelo WhatsApp com os seguintes dados:\n\n` +
                `${resumo}\n\n` +
                `A apresentação da empresa já foi enviada automaticamente. Agora sugira uma mensagem de follow-up ` +
                `profissional e cordial pra enviar pra ele nas próximas horas, dando sequência ao atendimento. ` +
                `Máximo 4 linhas. Sem markdown, sem asteriscos. Só o texto da mensagem.`,
            },
          ],
        }),
      });
      const aiData = await aiRes.json();
      const sugestao = aiData?.content?.find((c) => c.type === "text")?.text;
      if (sugestao) {
        await sendText(
          normalizePhoneForSend(DONO_WHATSAPP),
          `💡 *Sugestão de follow-up para ${pushName || phone}*\n\n` +
            `Dados: ${resumo}\n\n` +
            `📝 Sugestão:\n${sugestao}`
        );
      }
    } catch (sugestaoErr) {
      console.error("Erro ao gerar sugestão de follow-up:", sugestaoErr);
    }
  }

  if (result.saveSupplierCategory) {
    await upsertContactFromBot(db, phone, pushName, null, {
      tipo: "fornecedor",
      categoriaFornecedor: result.saveSupplierCategory,
    });
  }
}

// Quanto tempo (em ms) depois de o bot mandar uma mensagem ainda consideramos
// que um evento "fromMe" recebido é só o eco da própria mensagem do bot
// voltando pelo webhook, e não um atendente digitando na mão.
const BOT_ECHO_WINDOW_MS = 8000; // 8 segundos

// Comando que o atendente pode digitar em qualquer conversa pra pausar o bot
// imediatamente, antes mesmo de mandar a resposta de verdade.
const COMANDO_PAUSAR = "#pausar";
const COMANDO_RETOMAR = "#retomar";

const DONO_WHATSAPP = process.env.DONO_WHATSAPP || "5551998893033";

/**
 * Gera uma sugestão de resposta via Claude e envia pro WhatsApp do dono,
 * quando um cliente/contrato manda mensagem e vai pro atendimento humano.
 */
async function gerarSugestaoResposta({ phone, pushName, text, contactStatus }) {
  if (!text || text.trim().length < 3) return; // ignora mensagens vazias/curtas

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": process.env.ANTHROPIC_API_KEY,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 400,
        messages: [
          {
            role: "user",
            content:
              `Você é um assistente da LCS Terceirização, empresa de terceirização (limpeza, portaria, zeladoria) em Porto Alegre/RS.\n\n` +
              `Um ${contactStatus === "contrato" ? "cliente com contrato ativo" : "cliente"} chamado "${pushName || phone}" mandou esta mensagem:\n\n` +
              `"${text}"\n\n` +
              `Sugira uma resposta profissional, cordial e direta pra enviar pra ele. ` +
              `Máximo 4 linhas. Não use markdown, não use asteriscos. Só o texto da resposta mesmo.`,
          },
        ],
      }),
    });

    const data = await res.json();
    const sugestao = data?.content?.find((c) => c.type === "text")?.text;
    if (!sugestao) return;

    const msgParaDono =
      `💡 *Sugestão de resposta para ${pushName || phone}*\n\n` +
      `Mensagem dele: "${text.slice(0, 120)}${text.length > 120 ? "..." : ""}"\n\n` +
      `📝 Sugestão:\n${sugestao}`;

    await sendText(normalizePhoneForSend(DONO_WHATSAPP), msgParaDono);
  } catch (err) {
    console.error("Erro ao gerar sugestão de resposta:", err);
  }
}

// ============================================================================
// AGENTE FINANCEIRO — registro de gastos via WhatsApp (mensagem de texto)
// ============================================================================
// Só responde a mensagens vindas do número pessoal do Anderson
// (ADMIN_FINANCEIRO_WHATSAPP), configurado como variável de ambiente na
// Vercel. Mensagens desse número NUNCA passam pelo menu de atendimento ao
// cliente (Clientes/Funcionários/Orçamento/etc) — são tratadas à parte, no
// topo do handler, antes de qualquer outra lógica.
//
// Fluxo:
//   1. Anderson manda algo como "gastei 50 no mercado" ou "120 combustível
//      da van".
//   2. A IA (Claude Haiku) extrai valor, descrição, categoria e, se der pra
//      identificar, a empresa (LCS ou Van Service).
//   3. Se a empresa não ficou clara, o bot pergunta e guarda o gasto como
//      "pendente" (Firestore) até ele responder "lcs" ou "van".
//   4. Gasto confirmado é salvo em financeiro_lancamentos e o bot responde
//      com a confirmação + total do mês daquela empresa.
//   5. "resumo", "resumo lcs" ou "resumo van" mostram o total do mês atual.
// ============================================================================

const ADMIN_FINANCEIRO_WHATSAPP = process.env.ADMIN_FINANCEIRO_WHATSAPP || "";

// Reduz um número de celular brasileiro a uma forma "canônica" (DDD + 8
// dígitos, sem o código do país e sem o 9º dígito) pra poder comparar dois
// números que representam o mesmo celular mas vieram formatados diferente —
// ex: WhatsApp às vezes manda o remoteJid SEM o 9 (formato antigo), enquanto
// a variável de ambiente foi salva COM o 9. Sem isso, uma comparação exata
// (string === string) falha mesmo sendo o número certo.
function numeroCanonicoBR(raw) {
  let digits = (raw || "").replace(/\D/g, "");
  if (digits.startsWith("55")) digits = digits.slice(2); // remove código do país
  if (digits.length === 11) digits = digits.slice(0, 2) + digits.slice(3); // remove o 9º dígito (DDD + 9 + 8) → DDD + 8
  return digits; // DDD (2) + número (8) = 10 dígitos
}

function numerosBrasileirosEquivalentes(numeroA, numeroB) {
  const a = numeroCanonicoBR(numeroA);
  const b = numeroCanonicoBR(numeroB);
  return Boolean(a) && a === b;
}

const CATEGORIAS_FINANCEIRO = [
  "Combustível",
  "Manutenção de veículo",
  "Materiais e insumos",
  "Uniformes e EPI",
  "Salários e encargos",
  "Aluguel",
  "Impostos e taxas",
  "Marketing e publicidade",
  "Alimentação",
  "Telefone e internet",
  "Serviços terceirizados",
  "Outros",
];

const EMPRESAS_FINANCEIRO = {
  LCS: "LCS Terceirização",
  VAN: "Van Service",
};

function formatarMoeda(valor) {
  return (Number(valor) || 0).toLocaleString("pt-BR", {
    style: "currency",
    currency: "BRL",
  });
}

function normalizarRespostaEmpresa(texto) {
  const t = normalize(texto || "").trim();
  // Estrito: só conta como resposta de confirmação se a mensagem inteira for
  // "lcs" ou "van" (sem mais nada). Antes usava .includes(), o que fazia
  // qualquer mensagem nova que contivesse essas letras em qualquer lugar
  // (ex: "levantei", "quantos", etc.) fechar por engano um lançamento
  // pendente antigo, com o valor/descrição errados.
  if (t === "lcs") return "LCS";
  if (t === "van") return "VAN";
  return null;
}

// Chama a Claude Haiku pra extrair os dados do gasto a partir do texto livre
// mandado pelo Anderson. Responde só JSON (reaproveita extrairJsonDaResposta,
// já usado em outros pontos deste arquivo, pra tolerar pequenas variações de
// formatação da IA).
async function parseGastoComIA(texto) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 300,
      messages: [
        {
          role: "user",
          content:
            `Extraia os dados de um gasto financeiro a partir da mensagem abaixo, escrita em português informal, mandada pelo dono de duas empresas pelo WhatsApp.\n\n` +
            `Mensagem: "${texto}"\n\n` +
            `Empresas possíveis:\n` +
            `- "LCS": empresa de terceirização — limpeza, portaria, zeladoria, condomínios.\n` +
            `- "VAN": Van Service — transporte, van, motorista, passageiros.\n\n` +
            `REGRA CRÍTICA sobre o campo "empresa": você deve ser EXTREMAMENTE conservador. Só preencha "LCS" ou "VAN" quando a mensagem citar EXPLICITAMENTE o nome da empresa (ex: "da lcs", "da van", "van service") ou uma palavra fortissimamente associada só a uma delas (ex: "combustível da van", "material de limpeza pra lcs"). ` +
            `NUNCA adivinhe pela categoria genérica do gasto, pelo valor, ou por "achismo" — um gasto com mercado, conta, boleto, ferramenta, manutenção genérica, etc, SEM mencionar qual empresa, é sempre "empresa": null, mesmo que pareça mais provável de ser uma ou outra. Na dúvida, é SEMPRE null.\n\n` +
            `Exemplos:\n` +
            `"gastei 350 no mercado" → empresa: null (não diz qual empresa)\n` +
            `"gastei 350" → empresa: null (não diz qual empresa)\n` +
            `"120 combustível da van" → empresa: "VAN" (menciona "van" explicitamente)\n` +
            `"comprei material de limpeza, 80 reais" → empresa: "LCS" (limpeza é exclusivo da LCS)\n` +
            `"paguei 200 de manutenção" → empresa: null (manutenção pode ser de qualquer uma das duas)\n\n` +
            `Categorias possíveis (escolha SEMPRE uma destas, a que melhor encaixa): ${CATEGORIAS_FINANCEIRO.join(", ")}.\n\n` +
            `Responda APENAS com um JSON válido, sem markdown, sem texto antes ou depois, exatamente neste formato:\n` +
            `{"valor": 50.00, "descricao": "mercado", "categoria": "Materiais e insumos", "empresa": null}\n\n` +
            `Se a mensagem não tiver um valor numérico (em reais) identificável, responda apenas: {"erro": "sem_valor"}`,
        },
      ],
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(`API Anthropic retornou erro: ${data?.error?.message || res.status}`);
  }
  const textoResposta = data?.content?.find((c) => c.type === "text")?.text;
  if (!textoResposta) throw new Error("IA não retornou resposta.");
  return extrairJsonDaResposta(textoResposta);
}

// Soma os lançamentos do mês atual (America/Sao_Paulo) de uma empresa.
async function totalDoMes(db, empresa) {
  const agora = new Date();

  // Usa a mesma referência de início de ciclo do relatório mensal
  // (relatorio_state/van_mensal.ultimoEnvio) pra LCS e Van Service, em vez
  // do dia 1 do mês calendário — assim o total que aparece aqui no WhatsApp
  // bate com o período do relatório mensal mandado no grupo. Se esse doc
  // ainda não existir (relatório mensal nunca rodou), cai no comportamento
  // antigo (dia 1 do mês) como fallback.
  let inicioPeriodo = new Date(agora.getFullYear(), agora.getMonth(), 1);
  try {
    const cicloSnap = await getDoc(doc(db, "relatorio_state", "van_mensal"));
    if (cicloSnap.exists() && cicloSnap.data().ultimoEnvio?.toDate) {
      inicioPeriodo = cicloSnap.data().ultimoEnvio.toDate();
    }
  } catch (err) {
    console.error("Erro ao ler referência de ciclo do relatório mensal:", err);
  }

  // Filtra só por "empresa" na query (Firestore não precisa de índice composto
  // pra isso) e filtra o período em código — evita depender de criar um índice
  // composto manualmente no console do Firebase pra empresa+criadoEm.
  const snap = await getDocs(
    query(collection(db, "financeiro_lancamentos"), where("empresa", "==", empresa))
  );

  let total = 0;
  snap.forEach((d) => {
    const registro = d.data();
    const dataRegistro = registro.criadoEm?.toDate ? registro.criadoEm.toDate() : null;
    if (dataRegistro && dataRegistro >= inicioPeriodo) {
      total += Number(registro.valor) || 0;
    }
  });
  return total;
}

async function salvarLancamento(db, { phone, empresa, valor, descricao, categoria, textoOriginal }) {
  await addDoc(collection(db, "financeiro_lancamentos"), {
    empresa,
    valor: Number(valor),
    descricao: descricao || "",
    categoria: categoria || "Outros",
    textoOriginal: textoOriginal || "",
    telefoneOrigem: phone,
    criadoEm: serverTimestamp(),
  });
}

async function gerarResumoFinanceiro(db, empresaFiltro) {
  const empresas = empresaFiltro ? [empresaFiltro] : ["LCS", "VAN"];
  const linhas = [];
  for (const emp of empresas) {
    const total = await totalDoMes(db, emp);
    linhas.push(`${emp === "LCS" ? "🏢" : "🚐"} *${EMPRESAS_FINANCEIRO[emp]}*: ${formatarMoeda(total)}`);
  }
  const mesAno = new Date().toLocaleDateString("pt-BR", { month: "long", year: "numeric" });
  return `📊 *Resumo de ${mesAno}*\n\n${linhas.join("\n")}`;
}

async function handleFinanceiroMessage({ db, phone, pushName, text }) {
  const textoLimpo = (text || "").trim();
  if (!textoLimpo) return;

  // Comando de resumo: "resumo", "resumo lcs", "resumo van"
  if (/^resumo\b/i.test(normalize(textoLimpo))) {
    const norm = normalize(textoLimpo);
    const empresaFiltro = norm.includes("van") ? "VAN" : norm.includes("lcs") ? "LCS" : null;
    const resumo = await gerarResumoFinanceiro(db, empresaFiltro);
    await sendText(phone, resumo);
    return;
  }

  const pendingRef = doc(db, "financeiro_pendente", phone);
  const pendingSnap = await getDoc(pendingRef);

  // Um pendente só é válido se: existir, não estiver marcado como já
  // finalizado/cancelado (resquício de versões antigas do código, que só
  // marcavam uma flag em vez de apagar o documento) e tiver menos de 2h.
  // Isso evita que uma mensagem futura qualquer acabe "completando" por
  // engano um gasto antigo que você já nem lembra mais.
  let pendenteValido = null;
  if (pendingSnap.exists()) {
    const dadosPendente = pendingSnap.data();
    const criadoEm = dadosPendente.criadoEm?.toDate ? dadosPendente.criadoEm.toDate() : null;
    const duasHorasMs = 2 * 60 * 60 * 1000;
    const expirado = !criadoEm || Date.now() - criadoEm.getTime() > duasHorasMs;
    if (!dadosPendente.finalizado && !dadosPendente.cancelado && !expirado) {
      pendenteValido = dadosPendente;
    } else if (expirado) {
      await deleteDoc(pendingRef).catch(() => {});
    }
  }

  // Se tem um gasto pendente válido de confirmação de empresa, primeiro
  // checa se essa mensagem é a resposta (lcs/van) ou um cancelamento.
  if (pendenteValido) {
    if (/^cancelar|cancela/i.test(normalize(textoLimpo))) {
      await deleteDoc(pendingRef).catch(() => {});
      await sendText(phone, "❌ Gasto cancelado.");
      return;
    }

    const empresa = normalizarRespostaEmpresa(textoLimpo);
    if (empresa) {
      await salvarLancamento(db, {
        phone,
        empresa,
        valor: pendenteValido.valor,
        descricao: pendenteValido.descricao,
        categoria: pendenteValido.categoria,
        textoOriginal: pendenteValido.textoOriginal,
      });
      await deleteDoc(pendingRef).catch(() => {});
      const total = await totalDoMes(db, empresa);
      await sendText(
        phone,
        `✅ Registrado!\n💰 ${formatarMoeda(pendenteValido.valor)} — ${pendenteValido.descricao || "sem descrição"}\n` +
          `${empresa === "LCS" ? "🏢" : "🚐"} ${EMPRESAS_FINANCEIRO[empresa]} · 🏷️ ${pendenteValido.categoria}\n\n` +
          `📊 Total ${EMPRESAS_FINANCEIRO[empresa]} este mês: ${formatarMoeda(total)}`
      );
      return;
    }

    // Não é "lcs"/"van"/"cancelar" — trata como uma NOVA mensagem (não
    // insiste perguntando de novo, pra não travar o Anderson num loop).
  }

  let parsed;
  try {
    parsed = await parseGastoComIA(textoLimpo);
  } catch (err) {
    console.error("Erro ao interpretar gasto com IA:", err);
    await sendText(
      phone,
      "⚠️ Não consegui entender esse gasto. Tenta algo tipo: \"gastei 50 no mercado\" ou \"120 combustível da van\"."
    );
    return;
  }

  if (parsed?.erro === "sem_valor" || typeof parsed?.valor !== "number" || !parsed.valor) {
    await sendText(
      phone,
      "⚠️ Não achei um valor em reais nessa mensagem. Manda algo tipo: \"gastei 50 no mercado\"."
    );
    return;
  }

  const categoria = CATEGORIAS_FINANCEIRO.includes(parsed.categoria) ? parsed.categoria : "Outros";
  const empresa = parsed.empresa === "LCS" || parsed.empresa === "VAN" ? parsed.empresa : null;

  if (!empresa) {
    await setDoc(pendingRef, {
      valor: parsed.valor,
      descricao: parsed.descricao || "",
      categoria,
      textoOriginal: textoLimpo,
      criadoEm: serverTimestamp(),
    });
    await sendText(
      phone,
      `💰 ${formatarMoeda(parsed.valor)} — ${parsed.descricao || "sem descrição"} (${categoria})\n\n` +
        `Foi gasto da *LCS* ou da *Van Service*? Responde "lcs" ou "van".`
    );
    return;
  }

  await salvarLancamento(db, {
    phone,
    empresa,
    valor: parsed.valor,
    descricao: parsed.descricao,
    categoria,
    textoOriginal: textoLimpo,
  });
  const total = await totalDoMes(db, empresa);
  await sendText(
    phone,
    `✅ Registrado!\n💰 ${formatarMoeda(parsed.valor)} — ${parsed.descricao || "sem descrição"}\n` +
      `${empresa === "LCS" ? "🏢" : "🚐"} ${EMPRESAS_FINANCEIRO[empresa]} · 🏷️ ${categoria}\n\n` +
      `📊 Total ${EMPRESAS_FINANCEIRO[empresa]} este mês: ${formatarMoeda(total)}`
  );
}

/**
 * Roda para toda mensagem ENVIADA pela LCS (fromMe: true). Se não for o eco
 * de uma mensagem que o próprio bot mandou, entendemos que foi um atendente
 * humano respondendo manualmente (pelo app do WhatsApp Business ou pelo
 * CRM) e pausamos o agente nesse contato.
 const BOT_ECHO_WINDOW_MS = 8000;

 */
async function handlePossibleHumanIntervention({ db, phone, messageId, messageTimestamp }) {
  const stateRef = doc(db, "bot_state", phone);
  const stateSnap = await getDoc(stateRef);
  // Se não existe nenhum estado ainda, é porque a LCS está iniciando a
  // conversa com esse número pela primeira vez. Criamos já como pausado —
  // o bot não vai entrar nesse atendimento a não ser que alguém mande "menu".
  if (!stateSnap.exists()) {
    await stopAutoFollowUpParaContato(db, phone);
    await setDoc(stateRef, {
      menu: "main",
      step: 0,
      data: {},
      paused: true,
      pausedReason: "conversa_iniciada_pela_lcs",
      lastBotSentAt: 0,
      lastBotMessageIds: [],
      updatedAt: serverTimestamp(),
    });
    return;
  }

  const state = stateSnap.data();
  const sentIds = state.lastBotMessageIds || [];
  const withinEchoWindow =
    state.lastBotSentAt && messageTimestamp - state.lastBotSentAt < BOT_ECHO_WINDOW_MS;

  const isBotEcho = (messageId && sentIds.includes(messageId)) || withinEchoWindow;
  if (isBotEcho) return;

  // Mensagem humana de verdade: esse contato já está sendo atendido, então a
  // cobrança automática ("Passando para saber se ainda tem interesse...") para
  // de vez. Antes o contador voltava a zero aqui e a cobrança recomeçava dias
  // depois, mesmo com a conversa já encaminhada.
  await stopAutoFollowUpParaContato(db, phone);

  // Com alguém atendendo, a resposta automática da prospecção não entra mais.
  await setDoc(stateRef, { humanoAtendeu: true }, { merge: true });

  if (!state.paused) {
    await setDoc(stateRef, {
      ...state,
      humanoAtendeu: true,
      paused: true,
      pausedReason: "atendimento_humano",
      updatedAt: serverTimestamp(),
    });
  }
}

// ============================================================================
// Mídia (já existia)
// ============================================================================

async function fetchMediaBase64(messageId) {
  try {
    const res = await fetch(
      `${EVOLUTION_BASE_URL}/chat/getBase64FromMediaMessage/${EVOLUTION_INSTANCE}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          apikey: EVOLUTION_TOKEN,
        },
        body: JSON.stringify({
          message: { key: { id: messageId } },
        }),
      }
    );
    if (!res.ok) return null;
    const data = await res.json();
    if (!data?.base64) return null;
    return { base64: data.base64, mimetype: data.mimetype || "application/octet-stream" };
  } catch (err) {
    console.error("Erro ao buscar mídia base64:", err);
    return null;
  }
}

async function uploadMediaToBlob(base64, mimetype, extensionHint) {
  try {
    const buffer = Buffer.from(base64, "base64");
    const ext = extensionHint || mimetype.split("/")[1] || "bin";
    const filename = `whatsapp-media-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
    const blob = await put(filename, buffer, {
      access: "public",
      contentType: mimetype,
      token: process.env.BLOB_READ_WRITE_TOKEN,
    });
    return blob.url;
  } catch (err) {
    console.error("Erro ao enviar mídia para o Blob:", err);
    return null;
  }
}

// ============================================================================
// Prospecção Ativa (antes em nenhum arquivo — novo, trazido direto pra cá
// pelo mesmo motivo do resto: não estourar o limite de 12 Serverless
// Functions do plano Hobby da Vercel).
//
// Fluxo, em 3 chamadas separadas (pra você poder rodar cada etapa quando
// quiser, ou automatizar via cron-job.org com um intervalo entre elas):
//
//   1) action: "prospeccao_buscar"   → busca lugares no Google Places,
//      salva em Firestore (coleção "leads_prospeccao") com status "novo".
//   2) action: "prospeccao_email"    → manda email de apresentação pros
//      leads "novo" que têm email, muda status pra "email_enviado".
//   3) action: "prospeccao_whatsapp" → manda WhatsApp pros leads
//      "email_enviado" há X dias (ou sem email, direto), muda status pra
//      "whatsapp_enviado".
//
// Se o lead responder o WhatsApp, cai no fluxo normal do webhook (mais
// abaixo neste arquivo) como qualquer contato novo — não precisa de nada
// especial aqui pra isso funcionar.
// ============================================================================

function checkProspeccaoSecret(req) {
  if (!PROSPECCAO_SECRET) return true; // sem segredo configurado = sem checagem (defina em produção!)
  return req.headers["x-prospeccao-secret"] === PROSPECCAO_SECRET;
}

// Segmentos padrão pra quando a busca roda sozinha (sem query/segmento no
// corpo da requisição, ex: disparada por um cron diário). Alterna pelo dia,
// assim um único cron rodando todo dia cobre todos os segmentos.
// Cidades atendidas: Porto Alegre + Região Metropolitana.
const CIDADES_PROSPECCAO = [
  "Porto Alegre",
  "Canoas",
  "Gravataí",
  "Cachoeirinha",
  "Viamão",
  "Alvorada",
  "Esteio",
  "Sapucaia do Sul",
  "São Leopoldo",
  "Novo Hamburgo",
  "Guaíba",
  "Eldorado do Sul",
];

// Ciclo de 3 dias, com foco em quem decide por vários condomínios:
// administradoras → condomínios → síndicos profissionais. A cada ciclo completo
// passa pra próxima cidade da lista. "Empresas" ficou só na busca manual: a
// busca genérica trazia multinacionais e lojas sem relação com o serviço.
const SEGMENTOS_PADRAO = [
  { valor: "administradoras", termo: "administradora de condomínios" },
  { valor: "condominios", termo: "condomínios" },
  { valor: "administradoras", termo: "síndico profissional" },
];

function diaDoAno() {
  const agora = new Date();
  const inicio = new Date(agora.getFullYear(), 0, 0);
  return Math.floor((agora - inicio) / 86400000);
}

function segmentoDoDia() {
  const dia = diaDoAno();
  const seg = SEGMENTOS_PADRAO[dia % SEGMENTOS_PADRAO.length];
  const cidade = CIDADES_PROSPECCAO[Math.floor(dia / SEGMENTOS_PADRAO.length) % CIDADES_PROSPECCAO.length];
  return { valor: seg.valor, query: `${seg.termo} em ${cidade} RS`, cidade };
}

// --- 1) Busca de leads via Google Places -----------------------------------

async function buscarLugaresGooglePlaces(queryText) {
  if (!GOOGLE_PLACES_API_KEY) throw new Error("GOOGLE_PLACES_API_KEY não configurada");

  const url = `https://maps.googleapis.com/maps/api/place/textsearch/json?query=${encodeURIComponent(
    queryText
  )}&key=${GOOGLE_PLACES_API_KEY}`;
  const res = await fetch(url);
  const data = await res.json();
  if (data.status !== "OK" && data.status !== "ZERO_RESULTS") {
    throw new Error(`Google Places retornou status ${data.status}: ${data.error_message || ""}`);
  }
  return data.results || [];
}

async function buscarDetalhesLugar(placeId) {
  const fields = "name,international_phone_number,formatted_phone_number,website,formatted_address";
  const url = `https://maps.googleapis.com/maps/api/place/details/json?place_id=${placeId}&fields=${fields}&key=${GOOGLE_PLACES_API_KEY}`;
  const res = await fetch(url);
  const data = await res.json();
  if (data.status !== "OK") return null;
  return data.result || null;
}

// Melhor esforço: tenta achar um email visível na home do site do lugar.
// Não funciona pra todo site (JS-heavy, formulário sem email visível, etc) —
// quando não acha, o lead segue sem email e recebe só o WhatsApp direto.
async function tentarEncontrarEmailNoSite(website) {
  if (!website) return null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const res = await fetch(website, { signal: controller.signal });
    clearTimeout(timeout);
    const html = await res.text();
    // Link "mailto:" é mais confiável que texto solto. Descarta nomes de imagem
    // (logo@2x.png) e endereços técnicos que aparecem no código dos sites.
    const EMAIL = /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g;
    const links = [...html.matchAll(/mailto:([^"'?>\s]+)/gi)].map((m) => m[1]).join(" ");
    const achados = [...(links.match(EMAIL) || []), ...(html.match(EMAIL) || [])];
    return achados.find((e) => !/\.(png|jpe?g|gif|svg|webp|css|js)$|sentry|wixpress|example\.|exemplo\./i.test(e)) || null;
  } catch {
    return null; // site fora do ar, timeout, bloqueio, etc — segue sem email
  }
}

async function rotinaBuscarLeads({ db, queryText, segmento, maxResults, origem }) {
  const lugares = await buscarLugaresGooglePlaces(queryText);
  // maxResults conta só leads NOVOS: antes, os primeiros resultados do Google
  // já estavam salvos e a busca repetida voltava sem nada.
  const maxNovos = maxResults || 20;

  let novos = 0;
  let jaExistiam = 0;

  for (const lugar of lugares) {
    if (novos >= maxNovos) break;
    const placeId = lugar.place_id;
    if (!placeId) continue;

    const leadRef = doc(db, "leads_prospeccao", placeId);
    const existente = await getDoc(leadRef);
    if (existente.exists()) {
      jaExistiam++;
      continue; // nunca sobrescreve um lead que já está em andamento
    }

    const detalhes = await buscarDetalhesLugar(placeId);
    const telefone = detalhes?.international_phone_number || detalhes?.formatted_phone_number || null;
    const website = detalhes?.website || null;
    const email = await tentarEncontrarEmailNoSite(website);

    await setDoc(leadRef, {
      placeId,
      nome: lugar.name || detalhes?.name || "",
      endereco: lugar.formatted_address || detalhes?.formatted_address || "",
      telefone,
      website,
      email,
      segmento: segmento || "",
      buscaUsada: queryText || "",
      status: "novo",
      origemBusca: origem || "desconhecida",
      criadoEm: serverTimestamp(),
    });
    novos++;
  }

  return { encontrados: lugares.length, novos, jaExistiam };
}

// --- 2) Email de apresentação via Resend ------------------------------------

function montarEmailApresentacaoEmpresas(nomeLead) {
  const saudacao = nomeLead ? `Olá, equipe ${nomeLead}!` : "Olá!";
  const subject = "LCS Terceirização — limpeza, portaria e zeladoria";
  const linkWhatsapp = `https://wa.me/${EMPRESA_WHATSAPP_NUMERO}?text=${encodeURIComponent(
    `Olá! Recebi o email da LCS${nomeLead ? ` (${nomeLead})` : ""} e gostaria de saber mais.`
  )}`;
  // Copy simples de propósito — ajuste o texto abaixo à vontade.
  const html = `
    <div style="font-family: sans-serif; font-size: 15px; color: #222; line-height: 1.5;">
      ${
        EMPRESA_LOGO_URL
          ? `<img src="${EMPRESA_LOGO_URL}" alt="LCS Terceirização" style="max-width: 180px; margin-bottom: 16px;" />`
          : ""
      }
      <p>${saudacao}</p>
      <p>
        Somos a <strong>LCS Terceirização</strong>, de Porto Alegre, e atuamos há mais de 10 anos
        com serviços de <strong>limpeza</strong>, <strong>portaria/concierge</strong> e
        <strong>zeladoria</strong> para condomínios e empresas na região.
      </p>
      <p>Alguns dos serviços que oferecemos:</p>
      <ul style="padding-left: 20px; margin: 8px 0;">
        <li><strong>Portaria 24h</strong> — controle de acesso e atendimento, com equipe própria em regime CLT</li>
        <li><strong>Ronda diurna</strong> — prevenção e acompanhamento de fluxos internos</li>
        <li><strong>Limpeza e higienização</strong> — equipe dedicada de áreas comuns e torres</li>
        <li><strong>Zeladoria e manutenção</strong> — reparos elétricos e hidráulicos, pequenos reparos e conservação predial</li>
        <li><strong>Jardinagem</strong> — manutenção periódica de áreas verdes</li>
      </ul>
      <p>
        Gostaríamos de apresentar nossos serviços e entender se há alguma necessidade que
        possamos ajudar a resolver hoje.${
          EMPRESA_PRESENTATION_URL
            ? ` <a href="${EMPRESA_PRESENTATION_URL}">Clique aqui para ver nossa apresentação institucional em PDF</a>.`
            : ""
        }
      </p>
      <p style="margin: 20px 0;">
        <a
          href="${linkWhatsapp}"
          style="background: #25D366; color: #ffffff; text-decoration: none; padding: 10px 18px; border-radius: 6px; font-weight: bold; display: inline-block;"
        >
          💬 Falar no WhatsApp agora
        </a>
      </p>
      <p>
        Ou, se preferir, pode responder direto este email.
      </p>
      <p>Abraço,<br/>Equipe LCS Terceirização</p>
    </div>
  `;
  return { subject, html };
}


function escaparHtml(texto) {
  return String(texto || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function linkDescadastro(leadId) {
  return `${PROSPECCAO_BASE_URL}/api/whatsapp-webhook?descadastro=${encodeURIComponent(leadId || "")}`;
}

// Email novo (dez/2026) para condomínios e administradoras de condomínio.
// HTML em tabelas com estilo inline, que é o formato que funciona no Gmail,
// Outlook e celular.
function montarEmailCondominios(nomeLead, segmento, leadId) {
  const nome = escaparHtml(nomeLead || "seu condomínio");
  const ehAdministradora = segmento === "administradoras";

  const subject = ehAdministradora
    ? `${nomeLead || "Administradora"}: limpeza, portaria e zeladoria para os seus condomínios`
    : `${nomeLead || "Seu condomínio"}: limpeza, portaria e zeladoria com uma só empresa`;

  const preheader = "Limpeza, portaria e zeladoria para condomínios de Porto Alegre e região, com contratos já adequados ao fim da escala 6x1.";
  const faixa = ehAdministradora ? `Para a equipe da ${nome}` : `Para o síndico e o conselho do ${nome}`;
  const apresentacao = ehAdministradora
    ? `Sou o Anderson, diretor da <strong>LCS Terceirização</strong>. Escrevo para apresentar nossos serviços à <strong>${nome}</strong> e aos condomínios que vocês administram. Fornecemos a equipe completa, com supervisão, reposição de faltas e toda a parte trabalhista por nossa conta.`
    : `Sou o Anderson, diretor da <strong>LCS Terceirização</strong>. Escrevo para apresentar nossos serviços ao <strong>${nome}</strong>. Fornecemos a equipe completa, com supervisão, reposição de faltas e toda a parte trabalhista por nossa conta.`;

  const linkWhatsapp = `https://wa.me/${EMPRESA_WHATSAPP_NUMERO}?text=${encodeURIComponent(
    `Olá, recebi o e-mail da LCS${nomeLead ? ` (${nomeLead})` : ""} e gostaria de um orçamento para o condomínio.`
  )}`;
  const linkSair = linkDescadastro(leadId);
  const linkPdf = EMPRESA_PRESENTATION_URL
    ? `<p style="margin:12px 0 0;font-size:13px;color:#6b7280;"><a href="${EMPRESA_PRESENTATION_URL}" target="_blank" style="color:#163a63;">Ver a apresentação institucional em PDF</a></p>`
    : "";

  const cardServico = (titulo, texto, lado) => `
          <td width="50%" valign="top" style="padding:${lado === "esq" ? "0 6px 12px 0" : "0 0 12px 6px"};">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f7fb;border-radius:8px;border-left:4px solid #f5b82e;">
              <tr><td style="padding:16px;">
                <p style="margin:0 0 6px;font-size:16px;font-weight:bold;color:#0f2a4a;">${titulo}</p>
                <p style="margin:0;font-size:13px;line-height:19px;color:#4b5563;">${texto}</p>
              </td></tr>
            </table>
          </td>`;

  const itemLista = (texto) =>
    `<tr><td width="26" valign="top" style="color:#16a34a;font-weight:bold;">✓</td><td style="padding-bottom:8px;">${texto}</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="pt-BR">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>LCS Terceirização</title></head>
<body style="margin:0;padding:0;background:#eef1f5;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${preheader}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f5;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:10px;overflow:hidden;">
  <tr>
    <td style="background:#0f2a4a;padding:26px 32px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        <td style="font-size:24px;font-weight:bold;color:#ffffff;letter-spacing:1px;">LCS<span style="color:#f5b82e;">.</span></td>
        <td align="right" style="font-size:12px;color:#b9c7d8;">Terceirização de serviços<br>Porto Alegre · RS</td>
      </tr></table>
    </td>
  </tr>
  <tr>
    <td style="background:#163a63;padding:34px 32px 30px;">
      <p style="margin:0 0 10px;font-size:13px;color:#f5b82e;font-weight:bold;text-transform:uppercase;letter-spacing:1px;">${faixa}</p>
      <h1 style="margin:0 0 14px;font-size:26px;line-height:32px;color:#ffffff;">Seu condomínio limpo, seguro e bem cuidado, com uma única empresa.</h1>
      <p style="margin:0;font-size:15px;line-height:23px;color:#dbe4ef;">Há mais de 10 anos a LCS cuida de condomínios residenciais e comerciais em Porto Alegre e na Região Metropolitana.</p>
    </td>
  </tr>
  <tr>
    <td style="padding:30px 32px 6px;font-size:15px;line-height:24px;color:#374151;">
      <p style="margin:0 0 14px;">Olá, tudo bem?</p>
      <p style="margin:0 0 14px;">${apresentacao}</p>
    </td>
  </tr>
  <tr>
    <td style="padding:10px 32px 4px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
        <tr>${cardServico("🧹 Limpeza", "Áreas comuns, garagens, halls e vidros, com material e rotina definidos.", "esq")}${cardServico("🛡️ Portaria", "Porteiros 12h ou 24h, controle de acesso e recebimento de encomendas.", "dir")}</tr>
        <tr>${cardServico("🔧 Zeladoria", "Manutenção preventiva, pequenos reparos e conservação do prédio.", "esq")}${cardServico("📲 Automação de portaria", "Leitor facial, tag RFID para veículos e app de acesso com QR Code.", "dir")}</tr>
      </table>
    </td>
  </tr>
  <tr>
    <td style="padding:8px 32px 6px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fff8e6;border:1px solid #f5d98a;border-radius:8px;">
        <tr><td style="padding:18px 20px;">
          <p style="margin:0 0 6px;font-size:15px;font-weight:bold;color:#7a5300;">⏰ Fim da escala 6x1: seu contrato já está pronto?</p>
          <p style="margin:0;font-size:14px;line-height:21px;color:#5c4400;">Com a nova jornada em vigor a partir de 16/12/2026, muitos condomínios vão precisar rever escalas e custos. Nossos contratos já estão adequados, e montamos a melhor escala para o seu prédio sem surpresas na taxa condominial.</p>
        </td></tr>
      </table>
    </td>
  </tr>
  <tr>
    <td style="padding:22px 32px 4px;">
      <p style="margin:0 0 12px;font-size:17px;font-weight:bold;color:#0f2a4a;">Por que os condomínios escolhem a LCS</p>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:14px;line-height:21px;color:#374151;">
        ${itemLista("Mais de 10 anos atendendo Porto Alegre e Região Metropolitana")}
        ${itemLista("Cobertura imediata de faltas e férias, sem o posto ficar vazio")}
        ${itemLista("Encargos trabalhistas em dia e documentação disponível ao síndico")}
        ${itemLista("Um único contato para limpeza, portaria e zeladoria")}
      </table>
    </td>
  </tr>
  <tr>
    <td align="center" style="padding:22px 32px 8px;">
      <p style="margin:0 0 16px;font-size:15px;line-height:23px;color:#374151;">Fazemos uma <strong>visita técnica e o orçamento sem custo</strong>. Basta responder este e-mail ou chamar no WhatsApp:</p>
      <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
        <td align="center" style="background:#25d366;border-radius:8px;">
          <a href="${linkWhatsapp}" target="_blank" style="display:inline-block;padding:15px 30px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;">💬 Pedir orçamento no WhatsApp</a>
        </td>
      </tr></table>
      <p style="margin:14px 0 0;font-size:13px;color:#6b7280;">ou visite <a href="https://lcsterceirizacaors.com.br" target="_blank" style="color:#163a63;">lcsterceirizacaors.com.br</a></p>
      ${linkPdf}
    </td>
  </tr>
  <tr>
    <td style="padding:26px 32px 28px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-top:1px solid #e5e7eb;">
        <tr><td style="padding-top:18px;font-size:14px;line-height:21px;color:#374151;">
          Atenciosamente,<br>
          <strong style="color:#0f2a4a;">Anderson Veloso Porto</strong><br>
          Diretor · LCS Terceirização<br>
          WhatsApp (51) 99889-3033 · lcs@lcsterceirizacao.com.br
        </td></tr>
      </table>
    </td>
  </tr>
  <tr>
    <td style="background:#f4f7fb;padding:18px 32px;font-size:11px;line-height:17px;color:#8a94a3;text-align:center;">
      LCS Terceirização · CNPJ 19.206.146/0001-16 · Av. Juca Batista, 1700/201 · Porto Alegre/RS<br>
      Você recebeu esta mensagem porque este contato está publicado no site ou no perfil do Google de ${nome}.<br>
      Não quer mais receber? <a href="${linkSair}" style="color:#8a94a3;">Clique aqui para sair da lista</a>.
    </td>
  </tr>
</table>
</td></tr>
</table>
</body>
</html>`;
  return { subject, html, linkSair };
}

// Escolhe o modelo de email pelo segmento do lead.
function montarEmailApresentacao(nomeLead, segmento, leadId) {
  if (segmento === "condominios" || segmento === "administradoras") {
    return montarEmailCondominios(nomeLead, segmento, leadId);
  }
  const email = montarEmailApresentacaoEmpresas(nomeLead);
  return { ...email, linkSair: linkDescadastro(leadId) };
}

// --- Controle de limite diário (compartilhado entre email e WhatsApp) ------
// Cada canal ("email" ou "whatsapp") tem seu próprio contador por dia,
// guardado em prospeccao_limites/{canal}_{AAAA-MM-DD}. Persistido no
// Firestore pra valer mesmo se a action for chamada mais de uma vez no
// mesmo dia (ex: um teste manual + o cron do mesmo dia).

// Pausa de fim de ano: os envios automáticos voltam nesta data (inclusive).
const PROSPECCAO_VOLTA_EM = "2027-01-04";

// Horário de Porto Alegre (UTC-3, sem horário de verão).
function agoraEmPortoAlegre() {
  const d = new Date(Date.now() - 3 * 60 * 60 * 1000);
  return { data: d.toISOString().slice(0, 10), hora: d.getUTCHours(), diaSemana: d.getUTCDay() };
}

// Motivo pra o envio automático não sair agora, ou null se pode sair.
// Os botões da tela de Prospecção não passam por aqui.
function motivoParaNaoEnviarAgora(canal) {
  const { data, hora, diaSemana } = agoraEmPortoAlegre();
  if (data < PROSPECCAO_VOLTA_EM) return `pausado até ${PROSPECCAO_VOLTA_EM}`;
  if (canal === "whatsapp" && (diaSemana === 0 || diaSemana === 6)) return "fim de semana";
  if (canal === "whatsapp" && (hora < 8 || hora >= 12)) return "fora do horário da manhã";
  return null;
}

// Cron da Vercel (vercel.json), dias úteis às 9h30. A chamada não traz segredo:
// quem abrir o endereço só consegue antecipar o envio do próprio dia, porque
// cada data roda uma vez só e dentro do horário permitido.
async function handleCronWhatsappProspeccao(res, db) {
  const motivo = motivoParaNaoEnviarAgora("whatsapp");
  if (motivo) {
    console.log(`[prospeccao] whatsapp (cron da manhã): não enviado, ${motivo}`);
    return res.status(200).json({ ok: true, enviados: 0, motivo });
  }
  const { data } = agoraEmPortoAlegre();
  const travaRef = doc(db, "prospeccao_limites", `cron_whatsapp_${data}`);
  const livre = await runTransaction(db, async (tx) => {
    if ((await tx.get(travaRef)).exists()) return false;
    tx.set(travaRef, { iniciadoEm: serverTimestamp() });
    return true;
  });
  if (!livre) return res.status(200).json({ ok: true, enviados: 0, motivo: "já rodou hoje" });
  try {
    const resultado = await rotinaEnviarWhatsapp({ db, origem: "cron" });
    console.log("[prospeccao] whatsapp (cron da manhã):", JSON.stringify(resultado));
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("[prospeccao] erro no cron da manhã:", err);
    return res.status(500).json({ error: "Erro na prospecção." });
  }
}

function dataDeHojeStr() {
  return new Date().toISOString().slice(0, 10); // AAAA-MM-DD
}

async function contadorDiario(db, canal) {
  const ref = doc(db, "prospeccao_limites", `${canal}_${dataDeHojeStr()}`);
  const snap = await getDoc(ref);
  const enviadosHoje = snap.exists() ? snap.data().enviados || 0 : 0;
  return { ref, enviadosHoje };
}

async function enviarEmailResend({ to, nomeLead, segmento, leadId }) {
  if (!RESEND_API_KEY || !RESEND_FROM_EMAIL) {
    return { ok: false, error: "RESEND_API_KEY ou RESEND_FROM_EMAIL não configurados" };
  }
  const { subject, html, linkSair } = montarEmailApresentacao(nomeLead, segmento, leadId);
  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${RESEND_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: `${RESEND_FROM_NAME} <${RESEND_FROM_EMAIL}>`,
        to,
        reply_to: "lcs@lcsterceirizacao.com.br",
        subject,
        html,
        // Botão "cancelar inscrição" nativo do Gmail/Outlook — ajuda a não cair no spam.
        headers: {
          "List-Unsubscribe": `<${linkSair}>`,
          "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
        },
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      const error = data?.message || "Erro ao enviar email";
      return { ok: false, error, emailInvalido: res.status === 422 && /\bto\b\W*field/i.test(error) };
    }
    return { ok: true, data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// --- Fila de envio -----------------------------------------------------------
// Antes, a consulta pegava só os primeiros 15 leads "novo" (10 no WhatsApp) em
// ordem fixa. Quem não tinha email ou telefone nunca saía da frente, e quando
// esses enchiam a janela ninguém mais era enviado, sem erro nenhum. Agora a
// fila inteira é lida e só entram os leads que dá pra contatar.
const FILA_MAX_LEITURA = 1000;
const MAX_FALHAS_SEGUIDAS = 2; // serviço fora do ar: para e tenta amanhã
const PRIORIDADE_SEGMENTO = { administradoras: 0, condominios: 1 };

async function lerLeadsPorStatus(db, status) {
  const snap = await getDocs(
    query(collection(db, "leads_prospeccao"), where("status", "==", status), limit(FILA_MAX_LEITURA))
  );
  return snap.docs
    .map((d) => ({ id: d.id, lead: d.data() }))
    .filter(({ lead }) => !lead.respondeuEm); // já respondeu: atendimento humano
}

// Quem falhou vai pro fim da fila; depois administradoras, condomínios e o
// resto; empate, o mais antigo primeiro.
function ordenarFila(itens) {
  const chave = ({ lead }) => [
    lead.tentativasEnvio || 0,
    PRIORIDADE_SEGMENTO[lead.segmento] ?? 2,
    lead.criadoEm?.toMillis?.() || 0,
  ];
  return itens.sort((a, b) => {
    const [ka, kb] = [chave(a), chave(b)];
    return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
  });
}

const temEmail = (lead) => Boolean(lead.email) && !lead.emailInvalido;

// DDD + 8 ou 9 dígitos. 0800, 4004 etc. não recebem WhatsApp.
function telefonePodeTerWhatsapp(telefone) {
  let d = String(telefone || "").replace(/\D/g, "").replace(/^0/, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  return /^[1-9]{2}\d{8,9}$/.test(d);
}

async function marcarParaLigar(db, id, motivo) {
  await updateDoc(doc(db, "leads_prospeccao", id), { status: "ligar", motivoParado: motivo });
}

async function registrarFalhaEnvio(db, id, lead, erro) {
  await updateDoc(doc(db, "leads_prospeccao", id), {
    tentativasEnvio: (lead.tentativasEnvio || 0) + 1,
    ultimoErroEnvio: String(erro || "Erro desconhecido").slice(0, 200),
    ultimoErroEm: serverTimestamp(),
  });
}

async function rotinaEnviarEmails({ db, origem }) {
  const { ref: limiteRef, enviadosHoje } = await contadorDiario(db, "email");
  const vagasHoje = Math.max(0, PROSPECCAO_LIMITE_DIARIO - enviadosHoje);

  if (vagasHoje === 0) {
    return { enviados: 0, limiteDiarioAtingido: true, enviadosHoje, limite: PROSPECCAO_LIMITE_DIARIO };
  }

  const novos = await lerLeadsPorStatus(db, "novo");
  const fila = ordenarFila(novos.filter(({ lead }) => temEmail(lead)));

  let enviados = enviadosHoje;
  let falhas = 0;
  let falhasSeguidas = 0;

  for (const { id, lead } of fila) {
    if (enviados - enviadosHoje >= vagasHoje) break; // bateu o limite de hoje
    if (falhasSeguidas >= MAX_FALHAS_SEGUIDAS) break;

    const resultado = await enviarEmailResend({
      to: lead.email,
      nomeLead: lead.nome,
      segmento: lead.segmento,
      leadId: id,
    });
    if (resultado.ok) {
      await updateDoc(doc(db, "leads_prospeccao", id), {
        status: "email_enviado",
        emailEnviadoEm: serverTimestamp(),
        origemEmail: origem || "desconhecida",
      });
      enviados++;
      falhasSeguidas = 0;
      await setDoc(limiteRef, { enviados, atualizadoEm: serverTimestamp() }, { merge: true });
    } else {
      falhas++;
      console.error(`Falha ao enviar email pro lead ${id}:`, resultado.error);
      if (resultado.emailInvalido) {
        // Endereço errado: o lead passa a valer como "sem email" e vai pro WhatsApp.
        await updateDoc(doc(db, "leads_prospeccao", id), { emailInvalido: true });
      } else {
        falhasSeguidas++;
        await registrarFalhaEnvio(db, id, lead, resultado.error);
      }
    }
  }

  return {
    avaliados: novos.length,
    enviadosNestaChamada: enviados - enviadosHoje,
    enviadosHojeNoTotal: enviados,
    limite: PROSPECCAO_LIMITE_DIARIO,
    semEmail: novos.length - fila.length,
    falhas,
  };
}

// --- Webhook do Resend (marca quando o lead abriu ou clicou no email) ------
// Configurar no painel do Resend: Webhooks → Add Endpoint → mesma URL deste
// arquivo (/api/whatsapp-webhook) → eventos "email.opened" e "email.clicked".
// IMPORTANTE: o Resend só manda "email.opened" se o open tracking estiver
// habilitado na conta (Resend → Settings → verificar se está ativo).
async function handleResendWebhook(req, res, db) {
  const tipo = req.body?.type || "";
  const toList = req.body?.data?.to;
  const toEmail = Array.isArray(toList) ? toList[0] : toList;

  if (!toEmail || (tipo !== "email.opened" && tipo !== "email.clicked")) {
    return res.status(200).json({ ok: true, skipped: true });
  }

  const q = query(
    collection(db, "leads_prospeccao"),
    where("email", "==", toEmail),
    where("status", "==", "email_enviado"),
    limit(1)
  );
  const snap = await getDocs(q);
  if (snap.empty) {
    return res.status(200).json({ ok: true, skipped: true, reason: "lead não encontrado" });
  }

  await updateDoc(doc(db, "leads_prospeccao", snap.docs[0].id), {
    interagiuEmail: true,
    interagiuEmailEm: serverTimestamp(),
    tipoInteracaoEmail: tipo,
  });

  return res.status(200).json({ ok: true });
}

// --- 3) WhatsApp de follow-up -----------------------------------------------
// Só manda pra quem de fato ABRIU ou CLICOU no email (marcado via webhook do
// Resend acima) — não manda mais só porque passou um tempo desde o envio.

// O Google traz nomes como "Auxiliadora | Administradora de Condomínios em POA".
// Fica só a primeira parte, sem os símbolos que o WhatsApp usa pra formatar.
function nomeCurtoLead(nomeLead) {
  const limpo = String(nomeLead || "").replace(/[*_~`]/g, "").replace(/\s+/g, " ").trim();
  const partes = limpo.split(/\s*[|•:]\s*|\s+[-–—]\s+/).filter(Boolean);
  const primeira = partes[0] || "";
  const generica = /^(condom[ií]nio|edif[ií]cio|residencial|administradora( de condom[ií]nios)?|s[ií]ndic[oa]( profissional)?)$/i;
  const nome = generica.test(primeira) && partes[1] ? partes[1] : primeira;
  return nome.length >= 3 && nome.length <= 50 && !generica.test(nome) ? nome : "";
}

// Síndico profissional é salvo no segmento "administradoras" (mesmo email), mas
// no WhatsApp recebe um texto próprio.
function ehSindicoProfissional(lead) {
  return /s[ií]ndic/i.test(`${lead?.buscaUsada || ""} ${lead?.nome || ""}`);
}

function montarMensagemWhatsappProspeccao(lead) {
  const nome = nomeCurtoLead(lead?.nome);
  const rodape = `_Se não for do seu interesse, é só me dizer que não envio mais._`;
  const saudacao = `Olá, tudo bem? 👋\n`;

  if (lead?.segmento === "condominios") {
    return (
      saudacao +
      `Sou o Anderson, da *LCS Terceirização*. Há mais de 10 anos cuidamos de condomínios em Porto Alegre:\n\n` +
      `🛡️ Portaria\n🧹 Limpeza\n🔧 Zeladoria\n\n` +
      `Queria oferecer ao ${nome ? `*${nome}*` : "seu condomínio"} uma *visita e um orçamento sem custo*, ` +
      `já com a escala nova, depois do fim da 6x1.\n\n` +
      `Falo com você mesmo ou com o síndico? 😊\n\n` +
      rodape
    );
  }
  if (ehSindicoProfissional(lead)) {
    return (
      saudacao +
      `Sou o Anderson, da *LCS Terceirização*, aqui de Porto Alegre.\n\n` +
      `Ajudamos síndicos a ter menos dor de cabeça com equipe:\n\n` +
      `🛡️ Portaria, limpeza e zeladoria\n🔄 Cobertura de faltas e férias\n📲 Um contato só para resolver tudo\n\n` +
      `Algum dos seus condomínios está revendo contrato ou escala agora? 😊\n\n` +
      rodape
    );
  }
  if (lead?.segmento === "administradoras") {
    return (
      saudacao +
      `Sou o Anderson, da *LCS Terceirização*, aqui de Porto Alegre.\n\n` +
      `⏰ Com o *fim da escala 6x1*, muitos condomínios estão revendo portaria e limpeza. Com a LCS, vocês têm:\n\n` +
      `✅ Contratos já adequados à nova escala\n✅ Cobertura de faltas e férias\n` +
      `✅ Portaria, limpeza e zeladoria com um só contato\n\n` +
      `Quem cuida dos orçamentos de terceirizados aí${nome ? ` na *${nome}*` : ""}? 😊\n\n` +
      rodape
    );
  }
  return (
    `Olá! Somos da *LCS Terceirização*, de Porto Alegre 👋\n\n` +
    `Trabalhamos com *limpeza, portaria e zeladoria* pra condomínios e empresas, e gostaríamos ` +
    `de apresentar nossos serviços${nome ? ` pro time da *${nome}*` : ""}.\n\n` +
    `Faz sentido conversarmos rapidinho? 😊\n\n` +
    rodape
  );
}

// Número que já está no CRM ou que já trocou mensagem com a LCS não recebe
// apresentação de prospecção.
async function jaConversouComNumero(db, telefone) {
  const numeros = variantesTelefone(telefone).filter((v) => /^\d+$/.test(v));
  if (numeros.length === 0) return false;
  const contatos = await getDocs(query(collection(db, "contacts"), where("whatsapp", "in", numeros), limit(1)));
  if (!contatos.empty) return true;
  for (const numero of numeros) {
    if ((await getDoc(doc(db, "bot_state", numero))).exists()) return true;
  }
  return false;
}

async function rotinaEnviarWhatsapp({ db, origem }) {
  const { ref: limiteRef, enviadosHoje } = await contadorDiario(db, "whatsapp");
  const vagasHoje = Math.max(0, PROSPECCAO_LIMITE_DIARIO - enviadosHoje);

  if (vagasHoje === 0) {
    return { enviados: 0, limiteDiarioAtingido: true, enviadosHoje, limite: PROSPECCAO_LIMITE_DIARIO };
  }

  // Dois grupos elegíveis pro WhatsApp:
  //  1) quem recebeu email e interagiu (abriu/clicou) — comportamento normal.
  //  2) quem nunca teve email pra começo de conversa (não tem como
  //     "interagir" com algo que nunca recebeu) mas tem telefone — esses vão
  //     direto pro WhatsApp com a mesma mensagem padrão.
  const [comEmail, novos] = await Promise.all([
    lerLeadsPorStatus(db, "email_enviado"),
    lerLeadsPorStatus(db, "novo"),
  ]);
  const candidatos = [
    ...ordenarFila(comEmail.filter(({ lead }) => lead.interagiuEmail === true)),
    ...ordenarFila(novos.filter(({ lead }) => !temEmail(lead))),
  ];

  // Sem número que receba WhatsApp: sai da fila e aparece como "Ligar" na tela.
  const semNumero = candidatos.filter(({ lead }) => !telefonePodeTerWhatsapp(lead.telefone));
  await Promise.all(
    semNumero.map(({ id, lead }) =>
      marcarParaLigar(db, id, lead.telefone ? "Telefone não recebe WhatsApp" : "Sem telefone no Google")
    )
  );
  const fila = candidatos.filter(({ lead }) => telefonePodeTerWhatsapp(lead.telefone));

  let enviados = enviadosHoje;
  let semWhatsapp = 0;
  let falhas = 0;
  let falhasSeguidas = 0;
  let avaliados = 0;
  let jaConversou = 0;

  for (const { id, lead } of fila) {
    if (enviados - enviadosHoje >= vagasHoje) break; // bateu o limite de hoje
    if (falhasSeguidas >= MAX_FALHAS_SEGUIDAS) break;
    if (avaliados >= PROSPECCAO_LIMITE_DIARIO * 3) break; // não estourar o tempo da função
    avaliados++;

    if (await jaConversouComNumero(db, lead.telefone)) {
      jaConversou++;
      await marcarParaLigar(db, id, "Você já conversou com este número");
      continue;
    }

    const resultado = await sendText(lead.telefone, montarMensagemWhatsappProspeccao(lead));
    if (resultado.ok) {
      // O PDF não vai na primeira mensagem: o Anderson manda quando o lead responder.
      await updateDoc(doc(db, "leads_prospeccao", id), {
        status: "whatsapp_enviado",
        whatsappEnviadoEm: serverTimestamp(),
        origemWhatsapp: origem || "desconhecida",
      });
      enviados++;
      falhasSeguidas = 0;
      await setDoc(limiteRef, { enviados, atualizadoEm: serverTimestamp() }, { merge: true });
      // Pausa entre envios pra reduzir o risco de o número ser sinalizado
      // por volume — não elimina o risco, só reduz.
      await new Promise((resolve) => setTimeout(resolve, 3000));
    } else if (resultado.semWhatsapp) {
      semWhatsapp++;
      await marcarParaLigar(db, id, "Número não tem WhatsApp");
    } else {
      falhas++;
      falhasSeguidas++;
      console.error(`Falha ao enviar WhatsApp pro lead ${id}:`, resultado.error);
      await registrarFalhaEnvio(db, id, lead, resultado.error);
    }
  }

  return {
    avaliados,
    enviadosNestaChamada: enviados - enviadosHoje,
    enviadosHojeNoTotal: enviados,
    limite: PROSPECCAO_LIMITE_DIARIO,
    semTelefone: semNumero.length,
    semWhatsapp,
    jaConversou,
    falhas,
  };
}

// --- 4) Resposta do lead ----------------------------------------------------
// Quando um lead abordado responde no WhatsApp (ou clica no botão de WhatsApp
// do email), o lead vai pra lista "Responderam" da tela de Prospecção, o menu
// automático é pausado nessa conversa e o Anderson recebe um aviso.

// Quem recebe o aviso. Aceita mais de um número, separados por vírgula.
const PROSPECCAO_AVISO_WHATSAPP =
  process.env.PROSPECCAO_AVISO_WHATSAPP || process.env.ADMIN_FINANCEIRO_WHATSAPP || "";

// Resposta que chega menos de 1 minuto depois do nosso envio costuma ser a
// saudação automática do WhatsApp Business do lead.
const JANELA_RESPOSTA_AUTOMATICA_MS = 60 * 1000;

// O Google salva o telefone formatado ("+55 51 99999-8888") e o WhatsApp manda
// só dígitos, às vezes sem o 9. Gera as formas possíveis do mesmo número.
function variantesTelefone(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length >= 12 && d.startsWith("55")) d = d.slice(2);
  if (d.length !== 10 && d.length !== 11) return [];
  const ddd = d.slice(0, 2);
  const numero = d.slice(2);
  const numeros = [numero];
  if (numero.length === 9) numeros.push(numero.slice(1));
  else numeros.push("9" + numero);
  return numeros.flatMap((n) => {
    const f = `${n.slice(0, -4)}-${n.slice(-4)}`;
    return [`+55 ${ddd} ${f}`, `(${ddd}) ${f}`, `55${ddd}${n}`];
  });
}

function veioDoEmailProspeccao(texto) {
  return /recebi o e-?mail da lcs/i.test(texto || "");
}

async function encontrarLeadQueRespondeu(db, { phone, pushName, texto }) {
  const leadsRef = collection(db, "leads_prospeccao");
  const abordado = (d) => Boolean(d.data().emailEnviadoEm || d.data().whatsappEnviadoEm || d.data().respondeuEm);

  const variantes = variantesTelefone(phone);
  if (variantes.length === 0) return null;

  const porTelefone = await getDocs(query(leadsRef, where("telefone", "in", variantes)));
  const achado = porTelefone.docs.find(abordado);
  if (achado) return achado.ref;

  // Já respondeu antes por um número diferente do que está no Google.
  const porResposta = await getDocs(query(leadsRef, where("telefoneResposta", "==", phone), limit(1)));
  if (!porResposta.empty) return porResposta.docs[0].ref;

  if (!veioDoEmailProspeccao(texto)) return null;

  // Clicou no botão do email: o nome do lead vem entre parênteses na mensagem.
  const nome = texto.match(/da lcs \((.+)\) e gostaria/i)?.[1];
  if (nome) {
    const porNome = await getDocs(query(leadsRef, where("nome", "==", nome)));
    const abordados = porNome.docs.filter(abordado);
    if (abordados.length === 1) return abordados[0].ref;
  }

  // Emails antigos não levavam o nome: registra como lead novo já respondido.
  const ref = doc(db, "leads_prospeccao", `wa_${phone}`);
  await setDoc(
    ref,
    {
      nome: nome || pushName || "Contato vindo do email",
      telefone: null,
      email: null,
      origemBusca: "email",
      status: "respondeu",
      criadoEm: serverTimestamp(),
    },
    { merge: true }
  );
  return ref;
}

async function registrarRespostaProspeccao({ db, phone, pushName, texto, contactStatus }) {
  // Quem já é cliente ou funcionário não é resposta de prospecção.
  if (["cliente", "contrato", "funcionario"].includes(contactStatus)) return;

  const leadRef = await encontrarLeadQueRespondeu(db, { phone, pushName, texto });
  if (!leadRef) return;

  // Transação: se o lead mandar várias mensagens seguidas, só uma gera aviso.
  const r = await runTransaction(db, async (tx) => {
    const lead = (await tx.get(leadRef)).data() || {};
    const enviadoMs = lead.whatsappEnviadoEm?.toMillis?.() || 0;
    const talvezAutomatica = enviadoMs > 0 && Date.now() - enviadoMs < JANELA_RESPOSTA_AUTOMATICA_MS;
    const primeira = !lead.respondeuEm;
    // Se a primeira parecia automática, avisa de novo na primeira de verdade.
    const avisar = primeira || (lead.respostaTalvezAutomatica === true && !talvezAutomatica);

    const dados = {
      ultimaResposta: String(texto || "").slice(0, 500),
      ultimaRespostaEm: serverTimestamp(),
      telefoneResposta: phone,
    };
    if (primeira) {
      dados.respondeuEm = serverTimestamp();
      if (lead.status !== "descadastrado") dados.status = "respondeu";
    }
    if (avisar) {
      dados.respostaTalvezAutomatica = talvezAutomatica;
      dados.atendidoEm = null;
    }
    tx.set(leadRef, dados, { merge: true });
    return { primeira, avisar, talvezAutomatica, enviouWhatsapp: enviadoMs > 0, nome: lead.nome || pushName || "Lead" };
  });

  if (r.primeira) {
    const estadoRef = doc(db, "bot_state", phone);
    const antes = await getDoc(estadoRef);
    // Conversa que alguém da LCS abriu na mão (não foi a mensagem da prospecção).
    const abertaPorHumano =
      antes.exists() && antes.data().pausedReason === "conversa_iniciada_pela_lcs" && !r.enviouWhatsapp;
    await setDoc(
      estadoRef,
      {
        menu: "main",
        step: 0,
        data: {},
        paused: true,
        pausedReason: "respondeu_prospeccao",
        ...(abertaPorHumano ? { humanoAtendeu: true } : {}),
        updatedAt: serverTimestamp(),
      },
      { merge: true }
    );
  }
  if (r.avisar) await avisarRespostaProspeccao({ r, phone, pushName, texto });
  if (!r.talvezAutomatica) {
    await responderLeadAutomaticamente({ db, leadRef, phone, texto, nomeLead: r.nome });
  }
}

async function enviarAvisoProspeccao(aviso) {
  for (const numero of PROSPECCAO_AVISO_WHATSAPP.split(",").map((n) => n.trim()).filter(Boolean)) {
    const envio = await sendText(numero, aviso);
    if (!envio.ok) console.error("Falha ao avisar resposta da prospecção:", envio.error);
  }
  if (!PROSPECCAO_AVISO_WHATSAPP) console.error("Resposta da prospecção sem número de aviso configurado.");
}

async function avisarRespostaProspeccao({ r, phone, pushName, texto }) {

  const aviso =
    `🎯 *Resposta da prospecção!*\n\n` +
    `*${r.nome}*\n` +
    (pushName && pushName !== r.nome ? `Contato: ${pushName}\n` : "") +
    `WhatsApp: ${formatarTelefoneExibicao(phone)}\n\n` +
    `💬 "${String(texto || "").slice(0, 500)}"\n\n` +
    (r.talvezAutomatica ? `⚠️ Chegou logo após o envio, pode ser mensagem automática deles.\n\n` : "") +
    `O menu automático está pausado. Responda pelo WhatsApp da LCS.`;
  await enviarAvisoProspeccao(aviso);
}

// --- 5) Resposta automática ao lead -----------------------------------------
// Só dois casos: a pessoa pede a apresentação por email, ou mostra interesse.
// Qualquer outra coisa (não, dúvida, saudação, robô deles) fica pro Anderson.
const EMAIL_NO_TEXTO = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;

function classificarRespostaLead(textoOriginal) {
  const texto = normalize(String(textoOriginal || "").replace(/\(.*?\)/g, " ")).replace(/\s+/g, " ").trim();
  if (!texto) return null;

  const pareceRobo =
    /(mensagem automatica|horario de (atendimento|funcionamento)|(agradece(mos)?|obrigad[oa]) (pel)?[oa]?s? ?(seu |o seu |sua )?(contato|mensagem)|bem[- ]vind|retornaremos|responderemos|em breve (um|uma|nos|te|entrar)|digite |escolha uma (opcao|das)|selecione|assistente virtual|como podemos (te |lhe )?ajudar)/;
  if (pareceRobo.test(texto)) return null;

  const recusa =
    /(sem interesse|nao (tenho|temos|ha|tem) (mais )?interesse|nao (me |nos )?(quero|queremos|interessa|precis\w+|envi\w+|mand\w+)|nao precisa|par[ae] de|remov\w+|descadastr\w+|sair da lista|ja (temos|tenho|possui\w*) (uma |outra )?(empresa|equipe|contrato|fornecedor|terceirizad)|numero errado|engano)/;
  if (recusa.test(texto)) return null;

  const pedeEmail =
    EMAIL_NO_TEXTO.test(texto) ||
    /(mand|envi|encaminh|pass)\w*.{0,40}\be-?mail/.test(texto) ||
    /\b(por|via|no|pelo|ao|para o|pro) (meu |nosso )?e-?mail/.test(texto);
  if (pedeEmail) return "email";

  if (/\bnao\b/.test(texto)) return null;

  const positiva =
    /^(sim|claro|com certeza|pode ser|pode sim|pode|ok pode|quero|tenho sim|temos sim|vamos sim|otimo|perfeito|isso mesmo|comigo( mesmo)?|e comigo( mesmo)?|sou eu( mesmo)?)\b(?!.*\?)/.test(texto) ||
    /\b(tenho|temos|ha|tem|com) (muito |bastante |sim )?interesse|interessad[oa]|\bme interess|\bnos interess/.test(texto) ||
    /\b(quero|queremos|gostaria|gostariamos|gostari\w+|preciso|precisamos|pode|podem|podemos|faz|fazer|manda|mande|envia|envie)\b.{0,40}(orcamento|proposta|visita|conversar|conhecer|saber mais|apresenta|informac|valores|reuniao)/.test(texto) ||
    /\b(estou|estamos) (sim )?(revendo|precisando|procurando|buscando|trocando)/.test(texto) ||
    /\bpode (me |nos )?(mandar|enviar|ligar|chamar|passar|vir)\b/.test(texto);
  return positiva ? "positiva" : null;
}

async function responderLeadAutomaticamente({ db, leadRef, phone, texto, nomeLead }) {
  const tipo = classificarRespostaLead(texto);
  if (!tipo) return;

  const estadoRef = doc(db, "bot_state", phone);
  const estado = await getDoc(estadoRef);
  if (estado.exists() && estado.data().humanoAtendeu) return;

  const emailDigitado = String(texto).match(EMAIL_NO_TEXTO)?.[0]?.toLowerCase() || null;

  // Transação: duas mensagens seguidas do lead geram uma resposta só.
  const plano = await runTransaction(db, async (tx) => {
    const lead = (await tx.get(leadRef)).data() || {};
    if (lead.status === "descadastrado") return null;
    if (tipo === "positiva") {
      if (lead.respostaAutoPositivaEm) return null;
      tx.set(leadRef, { respostaAutoPositivaEm: serverTimestamp() }, { merge: true });
      return { tipo };
    }
    const para = emailDigitado || (lead.emailInvalido ? null : lead.email) || null;
    if (!para) {
      if (lead.respostaAutoPediuEmailEm) return null;
      tx.set(leadRef, { respostaAutoPediuEmailEm: serverTimestamp() }, { merge: true });
      return { tipo: "pedir_email" };
    }
    const jaEnviados = lead.respostaAutoEmails || [];
    if (jaEnviados.includes(para) || jaEnviados.length >= 2) return null;
    tx.set(leadRef, { respostaAutoEmails: [...jaEnviados, para] }, { merge: true });
    return { tipo: "email", para, lead };
  });
  if (!plano) return;

  let mensagem;
  let resumo;
  if (plano.tipo === "positiva") {
    mensagem =
      `Que ótimo! 😊\n` +
      `Já estou passando seu contato para os nossos especialistas, e logo falamos com você por aqui.\n\n` +
      `Obrigado pelo interesse na *LCS Terceirização*! 🤝`;
    resumo = `demonstrou interesse. Já avisei que os especialistas vão falar com ele. *Entre em contato!*`;
  } else if (plano.tipo === "pedir_email") {
    mensagem =
      `Perfeito! 😊\n` +
      `Vamos enviar um e-mail de apresentação da *LCS Terceirização*. Qual é o melhor endereço de e-mail para receber?\n\n` +
      `Ficamos à disposição! 🤝`;
    resumo = `pediu a apresentação por e-mail. Perguntei o endereço; quando ele responder, envio sozinho.`;
  } else {
    const envio = await enviarEmailResend({
      to: plano.para,
      nomeLead: plano.lead.nome,
      segmento: plano.lead.segmento,
      leadId: leadRef.id,
    });
    if (envio.ok) {
      await setDoc(leadRef, { email: plano.para, emailEnviadoEm: serverTimestamp() }, { merge: true });
    } else {
      console.error("Falha ao enviar email pedido pelo lead:", envio.error);
    }
    mensagem =
      `Perfeito! 😊\n` +
      `Estaremos enviando um e-mail de apresentação da *LCS Terceirização* para ${plano.para}.\n\n` +
      `Qualquer dúvida, ficamos à disposição! 🤝`;
    resumo = envio.ok
      ? `pediu a apresentação por e-mail. Já enviei para ${plano.para}.`
      : `pediu a apresentação por e-mail, mas o envio para ${plano.para} falhou. *Mande você, por favor.*`;
  }

  // Marca antes de enviar pra o eco dessa mensagem não parecer atendimento humano.
  await setDoc(estadoRef, { lastBotSentAt: Date.now() }, { merge: true });
  const resposta = await sendText(phone, mensagem);
  if (!resposta.ok) console.error("Falha na resposta automática ao lead:", resposta.error);
  console.log(`[prospeccao] resposta automática (${plano.tipo}): ${resposta.ok ? "enviada" : "falhou"}`);
  await enviarAvisoProspeccao(
    `🤖 *Resposta automática*\n\n*${nomeLead}* (${formatarTelefoneExibicao(phone)}) ${resumo}` +
      (resposta.ok ? "" : `\n\n⚠️ A resposta no WhatsApp não saiu.`)
  );
}

// --- Descadastro ("sair da lista") -----------------------------------------
// O link do rodapé do email abre esta rota. O lead passa pro status
// "descadastrado" e nunca mais recebe email nem WhatsApp de prospecção.
async function handleDescadastro(req, res, db) {
  const leadId = String(req.query.descadastro || "");
  if (leadId) {
    try {
      const ref = doc(db, "leads_prospeccao", leadId);
      const snap = await getDoc(ref);
      if (snap.exists()) {
        await updateDoc(ref, { status: "descadastrado", descadastradoEm: serverTimestamp() });
      }
    } catch (err) {
      console.error("Erro ao descadastrar lead:", err);
    }
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  return res.status(200).send(`<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>LCS Terceirização</title></head>
<body style="font-family:Arial,sans-serif;background:#eef1f5;margin:0;padding:60px 20px;text-align:center;color:#1f2937;">
<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:10px;padding:36px 28px;">
<p style="font-size:22px;font-weight:bold;color:#0f2a4a;margin:0 0 12px;">Pronto, você saiu da lista.</p>
<p style="font-size:15px;line-height:23px;margin:0;">Não enviaremos mais mensagens de apresentação da LCS Terceirização para este contato.</p>
</div></body></html>`);
}

// --- Envio de WhatsApp pelo painel (CRM) -------------------------------------
async function handleHubWhatsapp(req, res) {
  if (!(await usuarioDoHub(req))) {
    return res.status(401).json({ error: "Sessão expirada. Entre de novo no Hub." });
  }
  const { action, number, text, audio } = req.body;
  const rotas = {
    hub_enviar_texto: ["message/sendText", { number, text }],
    hub_enviar_audio: ["message/sendWhatsAppAudio", { number, audio, encoding: true }],
    hub_status: ["instance/connectionState", null],
  };
  if (!Object.hasOwn(rotas, action)) return res.status(400).json({ error: "Ação desconhecida" });
  const [caminho, corpo] = rotas[action];
  if (corpo && (!/^\d{12,13}$/.test(String(number || "")) || !(text || audio))) {
    return res.status(400).json({ error: "Número ou mensagem inválidos" });
  }
  try {
    const r = await fetch(`${EVOLUTION_BASE_URL}/${caminho}/${EVOLUTION_INSTANCE}`, {
      method: corpo ? "POST" : "GET",
      headers: { "Content-Type": "application/json", apikey: EVOLUTION_TOKEN },
      ...(corpo ? { body: JSON.stringify(corpo) } : {}),
    });
    const data = await r.json();
    if (!r.ok) return res.status(502).json({ error: data?.message || "Erro ao enviar pelo WhatsApp" });
    return res.status(200).json(data);
  } catch (err) {
    console.error("Erro no envio pelo painel:", err);
    return res.status(502).json({ error: "WhatsApp fora do ar. Tente de novo." });
  }
}

export default async function handler(req, res) {
  // Link "sair da lista" do email de prospecção (GET pelo navegador ou
  // POST do botão de cancelar inscrição do Gmail/Outlook).
  if (req.query?.descadastro) {
    return handleDescadastro(req, res, getDb());
  }

  if (req.method === "GET" && req.query?.tarefa === "prospeccao_whatsapp") {
    return handleCronWhatsappProspeccao(res, getDb());
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // --------------------------------------------------------------------
  // ROTEAMENTO: webhook do Resend (email aberto / clicado)
  // Configurar em resend.com → Webhooks → mesma URL deste arquivo.
  // Payload do Resend tem "type" (ex: "email.opened"), sem "action" nem
  // "event" — é assim que diferenciamos das outras rotas deste arquivo.
  // --------------------------------------------------------------------
  if (typeof req.body?.type === "string" && req.body.type.startsWith("email.")) {
    return handleResendWebhook(req, res, getDb());
  }

  if (req.body?.action === "hub_login") return handleHubLogin(req, res);
  if (typeof req.body?.action === "string" && req.body.action.startsWith("hub_")) {
    return handleHubWhatsapp(req, res);
  }

  // --------------------------------------------------------------------
  // ROTEAMENTO: geração de post de blog (LCS Hub → módulo de Conteúdo)
  // Não tem relação com a Evolution API / WhatsApp. Usa o mesmo arquivo
  // pra não estourar o limite de 12 Serverless Functions do plano Hobby.
  // Chamada esperada do front-end:
  //   fetch("/api/whatsapp-webhook", {
  //     method: "POST",
  //     headers: { "Content-Type": "application/json" },
  //     body: JSON.stringify({ action: "generate_blog_post", tema: "..." }),
  //   })
  // --------------------------------------------------------------------
  if (req.body?.action === "generate_blog_post") {
    try {
      const { tema } = req.body;
      const post = await gerarPostBlog(tema);
      return res.status(200).json(post);
    } catch (err) {
      console.error("Erro ao gerar post de blog:", err);
      return res.status(500).json({ error: err.message || "Erro ao gerar post." });
    }
  }

  // --------------------------------------------------------------------
  // ROTEAMENTO: Prospecção Ativa (busca leads → email → WhatsApp)
  // Protegido por header "x-prospeccao-secret" (variável PROSPECCAO_SECRET).
  // Chamadas esperadas (ex: via cron-job.org, method POST):
  //   { action: "prospeccao_buscar" }   → SEM query/segmento, alterna
  //     sozinho num ciclo de 3 dias (administradoras → condomínios →
  //     síndicos profissionais) e troca de cidade da Região Metropolitana a cada ciclo.
  //     Ideal pra automação diária:
  //     um cron só, rodando todo dia, sem precisar escolher nada.
  //   { action: "prospeccao_buscar", query: "...", segmento: "...", maxResults: 20 }
  //     → uso manual (ex: o botão "Buscar leads" do app), força um segmento
  //     específico em vez do automático do dia.
  //   { action: "prospeccao_email" }    (envia no máx. PROSPECCAO_LIMITE_DIARIO por dia)
  //   { action: "prospeccao_whatsapp" }  (quem interagiu com o email + quem não tem email)
  // --------------------------------------------------------------------
  if (req.body?.action?.startsWith("prospeccao_")) {
    // Painel entra com a sessão do login; o cron continua com o segredo.
    if (!(await usuarioDoHub(req)) && !checkProspeccaoSecret(req)) {
      console.warn(`[prospeccao] ${req.body.action} recusada: segredo ausente ou errado`);
      return res.status(401).json({ error: "x-prospeccao-secret inválido ou ausente" });
    }
    const db = getDb();
    const origem = req.body.origem === "cron" ? "cron" : "manual"; // qualquer coisa fora "cron" vira "manual"
    if (origem === "cron" && req.body.action !== "prospeccao_email") {
      // Roda junto com os crons das 8h e das 18h. Se falhar, a prospecção segue.
      try {
        await travarFollowUpDeQuemJaFoiAtendido(db);
      } catch (err) {
        console.error("[followup] erro ao travar contatos já atendidos:", err);
      }
    }
    try {
      if (req.body.action === "prospeccao_buscar") {
        let { query: queryText, segmento, maxResults } = req.body;
        if (!queryText) {
          const padrao = segmentoDoDia();
          queryText = padrao.query;
          segmento = padrao.valor;
        }
        const resultado = await rotinaBuscarLeads({
          db,
          queryText,
          segmento,
          maxResults: maxResults || 5,
          origem,
        });
        console.log("[prospeccao] busca:", queryText, JSON.stringify(resultado));
        return res.status(200).json({ ...resultado, segmentoUsado: segmento, buscaUsada: queryText });
      }
      if (req.body.action === "prospeccao_email") {
        const motivo = origem === "cron" ? motivoParaNaoEnviarAgora("email") : null;
        if (motivo) {
          console.log(`[prospeccao] email (cron): não enviado, ${motivo}`);
          return res.status(200).json({ enviados: 0, motivo });
        }
        const resultado = await rotinaEnviarEmails({ db, origem });
        console.log(`[prospeccao] email (${origem}):`, JSON.stringify(resultado));
        return res.status(200).json(resultado);
      }
      if (req.body.action === "prospeccao_whatsapp") {
        const motivo = origem === "cron" ? motivoParaNaoEnviarAgora("whatsapp") : null;
        if (motivo) {
          console.log(`[prospeccao] whatsapp (cron): não enviado, ${motivo}`);
          return res.status(200).json({ enviados: 0, motivo });
        }
        const resultado = await rotinaEnviarWhatsapp({ db, origem });
        console.log(`[prospeccao] whatsapp (${origem}):`, JSON.stringify(resultado));
        return res.status(200).json(resultado);
      }
      return res.status(400).json({ error: "Action de prospecção desconhecida" });
    } catch (err) {
      console.error("Erro na prospecção ativa:", err);
      return res.status(500).json({ error: err.message || "Erro na prospecção ativa." });
    }
  }

  // --------------------------------------------------------------------
  // ROTEAMENTO: Pedido de avaliação no Google (tela "Avaliações" do Hub)
  //   { action: "avaliacao_enviar", contactIds: [...], link, mensagem }
  // Só o painel logado pode chamar. Manda no máx. AVALIACAO_MAX_POR_ENVIO
  // mensagens por clique, e pula quem já recebeu pedido nos últimos 60 dias.
  // --------------------------------------------------------------------
  if (req.body?.action === "avaliacao_enviar") {
    if (!(await usuarioDoHub(req))) {
      return res.status(401).json({ error: "Faça login no Hub para enviar." });
    }
    try {
      const resultado = await rotinaPedirAvaliacao({ db: getDb(), ...req.body });
      return res.status(200).json(resultado);
    } catch (err) {
      console.error("Erro no pedido de avaliação:", err);
      return res.status(500).json({ error: err.message || "Erro ao pedir avaliação." });
    }
  }

  try {
    const body = req.body;
    const event = body?.event;

    if (event !== "messages.upsert" && event !== "MESSAGES_UPSERT") {
      return res.status(200).json({ ok: true, skipped: true });
    }

    const data = Array.isArray(body?.data) ? body.data[0] : body?.data;
    if (!data) {
      return res.status(200).json({ ok: true, skipped: true, reason: "no data" });
    }

    const remoteJid = data.key?.remoteJid || "";
    const phone = remoteJid.replace("@s.whatsapp.net", "").replace("@g.us", "");
    const fromMe = data.key?.fromMe === true;
    const pushName = data.pushName || "";
    const messageTimestamp = data.messageTimestamp
      ? Number(data.messageTimestamp) * 1000
      : Date.now();

    if (!phone) {
      return res.status(200).json({ ok: true, skipped: true, reason: "no phone" });
    }

    const messageContent = data.message || {};
    const isAudio = Boolean(messageContent.audioMessage);
    const isImage = Boolean(messageContent.imageMessage);
    const isDocument = Boolean(messageContent.documentMessage);

    let messageDoc;

    if (isAudio) {
      const media = await fetchMediaBase64(data.key?.id);
      const mediaUrl = media
        ? await uploadMediaToBlob(media.base64, media.mimetype, "ogg")
        : null;
      messageDoc = {
        phone,
        fromMe,
        type: "audio",
        text: "🎤 Mensagem de voz",
        audioUrl: mediaUrl,
        durationSeconds: messageContent.audioMessage?.seconds || 0,
        pushName,
        messageTimestamp,
        createdAt: serverTimestamp(),
        lida: fromMe,
      };
    } else if (isImage) {
      const media = await fetchMediaBase64(data.key?.id);
      const mediaUrl = media
        ? await uploadMediaToBlob(media.base64, media.mimetype, "jpg")
        : null;
      messageDoc = {
        phone,
        fromMe,
        type: "image",
        text: messageContent.imageMessage?.caption || "📷 Imagem",
        fileUrl: mediaUrl,
        pushName,
        messageTimestamp,
        createdAt: serverTimestamp(),
        lida: fromMe,
      };
    } else if (isDocument) {
      const media = await fetchMediaBase64(data.key?.id);
      const fileName = messageContent.documentMessage?.fileName || "documento";
      const mimetype = messageContent.documentMessage?.mimetype || "application/octet-stream";
      const extFromName = fileName.includes(".") ? fileName.split(".").pop() : null;
      const mediaUrl = media
        ? await uploadMediaToBlob(media.base64, mimetype, extFromName)
        : null;
      messageDoc = {
        phone,
        fromMe,
        type: "document",
        text: `📄 ${fileName}`,
        fileUrl: mediaUrl,
        fileName,
        pushName,
        messageTimestamp,
        createdAt: serverTimestamp(),
        lida: fromMe,
      };
    } else {
      const text =
        messageContent.conversation ||
        messageContent.extendedTextMessage?.text ||
        "(mensagem sem texto / mídia)";
      messageDoc = {
        phone,
        fromMe,
        type: "text",
        text,
        pushName,
        messageTimestamp,
        createdAt: serverTimestamp(),
        lida: fromMe,
      };
    }

    const db = getDb();
    await addDoc(collection(db, "whatsapp_messages"), messageDoc);

    // Comando temporário: manda "idgrupo" dentro de um grupo do WhatsApp e o
    // bot responde com o ID dele (formato ...@g.us), usado pra configurar
    // coisas como o relatório semanal (GRUPO_VAN_WHATSAPP). Pode remover
    // esse bloco depois de pegar o ID que precisar.
    if (
      remoteJid.endsWith("@g.us") &&
      !fromMe &&
      messageDoc.type === "text" &&
      normalize(messageDoc.text).trim() === "idgrupo"
    ) {
      const jidCompleto = `${phone}@g.us`;
      await sendTextGrupo(jidCompleto, `🆔 ID deste grupo:\n${jidCompleto}`);
      return res.status(200).json({ ok: true, idGrupo: jidCompleto });
    }

    if (!fromMe) {
      // ------------------------------------------------------------------
      // AGENTE FINANCEIRO: mensagens vindas do número pessoal do Anderson
      // nunca entram no menu de atendimento ao cliente — são tratadas à
      // parte e o webhook retorna aqui mesmo.
      // ------------------------------------------------------------------
      const ehNumeroFinanceiro = numerosBrasileirosEquivalentes(phone, ADMIN_FINANCEIRO_WHATSAPP);
      if (ADMIN_FINANCEIRO_WHATSAPP && ehNumeroFinanceiro && messageDoc.type === "text") {
        try {
          await handleFinanceiroMessage({ db, phone, pushName, text: messageDoc.text });
        } catch (finErr) {
          console.error("Erro no agente financeiro:", finErr);
          try {
            await sendText(phone, "⚠️ Deu um erro registrando esse gasto. Tenta de novo em instantes.");
          } catch (_) {
            // ignora falha ao avisar
          }
        }
        return res.status(200).json({ ok: true, financeiro: true });
      }

      // Encaminha PDF recebido pro fiscal operacional, mas SÓ quando a
      // conversa está no fluxo de currículo (menu "curriculo_aguardando",
      // setado em handleCurriculoAguardando quando a pessoa diz que quer
      // trabalhar com a gente). Isso evita que qualquer outro documento —
      // nota fiscal, comprovante, foto de RG pra orçamento, etc. — vindo de
      // alguém que não é candidato seja mandado pro Daniel como "novo
      // currículo" por engano. Também só considera conversas individuais
      // (candidato → bot) — mensagens de GRUPO (ex: o grupo da Van Service,
      // do qual o bot também participa) nunca entram aqui.
      const stateSnapFiscal = messageDoc.type === "document" ? await getDoc(doc(db, "bot_state", phone)) : null;
      const estaNoFluxoCurriculo = stateSnapFiscal?.exists() && stateSnapFiscal.data()?.menu === "curriculo_aguardando";

      if (messageDoc.type === "document" && !remoteJid.endsWith("@g.us") && estaNoFluxoCurriculo) {
        try {
          const FISCAL_WHATSAPP = process.env.FISCAL_OPERACIONAL_WHATSAPP || "5551997711809";
          const nomeCandidato = pushName || phone;
          const infoTexto = stateSnapFiscal.data()?.data?.infoTexto || "Não informado";

          await sendText(
            normalizePhoneForSend(FISCAL_WHATSAPP),
            `🔔 *Novo documento recebido pelo WhatsApp!*\n\n` +
              `Nome: ${nomeCandidato}\n` +
              `WhatsApp: ${phone}\n` +
              `Interesse/Vaga: ${infoTexto}\n\n` +
              `O arquivo está logo abaixo 👇`
          );
          await new Promise((r) => setTimeout(r, 800));

          // Tenta encaminhar o arquivo. Primeiro tenta pela URL pública (Blob);
          // se não tiver, busca direto da Evolution API e encaminha pela base64.
          let mediaUrlParaFiscal = messageDoc.fileUrl || null;

          if (!mediaUrlParaFiscal) {
            // Tenta baixar o arquivo diretamente da Evolution pra reenviar
            try {
              const mediaData = await fetchMediaBase64(data.key?.id);
              if (mediaData?.base64) {
                mediaUrlParaFiscal = await uploadMediaToBlob(
                  mediaData.base64,
                  mediaData.mimetype || "application/octet-stream",
                  messageDoc.fileName?.split(".").pop() || "pdf"
                );
              }
            } catch (blobErr) {
              console.error("Erro ao buscar mídia pro fiscal:", blobErr);
            }
          }

          if (mediaUrlParaFiscal) {
            await fetch(`${EVOLUTION_BASE_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`, {
              method: "POST",
              headers: { "Content-Type": "application/json", apikey: EVOLUTION_TOKEN },
              body: JSON.stringify({
                number: normalizePhoneForSend(FISCAL_WHATSAPP),
                mediatype: "document",
                media: mediaUrlParaFiscal,
                fileName: messageDoc.fileName || "documento.pdf",
                caption: `📄 ${messageDoc.fileName || "documento"}`,
              }),
            });
          } else {
            // Último recurso — avisa que chegou mas não conseguiu encaminhar o arquivo
            await sendText(
              normalizePhoneForSend(FISCAL_WHATSAPP),
              `⚠️ Não foi possível encaminhar o arquivo automaticamente. Verifique o Inbox do CRM pra baixar manualmente.`
            );
          }
        } catch (fiscalErr) {
          console.error("Erro ao encaminhar documento pro fiscal:", fiscalErr);
        }
      }

      // Resposta de lead da prospecção: marca, pausa o menu e avisa. Vem antes
      // do bot, pra ele já encontrar a conversa pausada.
      if (!remoteJid.endsWith("@g.us")) {
        try {
          const contatoAtual = await findContactByPhone(db, phone);
          await registrarRespostaProspeccao({
            db,
            phone,
            pushName,
            texto: messageDoc.text,
            contactStatus: contatoAtual?.status || "",
          });
        } catch (prospErr) {
          console.error("Erro ao registrar resposta da prospecção:", prospErr);
        }
      }

      try {
        await applyAutoClassification({
          db,
          phone,
          pushName,
          text: messageDoc.text,
          type: messageDoc.type,
          fileName: messageDoc.fileName,
        });
      } catch (classifyErr) {
        console.error("Erro na classificação automática:", classifyErr);
      }
      try {
        await notificarNovaMensagemWhatsApp({ db, phone, pushName, texto: messageDoc.text });
      } catch (notifErr) {
        console.error("Erro ao notificar push:", notifErr);
      }
      try {
        const contact = await findContactByPhone(db, phone);
        const currentStatus = contact?.status || "";
        const botSkipped = BOT_SKIP_STATUSES.includes(currentStatus);

        if (botSkipped && messageDoc.type === "text") {
          // Cliente/contrato em silêncio — sem sugestão aqui.
          // A sugestão só é gerada ao final do fluxo de orçamento.
        }

        if (!botSkipped) {
          // Atualiza ultimaMensagemClienteEm em qualquer orçamento aberto desse cliente
          // ANTES de qualquer processamento — garante que o cron não vai mandar
          // check-in duplicado mesmo se handleDuvidaPosProposta falhar por algum motivo.
          try {
            const orcSnap = await getDocs(
              query(
                collection(db, "orcamentos"),
                where("phone", "==", phone),
                where("propostaEnviada", "==", true)
              )
            );
            for (const orcDoc of orcSnap.docs) {
              const orc = orcDoc.data();
              if (orc.encaminhadoEspecialista !== true && orc.duvidaEncerrada !== true) {
                await updateDoc(doc(db, "orcamentos", orcDoc.id), {
                  ultimaMensagemClienteEm: serverTimestamp(),
                });
              }
            }
          } catch (updateErr) {
            console.error("Erro ao atualizar ultimaMensagemClienteEm:", updateErr);
          }

          let tratadoPelaDuvida = false;
          if (messageDoc.type === "text") {
            try {
              tratadoPelaDuvida = await handleDuvidaPosProposta({
                db,
                phone,
                pushName,
                text: messageDoc.text,
              });
            } catch (duvidaErr) {
              console.error("Erro no check-in de dúvida pós-proposta:", duvidaErr);
            }
          }

          if (!tratadoPelaDuvida) {
            await runBotFlow({ db, phone, pushName, messageDoc });
          }
        }
      } catch (botErr) {
        console.error("Erro no agente de IA do WhatsApp:", botErr);
      }
    } else {
      // Mensagem enviada PELA LCS. Pode ser uma resposta automática do
      // próprio bot (que sai pelo mesmo número) ou um atendente humano
      // respondendo na mão, pelo WhatsApp Business ou pelo CRM. Se for
      // humano, pausamos o agente nesse contato pra não atropelar o
      // atendimento.

      // Verifica se é um comando manual de pausar/retomar
      const textoEnviado = (
        messageContent.conversation ||
        messageContent.extendedTextMessage?.text || ""
      ).trim().toLowerCase();

      console.log(`[webhook] fromMe texto recebido: "${textoEnviado}" para ${phone}`);

      const stateRefCmd = doc(db, "bot_state", phone);

      if (textoEnviado === COMANDO_PAUSAR) {
        await setDoc(stateRefCmd, {
          menu: "main", step: 0, data: {},
          paused: true,
          pausedReason: "atendimento_humano",
          updatedAt: serverTimestamp(),
        });
        console.log(`[webhook] Bot pausado manualmente via #pausar para ${phone}`);
        return res.status(200).json({ ok: true, action: "pausado" });
      }

      if (textoEnviado === COMANDO_RETOMAR) {
        const snapCmd = await getDoc(stateRefCmd);
        if (snapCmd.exists()) {
          await setDoc(stateRefCmd, {
            ...snapCmd.data(),
            paused: false,
            pausedReason: null,
            updatedAt: serverTimestamp(),
          });
        }
        console.log(`[webhook] Bot retomado via #retomar para ${phone}`);
        return res.status(200).json({ ok: true, action: "retomado" });
      }

      try {
        await handlePossibleHumanIntervention({
          db,
          phone,
          messageId: data.key?.id,
          messageTimestamp,
        });
      } catch (humanErr) {
        console.error("Erro ao checar intervenção humana:", humanErr);
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error("Erro no webhook do WhatsApp:", err);
    return res.status(500).json({ ok: false, error: err.message });
  }
}
