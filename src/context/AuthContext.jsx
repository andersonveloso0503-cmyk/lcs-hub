import { useEffect, useState } from "react";
import { onIdTokenChanged, signInWithCustomToken, signOut } from "firebase/auth";
import { auth } from "../firebase/auth";
import { chamarHub } from "../services/hubApi";
import { AuthContext } from "./authContextDef";

export function AuthProvider({ children }) {
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [loading, setLoading] = useState(true);

  useEffect(
    () =>
      onIdTokenChanged(auth, async (user) => {
        let ok = false;
        try {
          ok = user ? (await user.getIdTokenResult()).claims.hub === true : false;
        } catch {
          ok = false;
        }
        setIsAuthenticated(ok);
        setLoading(false);
      }),
    []
  );

  // Lança erro com a mensagem pra tela quando a senha não confere.
  async function login(senha) {
    const { token } = await chamarHub("hub_login", { senha });
    await signInWithCustomToken(auth, token);
  }

  return (
    <AuthContext.Provider value={{ isAuthenticated, loading, login, logout: () => signOut(auth) }}>
      {children}
    </AuthContext.Provider>
  );
}
