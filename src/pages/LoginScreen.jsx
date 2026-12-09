import { useState } from "react";
import { useAuth } from "../context/useAuth";
import { Lock } from "lucide-react";

export default function LoginScreen() {
  const { login } = useAuth();
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [entrando, setEntrando] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setEntrando(true);
    setError("");
    try {
      await login(password);
    } catch (err) {
      setError(err.message || "Não deu pra entrar. Tente novamente.");
      setPassword("");
    } finally {
      setEntrando(false);
    }
  }

  return (
    <div className="login-screen">
      <div className="login-card">
        <div className="login-icon">
          <Lock size={22} />
        </div>
        <h1>LCS Hub</h1>
        <p>Painel unificado — CRM, Instagram e Google Ads</p>
        <form onSubmit={handleSubmit}>
          <input
            type="password"
            placeholder="Senha de acesso"
            value={password}
            onChange={(e) => {
              setPassword(e.target.value);
              setError("");
            }}
            autoFocus
          />
          {error && <span className="login-error">{error}</span>}
          <button type="submit" disabled={entrando}>{entrando ? "Entrando…" : "Entrar"}</button>
        </form>
      </div>
    </div>
  );
}
