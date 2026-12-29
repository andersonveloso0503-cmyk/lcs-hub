# Blog automático da LCS

1. Artigo: `artigos/NOME.json` (dados) e `artigos/NOME.html` (só o corpo, sem as perguntas frequentes).
2. `python3 blog-lcs/gera.py blog-lcs/artigos/NOME` confere tudo e grava página, capa e `lista.json`.
3. Vai num pull request, aberto com `gh api repos/andersonveloso0503-cmyk/lcs-hub/pulls -f title=... -f head=... -f base=main` (o comando `gh pr create` não funciona nas sessões do Claude). **Juntar na main = aprovado pelo Anderson.**
4. `hostgator/lcs-publicador.php`, na public_html, lê a `main` e coloca no site. Nunca troca arquivo que não criou.

Categorias da capa: Portaria, Limpeza, Zeladoria, Recepção, Gestão.
