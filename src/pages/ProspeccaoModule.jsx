import React, { useState } from "react";
import { doc, serverTimestamp, updateDoc } from "firebase/firestore";
import { db } from "../firebase/config";
import { chamarHub } from "../services/hubApi";
import { useLeadsProspeccao } from "../prospeccao/useLeadsProspeccao";

// ============================================================================
// ProspeccaoModule — LCS Hub
// ============================================================================
// Painel com 3 botões pra rodar a prospecção ativa sem precisar de Postman,
// curl ou terminal — só clicar. Cada botão chama uma action já implementada
// em api/whatsapp-webhook.js:
//   1. Buscar leads      → action: "prospeccao_buscar"
//   2. Enviar emails      → action: "prospeccao_email"   (máx. 5/dia)
//   3. Enviar WhatsApp    → action: "prospeccao_whatsapp" (só quem interagiu
//      com o email, máx. 5/dia)
//
// O servidor confere a sessão de quem está logado no Hub.
// ============================================================================

const SEGMENTOS = [
  { valor: "administradoras", label: "Administradoras de condomínio", termo: "administradora de condomínios" },
  { valor: "condominios", label: "Condomínios", termo: "condomínios" },
  { valor: "empresas", label: "Empresas / escritórios", termo: "empresas" },
];

