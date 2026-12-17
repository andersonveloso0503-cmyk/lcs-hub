import { useEffect, useMemo, useState } from "react";
import { doc, getDoc, setDoc, serverTimestamp } from "firebase/firestore";
import { db } from "../firebase/config";
import { chamarHub } from "../services/hubApi";
import { useContacts } from "../crm/useContacts";

// ============================================================================
// AvaliacoesModule — LCS Hub
// ============================================================================
// Pede avaliação no Google aos clientes ativos (status "cliente" ou "contrato"
// no CRM), pelo WhatsApp. Avaliações que citam o serviço e o bairro ajudam a
// LCS a aparecer no Google e nas respostas do ChatGPT.
//
// Você escolhe quem recebe (máx. 10 por clique). Quem já recebeu pedido nos
// últimos 60 dias fica marcado e é pulado pelo servidor.
// O link e o texto ficam salvos em Firestore: config/avaliacoes.
// ============================================================================

const MAX_POR_ENVIO = 10;
const DIAS_INTERVALO = 60;

const MENSAGEM_PADRAO =
  "Olá, {nome}! Aqui é o Anderson, da LCS Terceirização. 🙏\n\n" +
  "Obrigado por confiar no nosso trabalho no {empresa}. Se puder, deixa uma avaliação rápida pra gente no Google — " +
  "leva menos de 1 minuto.\n\n" +
  "Se der, conta qual serviço a LCS faz aí (portaria, limpeza, zeladoria…) e o bairro. Isso ajuda muito outros síndicos a nos encontrarem:\n\n" +
  "{link}\n\n" +
  "Muito obrigado!";

function dataCurta(ts) {
  const ms = ts?.toMillis?.();
  if (!ms) return null;
  return new Date(ms).toLocaleDateString("pt-BR");
}

function pedidoRecente(ts) {
  const ms = ts?.toMillis?.();
  return ms ? Date.now() - ms < DIAS_INTERVALO * 864e5 : false;
}

