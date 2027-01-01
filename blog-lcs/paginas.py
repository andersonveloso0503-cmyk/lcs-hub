#!/usr/bin/env python3
"""Uso: python3 blog-lcs/paginas.py   (refaz as páginas de região a partir de paginas/*.json e *.html e grava paginas.json)"""
import html, json, re, sys, urllib.parse
from pathlib import Path
R = Path(__file__).resolve().parent
_s = (R / "gera.py").read_text().split("if len(sys.argv) != 2")[0]
g = {"__file__": str(R / "gera.py"), "__name__": "gera"}
exec(compile(_s, "gera.py", "exec"), g)
SITE, capa, sha = g["SITE"], g["capa"], g["sha"]
e = html.escape

base = (R / "modelo.html").read_text()
ini, resto = base.split('<div class="hero">', 1)
fim = "<footer>" + resto.split("<footer>", 1)[1]
ini = ini.replace('content="article"', 'content="website"')
MIOLO = '''<div class="hero"><div class="w"><p class="t"><a href="/">Início</a> › [[TRILHA]]</p><h1>[[H1]]</h1><p>[[RESUMO]]</p>
<p><a class="btn" href="https://wa.me/5551998893033?text=[[CTA_MSG]]">Pedir orçamento no WhatsApp</a></p></div></div>
<main class="w"><article>
[[CORPO]]
<h2>Perguntas frequentes</h2>
[[FAQ]]
<div class="cta"><h2>[[CTA_TITULO]]</h2><p>[[CTA_TEXTO]]</p><a class="btn" href="https://wa.me/5551998893033?text=[[CTA_MSG]]">Falar no WhatsApp</a></div>
</article></main>
'''
lista = []
for arq in sorted((R / "paginas").glob("*.json")):
    a = json.loads(arq.read_text())
    corpo = arq.with_suffix(".html").read_text().strip()
    nome, img = a["arquivo"], a["arquivo"].replace(".html", ".jpg")
    erros = []
    if not re.fullmatch(r"portaria-limpeza-[a-z0-9-]+-porto-alegre\.html", nome): erros.append("nome inválido")
    if len(a["titulo_seo"]) > 60: erros.append(f"título com {len(a['titulo_seo'])}")
    if len(a["descricao"]) > 155: erros.append(f"descrição com {len(a['descricao'])}")
    if re.search(r"<script|<iframe|\son\w+=", corpo, re.I): erros.append("código proibido")
    if erros: sys.exit(f"{nome}: " + "; ".join(erros))
    capa(a["titulo_capa"], "Portaria", R / "publicar" / img)
    org = {"@type": "LocalBusiness", "name": "LCS Terceirização", "url": SITE, "telephone": "+55 51 99889-3033",
           "address": {"@type": "PostalAddress", "streetAddress": "Av. Juca Batista, 1700/201", "addressLocality": "Porto Alegre", "addressRegion": "RS", "postalCode": "91770-000", "addressCountry": "BR"}}
    ld = {"@context": "https://schema.org", "@graph": [
        {"@type": "Service", "name": a["h1"], "description": a["descricao"], "url": SITE + nome, "provider": org,
         "serviceType": ["Portaria", "Limpeza", "Zeladoria", "Recepção"],
         "areaServed": [{"@type": "Place", "name": f"{b}, Porto Alegre, RS"} for b in a["bairros"]]},
        {"@type": "BreadcrumbList", "itemListElement": [{"@type": "ListItem", "position": 1, "name": "Início", "item": SITE}, {"@type": "ListItem", "position": 2, "name": a["trilha"], "item": SITE + nome}]},
        {"@type": "FAQPage", "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": r}} for q, r in a["faq"]]}]}
    v = {k.upper(): e(a[k]) for k in ("titulo_seo", "descricao", "h1", "trilha", "resumo", "cta_titulo", "cta_texto")}
    v |= {"ARQUIVO": nome, "CAPA": img, "CTA_MSG": urllib.parse.quote(a["cta_msg"]), "CORPO": corpo.replace("[[BAIRROS]]", ", ".join(a["bairros"])),
          "FAQ": "\n".join(f"<h3>{e(q)}</h3><p>{e(r)}</p>" for q, r in a["faq"]), "JSONLD": json.dumps(ld, ensure_ascii=False).replace("</", "<\\/")}
    s = re.sub(r"\[\[([A-Z0-9_]+)\]\]", lambda m: v[m[1]], ini + MIOLO + fim)
    if "[[" in s: sys.exit("sobrou campo")
    (R / "publicar" / nome).write_text(s)
    lista.append({"pagina": nome, "capa": img, "data": a["data"], "sha_pagina": sha(nome), "sha_capa": sha(img)})
    print("OK", nome, "| palavras:", len(re.sub("<[^>]+>", " ", v["CORPO"] + v["FAQ"]).split()))
(R / "paginas.json").write_text(json.dumps(lista, ensure_ascii=False, indent=1) + "\n")