const CIDADES = [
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

function ResultadoBox({ resultado }) {
  if (!resultado) return null;
  if (resultado.limiteDiarioAtingido) {
    return (
      <p style={styles.resultInfo}>
        Limite diário já atingido hoje ({resultado.enviadosHoje}/{resultado.limite}). Volta amanhã.
      </p>
    );
  }
  return (
    <div style={styles.resultBox}>
      {Object.entries(resultado).map(([chave, valor]) => (
        <div key={chave} style={styles.resultRow}>
          <span style={styles.resultLabel}>{TRADUCOES[chave] || chave}</span>
          <span style={styles.resultValor}>{String(valor)}</span>
        </div>
      ))}
    </div>
  );
}

const TRADUCOES = {
  encontrados: "Lugares encontrados",
  novos: "Leads novos salvos",
  jaExistiam: "Já existiam (ignorados)",
  avaliados: "Leads avaliados",
  enviadosNestaChamada: "Enviados agora",
  enviadosHojeNoTotal: "Total enviado hoje",
  limite: "Limite diário",
  semEmail: "Sem email cadastrado",
  semTelefone: "Só por ligação (sem celular/WhatsApp)",
  semWhatsapp: "Número sem WhatsApp",
  falhas: "Falhas no envio",
};

const STATUS_INFO = {
  novo: { label: "Novo", bg: "#EEF2F5", cor: "#5A6B7A" },
  email_enviado: { label: "Email enviado", bg: "#E6F1FB", cor: "#185FA5" },
  whatsapp_enviado: { label: "WhatsApp enviado", bg: "#E1F5EE", cor: "#0F6E56" },
  ligar: { label: "📞 Ligar", bg: "#F1EAFB", cor: "#5B2E9E" },
  respondeu: { label: "Respondeu", bg: "#FFF1D6", cor: "#8A5A00" },
  descadastrado: { label: "Saiu da lista", bg: "#FCEBEB", cor: "#B3261E" },
};

function StatusBadge({ status }) {
  const info = STATUS_INFO[status] || { label: status || "—", bg: "#EEF2F5", cor: "#5A6B7A" };
  return (
    <span
      style={{
        display: "inline-block",
        padding: "3px 10px",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 700,
        background: info.bg,
        color: info.cor,
      }}
    >
      {info.label}
    </span>
  );
}

// Explica por que o lead ainda não foi contatado (ou o que falta acontecer).
function situacaoDoLead(lead) {
  if (lead.status === "ligar") return lead.motivoParado || "Só por ligação";
  if (lead.status === "email_enviado") {
    return lead.interagiuEmail ? "Abriu o email, na fila do WhatsApp" : "Aguardando abrir o email";
  }
  if (lead.status !== "novo") return "";
  if (lead.ultimoErroEnvio) return `Falhou, vai tentar de novo: ${lead.ultimoErroEnvio}`;
  if (lead.email && !lead.emailInvalido) return "Na fila do email";
  return lead.emailInvalido ? "Email inválido, na fila do WhatsApp" : "Sem email, na fila do WhatsApp";
}

function formatarData(timestamp) {
  if (!timestamp?.toDate) return "—";
  return timestamp.toDate().toLocaleDateString("pt-BR", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

// Mostra a origem do último envio que aconteceu com o lead (WhatsApp tem
// prioridade sobre email, porque é o passo mais recente do funil).
function OrigemBadge({ lead }) {
  const origem = lead.origemWhatsapp || lead.origemEmail || lead.origemBusca;
  if (!origem) return <span>—</span>;
  const ehCron = origem === "cron";
  return (
    <span
      style={{
        display: "inline-block",
        padding: "3px 10px",
        borderRadius: 999,
        fontSize: 12,
        fontWeight: 700,
        background: ehCron ? "#F1EAFB" : "#FFF6E5",
        color: ehCron ? "#5B2E9E" : "#8A5A00",
      }}
    >
      {ehCron ? "🤖 Automático" : "👤 Manual"}
    </span>
  );
}

function telefoneLegivel(numero) {
  const d = String(numero || "").replace(/\D/g, "").replace(/^55(?=\d{10,11}$)/, "");
  if (d.length < 10) return numero || "—";
  return `(${d.slice(0, 2)}) ${d.slice(2, -4)}-${d.slice(-4)}`;
}

function Responderam({ leads, loading, error }) {
  const [erro, setErro] = useState("");
  const ms = (t) => t?.toMillis?.() ?? Number.MAX_SAFE_INTEGER; // sem data = acabou de chegar
  const responderam = leads
    .filter((l) => l.respondeuEm)
    .sort((a, b) => Boolean(a.atendidoEm) - Boolean(b.atendidoEm) || ms(b.ultimaRespostaEm) - ms(a.ultimaRespostaEm));
  const aguardando = responderam.filter((l) => !l.atendidoEm).length;

  async function alternarAtendido(lead) {
    setErro("");
    try {
      await updateDoc(doc(db, "leads_prospeccao", lead.id), {
        atendidoEm: lead.atendidoEm ? null : serverTimestamp(),
      });
    } catch (e) {
      setErro(e.message);
    }
  }

  return (
    <section style={{ ...styles.card, ...styles.cardResponderam }}>
      <h2 style={styles.h2}>
        Responderam <span style={styles.contador}>{aguardando}</span>
      </h2>
      <p style={styles.helperText}>
        O menu automático fica pausado nessas conversas. Responda pelo WhatsApp da LCS ou pelo CRM.
      </p>
      {erro && <p style={styles.errorText}>Não deu pra salvar: {erro}</p>}
      {loading && <p style={styles.helperText}>Carregando…</p>}
      {error && <p style={styles.errorText}>Erro ao carregar: {error}</p>}
      {!loading && !error && responderam.length === 0 && (
        <p style={{ ...styles.helperText, margin: 0 }}>Ninguém respondeu ainda. Quando responder, aparece aqui.</p>
      )}
      {responderam.map((lead) => (
        <div key={lead.id} style={{ ...styles.resposta, opacity: lead.atendidoEm ? 0.6 : 1 }}>
          <div style={styles.respostaTopo}>
            <strong>{lead.nome || "—"}</strong>
            <span style={styles.respostaData}>{formatarData(lead.ultimaRespostaEm)}</span>
          </div>
          <p style={styles.respostaTexto}>“{lead.ultimaResposta || "—"}”</p>
          {lead.respostaTalvezAutomatica && (
            <p style={styles.respostaData}>Pode ser mensagem automática deles.</p>
          )}
          <div style={styles.respostaRodape}>
            <span>{telefoneLegivel(lead.telefoneResposta || lead.telefone)}</span>
            <button onClick={() => alternarAtendido(lead)} style={styles.atendidoBtn}>
              {lead.atendidoEm ? "✓ Atendido (desfazer)" : "Marcar como atendido"}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}

function TabelaLeads({ leads, loading, error }) {

  if (loading) return <p style={styles.helperText}>Carregando leads…</p>;
  if (error) return <p style={styles.errorText}>Erro ao carregar leads: {error}</p>;
  if (leads.length === 0) {
    return <p style={styles.helperText}>Nenhum lead ainda. Busca alguns leads acima pra começar.</p>;
  }

  return (
    <div style={styles.tableWrap}>
      <table style={styles.table}>
        <thead>
          <tr>
            <th style={styles.th}>Nome</th>
            <th style={styles.th}>Status</th>
            <th style={styles.th}>Origem</th>
            <th style={styles.th}>Interagiu?</th>
            <th style={styles.th}>Email</th>
            <th style={styles.th}>Telefone</th>
            <th style={styles.th}>Encontrado em</th>
          </tr>
        </thead>
        <tbody>
          {leads.map((lead) => (
            <tr key={lead.id}>
              <td style={styles.td}>{lead.nome || "—"}</td>
              <td style={styles.td}>
                <StatusBadge status={lead.status} />
                <div style={styles.situacao}>{situacaoDoLead(lead)}</div>
              </td>
              <td style={styles.td}>
                <OrigemBadge lead={lead} />
              </td>
              <td style={styles.td}>{lead.interagiuEmail ? "Sim" : "—"}</td>
              <td style={styles.td}>{lead.email || "—"}</td>
              <td style={styles.td}>{lead.telefone || "—"}</td>
              <td style={styles.td}>{formatarData(lead.criadoEm)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ProspeccaoModule() {
  const dadosLeads = useLeadsProspeccao();
  const [segmento, setSegmento] = useState(SEGMENTOS[0].valor);
  const [cidade, setCidade] = useState(CIDADES[0]);
  const [statusBusca, setStatusBusca] = useState("idle"); // idle | loading | done | error
  const [statusEmail, setStatusEmail] = useState("idle");
  const [statusWhats, setStatusWhats] = useState("idle");
  const [resultBusca, setResultBusca] = useState(null);
  const [resultEmail, setResultEmail] = useState(null);
  const [resultWhats, setResultWhats] = useState(null);
  const [erro, setErro] = useState("");

  const segmentoAtual = SEGMENTOS.find((s) => s.valor === segmento) || SEGMENTOS[0];

  async function rodarBusca() {
    setStatusBusca("loading");
    setErro("");
    try {
      const data = await chamarHub("prospeccao_buscar", {
        query: `${segmentoAtual.termo} em ${cidade} RS`,
        segmento: segmentoAtual.valor,
        maxResults: 20,
        origem: "manual",
      });
      setResultBusca(data);
      setStatusBusca("done");
    } catch (e) {
      setErro(e.message);
      setStatusBusca("error");
    }
  }

  async function rodarEmail() {
    setStatusEmail("loading");
    setErro("");
    try {
      const data = await chamarHub("prospeccao_email", { origem: "manual" });
      setResultEmail(data);
      setStatusEmail("done");
    } catch (e) {
      setErro(e.message);
      setStatusEmail("error");
    }
  }

  async function rodarWhatsapp() {
    setStatusWhats("loading");
    setErro("");
    try {
      const data = await chamarHub("prospeccao_whatsapp", { origem: "manual" });
      setResultWhats(data);
      setStatusWhats("done");
    } catch (e) {
      setErro(e.message);
      setStatusWhats("error");
    }
  }

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <span style={styles.eyebrow}>LCS Hub · Prospecção</span>
        <h1 style={styles.h1}>Prospecção ativa</h1>
        <p style={styles.subhead}>
          Busca leads em potencial e manda a apresentação por email. Quem abre o
          email ou não tem email recebe por WhatsApp. Limite de 5 envios por
          dia em cada canal, pra não parecer disparo em massa.
        </p>
      </header>

      {erro && <p style={styles.errorText}>Deu erro: {erro}</p>}

      <Responderam {...dadosLeads} />

      <section style={styles.card}>
        <h2 style={styles.h2}>1. Buscar leads</h2>
        <div style={styles.segmentoGrid}>
          {SEGMENTOS.map((s) => (
            <button
              key={s.valor}
              onClick={() => setSegmento(s.valor)}
              style={{
                ...styles.segmentoBtn,
                ...(segmento === s.valor ? styles.segmentoBtnActive : {}),
              }}
            >
              {s.label}
            </button>
          ))}
        </div>
        <label style={styles.cidadeLabel}>
          Cidade:{" "}
          <select value={cidade} onChange={(e) => setCidade(e.target.value)} style={styles.cidadeSelect}>
            {CIDADES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <button
          onClick={rodarBusca}
          disabled={statusBusca === "loading"}
          style={{
            ...styles.primaryBtn,
            ...(statusBusca === "loading" ? styles.btnDisabled : {}),
          }}
        >
          {statusBusca === "loading" ? "Buscando…" : "Buscar leads"}
        </button>
        <ResultadoBox resultado={resultBusca} />
      </section>

      <section style={styles.card}>
        <h2 style={styles.h2}>2. Enviar email de apresentação</h2>
        <p style={styles.helperText}>
          Manda pros leads novos que têm email cadastrado, respeitando o
          limite diário.
        </p>
        <button
          onClick={rodarEmail}
          disabled={statusEmail === "loading"}
          style={{
            ...styles.secondaryBtn,
            ...(statusEmail === "loading" ? styles.btnDisabled : {}),
          }}
        >
          {statusEmail === "loading" ? "Enviando…" : "Enviar emails (até 5/dia)"}
        </button>
        <ResultadoBox resultado={resultEmail} />
      </section>

      <section style={styles.card}>
        <h2 style={styles.h2}>3. Enviar WhatsApp</h2>
        <p style={styles.helperText}>
          Pra quem abriu o email e pra quem não tem email. Quem não tem
          WhatsApp fica como “Ligar” na lista abaixo.
        </p>
        <button
          onClick={rodarWhatsapp}
          disabled={statusWhats === "loading"}
          style={{
            ...styles.secondaryBtn,
            ...(statusWhats === "loading" ? styles.btnDisabled : {}),
          }}
        >
          {statusWhats === "loading" ? "Enviando…" : "Enviar WhatsApp (até 5/dia)"}
        </button>
        <ResultadoBox resultado={resultWhats} />
      </section>

      <section style={styles.card}>
        <h2 style={styles.h2}>Leads e status</h2>
        <p style={styles.helperText}>Atualiza em tempo real, igual o resto do CRM.</p>
        <TabelaLeads {...dadosLeads} />
      </section>
    </div>
  );
}

const styles = {
  page: {
    fontFamily:
      "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    maxWidth: 720,
    margin: "0 auto",
    padding: "32px 20px 80px",
    color: "#1A2433",
  },
  header: { marginBottom: 32 },
  eyebrow: {
    fontSize: 12,
    fontWeight: 700,
    letterSpacing: "0.08em",
    textTransform: "uppercase",
    color: "#3B6E91",
  },
  h1: { fontSize: 28, fontWeight: 800, margin: "8px 0 8px", color: "#13202E" },
  subhead: { fontSize: 15, color: "#5A6B7A", lineHeight: 1.5, margin: 0 },
  card: {
    background: "#FFFFFF",
    border: "1px solid #E3E8EC",
    borderRadius: 14,
    padding: 24,
    marginBottom: 20,
    boxShadow: "0 1px 2px rgba(20,30,40,0.04)",
  },
  cardResponderam: { borderColor: "#E8B34B" },
  contador: {
    display: "inline-block",
    minWidth: 14,
    textAlign: "center",
    padding: "2px 8px",
    marginLeft: 6,
    borderRadius: 999,
    background: "#FFF1D6",
    color: "#8A5A00",
    fontSize: 13,
  },
  resposta: { borderTop: "1px solid #EEF2F5", padding: "14px 0" },
  respostaTopo: { display: "flex", justifyContent: "space-between", gap: 12, fontSize: 14 },
  respostaData: { fontSize: 12, color: "#5A6B7A", whiteSpace: "nowrap", margin: "0 0 8px" },
  respostaTexto: { fontSize: 14, lineHeight: 1.5, margin: "6px 0 10px", overflowWrap: "anywhere" },
  respostaRodape: {
    display: "flex",
    justifyContent: "space-between",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
    fontSize: 13,
  },
  atendidoBtn: {
    background: "#FFFFFF",
    color: "#1A4763",
    border: "1px solid #DCE3E8",
    borderRadius: 10,
    padding: "10px 14px",
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
  },
  h2: { fontSize: 16, fontWeight: 700, margin: "0 0 12px", color: "#13202E" },
  helperText: { fontSize: 13, color: "#5A6B7A", margin: "0 0 14px", lineHeight: 1.5 },
  cidadeLabel: { display: "block", fontSize: 14, marginBottom: 16 },
  cidadeSelect: { padding: "8px 10px", borderRadius: 8, fontSize: 14, marginLeft: 4 },
  segmentoGrid: { display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" },
  segmentoBtn: {
    padding: "10px 14px",
    borderRadius: 10,
    border: "1px solid #DCE3E8",
    background: "#FAFBFC",
    color: "#33424F",
    fontSize: 14,
    cursor: "pointer",
  },
  segmentoBtnActive: {
    border: "1px solid #3B6E91",
    background: "#EAF2F7",
    color: "#1A4763",
    fontWeight: 600,
  },
  primaryBtn: {
    background: "#1A4763",
    color: "#FFFFFF",
    border: "none",
    borderRadius: 10,
    padding: "12px 20px",
    fontSize: 14,
    fontWeight: 700,
    cursor: "pointer",
  },
  secondaryBtn: {
    background: "#FFFFFF",
    color: "#1A4763",
    border: "1px solid #1A4763",
    borderRadius: 10,
    padding: "12px 20px",
    fontSize: 14,
    fontWeight: 700,
    cursor: "pointer",
  },
  btnDisabled: { opacity: 0.5, cursor: "not-allowed" },
  errorText: {
    color: "#B3261E",
    fontSize: 13,
    marginBottom: 16,
    background: "#FCEBEB",
    padding: "10px 14px",
    borderRadius: 10,
  },
  resultBox: {
    marginTop: 16,
    background: "#FAFBFC",
    border: "1px solid #E3E8EC",
    borderRadius: 10,
    padding: "12px 16px",
  },
  resultInfo: {
    marginTop: 16,
    fontSize: 13,
    color: "#8A5A00",
    background: "#FFF6E5",
    padding: "10px 14px",
    borderRadius: 10,
  },
  resultRow: {
    display: "flex",
    justifyContent: "space-between",
    padding: "4px 0",
    fontSize: 13,
    borderBottom: "1px solid #EEF2F5",
  },
  resultLabel: { color: "#5A6B7A" },
  resultValor: { color: "#13202E", fontWeight: 700 },
  tableWrap: { overflowX: "auto", marginTop: 4 },
  table: { width: "100%", borderCollapse: "collapse", fontSize: 13 },
  th: {
    textAlign: "left",
    padding: "8px 10px",
    borderBottom: "2px solid #E3E8EC",
    color: "#5A6B7A",
    fontSize: 12,
    textTransform: "uppercase",
    letterSpacing: "0.03em",
    whiteSpace: "nowrap",
  },
  situacao: { fontSize: 12, color: "#5A6B7A", marginTop: 4, maxWidth: 220, whiteSpace: "normal" },
  td: {
    padding: "10px 10px",
    borderBottom: "1px solid #EEF2F5",
    color: "#33424F",
    whiteSpace: "nowrap",
  },
};