export default function AvaliacoesModule() {
  const { contacts, loading } = useContacts();
  const [link, setLink] = useState("");
  const [mensagem, setMensagem] = useState(MENSAGEM_PADRAO);
  const [selecionados, setSelecionados] = useState([]);
  const [enviando, setEnviando] = useState(false);
  const [resultado, setResultado] = useState(null);
  const [erro, setErro] = useState("");
  const [salvo, setSalvo] = useState(false);

  useEffect(() => {
    getDoc(doc(db, "config", "avaliacoes"))
      .then((s) => {
        if (s.exists()) {
          const d = s.data();
          if (d.link) setLink(d.link);
          if (d.mensagem) setMensagem(d.mensagem);
        }
      })
      .catch(() => {});
  }, []);

  const clientes = useMemo(
    () =>
      contacts
        .filter((c) => ["cliente", "contrato"].includes(c.status))
        .sort((a, b) => (a.name || "").localeCompare(b.name || "")),
    [contacts]
  );

  const avaliacoesPedidas = clientes.filter((c) => c.avaliacaoPedidaEm).length;

  function alternar(id) {
    setResultado(null);
    setSelecionados((s) =>
      s.includes(id) ? s.filter((x) => x !== id) : s.length >= MAX_POR_ENVIO ? s : [...s, id]
    );
  }

  function selecionarPendentes() {
    const ids = clientes
      .filter((c) => (c.whatsapp || c.phone) && !pedidoRecente(c.avaliacaoPedidaEm))
      .slice(0, MAX_POR_ENVIO)
      .map((c) => c.id);
    setSelecionados(ids);
  }

  async function salvarConfig() {
    await setDoc(
      doc(db, "config", "avaliacoes"),
      { link: link.trim(), mensagem, atualizadoEm: serverTimestamp() },
      { merge: true }
    );
    setSalvo(true);
    setTimeout(() => setSalvo(false), 2000);
  }

  async function enviar() {
    setErro("");
    setResultado(null);
    if (!/^https:\/\//.test(link.trim())) return setErro("Cole o link de avaliação do Google (começa com https://).");
    if (!mensagem.includes("{link}")) return setErro("A mensagem precisa ter {link}.");
    if (!selecionados.length) return setErro("Selecione pelo menos um cliente.");
    const ok = window.confirm(`Enviar o pedido de avaliação no WhatsApp para ${selecionados.length} cliente(s)?`);
    if (!ok) return;
    setEnviando(true);
    try {
      await salvarConfig().catch(() => {});
      const r = await chamarHub("avaliacao_enviar", { contactIds: selecionados, link: link.trim(), mensagem });
      setResultado(r);
      setSelecionados([]);
    } catch (e) {
      setErro(e.message);
    } finally {
      setEnviando(false);
    }
  }

  const exemplo = clientes.find((c) => selecionados.includes(c.id)) || clientes[0];
  const previa = mensagem
    .replaceAll("{nome}", (exemplo?.name || "Fulano").split(" ")[0])
    .replaceAll("{empresa}", exemplo?.company || "seu condomínio")
    .replaceAll("{link}", link || "https://g.page/r/…/review");

  return (
    <div style={styles.page}>
      <header style={styles.header}>
        <div style={styles.eyebrow}>Google e ChatGPT</div>
        <h1 style={styles.h1}>Avaliações</h1>
        <p style={styles.subhead}>
          Peça aos clientes uma avaliação no Google que cite o serviço e o bairro. É o que mais pesa para a LCS
          aparecer no Google Maps e nas respostas do ChatGPT.
        </p>
      </header>

      <section style={styles.card}>
        <h2 style={styles.h2}>1. Link de avaliação</h2>
        <p style={styles.help}>
          No Google Meu Negócio, clique em <b>Pedir avaliações</b> e copie o link (algo como https://g.page/r/…/review).
        </p>
        <input
          style={styles.input}
          value={link}
          onChange={(e) => setLink(e.target.value)}
          placeholder="https://g.page/r/XXXXXXXX/review"
        />
      </section>

      <section style={styles.card}>
        <h2 style={styles.h2}>2. Mensagem</h2>
        <p style={styles.help}>
          Use <code>{"{nome}"}</code>, <code>{"{empresa}"}</code> e <code>{"{link}"}</code>. Eles são trocados para cada cliente.
        </p>
        <textarea style={styles.textarea} rows={9} value={mensagem} onChange={(e) => setMensagem(e.target.value)} />
        <div style={styles.rowBetween}>
          <button style={styles.linkBtn} onClick={() => setMensagem(MENSAGEM_PADRAO)}>
            Voltar ao texto padrão
          </button>
          <button style={styles.secondaryBtn} onClick={salvarConfig}>
            {salvo ? "Salvo ✓" : "Salvar link e texto"}
          </button>
        </div>
        <div style={styles.previewLabel}>Prévia</div>
        <div style={styles.preview}>{previa}</div>
      </section>

      <section style={styles.card}>
        <div style={styles.rowBetween}>
          <h2 style={{ ...styles.h2, margin: 0 }}>3. Clientes ({clientes.length})</h2>
          <button style={styles.linkBtn} onClick={selecionarPendentes}>
            Selecionar quem ainda não recebeu
          </button>
        </div>
        <p style={styles.help}>
          Pedidos já enviados: {avaliacoesPedidas} · Máximo {MAX_POR_ENVIO} por envio · Quem recebeu nos últimos{" "}
          {DIAS_INTERVALO} dias é pulado.
        </p>

        {loading && <p style={styles.help}>Carregando…</p>}
        {!loading && clientes.length === 0 && (
          <p style={styles.help}>Nenhum contato com status Cliente ou Contrato no CRM.</p>
        )}

        <div>
          {clientes.map((c) => {
            const fone = c.whatsapp || c.phone;
            const recente = pedidoRecente(c.avaliacaoPedidaEm);
            const bloqueado = !fone || recente;
            const marcado = selecionados.includes(c.id);
            return (
              <label key={c.id} style={{ ...styles.linha, opacity: bloqueado ? 0.55 : 1 }}>
                <input
                  type="checkbox"
                  checked={marcado}
                  disabled={bloqueado}
                  onChange={() => alternar(c.id)}
                />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={styles.nome}>{c.name || "(sem nome)"}</div>
                  <div style={styles.sub}>
                    {c.company ? c.company + " · " : ""}
                    {fone || "sem WhatsApp"}
                  </div>
                </div>
                {c.avaliacaoPedidaEm && (
                  <span style={recente ? styles.badgeOk : styles.badge}>pedido em {dataCurta(c.avaliacaoPedidaEm)}</span>
                )}
              </label>
            );
          })}
        </div>

        {erro && <p style={styles.erro}>{erro}</p>}

        <button style={styles.primaryBtn} disabled={enviando || !selecionados.length} onClick={enviar}>
          {enviando ? "Enviando…" : `Enviar pedido para ${selecionados.length} cliente(s)`}
        </button>

        {resultado && (
          <div style={styles.resultBox}>
            <div>✅ Enviados: {resultado.enviados}</div>
            {resultado.jaPedidoRecente > 0 && <div>⏭️ Já pedido recentemente: {resultado.jaPedidoRecente}</div>}
            {resultado.semWhatsapp > 0 && <div>📵 Sem WhatsApp: {resultado.semWhatsapp}</div>}
            {resultado.falhas > 0 && <div>⚠️ Falhas: {resultado.falhas}</div>}
          </div>
        )}
      </section>

      <section style={styles.card}>
        <h2 style={styles.h2}>Dicas</h2>
        <ul style={styles.lista}>
          <li>Peça logo depois de um elogio ou de um problema bem resolvido. É quando o síndico mais avalia.</li>
          <li>Responda todas as avaliações no Google, citando o serviço e o bairro.</li>
          <li>Não ofereça desconto ou brinde em troca de avaliação. O Google proíbe e pode apagar as avaliações.</li>
        </ul>
      </section>
    </div>
  );
}

const styles = {
  page: {
    fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    maxWidth: 720,
    margin: "0 auto",
    padding: "32px 20px 80px",
    color: "#1A2433",
  },
  header: { marginBottom: 28 },
  eyebrow: { fontSize: 12, fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "#3B6E91" },
  h1: { fontSize: 28, fontWeight: 800, margin: "8px 0 8px", color: "#13202E" },
  h2: { fontSize: 17, fontWeight: 700, margin: "0 0 6px", color: "#13202E" },
  subhead: { fontSize: 15, color: "#5A6B7A", lineHeight: 1.5, margin: 0 },
  help: { fontSize: 13, color: "#5A6B7A", lineHeight: 1.5, margin: "6px 0 12px" },
  card: {
    background: "#FFFFFF",
    border: "1px solid #E3E8EC",
    borderRadius: 14,
    padding: 24,
    marginBottom: 20,
    boxShadow: "0 1px 2px rgba(20,30,40,0.04)",
  },
  input: {
    width: "100%",
    boxSizing: "border-box",
    padding: "12px 14px",
    border: "1px solid #DCE3E8",
    borderRadius: 10,
    fontSize: 14,
  },
  textarea: {
    width: "100%",
    boxSizing: "border-box",
    padding: "12px 14px",
    border: "1px solid #DCE3E8",
    borderRadius: 10,
    fontSize: 14,
    lineHeight: 1.5,
    fontFamily: "inherit",
    resize: "vertical",
  },
  rowBetween: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, marginTop: 10 },
  previewLabel: { fontSize: 12, fontWeight: 700, color: "#5A6B7A", margin: "16px 0 6px", textTransform: "uppercase" },
  preview: {
    background: "#E7F8EE",
    borderRadius: 12,
    padding: 14,
    fontSize: 14,
    lineHeight: 1.5,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  linha: {
    display: "flex",
    alignItems: "center",
    gap: 12,
    padding: "12px 0",
    borderTop: "1px solid #EEF2F5",
    cursor: "pointer",
  },
  nome: { fontSize: 14, fontWeight: 600 },
  sub: { fontSize: 12, color: "#5A6B7A", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  badge: { fontSize: 11, padding: "3px 8px", borderRadius: 999, background: "#EEF2F5", color: "#5A6B7A", whiteSpace: "nowrap" },
  badgeOk: { fontSize: 11, padding: "3px 8px", borderRadius: 999, background: "#E1F5EE", color: "#0F6E56", whiteSpace: "nowrap" },
  primaryBtn: {
    width: "100%",
    marginTop: 16,
    background: "#1A4763",
    color: "#FFFFFF",
    border: "none",
    borderRadius: 10,
    padding: "14px 16px",
    fontSize: 15,
    fontWeight: 700,
    cursor: "pointer",
  },
  secondaryBtn: {
    background: "#FFFFFF",
    color: "#1A4763",
    border: "1px solid #DCE3E8",
    borderRadius: 10,
    padding: "10px 14px",
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
  },
  linkBtn: { background: "none", border: "none", color: "#3B6E91", fontSize: 13, fontWeight: 600, cursor: "pointer", padding: 0 },
  erro: { color: "#B42318", fontSize: 13, marginTop: 12 },
  resultBox: { marginTop: 14, padding: 14, borderRadius: 10, background: "#F5F8FA", fontSize: 14, lineHeight: 1.8 },
  lista: { margin: "6px 0 0", paddingLeft: 18, fontSize: 14, lineHeight: 1.7, color: "#1A2433" },
};
