#!/usr/bin/env python3
"""Uso: python3 gera.py artigos/NOME  (lê NOME.json e NOME.html; grava página, capa e lista.json)"""
import hashlib, html, json, re, sys, urllib.parse
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

R = Path(__file__).resolve().parent
SITE = "https://www.lcsterceirizacaors.com.br/"
MESES = "janeiro fevereiro março abril maio junho julho agosto setembro outubro novembro dezembro".split()
CORES = {"Portaria": "#5a9cff", "Limpeza": "#3ecfb2", "Zeladoria": "#f2b84b", "Recepção": "#c79bff", "Gestão": "#ff9b7a"}
F = R.parent / "lib/fonts"


def capa(titulo, categoria, destino):
    W, H = 1200, 630
    im = Image.new("RGB", (W, H), "#12294f")
    d = ImageDraw.Draw(im)
    cor = CORES[categoria]
    # prédio com janelas à direita; algumas acesas na cor do assunto
    for x, y, larg, tom in ((820, 210, 170, "#1b3a6b"), (960, 90, 240, "#234a86")):
        d.rectangle((x, y, x + larg, H), fill=tom)
        for i, wy in enumerate(range(y + 34, H - 60, 62)):
            for j, wx in enumerate(range(x + 26, x + larg - 34, 50)):
                d.rectangle((wx, wy, wx + 26, wy + 34), fill=cor if (i * 3 + j * 5 + x) % 7 == 0 else "#12294f")
    d.rectangle((70, 78, 82, 118), fill=cor)
    d.text((100, 98), categoria, font=ImageFont.truetype(str(F / "DejaVuSans-Bold.ttf"), 30), fill=cor, anchor="lm")
    for tam in range(64, 35, -2):
        f = ImageFont.truetype(str(F / "DejaVuSans-Bold.ttf"), tam)
        linhas, atual = [], ""
        for p in titulo.split():
            if atual and d.textlength(f"{atual} {p}", font=f) > 700:
                linhas.append(atual); atual = p
            else:
                atual = f"{atual} {p}".strip()
        linhas.append(atual)
        if len(linhas) * tam * 1.25 <= 340 and all(d.textlength(l, font=f) <= 700 for l in linhas):
            break
    else:
        sys.exit("título longo demais para a capa")
    for n, l in enumerate(linhas):
        d.text((70, 160 + n * tam * 1.25), l, font=f, fill="#ffffff")
    d.text((70, 560), "LCS Terceirização  |  Porto Alegre", font=ImageFont.truetype(str(F / "DejaVuSans.ttf"), 26), fill="#c3d0e6", anchor="lm")
    im.save(destino, quality=86, optimize=True)


def main():
    base = Path(sys.argv[1])
    a = json.loads(base.with_suffix(".json").read_text())
    corpo = base.with_suffix(".html").read_text().strip()
    arq = a["arquivo"]
    erros = []
    if not re.fullmatch(r"blog-[a-z0-9-]+\.html", arq): erros.append("nome de arquivo inválido")
    if len(a["titulo_seo"]) > 60: erros.append(f"título SEO com {len(a['titulo_seo'])} caracteres (máx. 60)")
    if len(a["descricao"]) > 155: erros.append(f"descrição com {len(a['descricao'])} caracteres (máx. 155)")
    if not 3 <= len(a["faq"]) <= 5: erros.append("use de 3 a 5 perguntas frequentes")
    if not corpo.startswith("<h2>Resposta rápida</h2>"): erros.append("o corpo começa com <h2>Resposta rápida</h2>")
    if re.search(r"<script|<iframe|\son\w+=|\[CONFIRMAR", corpo, re.I): erros.append("código ou marcação proibida no corpo")
    if len(re.findall(r'href="/[a-z]', corpo)) < 3: erros.append("menos de 3 links internos")
    if a["categoria"] not in CORES: erros.append(f"categoria deve ser uma de {list(CORES)}")
    if erros: sys.exit("ERROS:\n- " + "\n- ".join(erros))

    ano, mes, dia = map(int, a["data"].split("-"))
    img = arq.replace(".html", ".jpg")
    capa(a["titulo_capa"], a["categoria"], R / "publicar" / img)
    org = {"@type": "Organization", "name": "LCS Terceirização", "url": SITE}
    ld = {"@context": "https://schema.org", "@graph": [
        {"@type": "BlogPosting", "headline": a["h1"], "description": a["descricao"], "image": SITE + img, "datePublished": a["data"],
         "inLanguage": "pt-BR", "author": org, "publisher": org, "mainEntityOfPage": SITE + arq},
        {"@type": "FAQPage", "mainEntity": [{"@type": "Question", "name": q, "acceptedAnswer": {"@type": "Answer", "text": r}} for q, r in a["faq"]]}]}
    e = html.escape
    v = {k.upper(): e(a[k]) for k in ("titulo_seo", "descricao", "h1", "trilha", "resumo", "cta_titulo", "cta_texto")}
    v |= {"ARQUIVO": arq, "CAPA": img, "DATA": f"{dia} de {MESES[mes-1]} de {ano}", "CTA_MSG": urllib.parse.quote(a["cta_msg"]),
          "CORPO": corpo, "FAQ": "\n".join(f"<h3>{e(q)}</h3><p>{e(r)}</p>" for q, r in a["faq"]),
          "JSONLD": json.dumps(ld, ensure_ascii=False).replace("</", "<\\/")}
    s = re.sub(r"\[\[([A-Z0-9_]+)\]\]", lambda m: v[m[1]], (R / "modelo.html").read_text())
    if "[[" in s: sys.exit("sobrou campo [[ ]] sem preencher")
    (R / "publicar" / arq).write_text(s)

    sha = lambda n: hashlib.sha256((R / "publicar" / n).read_bytes()).hexdigest()
    lf = R / "lista.json"
    lista = json.loads(lf.read_text()) if lf.exists() else []
    lista = [x for x in lista if x["pagina"] != arq]
    lista.append({"pagina": arq, "capa": img, "data": a["data"], "sha_pagina": sha(arq), "sha_capa": sha(img)})
    lf.write_text(json.dumps(lista, ensure_ascii=False, indent=1) + "\n")
    print("OK", arq, "| palavras:", len(re.sub("<[^>]+>", " ", corpo).split()))


main()
