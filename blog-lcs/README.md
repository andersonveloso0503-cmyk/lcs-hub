# Blog automático da LCS

1. Artigo: `artigos/NOME.json` (dados) e `artigos/NOME.html` (só o corpo, sem as perguntas frequentes).
2. `python3 blog-lcs/gera.py blog-lcs/artigos/NOME` confere tudo e grava página, capa `lista.json` e a página Blog (`blog.html`, `indice.json`). Suba TODOS os arquivos alterados em `blog-lcs`.
   Mudou um modelo? Rode `python3 blog-lcs/gera.py tudo`. Artigos feitos antes deste sistema ficam em `antigos.json`.
3. Vai num pull request, aberto com `gh api repos/andersonveloso0503-cmyk/lcs-hub/pulls -f title=... -f head=... -f base=main` (o comando `gh pr create` não funciona nas sessões do Claude). **Juntar na main = aprovado pelo Anderson.**
4. `hostgator/lcs-publicador.php`, na public_html, lê a `main` e coloca no site. Nunca troca arquivo que não criou. Roda pelo agendador do próprio cPanel (Tarefas Cron), nos minutos 13 e 43 de cada hora. **Não usa o cron-job.org**, mesmo que a tarefa agendada do Claude cite esse nome; ao falar com o Anderson, diga "agendador da HostGator".

Categorias da capa: Portaria, Limpeza, Zeladoria, Recepção, Gestão.

## Páginas de região
`paginas/NOME.json` e `.html` viram `portaria-limpeza-*-porto-alegre.html`. Rode `python3 blog-lcs/paginas.py` e suba tudo por pull request; o publicador lê `paginas.json`. Precisa da versão de 01/01/2027 ou mais nova do `lcs-publicador.php` na HostGator.
